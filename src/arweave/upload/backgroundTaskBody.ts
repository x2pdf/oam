import type { QueuedUploadRecord } from './uploadQueue';
import type { ChunkRunOutcome, RunQueuedUploadOptions } from './uploadRunner';

/**
 * The OS grants a short, unpredictable slice to a background task, so it does
 * the cheapest useful work: finish the chunks of one resumable record. Marking
 * it complete stays in the foreground.
 */

export type BackgroundTaskDeps = {
  listRecords: () => Promise<QueuedUploadRecord[]>;
  hasData: (id: string) => Promise<boolean>;
  runChunks: (
    record: QueuedUploadRecord,
    options: RunQueuedUploadOptions,
  ) => Promise<ChunkRunOutcome>;
  updateQueue: (id: string, patch: Partial<QueuedUploadRecord>) => Promise<void>;
  isExpired: () => boolean;
  isForeground: () => boolean;
  signal: AbortSignal;
  sessionId: string;
};

export type BackgroundTaskOutcome =
  | 'no-work'
  | 'complete'
  | 'partial'
  | 'fatal'
  | 'skipped'
  | 'failed';

function hasChunkWork(record: QueuedUploadRecord): boolean {
  return record.totalChunks === 0 || record.chunkIndex < record.totalChunks;
}

function byProgress(a: QueuedUploadRecord, b: QueuedUploadRecord): number {
  if (a.txPosted !== b.txPosted) return a.txPosted ? -1 : 1;
  if (a.chunkIndex !== b.chunkIndex) return b.chunkIndex - a.chunkIndex;
  return b.updatedAt - a.updatedAt;
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

export async function runBackgroundUploadTask(
  deps: BackgroundTaskDeps,
): Promise<BackgroundTaskOutcome> {
  if (deps.isForeground() || deps.isExpired()) return 'skipped';

  let records: QueuedUploadRecord[];
  try {
    records = await deps.listRecords();
  } catch {
    return 'failed';
  }

  const candidates = records
    .filter((record) => record.txJson && !record.fatal)
    .sort(byProgress);

  for (const record of candidates) {
    if (deps.isExpired()) return 'partial';
    if (!(await deps.hasData(record.id))) continue;

    if (!hasChunkWork(record)) {
      // Every chunk was accepted earlier; the foreground marks the upload complete.
      return 'complete';
    }

    try {
      const outcome = await deps.runChunks(record, {
        preferredGateway: record.submittedGateway ?? undefined,
        sessionId: deps.sessionId,
        signal: deps.signal,
        persistProgress: true,
      });

      if (outcome.status === 'complete') return 'complete';
      if (outcome.status === 'fatal') {
        await deps.updateQueue(record.id, {
          fatal: true,
          lastError: errorMessage(outcome.error),
        });
        return 'fatal';
      }
      if (outcome.status === 'partial') return 'partial';
      // Unusable: try the next record instead of failing the whole task.
    } catch {
      return 'failed';
    }
  }

  return 'no-work';
}
