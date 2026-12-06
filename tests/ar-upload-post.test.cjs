const assert = require('node:assert/strict');
const test = require('node:test');
const { webcrypto } = require('node:crypto');
const Arweave = require('arweave');
const loadTypeScript = require('./helpers/load-typescript.cjs');
const uploadLogger = require('./helpers/upload-logger-mock.cjs');

function loadUploadModule(gateway, globals = {}) {
  return loadTypeScript('src/arweave/upload/transaction.ts', {
    imports: {
      '../../config/arweaveGatewayConfig': {
        PRIMARY_ARWEAVE_GATEWAY: 'https://primary.test/',
        ARWEAVE_READ_TIMEOUT_MS: 15000,
        ARWEAVE_POST_TIMEOUT_MS: 40,
      },
      '../gateway': gateway,
      './uploadLogger': uploadLogger,
    },
    globals,
  });
}

function basicGatewayMock(overrides = {}) {
  return {
    getArweaveClient: () => ({ transactions: {}, ar: { winstonToAr: () => '0' } }),
    withArweaveGateways: (op) => op('https://primary.test/'),
    orderedArweaveGateways: () => ['https://gw.test/'],
    markArweaveGatewayOk: () => {},
    ...overrides,
  };
}

function makePrepared(data, id = 'tx-1', dataRoot = 'root-1') {
  return {
    transaction: {
      id,
      data,
      data_size: String(data.byteLength),
      data_root: dataRoot,
      reward: '1',
      addTag() {},
    },
    id,
    data,
    dataSize: data.byteLength,
    dataRoot,
  };
}

function verificationFetch({ metadata = {}, metadataStatus = 200, bytes, dataStatus = 200 }) {
  return async (url) => {
    if (url.includes('/tx/')) {
      return { status: metadataStatus, json: async () => metadata };
    }
    const view = bytes ?? new Uint8Array(0);
    return {
      ok: dataStatus >= 200 && dataStatus < 300,
      status: dataStatus,
      arrayBuffer: async () => view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
    };
  };
}

function loadVerificationModule(fetchImpl, gatewayOverrides = {}) {
  return loadUploadModule(basicGatewayMock(gatewayOverrides), {
    fetch: fetchImpl,
    crypto: webcrypto,
  });
}

test('a stored chunk reported as 208 lets the uploader finish', async () => {
  const arweave = Arweave.init({ host: '127.0.0.1', port: 9, protocol: 'http' });
  const jwk = await arweave.wallets.generate();
  const data = new Uint8Array(300 * 1024);
  const tx = await arweave.createTransaction({ data, last_tx: '', reward: '1' }, jwk);
  await arweave.transactions.sign(tx, jwk);

  let chunks = 0;
  arweave.api.post = async (endpoint) => {
    const path = String(endpoint).replace(/^\//, '').split('?')[0];
    if (path === 'chunk') {
      chunks += 1;
      return { status: 208, statusText: 'Already Reported', data: {} };
    }
    return { status: 200, statusText: 'OK', data: {} };
  };

  const { treatAcceptedChunksAsUploaded } = loadUploadModule({
    getArweaveClient: () => ({ transactions: {} }),
    withArweaveGateways: () => { throw new Error('unused'); },
    orderedArweaveGateways: () => [],
    markArweaveGatewayOk: () => {},
  });
  treatAcceptedChunksAsUploaded(arweave);

  const response = await Promise.race([
    arweave.transactions.post(tx),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('uploader stalled after the node accepted the chunk')), 2000);
    }),
  ]);
  assert.equal(response.status, 200);
  assert.ok(chunks >= 1);
});

test('a timed-out gateway that later accepts still resolves, and failover stays bounded', async () => {
  const tx = { id: 'tx-1', reward: '100', addTag() {} };
  let acceptSlow;
  const slowAccepted = new Promise((resolve) => { acceptSlow = resolve; });
  const calls = [];
  const marked = [];

  const slow = {
    api: { post: async () => ({ status: 200, data: {} }) },
    transactions: {
      post: async () => {
        calls.push('slow');
        await slowAccepted;
        return { status: 200, data: {} };
      },
    },
  };
  const next = {
    api: { post: async () => ({ status: 200, data: {} }) },
    transactions: {
      post: async () => {
        calls.push('next');
        acceptSlow();
        return new Promise(() => {});
      },
    },
  };
  const primary = {
    api: { post: async () => ({ status: 200, data: {} }) },
    createTransaction: async () => tx,
    transactions: { sign: async () => {} },
  };

  const { postUploadTransaction } = loadUploadModule({
    getArweaveClient: (gateway) => (
      gateway === 'https://slow.test/' ? slow : gateway === 'https://next.test/' ? next : primary
    ),
    withArweaveGateways: (op) => op('https://primary.test/'),
    orderedArweaveGateways: () => ['https://slow.test/', 'https://next.test/'],
    markArweaveGatewayOk: (gateway) => marked.push(gateway),
  });

  const id = await Promise.race([
    postUploadTransaction({}, new Uint8Array([1]), [], '1000'),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('dialog still waiting after the node accepted the upload')), 1000);
    }),
  ]);
  assert.equal(id, 'tx-1');
  assert.deepEqual(calls, ['slow', 'next']);
  assert.deepEqual(marked, ['https://slow.test/']);
});

