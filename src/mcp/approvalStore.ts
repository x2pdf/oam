import {
  INVALID_PASSWORD_ERROR,
  NO_KEYSTORE_ERROR,
  PASSWORD_LOCKED_ERROR,
} from '../wallet/passwordGuard';
import { recordMcpAudit, summarizeMcpResult } from './auditLog';
import {
  isTauriDesktop,
  type ApprovalKind,
  type ApprovalPublicState,
  type ApprovalStatus,
  type ApprovalSummary,
} from './types';

export interface ApprovalTaskRecord {
  taskId: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  summary: ApprovalSummary;
  createdAt: number;
  updatedAt: number;
  result?: unknown;
  error?: string;
  execute: (password: string) => Promise<unknown>;
  waiters: Set<(state: ApprovalPublicState) => void>;
}

export type ApproveAttemptOutcome =
  | { outcome: 'completed' }
  | { outcome: 'invalid_password' }
  | { outcome: 'locked' }
  | { outcome: 'no_keystore' }
  | { outcome: 'failed'; message: string };

const MAX_HISTORY = 50;
let seq = 1;
const tasks = new Map<string, ApprovalTaskRecord>();
const pendingQueue: string[] = [];
const listeners = new Set<() => void>();

export interface ApprovalQueueSnapshot {
  current: ApprovalTaskRecord | null;
  pendingCount: number;
}

let cachedSnapshot: ApprovalQueueSnapshot = { current: null, pendingCount: 0 };

function rebuildSnapshot(): void {
  const headId = pendingQueue[0];
  const current = headId ? tasks.get(headId) ?? null : null;
  cachedSnapshot = {
    current,
    pendingCount: pendingQueue.length,
  };
}

function notify(): void {
  rebuildSnapshot();
  for (const listener of listeners) {
    listener();
  }
}

function toPublicState(record: ApprovalTaskRecord): ApprovalPublicState {
  return {
    taskId: record.taskId,
    kind: record.kind,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.result !== undefined ? { result: record.result } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

function settleWaiters(record: ApprovalTaskRecord): void {
  const pub = toPublicState(record);
  for (const resolve of record.waiters) {
    resolve(pub);
  }
  record.waiters.clear();
}

function pruneHistory(): void {
  if (tasks.size <= MAX_HISTORY) return;
  for (const [id, rec] of tasks) {
    if (tasks.size <= MAX_HISTORY) break;
    if (rec.status !== 'pending_approval' && rec.status !== 'executing') {
      tasks.delete(id);
    }
  }
}

export function subscribeApprovalQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getApprovalQueueSnapshot(): ApprovalQueueSnapshot {
  return cachedSnapshot;
}

export function getApprovalPublicState(taskId: string): ApprovalPublicState | null {
  const rec = tasks.get(taskId);
  return rec ? toPublicState(rec) : null;
}

export async function enqueueApprovalTask(opts: {
  kind: ApprovalKind;
  summary: ApprovalSummary;
  execute: (password: string) => Promise<unknown>;
}): Promise<ApprovalPublicState> {
  const now = Date.now();
  const taskId = `apr-${now}-${seq++}`;
  const record: ApprovalTaskRecord = {
    taskId,
    kind: opts.kind,
    status: 'pending_approval',
    summary: opts.summary,
    createdAt: now,
    updatedAt: now,
    execute: opts.execute,
    waiters: new Set(),
  };

  tasks.set(taskId, record);
  pendingQueue.push(taskId);
  pruneHistory();
  notify();

  // Bring OAM desktop window to foreground so the user immediately sees the approval request.
  if (isTauriDesktop()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('mcp_focus_main_window');
    } catch {
      // Best-effort window focus.
    }
  }

  return toPublicState(record);
}

export function waitForApprovalTask(
  taskId: string,
  waitTimeoutSec: number,
): Promise<ApprovalPublicState> {
  const rec = tasks.get(taskId);
  if (!rec) {
    return Promise.reject(new Error(`Unknown approval taskId: ${taskId}`));
  }
  if (
    waitTimeoutSec <= 0 ||
    (rec.status !== 'pending_approval' && rec.status !== 'executing')
  ) {
    return Promise.resolve(toPublicState(rec));
  }

  return new Promise<ApprovalPublicState>((resolve) => {
    let settled = false;
    const onDone = (state: ApprovalPublicState) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(state);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rec.waiters.delete(onDone);
      resolve(toPublicState(rec));
    }, waitTimeoutSec * 1000);

    rec.waiters.add(onDone);
  });
}

function removeFromQueue(taskId: string): void {
  const idx = pendingQueue.indexOf(taskId);
  if (idx >= 0) {
    pendingQueue.splice(idx, 1);
  }
}

export function rejectApprovalTask(taskId: string, reason = 'USER_REJECTED'): void {
  const rec = tasks.get(taskId);
  if (!rec || rec.status !== 'pending_approval') return;
  rec.status = 'rejected';
  rec.error = reason;
  rec.updatedAt = Date.now();
  removeFromQueue(taskId);
  recordMcpAudit({
    tool: rec.kind,
    outcome: 'rejected',
    durationMs: rec.updatedAt - rec.createdAt,
    argsSummary: `taskId=${rec.taskId}`,
    summary: reason,
  });
  settleWaiters(rec);
  notify();
}

export async function approveAndExecuteTask(
  taskId: string,
  password: string,
): Promise<ApproveAttemptOutcome> {
  const rec = tasks.get(taskId);
  if (!rec || rec.status !== 'pending_approval') {
    return { outcome: 'failed', message: 'Approval task is no longer pending' };
  }

  rec.status = 'executing';
  rec.updatedAt = Date.now();
  notify();

  try {
    const result = await rec.execute(password);
    rec.status = 'completed';
    rec.result = result;
    rec.updatedAt = Date.now();
    removeFromQueue(taskId);
    recordMcpAudit({
      tool: rec.kind,
      outcome: 'approved',
      durationMs: rec.updatedAt - rec.createdAt,
      argsSummary: `taskId=${rec.taskId}`,
      summary: summarizeMcpResult(result),
    });
    settleWaiters(rec);
    notify();
    return { outcome: 'completed' };
  } catch (err: any) {
    const errName = err?.name;
    if (errName === INVALID_PASSWORD_ERROR) {
      rec.status = 'pending_approval';
      rec.updatedAt = Date.now();
      notify();
      return { outcome: 'invalid_password' };
    }
    if (errName === PASSWORD_LOCKED_ERROR) {
      rec.status = 'pending_approval';
      rec.updatedAt = Date.now();
      notify();
      return { outcome: 'locked' };
    }
    if (errName === NO_KEYSTORE_ERROR) {
      rec.status = 'failed';
      rec.error = 'No keystore configured';
      rec.updatedAt = Date.now();
      removeFromQueue(taskId);
      recordMcpAudit({
        tool: rec.kind,
        outcome: 'failed',
        durationMs: rec.updatedAt - rec.createdAt,
        argsSummary: `taskId=${rec.taskId}`,
        summary: 'No keystore configured',
      });
      settleWaiters(rec);
      notify();
      return { outcome: 'no_keystore' };
    }

    const message = err instanceof Error ? err.message : String(err);
    rec.status = 'failed';
    rec.error = message;
    rec.updatedAt = Date.now();
    removeFromQueue(taskId);
    recordMcpAudit({
      tool: rec.kind,
      outcome: 'failed',
      durationMs: rec.updatedAt - rec.createdAt,
      argsSummary: `taskId=${rec.taskId}`,
      summary: message.slice(0, 200),
    });
    settleWaiters(rec);
    notify();
    return { outcome: 'failed', message };
  }
}
