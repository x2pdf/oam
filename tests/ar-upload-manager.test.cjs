const assert = require('node:assert/strict');
const test = require('node:test');
const loadTypeScript = require('./helpers/load-typescript.cjs');
const uploadLogger = require('./helpers/upload-logger-mock.cjs');

function loadManager({ records }) {
  const listeners = [];
  let retained = null;
  const appState = {
    currentState: 'active',
    addEventListener: (_event, handler) => {
      listeners.push(handler);
      return { remove() {} };
    },
  };
  const manager = loadTypeScript('src/arweave/upload/uploadManager.ts', {
    imports: {
      'react-native': { AppState: appState, Platform: { OS: 'ios' } },
      'expo-keep-awake': {
        activateKeepAwakeAsync: async () => {},
        deactivateKeepAwake: () => {},
      },
      './transaction': {
        isDefinitiveVerificationFailure: () => false,
        verifyPreparedUpload: async () => ({ verified: false, reason: 'pending' }),
      },
      './uploadQueue': {
        deleteUploadData: async () => {},
        hasUploadData: async () => true,
        listQueuedUploads: async () => records,
        loadPreparedUploadFromQueue: async () => null,
        persistUploadData: async () => {},
        removeQueuedUpload: async () => {},
        saveQueuedUpload: async () => {},
        serializeTransaction: () => '{}',
        updateQueuedUpload: async () => {},
      },
      './resumableUpload': { countPreparedUploadChunks: async () => 1 },
      './uploadRunner': { runQueuedUploadChunks: async () => ({ status: 'unusable' }) },
      './resumePolicy': { planUploadResume: () => ({ action: 'skip-unusable' }) },
      './pendingUpload': {
        getRetainedPendingUpload: () => retained,
        pendingFromRecord: (record) => ({ id: record.id, txId: record.txId }),
        setRetainedPendingUpload: (value) => { retained = value; },
      },
      './backgroundUploadTask': { syncBackgroundUploadTaskRegistration: async () => {} },
      './uploadLogger': uploadLogger,
    },
  });
  return { manager, listeners };
}

const messages = (text) => uploadLogger.entries.filter((entry) => entry.message === text);

test('auto-resume leaves a fatal upload alone, spends no attempts and logs once', async () => {
  uploadLogger.entries.length = 0;
  const { manager, listeners } = loadManager({
    records: [{
      id: 'tx-1',
      txId: 'tx-1',
      txJson: '{}',
      fatal: true,
      lastError: 'verification:size_mismatch',
      updatedAt: 1,
    }],
  });

  await manager.initializeUploadManager();
  for (let i = 0; i < 5; i += 1) {
    await listeners[0]('active');
    await manager.autoResumeQueuedUpload();
  }

  assert.equal(messages('resuming a pending upload').length, 0);
  assert.equal(messages('automatic resume limit reached for this session').length, 0);
  assert.equal(messages('skipping an upload that needs a manual retry').length, 1);
});
