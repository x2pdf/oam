import type { PreparedUpload } from './transaction';

/**
 * A signed transaction that was not confirmed complete. It is kept in memory so
 * the screen can offer "continue" without re-signing or paying the fee again.
 */
export type PendingUpload = {
  prepared: PreparedUpload;
  /** File name that was signed into the transaction. */
  label: string;
  /** True once at least one gateway accepted the signed transaction. */
  submitted: boolean;
  /** The accepting gateway; re-verify against it instead of re-uploading. */
  submittedGateway?: string;
};

let retained: PendingUpload | null = null;

export function getRetainedPendingUpload(): PendingUpload | null {
  return retained;
}

export function setRetainedPendingUpload(pending: PendingUpload | null): void {
  retained = pending;
}
