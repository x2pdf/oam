/**
 * Web / desktop build counterpart of `logger`.
 *
 * The mobile app owns the on-disk log (see logger.ts). On web we keep a small
 * in-memory ring so callers can log unconditionally; export downloads the
 * buffer as a plain text file when a browser is available.
 */
import { LOG_LEVEL_RANK, formatLogLine, type LogLevel } from './loggerCore';

export type LogExportStatus = 'saved' | 'cancelled' | 'unavailable';
export type LogInfo = { exists: boolean; path: string; sizeBytes: number };

const MAX_LINES = 2000;
const lines: string[] = [];
let consoleRestore: (() => void) | null = null;

export function log(level: LogLevel, tag: string, message: string, data?: unknown): void {
  if (LOG_LEVEL_RANK[level] < LOG_LEVEL_RANK.debug) return;
  lines.push(formatLogLine(level, tag, message, data));
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
}

export const debug = (tag: string, message: string, data?: unknown) => log('debug', tag, message, data);
export const info = (tag: string, message: string, data?: unknown) => log('info', tag, message, data);
export const warn = (tag: string, message: string, data?: unknown) => log('warn', tag, message, data);
export const error = (tag: string, message: string, data?: unknown) => log('error', tag, message, data);

export function flushLogs(): Promise<void> {
  return Promise.resolve();
}

export async function getLogInfo(): Promise<LogInfo> {
  const text = lines.join('\n');
  return { exists: lines.length > 0, path: 'memory', sizeBytes: text.length };
}

export async function readLogTail(maxChars = 20000): Promise<string> {
  const text = lines.join('\n');
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

export async function clearLogs(): Promise<void> {
  lines.length = 0;
}

export async function clearTempLogFiles(): Promise<void> {}

export async function exportLogs(): Promise<LogExportStatus> {
  if (typeof document === 'undefined' || lines.length === 0) return 'unavailable';
  try {
    const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `oam-log-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    link.click();
    URL.revokeObjectURL(url);
    return 'saved';
  } catch {
    return 'cancelled';
  }
}

export function installConsoleCapture(): () => void {
  if (consoleRestore) return consoleRestore;
  consoleRestore = () => {};
  return consoleRestore;
}
