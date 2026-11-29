/**
 * Structured logging for the Arweave upload pipeline.
 *
 * Every stage of one upload shares a session id, so a slow or partial upload
 * can be reconstructed end-to-end from the exported log file. Values are kept
 * diagnostic-only: passwords, JWKs and note text are never passed here.
 */
import * as appLog from '../../utils/logger';
import { newLogSessionId } from '../../utils/loggerCore';

export const UPLOAD_LOG_TAG = 'arweave-upload';

export function newUploadSessionId(prefix = 'up'): string {
  return newLogSessionId(prefix);
}

export function elapsedMs(startedAt: number): number {
  return Date.now() - startedAt;
}

export function logUpload(sessionId: string, message: string, data?: Record<string, unknown>): void {
  appLog.info(UPLOAD_LOG_TAG, `[${sessionId}] ${message}`, data);
}

export function logUploadWarn(sessionId: string, message: string, data?: Record<string, unknown>): void {
  appLog.warn(UPLOAD_LOG_TAG, `[${sessionId}] ${message}`, data);
}

export function logUploadError(sessionId: string, message: string, data?: Record<string, unknown>): void {
  appLog.error(UPLOAD_LOG_TAG, `[${sessionId}] ${message}`, data);
}

export function errorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack };
  }
  return { error: String(error) };
}
