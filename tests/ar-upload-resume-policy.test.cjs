const assert = require('node:assert/strict');
const test = require('node:test');
const loadTypeScript = require('./helpers/load-typescript.cjs');

const { planUploadResume } = loadTypeScript('src/arweave/upload/resumePolicy.ts');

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

test('a missing file or signed transaction cannot be resumed', () => {
  assert.equal(planUploadResume(record(), { fileExists: false }).action, 'skip-unusable');
  assert.equal(planUploadResume(record({ txJson: null }), { fileExists: true }).action, 'skip-unusable');
});

test('a fatal record is never resumed automatically', () => {
  const plan = planUploadResume(record({ fatal: true, chunkIndex: 1 }), { fileExists: true });
  assert.equal(plan.action, 'skip-fatal');
  assert.equal(plan.fromChunk, 1);
});

test('a record with every chunk accepted only needs verification', () => {
  const plan = planUploadResume(record({ chunkIndex: 2 }), { fileExists: true });
  assert.equal(plan.action, 'verify-only');
  assert.equal(plan.totalChunks, 2);
});

test('a legacy record with totalChunks 0 uses the recomputed chunk count', () => {
  const legacy = record({ totalChunks: 0, chunkIndex: 2 });
  assert.equal(
    planUploadResume(legacy, { fileExists: true, computedTotalChunks: 2 }).action,
    'verify-only',
  );
});

test('a partial record resumes from its saved chunk index', () => {
  const plan = planUploadResume(record({ chunkIndex: 1 }), { fileExists: true });
  assert.equal(plan.action, 'upload-remaining');
  assert.equal(plan.fromChunk, 1);
});

test('an unposted transaction resumes from the first chunk', () => {
  const plan = planUploadResume(record({ txPosted: false, chunkIndex: 1 }), { fileExists: true });
  assert.equal(plan.action, 'upload-remaining');
  assert.equal(plan.fromChunk, 1);
});
