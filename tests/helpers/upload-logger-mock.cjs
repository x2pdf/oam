// Test double for `src/arweave/upload/uploadLogger.ts`: record structured log
// calls instead of writing to disk.
function createUploadLoggerMock() {
  const entries = [];
  const record = (level) => (sessionId, message, data) => {
    entries.push({ level, sessionId, message, data });
  };
  return {
    entries,
    UPLOAD_LOG_TAG: 'arweave-upload',
    elapsedMs: (startedAt) => Date.now() - startedAt,
    logUpload: record('info'),
    logUploadWarn: record('warn'),
    logUploadError: record('error'),
    errorDetails: (error) => (error instanceof Error ? { name: error.name, message: error.message } : { error: String(error) }),
    newUploadSessionId: () => 'test-session',
  };
}

module.exports = createUploadLoggerMock();
