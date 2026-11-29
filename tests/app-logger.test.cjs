const assert = require('node:assert/strict');
const test = require('node:test');
const loadTypeScript = require('./helpers/load-typescript.cjs');

const core = loadTypeScript('src/utils/loggerCore.ts');

test('log file is capped at 50 MB and keeps a small preview mirror', () => {
  assert.equal(core.MAX_LOG_BYTES, 50 * 1024 * 1024);
  assert.ok(core.LOG_TRIM_TARGET_BYTES < core.MAX_LOG_BYTES);
  assert.equal(core.LOG_TAIL_BYTES, 256 * 1024);
  assert.equal(core.LOG_FILE_NAME, 'oam-app.log');
});

test('every entry is a single line with timestamp, level, tag and structured data', () => {
  const line = core.formatLogLine('warn', 'arweave-upload', 'something happened\nsecond line', {
    txId: 'abc',
  }, new Date('2026-11-29T12:34:56.789Z'));
  assert.equal(line.split('\n').length, 1);
  assert.match(line, /^2026-11-29T12:34:56\.789Z WARN\s+\[arweave-upload\] something happened ⏎ second line \{"txId":"abc"\}$/);
});

test('sensitive values are redacted before being written', () => {
  const safe = core.sanitizeLogValue({
    password: 'hunter2',
    jwk: { kty: 'RSA' },
    privateKey: 'secret',
    apiKey: 'key',
    mnemonic: 'word word',
    fileName: 'photo.jpg',
    sizeBytes: 4096,
  });
  assert.equal(safe.password, '[REDACTED]');
  assert.equal(safe.jwk, '[REDACTED]');
  assert.equal(safe.privateKey, '[REDACTED]');
  assert.equal(safe.apiKey, '[REDACTED]');
  assert.equal(safe.mnemonic, '[REDACTED]');
  assert.equal(safe.fileName, 'photo.jpg');
  assert.equal(safe.sizeBytes, 4096);
});

test('long strings, large arrays and circular objects cannot bloat a log entry', () => {
  const circular = { name: 'loop' };
  circular.self = circular;
  const safe = core.sanitizeLogValue({
    blob: 'x'.repeat(2000),
    items: Array.from({ length: 50 }, (_, i) => i),
    circular,
  });
  assert.match(safe.blob, /… \[2000 chars\]$/);
  assert.equal(safe.items.length, 21);
  assert.equal(safe.items[20], '… [30 more]');
  assert.equal(safe.circular.self, '[Circular]');
});

test('trimming keeps the newest lines within the byte cap', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `2026-01-01T00:00:0${i}.000Z INFO  [t] line-${i}`);
  const content = `${lines.join('\n')}\n`;
  const cap = core.utf8ByteLength(`${lines.slice(-3).join('\n')}\n`) + 4;
  const trimmed = core.trimLogContent(content, cap);
  assert.match(trimmed, /line-7/);
  assert.match(trimmed, /line-9/);
  assert.doesNotMatch(trimmed, /line-0/);
  assert.ok(core.utf8ByteLength(trimmed) <= cap);
});

test('upload logger tags entries with a shared session id', () => {
  const calls = [];
  const appLog = {
    info: (tag, message, data) => calls.push({ level: 'info', tag, message, data }),
    warn: (tag, message, data) => calls.push({ level: 'warn', tag, message, data }),
    error: (tag, message, data) => calls.push({ level: 'error', tag, message, data }),
  };
  const uploadLog = loadTypeScript('src/arweave/upload/uploadLogger.ts', {
    imports: {
      '../../utils/logger': appLog,
      '../../utils/loggerCore': { newLogSessionId: () => 'up-test-1' },
    },
  });

  const sessionId = uploadLog.newUploadSessionId();
  assert.equal(sessionId, 'up-test-1');
  uploadLog.logUpload(sessionId, 'stage complete', { elapsedMs: 12 });
  uploadLog.logUploadError(sessionId, 'stage failed', { name: 'Error' });

  assert.equal(uploadLog.UPLOAD_LOG_TAG, 'arweave-upload');
  assert.equal(calls[0].tag, 'arweave-upload');
  assert.equal(calls[0].message, '[up-test-1] stage complete');
  assert.deepEqual(calls[0].data, { elapsedMs: 12 });
  assert.equal(calls[1].level, 'error');
});
