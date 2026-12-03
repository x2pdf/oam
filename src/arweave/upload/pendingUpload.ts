import type { PreparedUpload } from './transaction';
import type { QueuedUploadRecord } from './uploadQueue';

/**
 * A signed transaction that was not confirmed complete. The queue on disk is
 * the source of truth; this only holds the screen state, plus the prepared
 * transaction while it is still in memory.
 */
export type PendingUpload = {
  /** Queue id; equals the transaction id. */
  id: string;
  txId: string;
  /** File name that was signed into the transaction. */
  label: string;
  /** True once at least one gateway accepted the signed transaction. */
  submitted: boolean;
  /** The accepting gateway; re-verify against it instead of re-uploading. */
  submittedGateway?: string;
  /** Chunks already accepted; uploads resume here. */
  chunkIndex: number;
  totalChunks?: number;
  dataSize: number;
  /** Absent after an app restart; reloaded from the persisted queue. */
  prepared?: PreparedUpload;
};

export function pendingFromRecord(record: QueuedUploadRecord): PendingUpload {
  return {
    id: record.id,
    txId: record.txId,
    label: record.label,
    submitted: record.txPosted,
    submittedGateway: record.submittedGateway ?? undefined,
    chunkIndex: record.chunkIndex,
    totalChunks: record.totalChunks,
    dataSize: record.dataSize,
  };
}

let retained: PendingUpload | null = null;

export function getRetainedPendingUpload(): PendingUpload | null {
  return retained;
}

export function setRetainedPendingUpload(pending: PendingUpload | null): void {
  retained = pending;
}
