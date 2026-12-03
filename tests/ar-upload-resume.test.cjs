const assert = require('node:assert/strict');
const test = require('node:test');
const Arweave = require('arweave');
const loadTypeScript = require('./helpers/load-typescript.cjs');
const uploadLogger = require('./helpers/upload-logger-mock.cjs');

const GATEWAY = 'https://gw.test/';

function loadUploader(fetchImpl, gateways = [GATEWAY]) {
  return loadTypeScript('src/arweave/upload/resumableUpload.ts', {
    imports: {
      '../gateway': {
        getArweaveClient: () => ({}),
        withArweaveGateways: (op) => op(gateways[0]),
        orderedArweaveGateways: () => gateways,
        markArweaveGatewayOk: () => {},
      },
      './uploadLogger': uploadLogger,
    },
    globals: { fetch: fetchImpl },
  });
}

function reply(status, body = '{}') {
  return { status, text: async () => body };
}

async function signedTransaction(bytes) {
  const arweave = Arweave.init({ host: '127.0.0.1', port: 9, protocol: 'http' });
  const jwk = await arweave.wallets.generate();
  const data = new Uint8Array(bytes);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const transaction = await arweave.createTransaction({ data, last_tx: '', reward: '1' }, jwk);
  await arweave.transactions.sign(transaction, jwk);
  return {
    prepared: {
      transaction,
      id: transaction.id,
      data,
      dataSize: data.byteLength,
      dataRoot: transaction.data_root,
    },
  };
}

test('a failed chunk resumes from the persisted chunk index instead of re-posting the file', async () => {
  const { prepared } = await signedTransaction(300 * 1024);
  assert.equal(prepared.transaction.chunks.chunks.length, 2);

  let txPosts = 0;
  let chunkPosts = 0;
  let failChunkOnce = true;
  const fetchMock = async (url) => {
    if (url === `${GATEWAY}tx`) {
      txPosts += 1;
      return reply(200);
    }
    if (url === `${GATEWAY}chunk`) {
      chunkPosts += 1;
      if (chunkPosts === 2 && failChunkOnce) {
        failChunkOnce = false;
        return reply(500, '{"error":"gateway overloaded"}');
      }
      // A node that already stored the chunk answers 208, not 200.
      return reply(208, 'Already Reported');
    }
    throw new Error(`unexpected request ${url}`);
  };
  const api = loadUploader(fetchMock);
  const progress = [];

  await assert.rejects(
    api.uploadPreparedTransactionResumable(prepared, {
      gateway: GATEWAY,
      onProgress: (state) => { progress.push({ ...state }); },
    }),
  );
  assert.deepEqual(
    { txPosted: progress.at(-1).txPosted, chunkIndex: progress.at(-1).chunkIndex },
    { txPosted: true, chunkIndex: 1 },
  );
  assert.equal(txPosts, 1);
  assert.equal(chunkPosts, 2);

  const result = await api.uploadPreparedTransactionResumable(prepared, {
    gateway: GATEWAY,
    state: { txPosted: true, chunkIndex: 1 },
    onProgress: (state) => { progress.push({ ...state }); },
  });

  assert.equal(result.state.chunkIndex, 2);
  assert.equal(result.totalChunks, 2);
  // The transaction was not posted again, and only the missing chunk was sent.
  assert.equal(txPosts, 1);
  assert.equal(chunkPosts, 3);
});

test('a single-chunk file is posted in the transaction body without a chunk request', async () => {
  const { prepared } = await signedTransaction(1024);
  assert.equal(prepared.transaction.chunks.chunks.length, 1);

  let txBody = null;
  let chunkPosts = 0;
  const api = loadUploader(async (url, init) => {
    if (url === `${GATEWAY}tx`) {
      txBody = JSON.parse(init.body);
      return reply(200);
    }
    chunkPosts += 1;
    return reply(200);
  });

  const result = await api.uploadPreparedTransactionResumable(prepared, { gateway: GATEWAY });
  assert.equal(result.totalChunks, 1);
  assert.equal(result.state.chunkIndex, 1);
  assert.equal(chunkPosts, 0);
  assert.ok(txBody);
  assert.ok(typeof txBody.data === 'string' && txBody.data.length > 0);
});

test('retrying switches gateway and continues from the last accepted chunk', async () => {
  const { prepared } = await signedTransaction(300 * 1024);
  const calls = [];
  const api = loadUploader(async (url) => {
    calls.push(url);
    if (url === 'https://a.test/tx') return reply(200);
    if (url === 'https://a.test/chunk') {
      const chunksOnA = calls.filter((call) => call === 'https://a.test/chunk').length;
      return chunksOnA === 1 ? reply(200) : reply(500, '{"error":"boom"}');
    }
    if (url === 'https://b.test/chunk') return reply(200);
    throw new Error(`unexpected request ${url}`);
  }, ['https://a.test/', 'https://b.test/']);

  const result = await api.uploadPreparedWithRetry(prepared, {
    gateways: ['https://a.test/', 'https://b.test/'],
    retryDelaysMs: [0],
  });

  assert.equal(result.attempts, 2);
  assert.equal(result.gateway, 'https://b.test/');
  assert.equal(result.state.chunkIndex, 2);
  assert.deepEqual(calls, [
    'https://a.test/tx',
    'https://a.test/chunk',
    'https://a.test/chunk',
    'https://b.test/chunk',
  ]);
});

test('a fatal gateway error is not retried', async () => {
  const { prepared } = await signedTransaction(300 * 1024);
  const calls = [];
  const api = loadUploader(async (url) => {
    calls.push(url);
    if (url === `${GATEWAY}tx`) return reply(200);
    return reply(400, '{"error":"invalid_proof"}');
  });

  await assert.rejects(
    api.uploadPreparedWithRetry(prepared, {
      gateways: [GATEWAY],
      retryDelaysMs: [0, 0, 0],
    }),
    (error) => {
      assert.equal(error.name, 'UPLOAD_FATAL');
      return true;
    },
  );
  assert.deepEqual(calls, [`${GATEWAY}tx`, `${GATEWAY}chunk`]);
});

test('the chunk count helper matches the signed transaction layout', async () => {
  const small = await signedTransaction(1024);
  const large = await signedTransaction(300 * 1024);
  const api = loadUploader(async () => reply(200));

  assert.equal(await api.countPreparedUploadChunks(small.prepared), 1);
  assert.equal(await api.countPreparedUploadChunks(large.prepared), 2);
});