test('a 202 chunk lets the uploader finish, but 202 alone does not prove stored data', async () => {
  const arweave = Arweave.init({ host: '127.0.0.1', port: 9, protocol: 'http' });
  const jwk = await arweave.wallets.generate();
  const data = new Uint8Array(300 * 1024);
  const tx = await arweave.createTransaction({ data, last_tx: '', reward: '1' }, jwk);
  await arweave.transactions.sign(tx, jwk);

  let chunks = 0;
  arweave.api.post = async (endpoint) => {
    const path = String(endpoint).replace(/^\//, '').split('?')[0];
    if (path === 'chunk') {
      chunks += 1;
      return { status: 202, statusText: 'Accepted', data: {} };
    }
    return { status: 200, statusText: 'OK', data: {} };
  };

  const { treatAcceptedChunksAsUploaded } = loadUploadModule({
    getArweaveClient: () => ({ transactions: {} }),
    withArweaveGateways: () => { throw new Error('unused'); },
    orderedArweaveGateways: () => [],
    markArweaveGatewayOk: () => {},
  });
  treatAcceptedChunksAsUploaded(arweave);

  const response = await Promise.race([
    arweave.transactions.post(tx),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('uploader stalled after a 202 chunk')), 2000);
    }),
  ]);
  assert.equal(response.status, 200);
  assert.ok(chunks >= 1);

  // The accepted-but-unprocessed response is provisional: the data is not
  // readable yet, so verification must not report success.
  const prepared = makePrepared(new TextEncoder().encode('hello world'));
  const api = loadVerificationModule(verificationFetch({
    metadata: { data_size: '11', data_root: 'root-1' },
    dataStatus: 404,
  }));
  const result = await api.verifyPreparedUpload(prepared, { rounds: 1, retryDelayMs: 0 });
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'data_unavailable');
});

test('verification compares metadata and the full SHA-256 of the downloaded data', async () => {
  const data = new TextEncoder().encode('hello world');
  const prepared = makePrepared(data);
  const api = loadVerificationModule(verificationFetch({
    metadata: { data_size: '11', data_root: 'root-1' },
    bytes: data,
  }));

  const result = await api.verifyPreparedUpload(prepared, { rounds: 1, retryDelayMs: 0 });
  assert.equal(result.verified, true);
  assert.equal(result.gateway, 'https://gw.test/');
});

test('verification rejects truncated and corrupted data even with a 200 response', async () => {
  const data = new TextEncoder().encode('hello world');
  const prepared = makePrepared(data);

  const truncated = loadVerificationModule(verificationFetch({
    metadata: { data_size: '11', data_root: 'root-1' },
    bytes: new TextEncoder().encode('hello'),
  }));
  const shortResult = await truncated.verifyPreparedUpload(prepared, { rounds: 1, retryDelayMs: 0 });
  assert.equal(shortResult.verified, false);
  assert.equal(shortResult.reason, 'size_mismatch');

  const corrupted = loadVerificationModule(verificationFetch({
    metadata: { data_size: '11', data_root: 'root-1' },
    bytes: new TextEncoder().encode('hello World'),
  }));
  const badHash = await corrupted.verifyPreparedUpload(prepared, { rounds: 1, retryDelayMs: 0 });
  assert.equal(badHash.verified, false);
  assert.equal(badHash.reason, 'hash_mismatch');
});

test('an empty 200 body is a retryable wait, not a definitive size mismatch', async () => {
  const data = new TextEncoder().encode('hello world');
  const prepared = makePrepared(data);

  const empty = loadVerificationModule(verificationFetch({
    metadata: { data_size: '11', data_root: 'root-1' },
    bytes: new Uint8Array(0),
  }));
  const emptyResult = await empty.verifyPreparedUpload(prepared, { rounds: 1, retryDelayMs: 0 });
  assert.equal(emptyResult.verified, false);
  assert.equal(emptyResult.reason, 'data_unavailable');
  assert.equal(empty.isDefinitiveVerificationFailure(emptyResult.reason), false);

  let dataCalls = 0;
  const seeding = loadVerificationModule(async (url) => {
    if (url.includes('/tx/')) {
      return { status: 200, json: async () => ({ data_size: '11', data_root: 'root-1' }) };
    }
    dataCalls += 1;
    const view = dataCalls === 1 ? new Uint8Array(0) : data;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
    };
  });
  const seeded = await seeding.verifyPreparedUpload(prepared, { rounds: 3, retryDelayMs: 0 });
  assert.equal(seeded.verified, true);
  assert.ok(dataCalls >= 2);
});

