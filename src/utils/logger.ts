/**
 * On-device app logger (iOS / Android).
 *
 * Every entry is appended to a single file in the app's documents directory:
 *   <documents>/logs/oam-app.log
 * The file is capped at 50 MB; once full, the oldest half is discarded so
 * logging can continue without filling the device. A small 256 KB mirror of
 * the newest lines is kept next to it for the in-app preview screen.
 *
 * Logging is deliberately best-effort: a failed write must never break the app.
 */
import * as FileSystem from 'expo-file-system/legacy';
import { File } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import {
  LOG_FILE_NAME,
  LOG_LEVEL_RANK,
  LOG_TRIM_TARGET_BYTES,
  LOG_TAIL_BYTES,
  LOG_TAIL_FILE_NAME,
  MAX_LOG_BYTES,
  formatLogLine,
  trimLogContent,
  utf8ByteLength,
  utf8Bytes,
  type LogLevel,
} from './loggerCore';

export type LogExportStatus = 'saved' | 'cancelled' | 'unavailable';

export type LogInfo = {
  exists: boolean;
  path: string;
  sizeBytes: number;
};

const LOG_DIR = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}logs/` : '';
const LOG_PATH = LOG_DIR ? `${LOG_DIR}${LOG_FILE_NAME}` : '';
const TAIL_PATH = LOG_DIR ? `${LOG_DIR}${LOG_TAIL_FILE_NAME}` : '';

const TEMP_LOG_FOLDER = 'oam-logs/';
const ANDROID_TEMP_LOG_TTL_MS = 60_000;
const FLUSH_DELAY_MS = 500;
const MAX_BUFFERED_LINES = 200;
const PREVIEW_CHARS = 20_000;

let buffer: string[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let initPromise: Promise<void> | null = null;
let writeChain: Promise<void> = Promise.resolve();
let currentSize = 0;
let consoleRestore: (() => void) | null = null;

/**
 * `expo-file-system/legacy` no longer supports `{ appending: true }`. A file
 * handle positioned at the end gives the same behaviour without re-reading a
 * potentially 50 MB file on every flush.
 */
function appendToFile(path: string, text: string): void {
  const file = new File(path);
  if (!file.exists) file.create();
  const handle = file.open();
  try {
    handle.offset = handle.size ?? 0;
    handle.writeBytes(utf8Bytes(text));
  } finally {
    handle.close();
  }
}

async function initialize(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      if (!LOG_DIR || !LOG_PATH) return;
      try {
        const dirInfo = await FileSystem.getInfoAsync(LOG_DIR);
        if (!dirInfo.exists) {
          await FileSystem.makeDirectoryAsync(LOG_DIR, { intermediates: true });
        }
        const info = await FileSystem.getInfoAsync(LOG_PATH);
        if (!info.exists) {
          currentSize = 0;
          return;
        }
        currentSize = info.size ?? 0;
        if (currentSize > MAX_LOG_BYTES) {
          const content = await FileSystem.readAsStringAsync(LOG_PATH);
          const trimmed = trimLogContent(content, LOG_TRIM_TARGET_BYTES);
          await FileSystem.writeAsStringAsync(LOG_PATH, trimmed);
          currentSize = utf8ByteLength(trimmed);
        }
      } catch {
        currentSize = 0;
      }
    })();
  }
  return initPromise;
}

async function appendBatch(lines: string[]): Promise<void> {
  if (!LOG_PATH || lines.length === 0) return;
  await initialize();
  if (!LOG_PATH) return;

  const text = `${lines.join('\n')}\n`;
  const bytes = utf8ByteLength(text);

  if (currentSize + bytes > MAX_LOG_BYTES) {
    try {
      const content = await FileSystem.readAsStringAsync(LOG_PATH);
      const trimmed = trimLogContent(`${content}${text}`, LOG_TRIM_TARGET_BYTES);
      await FileSystem.writeAsStringAsync(LOG_PATH, trimmed);
      currentSize = utf8ByteLength(trimmed);
    } catch {
      currentSize = 0;
    }
  } else {
    try {
      appendToFile(LOG_PATH, text);
      currentSize += bytes;
    } catch {
      currentSize = 0;
    }
  }

  // Mirror the newest lines into a small file so the preview screen never has
  // to read the (potentially 50 MB) main log into memory.
  if (!TAIL_PATH) return;
  try {
    const previous = await FileSystem.readAsStringAsync(TAIL_PATH);
    await FileSystem.writeAsStringAsync(
      TAIL_PATH,
      trimLogContent(`${previous}${text}`, LOG_TAIL_BYTES),
    );
  } catch {
    try {
      await FileSystem.writeAsStringAsync(TAIL_PATH, trimLogContent(text, LOG_TAIL_BYTES));
    } catch {
      // Preview is optional.
    }
  }
}

function queueLine(line: string): void {
  buffer.push(line);
  if (buffer.length >= MAX_BUFFERED_LINES) {
    void flushLogs();
    return;
  }
  if (flushTimer == null) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushLogs();
    }, FLUSH_DELAY_MS);
  }
}

export function log(level: LogLevel, tag: string, message: string, data?: unknown): void {
  if (LOG_LEVEL_RANK[level] < LOG_LEVEL_RANK.debug) return;
  queueLine(formatLogLine(level, tag, message, data));
}

export const debug = (tag: string, message: string, data?: unknown) => log('debug', tag, message, data);
export const info = (tag: string, message: string, data?: unknown) => log('info', tag, message, data);
export const warn = (tag: string, message: string, data?: unknown) => log('warn', tag, message, data);
export const error = (tag: string, message: string, data?: unknown) => log('error', tag, message, data);

/** Force buffered lines to disk. Safe to call from AppState/background handlers. */
export function flushLogs(): Promise<void> {
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (buffer.length === 0) return writeChain;
  const lines = buffer;
  buffer = [];
  writeChain = writeChain.then(() => appendBatch(lines)).catch(() => {});
  return writeChain;
}

export async function getLogInfo(): Promise<LogInfo> {
  await initialize();
  if (!LOG_PATH) return { exists: false, path: '', sizeBytes: 0 };
  try {
    const info = await FileSystem.getInfoAsync(LOG_PATH);
    return {
      exists: info.exists,
      path: LOG_PATH,
      sizeBytes: info.exists ? (info.size ?? currentSize) : 0,
    };
  } catch {
    return { exists: false, path: LOG_PATH, sizeBytes: 0 };
  }
}

/** Only the newest lines are read, via the small mirror file. */
export async function readLogTail(maxChars: number = PREVIEW_CHARS): Promise<string> {
  await flushLogs();
  if (!TAIL_PATH) return '';
  try {
    const info = await FileSystem.getInfoAsync(TAIL_PATH);
    if (!info.exists) return '';
    const content = await FileSystem.readAsStringAsync(TAIL_PATH);
    return content.length > maxChars ? content.slice(-maxChars) : content;
  } catch {
    return '';
  }
}

export async function clearLogs(): Promise<void> {
  await flushLogs();
  buffer = [];
  initPromise = null;
  currentSize = 0;
  if (!LOG_DIR) return;
  await Promise.allSettled([
    FileSystem.deleteAsync(LOG_PATH, { idempotent: true }),
    FileSystem.deleteAsync(TAIL_PATH, { idempotent: true }),
  ]);
}

async function makeTempExportCopy(): Promise<string> {
  const cacheDir = FileSystem.cacheDirectory;
  if (!cacheDir) throw new Error('Cache directory is not available');
  await flushLogs();
  const folder = `${cacheDir}${TEMP_LOG_FOLDER}`;
  const dirInfo = await FileSystem.getInfoAsync(folder);
  if (!dirInfo.exists) await FileSystem.makeDirectoryAsync(folder, { intermediates: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${folder}oam-log-${stamp}.log`;
  await FileSystem.copyAsync({ from: LOG_PATH, to: dest });
  return dest;
}

