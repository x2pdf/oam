import { AppState, Platform } from 'react-native';
import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import type { QueuedUploadRecord } from './uploadQueue';
import { hasUploadData, listQueuedUploads, updateQueuedUpload } from './uploadQueue';
import { runBackgroundUploadTask } from './backgroundTaskBody';
import { runQueuedUploadChunks } from './uploadRunner';
import { errorDetails, logUpload, logUploadWarn, newUploadSessionId } from './uploadLogger';
import { flushLogs } from '../../utils/logger';

/**
 * The OS only runs this while the app is backgrounded, and only for a short,
 * unpredictable slice. It finishes chunks of one persisted upload; the
 * record is marked complete in the next foreground session.
 */

export const UPLOAD_BACKGROUND_TASK = 'arweave-upload-resume';
const MIN_INTERVAL_MINUTES = 15;
const BUDGET_MS = 4 * 60_000;

TaskManager.defineTask(UPLOAD_BACKGROUND_TASK, async () => {
  const sessionId = newUploadSessionId('bg');
  if (AppState.currentState === 'active') {
    return BackgroundTask.BackgroundTaskResult.Success;
  }

  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
  }, BUDGET_MS);
  const expiration = Platform.OS === 'ios'
    ? BackgroundTask.addExpirationListener(() => {
      expired = true;
      controller.abort();
    })
    : null;

  try {
    const outcome = await runBackgroundUploadTask({
      listRecords: listQueuedUploads,
      hasData: hasUploadData,
      runChunks: runQueuedUploadChunks,
      updateQueue: updateQueuedUpload,
      isExpired: () => expired,
      isForeground: () => AppState.currentState === 'active',
      signal: controller.signal,
      sessionId,
    });
    logUpload(sessionId, 'background upload task finished', { outcome });
    return outcome === 'failed'
      ? BackgroundTask.BackgroundTaskResult.Failed
      : BackgroundTask.BackgroundTaskResult.Success;
  } catch (error) {
    logUploadWarn(sessionId, 'background upload task threw', errorDetails(error));
    return BackgroundTask.BackgroundTaskResult.Failed;
  } finally {
    clearTimeout(timer);
    expiration?.remove();
    // The process may be reclaimed as soon as the task returns.
    await flushLogs().catch(() => {});
  }
});

export async function registerBackgroundUploadTask(): Promise<void> {
  try {
    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) return;
    if (await TaskManager.isTaskRegisteredAsync(UPLOAD_BACKGROUND_TASK)) return;
    await BackgroundTask.registerTaskAsync(UPLOAD_BACKGROUND_TASK, {
      minimumInterval: MIN_INTERVAL_MINUTES,
    });
  } catch (error) {
    logUploadWarn('bg', 'could not register the background upload task', errorDetails(error));
  }
}

export async function unregisterBackgroundUploadTask(): Promise<void> {
  try {
    if (!(await TaskManager.isTaskRegisteredAsync(UPLOAD_BACKGROUND_TASK))) return;
    await BackgroundTask.unregisterTaskAsync(UPLOAD_BACKGROUND_TASK);
  } catch (error) {
    logUploadWarn('bg', 'could not unregister the background upload task', errorDetails(error));
  }
}

export async function syncBackgroundUploadTaskRegistration(
  records?: QueuedUploadRecord[],
): Promise<void> {
  let list = records;
  if (!list) {
    list = await listQueuedUploads().catch(() => []);
  }
  const shouldRun = list.some((record) =>
    Boolean(record.txJson)
    && !record.fatal
    && (record.totalChunks === 0 || record.chunkIndex < record.totalChunks));
  if (shouldRun) {
    await registerBackgroundUploadTask();
  } else {
    await unregisterBackgroundUploadTask();
  }
}
