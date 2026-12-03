import * as ArweaveUtils from 'arweave/web/lib/utils';
import { validatePath } from 'arweave/web/lib/merkle';
import { markArweaveGatewayOk, orderedArweaveGateways } from '../gateway';
import type { PreparedUpload, UploadTransaction } from './transaction';
import {
  elapsedMs,
  errorDetails,
  logUpload,
  logUploadError,
  logUploadWarn,
} from './uploadLogger';

/**
 * Chunked, resumable upload of an already signed transaction.
 *
 * arweave-js posts every chunk in one long call and cannot be aborted, so a
 * slow or dropped connection restarts the whole file on the next gateway. Here
 * each chunk is its own bounded request, and the caller persists `chunkIndex`,
 * so a retry — in the same session or after a restart — only sends the chunks
 * the gateway has not accepted yet.
 */

export const UPLOAD_CHUNK_TIMEOUT_MS = 60_000;
export const UPLOAD_TX_TIMEOUT_MS = 60_000;

/** Files at or below one chunk are posted whole in the transaction body. */
const MAX_CHUNKS_IN_BODY = 1;

/** Gateway replies that can never succeed on retry (mirrors arweave-js). */
const FATAL_UPLOAD_ERRORS = [
  'invalid_json',
  'chunk_too_big',
  'data_path_too_big',
  'offset_too_big',
  'data_size_too_big',
  'chunk_proof_ratio_not_attractive',
  'invalid_proof',
];

export class FatalUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UPLOAD_FATAL';
  }
}

export function isFatalUploadError(error: unknown): error is FatalUploadError {
  return error instanceof Error && error.name === 'UPLOAD_FATAL';
}

/** Progress that must be written back to persistent storage after each chunk. */
export type UploadResumeState = {
  /** The transaction (metadata) was accepted by a gateway. */
  txPosted: boolean;
  /** Number of chunks already accepted. */
  chunkIndex: number;
};

export type UploadProgress = UploadResumeState & { totalChunks: number };

export type ResumableUploadOptions = {
  gateway: string;
  state?: UploadResumeState;
  sessionId?: string;
  signal?: AbortSignal;
  chunkTimeoutMs?: number;
  txTimeoutMs?: number;
  onProgress?: (progress: UploadProgress) => void | Promise<void>;
};

export type UploadWithRetryOptions = Omit<ResumableUploadOptions, 'gateway'> & {
  preferredGateway?: string;
  gateways?: string[];
  /** Waits between attempts. Length + 1 = total attempts. */
  retryDelaysMs?: number[];
};

export const UPLOAD_RETRY_DELAYS_MS = [2_000, 5_000, 12_000];

function abortError(): Error {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort);
  });
}

type PostResult = { status: number; body: string };

