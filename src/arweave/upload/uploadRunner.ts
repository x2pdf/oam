import type { PreparedUpload } from './transaction';
import type { QueuedUploadRecord } from './uploadQueue';
import { loadPreparedUploadFromQueue, updateQueuedUpload } from './uploadQueue';
import {
  countPreparedUploadChunks,
  isFatalUploadError,
  uploadPreparedWithRetry,
  type UploadProgress,
  type UploadResumeState,
} from './resumableUpload';
import { planUploadResume } from './resumePolicy';
import { errorDetails, logUpload, logUploadWarn } from './uploadLogger';

/**
 * Sends the chunks of a persisted upload from its saved chunk index. Shared by
 * the foreground manager and the background task; success means every chunk
 * was accepted by a gateway; nothing is downloaded back.
 */

export type ChunkRunOutcome =
  | {
    status: 'complete';
    prepared: PreparedUpload;
    totalChunks: number;
    gateway: string;
    attempts: number;
    state: UploadResumeState;
  }
  | {
    status: 'partial';
    prepared: PreparedUpload;
    totalChunks: number;
    error: unknown;
    aborted: boolean;
    state: UploadResumeState;
  }
  | {
    status: 'fatal';
    prepared: PreparedUpload;
    totalChunks: number;
    error: unknown;
    state: UploadResumeState;
  }
  | { status: 'unusable'; error: unknown };

export type RunQueuedUploadOptions = {
  /** Already in memory, e.g. right after signing. */
  prepared?: PreparedUpload;
  preferredGateway?: string;
  sessionId: string;
  signal?: AbortSignal;
  chunkTimeoutMs?: number;
  txTimeoutMs?: number;
  retryDelaysMs?: number[];
  /** Foreground runs keep the queue updated; set false when nothing was persisted. */
  persistProgress?: boolean;
  onProgress?: (progress: UploadProgress) => void | Promise<void>;
};

export async function runQueuedUploadChunks(
  record: QueuedUploadRecord,
  options: RunQueuedUploadOptions,
): Promise<ChunkRunOutcome> {
  const prepared = options.prepared ?? (await loadPreparedUploadFromQueue(record)) ?? undefined;
  if (!prepared) {
    return { status: 'unusable', error: new Error('Signed upload is no longer available') };
  }

  const totalChunks = await countPreparedUploadChunks(prepared);
  const persist = options.persistProgress !== false;
  if (persist && totalChunks !== record.totalChunks) {
    await updateQueuedUpload(record.id, { totalChunks });
  }

  const plan = record.txJson
    ? planUploadResume(record, { fileExists: true, computedTotalChunks: totalChunks })
    : record.txPosted && (totalChunks === 0 || record.chunkIndex >= totalChunks)
      ? { action: 'verify-only' as const, totalChunks, fromChunk: totalChunks }
      : {
        action: 'upload-remaining' as const,
        totalChunks,
        fromChunk: Math.min(record.chunkIndex, totalChunks),
      };
  logUpload(options.sessionId, 'resuming queued upload', {
    uploadId: record.id,
    action: plan.action,
    txPosted: record.txPosted,
    chunkIndex: plan.fromChunk,
    totalChunks,
  });

  if (plan.action === 'skip-fatal') {
    return {
      status: 'fatal',
      prepared,
      totalChunks,
      error: new Error(record.lastError ?? 'Upload was rejected permanently'),
      state: { txPosted: record.txPosted, chunkIndex: record.chunkIndex },
    };
  }

  if (plan.action === 'verify-only') {
    return {
      status: 'complete',
      prepared,
      totalChunks,
      gateway: record.submittedGateway ?? '',
      attempts: 0,
      state: { txPosted: true, chunkIndex: totalChunks },
    };
  }

  const state: UploadResumeState = { txPosted: record.txPosted, chunkIndex: plan.fromChunk };

  try {
    const result = await uploadPreparedWithRetry(prepared, {
      preferredGateway: options.preferredGateway ?? record.submittedGateway ?? undefined,
      sessionId: options.sessionId,
      signal: options.signal,
      chunkTimeoutMs: options.chunkTimeoutMs,
      txTimeoutMs: options.txTimeoutMs,
      retryDelaysMs: options.retryDelaysMs,
      state,
      onProgress: async (progress) => {
        state.txPosted = progress.txPosted;
        state.chunkIndex = progress.chunkIndex;
        if (persist) {
          await updateQueuedUpload(record.id, {
            txPosted: progress.txPosted,
            chunkIndex: progress.chunkIndex,
            totalChunks: progress.totalChunks,
          });
        }
        await options.onProgress?.(progress);
      },
    });

    state.txPosted = true;
    state.chunkIndex = result.totalChunks;
    if (persist) {
      await updateQueuedUpload(record.id, {
        txPosted: true,
        chunkIndex: result.totalChunks,
        totalChunks: result.totalChunks,
        submittedGateway: result.gateway,
        attempts: record.attempts + result.attempts,
        lastError: null,
      });
    }

    return {
      status: 'complete',
      prepared,
      totalChunks: result.totalChunks,
      gateway: result.gateway,
      attempts: result.attempts,
      state,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isFatalUploadError(error)) {
      if (persist) await updateQueuedUpload(record.id, { fatal: true, lastError: message });
      logUploadWarn(options.sessionId, 'queued upload stopped on a fatal error', {
        uploadId: record.id,
        ...errorDetails(error),
      });
      return { status: 'fatal', prepared, totalChunks, error, state };
    }

    const aborted = options.signal?.aborted
      || (error instanceof Error && error.name === 'AbortError');
    if (persist) await updateQueuedUpload(record.id, { lastError: message });
    logUploadWarn(options.sessionId, 'queued upload incomplete', {
      uploadId: record.id,
      aborted,
      chunkIndex: state.chunkIndex,
      totalChunks,
      ...errorDetails(error),
    });
    return { status: 'partial', prepared, totalChunks, error, aborted, state };
  }
}