export async function clearTempLogFiles(path?: string): Promise<void> {
  const cacheDir = FileSystem.cacheDirectory;
  if (!cacheDir) return;
  await FileSystem.deleteAsync(path ?? `${cacheDir}${TEMP_LOG_FOLDER}`, { idempotent: true });
}

/** Share the full log file through the native share sheet. */
export async function exportLogs(): Promise<LogExportStatus> {
  try {
    const available = await Sharing.isAvailableAsync();
    if (!available || !LOG_PATH) return 'unavailable';
    await flushLogs();
    const info = await getLogInfo();
    if (!info.exists) return 'unavailable';

    const uri = await makeTempExportCopy();
    const filename = uri.split('/').pop() ?? LOG_FILE_NAME;
    try {
      await Sharing.shareAsync(uri, {
        mimeType: 'text/plain',
        dialogTitle: filename,
        UTI: 'public.plain-text',
      });
      return 'saved';
    } catch {
      return 'cancelled';
    } finally {
      // Android may read the file after the share sheet closes.
      if (typeof setTimeout === 'function') {
        setTimeout(() => { void clearTempLogFiles(uri); }, ANDROID_TEMP_LOG_TTL_MS);
      } else {
        await clearTempLogFiles(uri);
      }
    }
  } catch {
    return 'unavailable';
  }
}

function stringifyConsoleArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  if (arg == null) return String(arg);
  if (typeof arg === 'object') {
    try {
      return JSON.stringify(arg);
    } catch {
      return '[Object]';
    }
  }
  return String(arg);
}

/**
 * Mirror console output into the log file. Installed once at app startup so
 * third-party/library warnings can be analysed together with upload stages.
 */
export function installConsoleCapture(): () => void {
  if (consoleRestore) return consoleRestore;

  const originals = {
    debug: console.debug.bind(console),
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };

  const capture = (level: LogLevel, original: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      original(...args);
      try {
        log(level, 'console', args.map(stringifyConsoleArg).join(' '));
      } catch {
        // Never let logging interfere with console output.
      }
    };

  console.debug = capture('debug', originals.debug);
  console.log = capture('info', originals.log);
  console.info = capture('info', originals.info);
  console.warn = capture('warn', originals.warn);
  console.error = capture('error', originals.error);

  consoleRestore = () => {
    console.debug = originals.debug;
    console.log = originals.log;
    console.info = originals.info;
    console.warn = originals.warn;
    console.error = originals.error;
    consoleRestore = null;
  };
  return consoleRestore;
}

void initialize();