test('verification retries transient misses but stops on a signed-root mismatch', async () => {
  const data = new TextEncoder().encode('hello world');
  const prepared = makePrepared(data);
  let dataCalls = 0;
  let metadataCalls = 0;

  const retrying = loadVerificationModule(async (url) => {
    if (url.includes('/tx/')) {
      metadataCalls += 1;
      return { status: 200, json: async () => ({ data_size: '11', data_root: 'root-1' }) };
    }
    dataCalls += 1;
    if (dataCalls === 1) return { ok: false, status: 404 };
    return { ok: true, arrayBuffer: async () => data.buffer };
  });
  const retried = await retrying.verifyPreparedUpload(prepared, { rounds: 2, retryDelayMs: 0 });
  assert.equal(retried.verified, true);
  assert.equal(dataCalls, 2);

  metadataCalls = 0;
  const mismatched = loadVerificationModule(async () => {
    metadataCalls += 1;
    return { status: 200, json: async () => ({ data_size: '11', data_root: 'different-root' }) };
  });
  const result = await mismatched.verifyPreparedUpload(prepared, { rounds: 3, retryDelayMs: 0 });
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'metadata_mismatch');
  assert.equal(metadataCalls, 1);
});

test('submitPreparedUpload returns the gateway, accepts duplicates, and keeps the txId on failure', async () => {
  const prepared = makePrepared(new Uint8Array([1]));
  const accepting = loadUploadModule({
    getArweaveClient: () => ({
      api: { post: async () => ({ status: 200 }) },
      transactions: { post: async () => ({ status: 400, data: { error: 'transaction already exists' } }) },
    }),
    withArweaveGateways: (op) => op('https://primary.test/'),
    orderedArweaveGateways: () => ['https://gw.test/'],
    markArweaveGatewayOk: () => {},
  });
  const accepted = await accepting.submitPreparedUpload(prepared);
  assert.equal(accepted.gateway, 'https://gw.test/');

  const failing = loadUploadModule({
    getArweaveClient: () => ({
      api: { post: async () => ({ status: 200 }) },
      transactions: { post: async () => ({ status: 500, data: { error: 'boom' } }) },
    }),
    withArweaveGateways: (op) => op('https://primary.test/'),
    orderedArweaveGateways: () => ['https://gw.test/'],
    markArweaveGatewayOk: () => {},
  });
  await assert.rejects(failing.submitPreparedUpload(prepared), (error) => {
    assert.equal(error.name, 'UPLOAD_SUBMIT_FAILED');
    assert.equal(error.txId, 'tx-1');
    return true;
  });
});

test('a 202 metadata response is pending and retried until the data is stored', async () => {
  const data = new TextEncoder().encode('hello world');
  const prepared = makePrepared(data);
  let metadataCalls = 0;
  const api = loadVerificationModule(async (url) => {
    if (url.includes('/tx/')) {
      metadataCalls += 1;
      if (metadataCalls === 1) return { status: 202, json: async () => ({}) };
      return { status: 200, json: async () => ({ data_size: '11', data_root: 'root-1' }) };
    }
    return { ok: true, status: 200, arrayBuffer: async () => data.buffer };
  });

  const result = await api.verifyPreparedUpload(prepared, { rounds: 2, retryDelayMs: 0 });
  assert.equal(result.verified, true);
  assert.equal(metadataCalls, 2);
});

test('submitPreparedUpload posts to the probed fastest gateway first', async () => {
  const prepared = makePrepared(new Uint8Array([1]));
  const calls = [];
  const api = loadUploadModule({
    getArweaveClient: () => ({
      api: { post: async () => ({ status: 200 }) },
      transactions: {
        post: async () => {
          calls.push('post');
          return { status: 200 };
        },
      },
    }),
    withArweaveGateways: (op) => op('https://primary.test/'),
    orderedArweaveGateways: () => ['https://slow.test/', 'https://fast.test/'],
    markArweaveGatewayOk: () => {},
  });

  const accepted = await api.submitPreparedUpload(prepared, 'submit-test', 'https://fast.test/');
  assert.equal(accepted.gateway, 'https://fast.test/');
  assert.equal(calls.length, 1);
});
