import type { QueuedUploadRecord } from './uploadQueue';

/** What a queued record still needs before it can be closed out. */
export type ResumeAction = 'skip-unusable' | 'skip-fatal' | 'verify-only' | 'upload-remaining';

export type ResumePlan = {
  action: ResumeAction;
  totalChunks: number;
  fromChunk: number;
};

/**
 * Decides how to resume a persisted upload. Call this only after the prepared
 * transaction is rebuilt, so `computedTotalChunks` reflects the real chunk
 * count; legacy records stored `totalChunks: 0`.
 */
export function planUploadResume(
  record: QueuedUploadRecord,
  options: { fileExists: boolean; computedTotalChunks?: number },
): ResumePlan {
  const totalChunks = options.computedTotalChunks ?? record.totalChunks ?? 0;
  const fromChunk = totalChunks > 0
    ? Math.min(Math.max(record.chunkIndex, 0), totalChunks)
    : 0;

  if (!options.fileExists || !record.txJson) {
    return { action: 'skip-unusable', totalChunks, fromChunk: 0 };
  }
  if (record.fatal) {
    return { action: 'skip-fatal', totalChunks, fromChunk };
  }
  if (record.txPosted && (totalChunks === 0 || record.chunkIndex >= totalChunks)) {
    return { action: 'verify-only', totalChunks, fromChunk: totalChunks };
  }
  return { action: 'upload-remaining', totalChunks, fromChunk };
}
