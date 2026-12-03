const assert = require('node:assert/strict');
const test = require('node:test');
const loadTypeScript = require('./helpers/load-typescript.cjs');

const { runBackgroundUploadTask } = loadTypeScript(
  'src/arweave/upload/backgroundTaskBody.ts',
);

function record(patch = {}) {
  return {
    id: 'tx',
    txId: 'tx',
    label: 'file.bin',
    txJson: { id: 'tx' },
    dataRoot: 'root',
    dataSize: 300 * 1024,
    totalChunks: 2,
    txPosted: true,
    chunkIndex: 0,
    submittedGateway: null,
    attempts: 1,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function deps(patch = {}) {
  const updates = [];
  return {
    updates,
    deps: {
      listRecords: async () => [],
      hasData: async () => true,
      runChunks: async () => ({ status: 'complete', totalChunks: 2, state: { txPosted: true, chunkIndex: 2 } }),
      updateQueue: async (id, data) => { updates.push({ id, data }); },
      isExpired: () => false,
      isForeground: () => false,
      signal: new AbortController().signal,
      sessionId: 'bg',
      ...patch,
    },
  };
}

test('no queued records means no work', async () => {
  const { deps: d } = deps();
  assert.equal(await runBackgroundUploadTask(d), 'no-work');
});

test('records marked fatal are ignored', async () => {
  const { deps: d } = deps({ listRecords: async () => [record({ fatal: true })] });
  assert.equal(await runBackgroundUploadTask(d), 'no-work');
});

test('a task that starts in the foreground is skipped', async () => {
  const { deps: d } = deps({ isForeground: () => true });
  assert.equal(await runBackgroundUploadTask(d), 'skipped');
});

test('an expired task does no work', async () => {
  const { deps: d } = deps({ isExpired: () => true });
  assert.equal(await runBackgroundUploadTask(d), 'skipped');
});

test('a record whose chunks are all accepted is complete without a request', async () => {
  let ran = false;
  const { deps: d } = deps({
    listRecords: async () => [record({ chunkIndex: 2 })],
    runChunks: async () => { ran = true; return { status: 'complete' }; },
  });
  assert.equal(await runBackgroundUploadTask(d), 'complete');
  assert.equal(ran, false);
});

test('a partial upload reports partial progress', async () => {
  const { deps: d } = deps({
    listRecords: async () => [record()],
    runChunks: async () => ({
      status: 'partial',
      aborted: true,
      totalChunks: 2,
      error: new Error('time budget'),
      state: { txPosted: true, chunkIndex: 1 },
    }),
  });
  assert.equal(await runBackgroundUploadTask(d), 'partial');
});

test('a fatal gateway error marks the record and stops', async () => {
  const { deps: d, updates } = deps({
    listRecords: async () => [record()],
    runChunks: async () => ({
      status: 'fatal',
      totalChunks: 2,
      error: new Error('invalid_proof'),
      state: { txPosted: true, chunkIndex: 0 },
    }),
  });
  assert.equal(await runBackgroundUploadTask(d), 'fatal');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 'tx');
  assert.equal(updates[0].data.fatal, true);
  assert.equal(updates[0].data.lastError, 'invalid_proof');
});

test('a record whose file is gone falls through to the next record', async () => {
  const ran = [];
  const { deps: d } = deps({
    listRecords: async () => [
      record({ id: 'missing', chunkIndex: 0 }),
      record({ id: 'usable', chunkIndex: 1 }),
    ],
    hasData: async (id) => id !== 'missing',
    runChunks: async (r) => {
      ran.push(r.id);
      return { status: 'complete', totalChunks: 2, state: { txPosted: true, chunkIndex: 2 } };
    },
  });
  assert.equal(await runBackgroundUploadTask(d), 'complete');
  assert.deepEqual(ran, ['usable']);
});

test('an unexpected runner error fails the task', async () => {
  const { deps: d } = deps({
    listRecords: async () => [record()],
    runChunks: async () => { throw new Error('boom'); },
  });
  assert.equal(await runBackgroundUploadTask(d), 'failed');
});
