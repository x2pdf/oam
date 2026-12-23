import AsyncStorage from '@react-native-async-storage/async-storage';
import { STORAGE_KEYS } from '../constants';
import * as logger from '../utils/logger';

export type McpAuditOutcome =
  | 'ok'
  | 'error'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'failed';

export interface McpAuditEntry {
  id: string;
  timestamp: number;
  tool: string;
  outcome: McpAuditOutcome;
  durationMs: number;
  argsSummary: string;
  summary: string;
}

const MAX_AUDIT_ENTRIES = 200;
const SENSITIVE_KEY_RE = /(password|passwd|secret|token|privatekey|mnemonic|jwk|keystore)/i;

let entries: McpAuditEntry[] = [];
let loaded = false;
let seq = 1;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeMcpAuditLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMcpAuditEntries(): McpAuditEntry[] {
  return entries;
}

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[…]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 120 ? `${value.slice(0, 120)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function summarizeMcpArgs(args: Record<string, unknown> | undefined): string {
  if (!args || Object.keys(args).length === 0) return '{}';
  try {
    const serialized = JSON.stringify(redactValue(args));
    return serialized.length > 260 ? `${serialized.slice(0, 260)}…` : serialized;
  } catch {
    return '{}';
  }
}

export function summarizeMcpResult(result: unknown): string {
  if (!result || typeof result !== 'object') {
    return typeof result === 'string' ? result.slice(0, 180) : '';
  }
  const obj = result as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof obj.status === 'string') parts.push(`status=${obj.status}`);
  if (typeof obj.taskId === 'string') parts.push(`taskId=${obj.taskId}`);
  if (typeof obj.txHash === 'string') parts.push(`txHash=${obj.txHash}`);
  if (typeof obj.txId === 'string') parts.push(`txId=${obj.txId}`);
  if (typeof obj.path === 'string') parts.push(`path=${obj.path}`);
  if (typeof obj.count === 'number') parts.push(`count=${obj.count}`);
  if (typeof obj.language === 'string') parts.push(`language=${obj.language}`);
  if (typeof obj.themeMode === 'string') parts.push(`theme=${obj.themeMode}`);
  if (typeof obj.defaultLimit === 'number') parts.push(`limit=${obj.defaultLimit}`);
  if (parts.length > 0) return parts.join(', ');
  try {
    const raw = JSON.stringify(redactValue(result));
    return raw.length > 180 ? `${raw.slice(0, 180)}…` : raw;
  } catch {
    return '';
  }
}

export async function loadMcpAuditLog(): Promise<McpAuditEntry[]> {
  if (loaded) return entries;
  loaded = true;
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.MCP_AUDIT_LOG);
    if (!raw) return entries;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      entries = parsed
        .filter(
          (e): e is McpAuditEntry =>
            !!e &&
            typeof e === 'object' &&
            typeof e.id === 'string' &&
            typeof e.timestamp === 'number' &&
            typeof e.tool === 'string' &&
            typeof e.outcome === 'string',
        )
        .slice(0, MAX_AUDIT_ENTRIES);
      notify();
    }
  } catch {
    // Best-effort restore.
  }
  return entries;
}

async function persist(): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_KEYS.MCP_AUDIT_LOG, JSON.stringify(entries));
  } catch {
    // Best-effort persistence.
  }
}

export function recordMcpAudit(entry: Omit<McpAuditEntry, 'id' | 'timestamp'>): McpAuditEntry {
  const full: McpAuditEntry = {
    id: `aud-${Date.now()}-${seq++}`,
    timestamp: Date.now(),
    ...entry,
  };
  entries = [full, ...entries].slice(0, MAX_AUDIT_ENTRIES);
  notify();
  void persist();

  const logData = {
    tool: full.tool,
    outcome: full.outcome,
    durationMs: full.durationMs,
    args: full.argsSummary,
    summary: full.summary,
  };
  if (full.outcome === 'error' || full.outcome === 'failed') {
    logger.warn('mcp', `tool ${full.tool} ${full.outcome}`, logData);
  } else {
    logger.info('mcp', `tool ${full.tool} ${full.outcome}`, logData);
  }

  return full;
}

export async function clearMcpAuditLog(): Promise<void> {
  entries = [];
  notify();
  try {
    await AsyncStorage.removeItem(STORAGE_KEYS.MCP_AUDIT_LOG);
  } catch {
    // Best-effort clear.
  }
}
