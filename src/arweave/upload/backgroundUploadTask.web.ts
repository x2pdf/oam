import type { QueuedUploadRecord } from './uploadQueue';

/**
 * Web has no background task API; this keeps the native module out of the web
 * bundle while exposing the same surface to the upload manager.
 */

export const UPLOAD_BACKGROUND_TASK = 'arweave-upload-resume';

export async function registerBackgroundUploadTask(): Promise<void> {}

export async function unregisterBackgroundUploadTask(): Promise<void> {}

export async function syncBackgroundUploadTaskRegistration(
  _records?: QueuedUploadRecord[],
): Promise<void> {}
