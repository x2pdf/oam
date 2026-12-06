import { AppState, Platform, type AppStateStatus } from 'react-native';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import {
  isDefinitiveVerificationFailure,
  verifyPreparedUpload,
  type PreparedUpload,
  type UploadVerificationFailureReason,
} from './transaction';
import type { QueuedUploadRecord } from './uploadQueue';
import {
  deleteUploadData,
  hasUploadData,
  listQueuedUploads,
  loadPreparedUploadFromQueue,
  persistUploadData,
  removeQueuedUpload,
  saveQueuedUpload,
  serializeTransaction,
  updateQueuedUpload,
} from './uploadQueue';
import {
  countPreparedUploadChunks,
  type UploadProgress,
} from './resumableUpload';
import { runQueuedUploadChunks } from './uploadRunner';
import { planUploadResume, type ResumePlan } from './resumePolicy';
import {
  getRetainedPendingUpload,
  pendingFromRecord,
  setRetainedPendingUpload,
  type PendingUpload,
} from './pendingUpload';
import { syncBackgroundUploadTaskRegistration } from './backgroundUploadTask';
import {
  errorDetails,
  logUpload,
  logUploadError,
  logUploadWarn,
  newUploadSessionId,
} from './uploadLogger';

/**
 * Owns the upload lifecycle outside React. The screen starts or resumes a run
 * and subscribes to this store; leaving the screen no longer interrupts the
 * upload, and the background task can resume the same persisted record.
 */

const KEEP_AWAKE_TAG = 'arweave-upload';
const AUTO_RESUME_LIMIT = 2;

export type UploadPhase = 'idle' | 'uploading' | 'verifying' | 'pending' | 'completed';
export type UploadRunKind = 'new' | 'resume';

export type UploadManagerError = {
  kind: 'upload' | 'fatal' | 'verification' | 'resume';
  message: string;
  verificationReason?: UploadVerificationFailureReason;
};

export type ActiveUploadRun = {
  uploadId: string;
  txId: string;
  label: string;
  dataSize: number;
  kind: UploadRunKind;
};

export type UploadManagerSnapshot = {
  phase: UploadPhase;
  run: ActiveUploadRun | null;
  progress: UploadProgress | null;
  pending: PendingUpload | null;
  completedTxId: string | null;
  error: UploadManagerError | null;
  revision: number;
};

export type UploadRunResult = 'completed' | 'pending' | 'aborted' | 'busy' | 'unavailable';

export type StartPreparedUploadInput = {
  prepared: PreparedUpload;
  dataBase64: string;
  label: string;
  sessionId: string;
  preferredGateway?: string;
};

let snapshot: UploadManagerSnapshot = {
  phase: 'idle',
  run: null,
  progress: null,
  pending: null,
  completedTxId: null,
  error: null,
  revision: 0,
};

const listeners = new Set<() => void>();
let activeRun: { id: string; controller: AbortController } | null = null;
let initPromise: Promise<void> | null = null;
let appStateSubscription: { remove: () => void } | null = null;
let autoResumeAttempts = 0;
let autoResumeLimitLogged = false;
let autoResumeFatalLogged = false;
let keepAwake = false;
// Guards the async gap between the caller and `executeRun` setting activeRun.
let runStarting = false;

function resetAutoResume(): void {
  autoResumeAttempts = 0;
  autoResumeLimitLogged = false;
  autoResumeFatalLogged = false;
}

function update(patch: Partial<UploadManagerSnapshot>): void {
  snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 };
  for (const listener of listeners) listener();
}

export function getUploadManagerSnapshot(): UploadManagerSnapshot {
  return snapshot;
}