/** A single bounded POST that honours both the timeout and an external abort. */
async function postJson(
  url: string,
  body: unknown,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<PostResult> {
  if (signal?.aborted) throw abortError();

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/plain, */*',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    return { status: response.status, body: text };
  } catch (error) {
    if (signal?.aborted) throw abortError();
    if (timedOut) throw new Error(`Request timed out after ${timeoutMs}ms`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function isAcceptedResponse(status: number, body: string): boolean {
  if (status >= 200 && status < 300) return true;
  // Re-posting a signed tx or an already stored chunk is idempotent; some
  // gateways answer with 400/409 instead of 2xx.
  if (status === 400 || status === 409) {
    return /already|duplicate|exists|known/i.test(body);
  }
  return false;
}

function isFatalResponse(body: string): boolean {
  return FATAL_UPLOAD_ERRORS.some((name) => body.includes(name));
}

async function ensureChunks(transaction: UploadTransaction, data: Uint8Array): Promise<void> {
  if (transaction.chunks) return;
  if (!transaction.prepareChunks) {
    throw new FatalUploadError('Transaction chunks are not prepared');
  }
  await transaction.prepareChunks(data);
}

/** Number of 256 KiB merkle chunks a prepared upload will send. */
export async function countPreparedUploadChunks(prepared: PreparedUpload): Promise<number> {
  await ensureChunks(prepared.transaction, prepared.data);
  return prepared.transaction.chunks?.chunks.length ?? 0;
}

function buildTransactionBody(
  transaction: UploadTransaction,
  data: Uint8Array,
  includeData: boolean,
): Record<string, unknown> {
  if (!transaction.toJSON) {
    throw new FatalUploadError('Transaction cannot be serialized');
  }
  // Zero the data for the serialization call: toJSON() would otherwise
  // base64url the whole file only for the body to discard it.
  const originalData = transaction.data;
  let body: Record<string, unknown>;
  try {
    transaction.data = new Uint8Array(0);
    body = transaction.toJSON();
  } finally {
    transaction.data = originalData;
  }
  // The signed transaction object may still carry the full data; the body only
  // includes it for single-chunk uploads.
  body.data = includeData ? ArweaveUtils.bufferTob64Url(data) : '';
  return body;
}

async function readChunk(
  transaction: UploadTransaction,
  index: number,
  data: Uint8Array,
): Promise<Record<string, string>> {
  if (!transaction.getChunk || !transaction.chunks) {
    throw new FatalUploadError('Transaction chunks are not prepared');
  }
  const chunk = transaction.getChunk(index, data);
  const root = transaction.chunks.data_root;
  if (root) {
    const valid = await validatePath(
      root,
      parseInt(chunk.offset, 10),
      0,
      parseInt(chunk.data_size, 10),
      ArweaveUtils.b64UrlToBuffer(chunk.data_path),
    );
    if (!valid) {
      throw new FatalUploadError(`Unable to validate chunk ${index}`);
    }
  }
  return chunk;
}

function uploadFailure(stage: 'transaction' | 'chunk', index: number, response: PostResult): Error {
  const detail = `status ${response.status}${response.body ? `: ${response.body.slice(0, 200)}` : ''}`;
  const message = stage === 'transaction'
    ? `Unable to upload transaction: ${detail}`
    : `Unable to upload chunk ${index}: ${detail}`;
  return isFatalResponse(response.body) ? new FatalUploadError(message) : new Error(message);
}

/**
 * Posts the signed transaction (if needed) and continues chunk uploads from
 * `state.chunkIndex`. Returns the state to persist; safe to call again with it.
 */
export async function uploadPreparedTransactionResumable(
  prepared: PreparedUpload,
  options: ResumableUploadOptions,
): Promise<{ gateway: string; state: UploadResumeState; totalChunks: number }> {
  const session = options.sessionId ?? prepared.id;
  const started = Date.now();
  const transaction = prepared.transaction;

  await ensureChunks(transaction, prepared.data);
  const totalChunks = transaction.chunks ? transaction.chunks.chunks.length : 0;
  const state: UploadResumeState = {
    txPosted: options.state?.txPosted ?? false,
    chunkIndex: Math.min(options.state?.chunkIndex ?? 0, totalChunks),
  };

  logUpload(session, 'resumable upload started', {
    gateway: options.gateway,
    txId: prepared.id,
    dataSize: prepared.dataSize,
    totalChunks,
    txPosted: state.txPosted,
    startChunkIndex: state.chunkIndex,
  });

  try {
    if (!state.txPosted) {
      // A file that fits in one chunk is posted together with the transaction.
      const includeData = totalChunks <= MAX_CHUNKS_IN_BODY;
      const body = buildTransactionBody(transaction, prepared.data, includeData);
      const response = await postJson(
        `${options.gateway}tx`,
        body,
        options.txTimeoutMs ?? UPLOAD_TX_TIMEOUT_MS,
        options.signal,
      );
      if (!isAcceptedResponse(response.status, response.body)) {
        throw uploadFailure('transaction', 0, response);
      }
      state.txPosted = true;
      if (includeData) state.chunkIndex = totalChunks;
      await options.onProgress?.({ ...state, totalChunks });
      logUpload(session, 'transaction posted', {
        gateway: options.gateway,
        txId: prepared.id,
        status: response.status,
        includeData,
        elapsedMs: elapsedMs(started),
      });
    }

    for (let index = state.chunkIndex; index < totalChunks; index++) {
      const chunk = await readChunk(transaction, index, prepared.data);
      const response = await postJson(
        `${options.gateway}chunk`,
        chunk,
        options.chunkTimeoutMs ?? UPLOAD_CHUNK_TIMEOUT_MS,
        options.signal,
      );
      if (!isAcceptedResponse(response.status, response.body)) {
        throw uploadFailure('chunk', index, response);
      }
      state.chunkIndex = index + 1;
      await options.onProgress?.({ ...state, totalChunks });
    }
  } catch (error) {
    logUploadError(session, 'resumable upload attempt failed', {
      gateway: options.gateway,
      txId: prepared.id,
      txPosted: state.txPosted,
      chunkIndex: state.chunkIndex,
      totalChunks,
      ...errorDetails(error),
      elapsedMs: elapsedMs(started),
    });
    throw error;
  }

  markArweaveGatewayOk(options.gateway);
  logUpload(session, 'resumable upload completed', {
    gateway: options.gateway,
    txId: prepared.id,
    totalChunks,
    elapsedMs: elapsedMs(started),
  });
  return { gateway: options.gateway, state, totalChunks };
}

/**
 * Runs the resumable upload with failover and backoff. Every attempt starts at
 * the last persisted chunk, so a retry after a dropped connection sends only
 * the remaining chunks. Fatal gateway errors and aborts stop immediately.
 */
export async function uploadPreparedWithRetry(
  prepared: PreparedUpload,
  options: UploadWithRetryOptions,
): Promise<{ gateway: string; state: UploadResumeState; totalChunks: number; attempts: number }> {
  const session = options.sessionId ?? prepared.id;
  const configured = options.gateways ?? orderedArweaveGateways();
  const gateways = options.preferredGateway
    ? [options.preferredGateway, ...configured.filter((gateway) => gateway !== options.preferredGateway)]
    : configured;
  if (gateways.length === 0) {
    throw new Error('No Arweave gateway available');
  }

  const delays = options.retryDelaysMs ?? UPLOAD_RETRY_DELAYS_MS;
  const maxAttempts = delays.length + 1;
  const state: UploadResumeState = {
    txPosted: options.state?.txPosted ?? false,
    chunkIndex: options.state?.chunkIndex ?? 0,
  };
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) throw abortError();
    const gateway = gateways[attempt % gateways.length];
    const attemptStarted = Date.now();
    try {
      const result = await uploadPreparedTransactionResumable(prepared, {
        ...options,
        gateway,
        state,
        onProgress: async (progress) => {
          state.txPosted = progress.txPosted;
          state.chunkIndex = progress.chunkIndex;
          await options.onProgress?.(progress);
        },
      });
      return { ...result, attempts: attempt + 1 };
    } catch (error) {
      lastError = error;
      const aborted = options.signal?.aborted
        || (error instanceof Error && error.name === 'AbortError');
      if (aborted || isFatalUploadError(error)) throw error;
      logUploadWarn(session, 'upload attempt failed; retrying from the last chunk', {
        attempt: attempt + 1,
        maxAttempts,
        gateway,
        txPosted: state.txPosted,
        chunkIndex: state.chunkIndex,
        ...errorDetails(error),
        elapsedMs: elapsedMs(attemptStarted),
      });
      if (attempt < maxAttempts - 1) {
        const waitMs = delays[Math.min(attempt, delays.length - 1)];
        await delay(waitMs, options.signal);
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Upload failed'));
}
