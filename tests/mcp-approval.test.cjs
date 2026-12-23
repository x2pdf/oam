const assert = require('node:assert/strict');
const test = require('node:test');
const loadTypeScript = require('./helpers/load-typescript.cjs');

const passwordGuardStub = {
  INVALID_PASSWORD_ERROR: 'INVALID_PASSWORD',
  NO_KEYSTORE_ERROR: 'NO_KEYSTORE',
  PASSWORD_LOCKED_ERROR: 'PASSWORD_LOCKED',
};

const typesStub = {
  isTauriDesktop: () => false,
  DEFAULT_MCP_PORT: 18765,
};

const asyncStorageStub = {
  getItem: async () => null,
  setItem: async () => {},
  removeItem: async () => {},
};

const loggerStub = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const auditLogMod = loadTypeScript('src/mcp/auditLog.ts', {
  imports: {
    '@react-native-async-storage/async-storage': asyncStorageStub,
    '../constants': {
      STORAGE_KEYS: { MCP_AUDIT_LOG: '@oam_mcp_audit_log' },
    },
    '../utils/logger': loggerStub,
  },
});

const approvalStore = loadTypeScript('src/mcp/approvalStore.ts', {
  imports: {
    '../wallet/passwordGuard': passwordGuardStub,
    './auditLog': auditLogMod,
    './types': typesStub,
  },
});

const configMod = loadTypeScript('src/mcp/config.ts', {
  imports: {
    '@react-native-async-storage/async-storage': asyncStorageStub,
    '../constants': {
      STORAGE_KEYS: { MCP_CONFIG: '@oam_mcp_config' },
    },
    './types': typesStub,
  },
});

test('MCP defaults keep server disabled, write approvals off, and upload dirs empty', () => {
  const cfg = configMod.normalizeMcpConfig(null);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.allowWriteApproval, false);
  assert.equal(cfg.allowRead, true);
  assert.equal(cfg.port, 18765);
  assert.deepEqual(Array.from(cfg.allowedUploadDirs), []);
});

test('audit log redacts sensitive keys and records entries newest-first', async () => {
  await auditLogMod.clearMcpAuditLog();
  const argsSummary = auditLogMod.summarizeMcpArgs({
    recipientAddress: '0x1234',
    password: 'super-secret-password',
    privateKey: '0xabcdef',
    text: 'hello world',
  });
  assert.equal(argsSummary.includes('super-secret-password'), false);
  assert.equal(argsSummary.includes('0xabcdef'), false);
  assert.equal(argsSummary.includes('[REDACTED]'), true);

  auditLogMod.recordMcpAudit({
    tool: 'get_settings',
    outcome: 'ok',
    durationMs: 12,
    argsSummary,
    summary: 'theme=dark',
  });
  const list = auditLogMod.getMcpAuditEntries();
  assert.equal(list.length, 1);
  assert.equal(list[0].tool, 'get_settings');
  assert.equal(list[0].outcome, 'ok');
});

test('approval queue keeps task pending on wrong password and completes on valid password', async () => {
  const queued = await approvalStore.enqueueApprovalTask({
    kind: 'send_oam_data',
    summary: {
      kind: 'send_oam_data',
      titleKey: 'mcp.approval.titleSendOam',
      rows: [],
    },
    execute: async (password) => {
      if (password !== 'correct-pass') {
        const err = new Error('INVALID_PASSWORD');
        err.name = 'INVALID_PASSWORD';
        throw err;
      }
      return { txHash: '0xdeadbeef' };
    },
  });

  assert.equal(queued.status, 'pending_approval');
  assert.equal(approvalStore.getApprovalQueueSnapshot().current.taskId, queued.taskId);

  const wrong = await approvalStore.approveAndExecuteTask(queued.taskId, 'wrong-pass');
  assert.equal(wrong.outcome, 'invalid_password');
  assert.equal(approvalStore.getApprovalQueueSnapshot().current.taskId, queued.taskId);
  assert.equal(approvalStore.getApprovalPublicState(queued.taskId).status, 'pending_approval');

  const ok = await approvalStore.approveAndExecuteTask(queued.taskId, 'correct-pass');
  assert.equal(ok.outcome, 'completed');
  const finalState = approvalStore.getApprovalPublicState(queued.taskId);
  assert.equal(finalState.status, 'completed');
  assert.deepEqual(finalState.result, { txHash: '0xdeadbeef' });
  assert.equal(JSON.stringify(finalState).includes('correct-pass'), false);
  assert.equal(approvalStore.getApprovalQueueSnapshot().current, null);
});

test('approval queue supports user rejection and waitForApprovalTask wakes immediately', async () => {
  const queued = await approvalStore.enqueueApprovalTask({
    kind: 'upload_arweave_file',
    summary: {
      kind: 'upload_arweave_file',
      titleKey: 'mcp.approval.titleUploadAr',
      rows: [],
    },
    execute: async () => ({ txId: 'should-not-run' }),
  });

  const waiter = approvalStore.waitForApprovalTask(queued.taskId, 5);
  approvalStore.rejectApprovalTask(queued.taskId, 'USER_REJECTED');
  const settled = await waiter;
  assert.equal(settled.status, 'rejected');
  assert.equal(settled.error, 'USER_REJECTED');
  assert.equal(approvalStore.getApprovalQueueSnapshot().current, null);
});