export function subscribeUploadManager(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

async function acquireKeepAwake(): Promise<void> {
  if (keepAwake || Platform.OS === 'web') return;
  keepAwake = true;
  try {
    await activateKeepAwakeAsync(KEEP_AWAKE_TAG);
  } catch (error) {
    logUploadWarn('manager', 'could not keep the screen awake', errorDetails(error));
  }
}

function releaseKeepAwake(): void {
  if (!keepAwake) return;
  keepAwake = false;
  void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
}

function createRecord(
  prepared: PreparedUpload,
  label: string,
  totalChunks: number,
  now: number,
): QueuedUploadRecord {
  return {
    id: prepared.id,
    txId: prepared.id,
    label,
    txJson: serializeTransaction(prepared.transaction),
    dataRoot: prepared.dataRoot,
    dataSize: prepared.dataSize,
    totalChunks,
    txPosted: false,
    chunkIndex: 0,
    submittedGateway: null,
    attempts: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
}

function syntheticRecord(pending: PendingUpload): QueuedUploadRecord {
  const now = Date.now();
  return {
    id: pending.id,
    txId: pending.txId,
    label: pending.label,
    txJson: null,
    dataRoot: '',
    dataSize: pending.dataSize,
    totalChunks: pending.totalChunks ?? 0,
    txPosted: pending.submitted,
    chunkIndex: pending.chunkIndex,
    submittedGateway: pending.submittedGateway ?? null,
    attempts: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
}

async function completeUpload(uploadId: string, txId: string): Promise<void> {
  await removeQueuedUpload(uploadId).catch((error: unknown) => {
    logUploadWarn('manager', 'could not remove the completed upload from the queue', errorDetails(error));
  });
  await deleteUploadData(uploadId);
  setRetainedPendingUpload(null);
  resetAutoResume();
  update({
    phase: 'completed',
    run: null,
    progress: null,
    pending: null,
    completedTxId: txId,
    error: null,
  });
}

async function enterPending(
  record: QueuedUploadRecord,
  prepared: PreparedUpload | undefined,
  error: UploadManagerError,
  state: UploadProgress,
  patch?: Partial<QueuedUploadRecord>,
): Promise<void> {
  if (patch) {
    await updateQueuedUpload(record.id, patch).catch((patchError: unknown) => {
      logUploadWarn('manager', 'could not update the pending upload', errorDetails(patchError));
    });
  }
  const records = await listQueuedUploads().catch(() => []);
  const latest = records.find((item) => item.id === record.id);
  const pending: PendingUpload = latest
    ? { ...pendingFromRecord(latest), prepared }
    : {
      id: record.id,
      txId: record.txId,
      label: record.label,
      submitted: state.txPosted,
      submittedGateway: record.submittedGateway ?? undefined,
      chunkIndex: state.chunkIndex,
      totalChunks: state.totalChunks,
      dataSize: record.dataSize,
      prepared,
    };
  setRetainedPendingUpload(pending);
  update({ phase: 'pending', run: null, progress: null, pending, error });
}

async function executeRun(params: {
  record: QueuedUploadRecord;
  prepared: PreparedUpload;
  kind: UploadRunKind;
  sessionId: string;
  preferredGateway?: string;
  persistProgress: boolean;
  skipUpload: boolean;
}): Promise<UploadRunResult> {
  const {
    record, prepared, kind, sessionId, preferredGateway, persistProgress, skipUpload,
  } = params;
  const controller = new AbortController();
  const totalChunks = record.totalChunks;
  activeRun = { id: record.id, controller };
  update({
    phase: skipUpload ? 'verifying' : 'uploading',
    run: {
      uploadId: record.id,
      txId: record.txId,
      label: record.label,
      dataSize: record.dataSize,
      kind,
    },
    progress: {
      txPosted: record.txPosted,
      chunkIndex: record.chunkIndex,
      totalChunks,
    },
    pending: null,
    error: null,
    completedTxId: null,
  });
  await acquireKeepAwake();
  logUpload(sessionId, 'upload run started', {
    uploadId: record.id,
    kind,
    skipUpload,
    txPosted: record.txPosted,
    chunkIndex: record.chunkIndex,
    totalChunks,
  });

  try {
    let gateway = record.submittedGateway ?? '';

    if (!skipUpload) {
      const outcome = await runQueuedUploadChunks(record, {
        prepared,
        preferredGateway,
        sessionId,
        signal: controller.signal,
        persistProgress,
        onProgress: (progress) => update({ progress }),
      });

      if (outcome.status === 'unusable') {
        const error: UploadManagerError = {
          kind: 'resume',
          message: 'Signed upload is no longer available',
        };
        await enterPending(record, prepared, error, {
          txPosted: record.txPosted,
          chunkIndex: record.chunkIndex,
          totalChunks,
        });
        return 'unavailable';
      }
      if (outcome.status === 'fatal') {
        const error: UploadManagerError = { kind: 'fatal', message: errorText(outcome.error) };
        await enterPending(
          record,
          prepared,
          error,
          { ...outcome.state, totalChunks: outcome.totalChunks },
          { fatal: true, lastError: error.message },
        );
        return 'pending';
      }
      if (outcome.status === 'partial') {
        const error: UploadManagerError = { kind: 'upload', message: errorText(outcome.error) };
        await enterPending(
          record,
          prepared,
          error,
          { ...outcome.state, totalChunks: outcome.totalChunks },
        );
        return 'pending';
      }
      gateway = outcome.gateway || gateway;
    }

    update({
      phase: 'verifying',
      progress: { txPosted: true, chunkIndex: totalChunks, totalChunks },
    });

    const verification = await verifyPreparedUpload(prepared, {
      preferredGateway: gateway || preferredGateway,
      sessionId,
      signal: controller.signal,
    });

    if (verification.verified) {
      await completeUpload(record.id, prepared.id);
      return 'completed';
    }

    const definitive = isDefinitiveVerificationFailure(verification.reason);
    const error: UploadManagerError = {
      kind: 'verification',
      message: `verification:${verification.reason}`,
      verificationReason: verification.reason,
    };
    await enterPending(
      record,
      prepared,
      error,
      { txPosted: true, chunkIndex: totalChunks, totalChunks },
      { lastError: error.message, ...(definitive ? { fatal: true } : {}) },
    );
    return 'pending';
  } catch (error) {
    if (controller.signal.aborted) {
      update({ phase: 'idle', run: null, progress: null });
      return 'aborted';
    }
    logUploadError(sessionId, 'upload run threw', {
      uploadId: record.id,
      ...errorDetails(error),
    });
    await enterPending(
      record,
      prepared,
      { kind: 'verification', message: errorText(error) },
      { txPosted: record.txPosted, chunkIndex: record.chunkIndex, totalChunks },
    );
    return 'pending';
  } finally {
    activeRun = null;
    releaseKeepAwake();
    void syncBackgroundUploadTaskRegistration();
  }
}

export async function startPreparedUpload(
  input: StartPreparedUploadInput,
): Promise<UploadRunResult> {
  if (activeRun || runStarting || snapshot.pending) return 'busy';
  runStarting = true;
  try {
    return await startPreparedUploadInner(input);
  } finally {
    runStarting = false;
  }
}

async function startPreparedUploadInner(
  input: StartPreparedUploadInput,
): Promise<UploadRunResult> {
  resetAutoResume();

  const totalChunks = await countPreparedUploadChunks(input.prepared);
  const now = Date.now();
  const record = createRecord(input.prepared, input.label, totalChunks, now);
  let queued = false;
  let filePersisted = false;

  try {
    filePersisted = await persistUploadData(record.id, input.dataBase64);
    if (filePersisted && record.txJson) {
      await saveQueuedUpload(record);
      queued = true;
    }
  } catch (error) {
    logUploadWarn(input.sessionId, 'could not persist the upload for resume', {
      txId: record.id,
      ...errorDetails(error),
    });
  }

  if (!queued && filePersisted) {
    void deleteUploadData(record.id);
  }

  if (!queued) {
    logUploadWarn(input.sessionId, 'uploading without a resumable copy', {
      txId: record.id,
      reason: record.txJson ? 'storage unavailable' : 'transaction not serializable',
    });
  } else {
    // Register before the run starts so a kill mid-upload can still resume.
    void syncBackgroundUploadTaskRegistration();
  }

  return executeRun({
    record,
    prepared: input.prepared,
    kind: 'new',
    sessionId: input.sessionId,
    preferredGateway: input.preferredGateway,
    persistProgress: queued,
    skipUpload: false,
  });
}

function planForResume(
  record: QueuedUploadRecord,
  totalChunks: number,
): ResumePlan {
  if (!record.txJson) {
    const done = record.txPosted && (totalChunks === 0 || record.chunkIndex >= totalChunks);
    return {
      action: done ? 'verify-only' : 'upload-remaining',
      totalChunks,
      fromChunk: done ? totalChunks : Math.min(record.chunkIndex, totalChunks),
    };
  }
  return planUploadResume(record, { fileExists: true, computedTotalChunks: totalChunks });
}

export async function resumePendingUpload(
  options: { force?: boolean } = {},
): Promise<UploadRunResult> {
  if (activeRun || runStarting) return 'busy';
  runStarting = true;
  try {
    return await resumePendingUploadInner(options);
  } finally {
    runStarting = false;
  }
}

async function resumePendingUploadInner(
  options: { force?: boolean },
): Promise<UploadRunResult> {
  const pending = snapshot.pending ?? getRetainedPendingUpload();
  if (!pending) return 'unavailable';

  const records = await listQueuedUploads().catch(() => []);
  const stored = records.find((item) => item.id === pending.id) ?? null;
  let record = stored ?? syntheticRecord(pending);
  const persistProgress = Boolean(stored && stored.txJson);

  if (record.fatal) {
    if (!options.force) {
      update({
        phase: 'pending',
        pending,
        error: {
          kind: 'fatal',
          message: record.lastError ?? 'Upload was rejected permanently',
        },
      });
      return 'pending';
    }
    if (stored) {
      await updateQueuedUpload(record.id, { fatal: false, lastError: null }).catch(() => {});
    }
    record = { ...record, fatal: false, lastError: null };
    resetAutoResume();
  }

  const prepared = pending.prepared ?? (await loadPreparedUploadFromQueue(record)) ?? undefined;
  if (!prepared) {
    const error: UploadManagerError = {
      kind: 'resume',
      message: 'Signed upload is no longer available',
    };
    setRetainedPendingUpload(pending);
    update({ phase: 'pending', pending, error });
    return 'unavailable';
  }

  const sessionId = newUploadSessionId('resume');
  const totalChunks = await countPreparedUploadChunks(prepared);
  if (stored && totalChunks !== record.totalChunks) {
    await updateQueuedUpload(record.id, { totalChunks }).catch(() => {});
    record = { ...record, totalChunks };
  }

  const plan = planForResume(record, totalChunks);
  if (plan.action === 'skip-unusable') {
    const error: UploadManagerError = {
      kind: 'resume',
      message: 'Signed upload is no longer available',
    };
    setRetainedPendingUpload(pending);
    update({ phase: 'pending', pending, error });
    return 'unavailable';
  }

  return executeRun({
    record: { ...record, totalChunks, chunkIndex: plan.fromChunk },
    prepared,
    kind: 'resume',
    sessionId,
    preferredGateway: pending.submittedGateway,
    persistProgress,
    skipUpload: plan.action === 'verify-only',
  });
}

export async function discardPendingUpload(): Promise<void> {
  if (activeRun) return;
  const pending = snapshot.pending ?? getRetainedPendingUpload();
  if (pending) {
    await removeQueuedUpload(pending.id).catch(() => {});
    await deleteUploadData(pending.id);
  }
  setRetainedPendingUpload(null);
  update({
    phase: 'idle',
    run: null,
    progress: null,
    pending: null,
    completedTxId: null,
    error: null,
  });
  void syncBackgroundUploadTaskRegistration();
}

export function acknowledgeCompletedUpload(): void {
  if (snapshot.phase !== 'completed') return;
  update({ phase: 'idle', completedTxId: null });
}

export async function autoResumeQueuedUpload(): Promise<void> {
  const pending = snapshot.pending ?? getRetainedPendingUpload();
  if (!pending || activeRun) return;
  if (autoResumeAttempts >= AUTO_RESUME_LIMIT) {
    if (!autoResumeLimitLogged) {
      autoResumeLimitLogged = true;
      logUpload('auto-resume', 'automatic resume limit reached for this session', {
        uploadId: pending.id,
        attempts: autoResumeAttempts,
      });
    }
    return;
  }

  // A permanently rejected upload only continues from a manual retry, so it
  // must not spend the automatic attempts.
  const records = await listQueuedUploads().catch(() => []);
  const stored = records.find((item) => item.id === pending.id);
  if (stored?.fatal) {
    if (!autoResumeFatalLogged) {
      autoResumeFatalLogged = true;
      logUpload('auto-resume', 'skipping an upload that needs a manual retry', {
        uploadId: pending.id,
        lastError: stored.lastError,
      });
    }
    return;
  }

  autoResumeAttempts += 1;
  logUpload('auto-resume', 'resuming a pending upload', {
    uploadId: pending.id,
    attempt: autoResumeAttempts,
  });
  const result = await resumePendingUpload({ force: false });
  if (result === 'busy') autoResumeAttempts -= 1;
}

async function reconcileQueue(): Promise<void> {
  const records = await listQueuedUploads().catch(() => []);
  const usable: QueuedUploadRecord[] = [];

  for (const record of records) {
    const hasFile = record.txJson ? await hasUploadData(record.id) : false;
    if (record.txJson && hasFile) {
      usable.push(record);
      continue;
    }
    await removeQueuedUpload(record.id).catch(() => {});
    await deleteUploadData(record.id);
  }

  usable.sort((a, b) => b.updatedAt - a.updatedAt);
  const newest = usable[0] ?? null;
  const pending = newest ? pendingFromRecord(newest) : null;
  setRetainedPendingUpload(pending);
  update({
    phase: pending ? 'pending' : snapshot.phase === 'completed' ? 'completed' : 'idle',
    pending,
  });
  void syncBackgroundUploadTaskRegistration(usable);

  if (newest && AppState.currentState === 'active') {
    void autoResumeQueuedUpload();
  }
}

function handleAppStateChange(next: AppStateStatus): void {
  if (next !== 'active') return;
  if (!activeRun && snapshot.pending) {
    void autoResumeQueuedUpload();
  }
}

export function initializeUploadManager(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      if (Platform.OS !== 'web' && !appStateSubscription) {
        appStateSubscription = AppState.addEventListener('change', handleAppStateChange);
      }
      await reconcileQueue();
    })();
  }
  return initPromise;
}
