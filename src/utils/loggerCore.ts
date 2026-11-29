/**
 * Platform-independent helpers for the app log.
 *
 * These stay free of expo/react-native imports so they can be unit-tested in
 * Node and reused by the native and web loggers alike.
 */

/** The main log file grows up to this size, then its oldest entries are dropped. */
export const MAX_LOG_BYTES = 50 * 1024 * 1024;

/** Trim to this lower watermark so a full file is not re-trimmed on every flush. */
export const LOG_TRIM_TARGET_BYTES = Math.floor(MAX_LOG_BYTES * 0.6);

/** A small mirror of the newest lines, used by the on-device preview screen. */
export const LOG_TAIL_BYTES = 256 * 1024;

export const LOG_FILE_NAME = 'oam-app.log';
export const LOG_TAIL_FILE_NAME = 'oam-app.tail.log';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export const LOG_LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const MAX_STRING_CHARS = 512;
const MAX_ARRAY_ITEMS = 20;
const MAX_OBJECT_KEYS = 30;
const MAX_LINE_CHARS = 4000;

/** Keys whose values must never reach a shareable log file. */
const SENSITIVE_KEY = /pass(word|phrase)?|passwd|jwk|private|secret|token|authorization|credential|mnemonic|api[_-]?key|seed|signature/i;

export function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value).byteLength;
  }
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/** UTF-8 bytes for the file-handle based append used by the native logger. */
export function utf8Bytes(value: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value);
  const bytes: number[] = [];
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes.push(code);
    else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/** Recursively redact secrets, cap collection sizes and shorten long strings. */
export function sanitizeLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value == null) return value;
  if (typeof value === 'string') {
    if (value.length <= MAX_STRING_CHARS) return value;
    return `${value.slice(0, MAX_STRING_CHARS)}… [${value.length} chars]`;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (typeof value === 'symbol') return value.toString();

  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeLogValue(value.message, seen),
      stack: sanitizeLogValue(value.stack ?? '', seen),
    };
  }

  const object = value as object;
  if (seen.has(object)) return '[Circular]';
  seen.add(object);

  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeLogValue(item, seen));
    if (value.length > MAX_ARRAY_ITEMS) items.push(`… [${value.length - MAX_ARRAY_ITEMS} more]`);
    return items;
  }

  const result: Record<string, unknown> = {};
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) {
      result[key] = '[REDACTED]';
    } else if (count < MAX_OBJECT_KEYS) {
      result[key] = sanitizeLogValue(item, seen);
      count += 1;
    }
  }
  if (count >= MAX_OBJECT_KEYS) result.__truncated__ = true;
  return result;
}

function stringifySafe(value: unknown): string {
  try {
    const json = JSON.stringify(sanitizeLogValue(value));
    return json ?? '';
  } catch {
    return '"[Unserializable]"';
  }
}

/**
 * One log entry is always one physical line, so a truncated/corrupted tail
 * can never swallow other entries when the file is parsed or shared.
 */
export function formatLogLine(
  level: LogLevel,
  tag: string,
  message: string,
  data?: unknown,
  now: Date = new Date(),
): string {
  const cleanMessage = String(message).replace(/[\r\n]+/g, ' ⏎ ');
  const parts = [
    now.toISOString(),
    level.toUpperCase().padEnd(5, ' '),
    `[${String(tag).replace(/[[\]\r\n]/g, '_')}]`,
    cleanMessage,
  ];
  if (data !== undefined) {
    const json = stringifySafe(data);
    if (json) parts.push(json);
  }
  const line = parts.join(' ');
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [truncated]` : line;
}

/** Keep the newest lines that fit in `maxBytes`, dropping the oldest ones. */
export function trimLogContent(content: string, maxBytes: number = MAX_LOG_BYTES): string {
  if (utf8ByteLength(content) <= maxBytes) return content;
  const lines = content.split('\n');
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const lineBytes = utf8ByteLength(lines[i]) + 1;
    if (size + lineBytes > maxBytes) break;
    kept.unshift(lines[i]);
    size += lineBytes;
  }
  if (kept.length === 0 && lines.length > 0) {
    const last = lines[lines.length - 1];
    return last.slice(-Math.max(0, Math.floor(maxBytes / 4)));
  }
  return kept.join('\n');
}

/** Short local session id used to correlate the stages of one upload. */
export function newLogSessionId(prefix = 's'): string {
  const time = Date.now().toString(36);
  const random = Math.floor(Math.random() * 0xffffff).toString(36).padStart(5, '0');
  return `${prefix}-${time}-${random}`;
}
