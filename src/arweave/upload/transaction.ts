import {
  ARWEAVE_POST_TIMEOUT_MS,
  ARWEAVE_READ_TIMEOUT_MS,
  PRIMARY_ARWEAVE_GATEWAY,
} from '../../config/arweaveGatewayConfig';
import {
  getArweaveClient,
  markArweaveGatewayOk,
  orderedArweaveGateways,
  withArweaveGateways,
} from '../gateway';
import type { ArweaveJwk } from '../wallet/jwk';
import {
  elapsedMs,
  errorDetails,
  logUpload,
  logUploadError,
  logUploadWarn,
  newUploadSessionId,
} from './uploadLogger';

/** Offline helpers only (winston ↔ AR); network calls go through withArweaveGateways. */
const arweaveUnits = getArweaveClient(PRIMARY_ARWEAVE_GATEWAY);

const readOptions = { timeoutMs: ARWEAVE_READ_TIMEOUT_MS };

export type UploadTag = { name: string; value: string };

/** Derive every confirmation value from the same fee and balance responses. */
export async function getUploadQuote(address: string, dataSize: number) {
  const started = Date.now();
  logUpload('quote', 'fetching upload quote', { address, dataSize });
  try {
    const [balanceWinston, feeWinston] = await Promise.all([
      getUploadWalletBalanceWinston(address),
      estimateUploadFeeWinston(dataSize),
    ]);
    const insufficientBalance = isUploadBalanceInsufficient(balanceWinston, feeWinston);
    logUpload('quote', 'upload quote ready', {
      feeWinston,
      balanceWinston,
      insufficientBalance,
      elapsedMs: elapsedMs(started),
    });
    return {
      balanceAr: arweaveUnits.ar.winstonToAr(balanceWinston),
      feeAr: arweaveUnits.ar.winstonToAr(feeWinston),
      feeWinston,
      insufficientBalance,
    };
  } catch (error) {
    logUploadError('quote', 'upload quote failed', {
      ...errorDetails(error),
      elapsedMs: elapsedMs(started),
    });
    throw error;
  }
}

export async function estimateUploadFeeAr(dataSize: number): Promise<string> {
  return arweaveUnits.ar.winstonToAr(await estimateUploadFeeWinston(dataSize));
}

export async function estimateUploadFeeWinston(dataSize: number): Promise<string> {
  return withArweaveGateways(
    (gateway) => getArweaveClient(gateway).transactions.getPrice(dataSize),
    readOptions,
  );
}

export async function getUploadWalletBalanceAr(address: string): Promise<string> {
  return arweaveUnits.ar.winstonToAr(await getUploadWalletBalanceWinston(address));
}

export async function getUploadWalletBalanceWinston(address: string): Promise<string> {
  return withArweaveGateways(
    (gateway) => getArweaveClient(gateway).wallets.getBalance(address),
    readOptions,
  );
}

export function uploadBase64ToUint8Array(base64: string, sessionId?: string): Uint8Array {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    if (sessionId) {
      logUpload(sessionId, 'file decoded from base64', {
        base64Chars: base64.length,
        byteLength: bytes.byteLength,
      });
    }
    return bytes;
  } catch (error) {
    if (sessionId) {
      logUploadError(sessionId, 'base64 decode failed', {
        ...errorDetails(error),
        base64Chars: base64.length,
      });
    }
    throw error;
  }
}

export function isUploadBalanceInsufficient(balanceWinston: string, feeWinston: string): boolean {
  return BigInt(balanceWinston) < BigInt(feeWinston);
}

export const UPLOAD_FEE_TOO_HIGH_ERROR = 'UPLOAD_FEE_TOO_HIGH';

/**
 * The reward is baked into the signed transaction and comes from whichever gateway
 * answers first, a different request than the quote the user was shown. A gateway
 * could inflate it up to the wallet balance, so signing is refused above this bound:
 * the quote plus 50% (price drifts a little between the two requests).
 */
export function maxAcceptableUploadReward(quotedFeeWinston: string): string {
  return ((BigInt(quotedFeeWinston) * 3n) / 2n).toString();
}

export function isUploadFeeTooHighError(error: unknown): boolean {
  return error instanceof Error && error.name === UPLOAD_FEE_TOO_HIGH_ERROR;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

function isChunkEndpoint(endpoint: string): boolean {
  return endpoint.replace(/^\//, '').split('?')[0] === 'chunk';
}

type ChunkAwareApi = {
  post: (endpoint: string, body?: unknown, config?: unknown) => Promise<{ status: number; statusText?: string; data?: unknown }>;
};

const patchedChunkApis = new WeakSet<object>();

/**
 * arweave-js advances a chunk only on HTTP 200. A gateway that already stored it
 * often answers 202 or 208, and the uploader then retries that same chunk for
 * 40s at a time. The node has the data, but `transactions.post` never resolves,
 * so the success dialog never opens. POST /tx already treats any 2xx as accepted.
 *
 * 202 means "accepted, not yet processed", so a completed uploader is still only
 * provisional: `verifyPreparedUpload` must confirm the bytes before success.
 */
export function treatAcceptedChunksAsUploaded(
  client: { api: { post: Function } },
  onChunkStatus?: (status: number, coerced: boolean) => void,
): void {
  const api = client.api as ChunkAwareApi;
  if (patchedChunkApis.has(api)) return;
  const original = api.post.bind(api);
  api.post = async (endpoint, body, config) => {
    const response = await original(endpoint, body, config);
    if (isChunkEndpoint(endpoint) && isSuccessStatus(response.status)) {
      const coerced = response.status !== 200;
      onChunkStatus?.(response.status, coerced);
      if (coerced) {
        return { status: 200, statusText: response.statusText, data: response.data };
      }
    }
    return response;
  };
  patchedChunkApis.add(api);
}

/** One attempt stays bounded; arweave-js has no abort, so a timed-out post keeps running. */
function boundAttempt<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Re-posting a signed tx is idempotent; some gateways say so with 400/409 instead of 2xx. */
function isDuplicateTransactionResponse(status: number, data: unknown): boolean {
  if (status !== 400 && status !== 409) return false;
  let text: string;
  try {
    text = typeof data === 'string' ? data : JSON.stringify(data ?? '');
  } catch {
    return false;
  }
  return /already|duplicate|exists|known/i.test(text);
}

async function postToGateway(gateway: string, transaction: object, sessionId?: string): Promise<void> {
  const started = Date.now();
  const txId = (transaction as { id?: string }).id;
  const dataSize = (transaction as { data_size?: string }).data_size;
  logUpload(sessionId ?? 'submit', 'gateway POST started', {
    gateway,
    txId,
    dataSize,
    timeoutMs: ARWEAVE_POST_TIMEOUT_MS,
  });

  const client = getArweaveClient(gateway);
  let chunkCount = 0;
  let acceptedChunks = 0;
  treatAcceptedChunksAsUploaded(client, (status, coerced) => {
    chunkCount += 1;
    if (coerced) acceptedChunks += 1;
    logUpload(sessionId ?? 'submit', 'chunk response', {
      gateway,
      chunkCount,
      status,
      coercedTo200: coerced,
    });
  });

  const response = await client.transactions.post(transaction);
  const duplicate = isDuplicateTransactionResponse(response.status, response.data);
  const details = {
    gateway,
    txId,
    status: response.status,
    statusText: response.statusText,
    duplicate,
    chunkCount,
    acceptedChunks,
    elapsedMs: elapsedMs(started),
  };
  if (response.status === 202) {
    logUploadWarn(sessionId ?? 'submit', 'gateway accepted but has not processed the transaction', details);
  } else {
    logUpload(sessionId ?? 'submit', 'gateway POST completed', details);
  }
  if (!isSuccessStatus(response.status) && !duplicate) {
    throw new Error(`Upload failed with status ${response.status}`);
  }
}

/**
 * Fail over when a gateway errors or goes quiet, same as the other Arweave calls.
 * A quiet attempt is not cancelled. If it later comes back accepted, that still
 * counts: the dialog follows the node, and the timeout still switches gateways.
 * Returns the gateway that accepted the transaction so verification can try it first.
 */
async function postSignedUpload(
  transaction: object,
  sessionId?: string,
  preferredGateway?: string,
): Promise<string> {
  const session = sessionId ?? 'submit';
  const started = Date.now();
  const configured = orderedArweaveGateways();
  // The latency probe measures the gateways we actually post to. Try its winner
  // first instead of whichever gateway happened to succeed in an earlier run.
  const gateways = preferredGateway
    ? [preferredGateway, ...configured.filter((gateway) => gateway !== preferredGateway)]
    : configured;
  logUpload(session, 'submit started', {
    txId: (transaction as { id?: string }).id,
    gateways,
    gatewayCount: gateways.length,
    preferredGateway: preferredGateway ?? null,
    attemptTimeoutMs: ARWEAVE_POST_TIMEOUT_MS,
  });

  let successGateway: string | null = null;
  let resolveSuccess: (gateway: string) => void = () => {};
  const success = new Promise<string>((resolve) => {
    resolveSuccess = resolve;
  });
  let lastError: unknown;

  for (const gateway of gateways) {
    if (successGateway) break;
    const attemptStarted = Date.now();
    let timedOut = false;
    const attempt = postToGateway(gateway, transaction, session).then(() => {
      if (!successGateway) {
        successGateway = gateway;
        resolveSuccess(gateway);
      }
    });
    void attempt.catch((error: unknown) => {
      lastError = error;
      logUploadError(session, 'gateway attempt failed', {
        gateway,
        ...errorDetails(error),
        elapsedMs: elapsedMs(attemptStarted),
      });
    });
    // arweave-js cannot abort an in-flight POST. Record what happened to a
    // timed-out attempt so a late partial upload is visible in the log.
    void attempt.then(() => {
      if (timedOut) {
        logUploadWarn(session, 'timed-out attempt later completed in the background', {
          gateway,
          elapsedMs: elapsedMs(attemptStarted),
        });
      }
    }, () => {});
    try {
      await boundAttempt(Promise.race([attempt, success]), ARWEAVE_POST_TIMEOUT_MS);
    } catch (error) {
      timedOut = true;
      lastError = error;
      logUploadWarn(session, 'gateway attempt timed out; switched gateway without cancelling it', {
        gateway,
        ...errorDetails(error),
        elapsedMs: elapsedMs(attemptStarted),
      });
    }
    if (successGateway) break;
  }

  await Promise.resolve();
  if (successGateway) {
    markArweaveGatewayOk(successGateway);
    logUpload(session, 'submit accepted', {
      gateway: successGateway,
      elapsedMs: elapsedMs(started),
    });
    return successGateway;
  }
  logUploadError(session, 'submit failed on all gateways', {
    ...errorDetails(lastError),
    elapsedMs: elapsedMs(started),
  });
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Upload failed'));
}

/** Minimal shape needed to re-post and verify a signed Arweave transaction. */
export type UploadTransaction = {
  id: string;
  data: Uint8Array;
  data_size: string;
  data_root: string;
  reward: string;
  addTag(name: string, value: string): void;
  /**
   * The signed transaction keeps its merkle chunks in memory; the resumable
   * uploader posts them one by one and needs them after a restart, when the
   * transaction is reconstructed from its JSON.
   */
  chunks?: { data_root?: Uint8Array; chunks: unknown[] };
  toJSON?: () => Record<string, unknown>;
  prepareChunks?: (data: Uint8Array) => Promise<void>;
  getChunk?: (index: number, data: Uint8Array) => Record<string, string>;
};

/** Everything needed to re-post the exact same signed transaction during repair. */
export type PreparedUpload = {
  transaction: UploadTransaction;
  id: string;
  data: Uint8Array;
  dataSize: number;
  dataRoot: string;
};

/**
 * Creates, tags and signs the transaction, but does not send it. Split out so a
 * failed upload can be retried without signing again or paying a second fee.
 */
export async function prepareUploadTransaction(
  jwk: ArweaveJwk,
  data: Uint8Array,
  tags: UploadTag[],
  maxRewardWinston: string,
  sessionId?: string,
): Promise<PreparedUpload> {
  const session = sessionId ?? 'prepare';
  const started = Date.now();
  logUpload(session, 'preparing transaction', {
    dataSize: data.byteLength,
    tagNames: tags.map((tag) => tag.name),
    maxRewardWinston,
  });

  try {
    // Anchor + price come from whichever gateway answers first; the signed tx is valid on any of them.
    const transaction = await withArweaveGateways(async (gateway) => {
      logUpload(session, 'creating transaction via gateway', { gateway });
      const tx = await getArweaveClient(gateway).createTransaction({ data }, jwk);
      for (const tag of tags) {
        tx.addTag(tag.name, tag.value);
      }
      return tx;
    }, readOptions);
    logUpload(session, 'transaction created', {
      reward: transaction.reward,
      dataRoot: transaction.data_root,
      elapsedMs: elapsedMs(started),
    });
    if (BigInt(transaction.reward) > BigInt(maxRewardWinston)) {
      const err = new Error(`Gateway reward ${transaction.reward} exceeds the quoted fee bound ${maxRewardWinston}`);
      err.name = UPLOAD_FEE_TOO_HIGH_ERROR;
      logUploadWarn(session, 'gateway reward exceeds the quoted fee bound', {
        reward: transaction.reward,
        maxRewardWinston,
      });
      throw err;
    }
    const signStarted = Date.now();
    await arweaveUnits.transactions.sign(transaction, jwk);
    logUpload(session, 'transaction signed', {
      txId: transaction.id,
      dataSize: data.byteLength,
      dataRoot: transaction.data_root,
      signElapsedMs: elapsedMs(signStarted),
      elapsedMs: elapsedMs(started),
    });

    return {
      transaction,
      id: transaction.id,
      data,
      dataSize: data.byteLength,
      dataRoot: transaction.data_root,
    };
  } catch (error) {
    logUploadError(session, 'transaction preparation failed', {
      ...errorDetails(error),
      elapsedMs: elapsedMs(started),
    });
    throw error;
  }
}

export const UPLOAD_SUBMIT_FAILED_ERROR = 'UPLOAD_SUBMIT_FAILED';

/** A signed transaction exists but was not accepted; it can still be re-posted. */
export class UploadSubmitError extends Error {
  readonly txId: string;
  readonly prepared: PreparedUpload;
  readonly originalError: unknown;

  constructor(prepared: PreparedUpload, originalError: unknown) {
    super(originalError instanceof Error ? originalError.message : String(originalError));
    this.name = UPLOAD_SUBMIT_FAILED_ERROR;
    this.txId = prepared.id;
    this.prepared = prepared;
    this.originalError = originalError;
  }
}

export function isUploadSubmitError(error: unknown): error is UploadSubmitError {
  return error instanceof Error && error.name === UPLOAD_SUBMIT_FAILED_ERROR;
}

/** Posts a prepared (already signed) transaction; safe to call again for repair. */
export async function submitPreparedUpload(
  prepared: PreparedUpload,
  sessionId?: string,
  preferredGateway?: string,
): Promise<{ gateway: string }> {
  const session = sessionId ?? prepared.id;
  logUpload(session, 'submitting prepared transaction', {
    txId: prepared.id,
    dataSize: prepared.dataSize,
    dataRoot: prepared.dataRoot,
    preferredGateway: preferredGateway ?? null,
  });
  try {
    const gateway = await postSignedUpload(prepared.transaction, session, preferredGateway);
    return { gateway };
  } catch (error) {
    throw new UploadSubmitError(prepared, error);
  }
}

/**
 * Convenience wrapper kept for callers that only need to post. The upload screen
 * uses prepare/submit/verify separately so it can require verification before success.
 */
export async function postUploadTransaction(
  jwk: ArweaveJwk,
  data: Uint8Array,
  tags: UploadTag[],
  maxRewardWinston: string,
): Promise<string> {
  const sessionId = newUploadSessionId();
  const prepared = await prepareUploadTransaction(jwk, data, tags, maxRewardWinston, sessionId);
  await submitPreparedUpload(prepared, sessionId);
  return prepared.id;
}

// ── Post-upload integrity verification ──────────────────────────────────────
// A 2xx response (including 202) only proves that a gateway accepted bytes.
// An interrupted multi-chunk upload can leave a transaction record with
// missing/short data. Success is reported only after the full bytes come back
// and match the signed data_root/data_size plus a SHA-256 comparison.

const VERIFY_METADATA_TIMEOUT_MS = 10_000;
const VERIFY_DATA_TIMEOUT_MS = 45_000;
const VERIFY_GATEWAY_COUNT = 2;
const VERIFY_RETRY_DELAY_MS = 2_500;
const VERIFY_RETRY_DELAY_MAX_MS = 10_000;
/**
 * A fresh Arweave tx commonly answers 202 ("accepted, not yet processed") for a
 * while. Keep polling instead of declaring failure after a couple of seconds.
 */
const VERIFY_POLL_TIMEOUT_MS = 120_000;

export type UploadVerificationFailureReason =
  | 'pending'
  | 'not_found'
  | 'failed'
  | 'metadata_mismatch'
  | 'metadata_unavailable'
  | 'data_unavailable'
  | 'size_mismatch'
  | 'hash_mismatch';

export type UploadVerificationResult =
  | { verified: true; gateway: string; dataSize: number }
  | { verified: false; reason: UploadVerificationFailureReason; gateway?: string };

export type VerifyUploadOptions = {
  preferredGateway?: string;
  gateways?: string[];
  /** Max rounds; defaults to unlimited within `timeoutMs`. Tests can bound it. */
  rounds?: number;
  retryDelayMs?: number;
  /** Overall deadline for a freshly submitted tx to become readable. */
  timeoutMs?: number;
  metadataTimeoutMs?: number;
  dataTimeoutMs?: number;
  signal?: AbortSignal;
  /** Correlates verification with the submit stages in the exported log. */
  sessionId?: string;
  /** Current retry round, set internally by `verifyPreparedUpload`. */
  round?: number;
};

class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = 'RequestTimeoutError';
  }
}

class GatewayHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

function abortError(): Error {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

/** Bounds the whole request, including body reads, and honours an external abort. */
function runWithTimeout<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError());

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort);

  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RequestTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  const request = run(controller.signal);
  request.catch(() => {});

  return Promise.race([request, timeout]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  });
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

export async function sha256Hex(data: Uint8Array): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto is required to verify uploads');
  }
  const digest = await crypto.subtle.digest('SHA-256', data as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type JsonRecord = Record<string, unknown>;

async function readGatewayMetadata(
  gateway: string,
  id: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ status: number; data: JsonRecord | null }> {
  return runWithTimeout(timeoutMs, signal, async (requestSignal) => {
    const response = await fetch(`${gateway}tx/${id}`, { signal: requestSignal });
    if (response.status !== 200) {
      return { status: response.status, data: null };
    }
    const json: unknown = await response.json();
    return {
      status: 200,
      data: json && typeof json === 'object' ? json as JsonRecord : null,
    };
  });
}

async function readGatewayData(
  gateway: string,
  id: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ bytes: Uint8Array; status: number; contentLength: string | null }> {
  return runWithTimeout(timeoutMs, signal, async (requestSignal) => {
    const response = await fetch(`${gateway}${id}`, { signal: requestSignal });
    if (!response.ok) {
      throw new GatewayHttpError(response.status);
    }
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      status: response.status,
      contentLength: response.headers?.get?.('content-length') ?? null,
    };
  });
}

function failure(
  reason: UploadVerificationFailureReason,
  gateway: string,
): UploadVerificationResult {
  return { verified: false, reason, gateway };
}

export function isDefinitiveVerificationFailure(
  reason: UploadVerificationFailureReason,
): boolean {
  return reason === 'failed'
    || reason === 'metadata_mismatch'
    || reason === 'size_mismatch'
    || reason === 'hash_mismatch';
}

async function verifyOnGateway(
  prepared: PreparedUpload,
  gateway: string,
  expectedHash: string,
  options: VerifyUploadOptions,
): Promise<UploadVerificationResult> {
  const metadataTimeout = options.metadataTimeoutMs ?? VERIFY_METADATA_TIMEOUT_MS;
  const dataTimeout = options.dataTimeoutMs ?? VERIFY_DATA_TIMEOUT_MS;
  const session = options.sessionId ?? 'verify';
  const started = Date.now();
  const report = (
    reason: UploadVerificationFailureReason,
    extra: Record<string, unknown> = {},
  ): UploadVerificationResult => {
    logUpload(session, `gateway verification ${reason}`, {
      gateway,
      txId: prepared.id,
      round: options.round,
      ...extra,
      elapsedMs: elapsedMs(started),
    });
    return failure(reason, gateway);
  };

  try {
    const metadata = await readGatewayMetadata(gateway, prepared.id, metadataTimeout, options.signal);
    logUpload(session, 'gateway metadata response', {
      gateway,
      txId: prepared.id,
      round: options.round,
      status: metadata.status,
      remoteSize: metadata.data?.data_size,
      remoteRoot: metadata.data?.data_root,
      expectedSize: prepared.dataSize,
      expectedRoot: prepared.dataRoot,
      elapsedMs: elapsedMs(started),
    });
    // 202 is the normal "accepted but not yet processed" response right after
    // submission. Treat it as pending so the caller keeps polling.
    if (metadata.status === 202) return report('pending');
    if (metadata.status === 404) return report('not_found');
    if (metadata.status === 410) return report('failed');
    if (metadata.status !== 200 || !metadata.data) {
      return report('metadata_unavailable');
    }

    // The signed tx is the source of truth: a mismatched size/root means the
    // gateway has a different transaction than the one the user signed.
    const remoteSize = metadata.data.data_size;
    if (remoteSize != null && String(remoteSize) !== String(prepared.dataSize)) {
      return report('metadata_mismatch', {
        remoteSize: String(remoteSize),
        expectedSize: prepared.dataSize,
      });
    }
    const remoteRoot = metadata.data.data_root;
    if (prepared.dataRoot && typeof remoteRoot === 'string' && remoteRoot
      && remoteRoot !== prepared.dataRoot) {
      return report('metadata_mismatch', {
        remoteRoot,
        expectedRoot: prepared.dataRoot,
      });
    }

    let bytes: Uint8Array;
    let httpStatus: number;
    let contentLength: string | null;
    const dataStarted = Date.now();
    try {
      ({ bytes, status: httpStatus, contentLength } = await readGatewayData(
        gateway,
        prepared.id,
        dataTimeout,
        options.signal,
      ));
    } catch (error) {
      if (error instanceof GatewayHttpError) {
        return report(error.status === 410 ? 'failed' : 'data_unavailable', {
          httpStatus: error.status,
          ...errorDetails(error),
        });
      }
      return report('data_unavailable', errorDetails(error));
    }
    logUpload(session, 'gateway data downloaded', {
      gateway,
      txId: prepared.id,
      round: options.round,
      httpStatus,
      contentLength,
      byteLength: bytes.byteLength,
      expectedSize: prepared.dataSize,
      dataElapsedMs: elapsedMs(dataStarted),
    });

    // Gateways answer 200 with an empty body while a freshly indexed
    // transaction is not seeded yet; that is a wait, not a mismatch.
    if (bytes.byteLength === 0 && prepared.dataSize > 0) {
      return report('data_unavailable', {
        downloadedBytes: 0,
        expectedBytes: prepared.dataSize,
      });
    }
    if (bytes.byteLength !== prepared.dataSize) {
      return report('size_mismatch', {
        downloadedBytes: bytes.byteLength,
        expectedBytes: prepared.dataSize,
      });
    }
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== expectedHash) {
      return report('hash_mismatch', {
        expectedHash,
        actualHash,
        byteLength: bytes.byteLength,
      });
    }
    logUpload(session, 'gateway verification passed', {
      gateway,
      txId: prepared.id,
      round: options.round,
      byteLength: bytes.byteLength,
      hash: actualHash,
    });
    return { verified: true, gateway, dataSize: prepared.dataSize };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return report('metadata_unavailable', errorDetails(error));
  }
}

/**
 * Requires the complete signed bytes to be readable from a gateway and to match
 * the local SHA-256. Fresh transactions are usually 202 ("accepted, not yet
 * processed"), so polling continues until `timeoutMs` or a bounded `rounds`.
 * Definitive mismatches stop immediately.
 */
export async function verifyPreparedUpload(
  prepared: PreparedUpload,
  options: VerifyUploadOptions = {},
): Promise<UploadVerificationResult> {
  const configured = options.gateways ?? orderedArweaveGateways();
  const gateways = (options.preferredGateway
    ? [options.preferredGateway, ...configured.filter((g) => g !== options.preferredGateway)]
    : configured).slice(0, VERIFY_GATEWAY_COUNT);

  if (gateways.length === 0) {
    logUploadWarn('verify', 'no gateways available for verification', { txId: prepared.id });
    return { verified: false, reason: 'pending' };
  }

  const session = options.sessionId ?? prepared.id;
  const started = Date.now();
  const expectedHash = await sha256Hex(prepared.data);
  const timeoutMs = options.timeoutMs ?? VERIFY_POLL_TIMEOUT_MS;
  const maxRounds = options.rounds ?? Number.POSITIVE_INFINITY;
  const retryDelay = options.retryDelayMs ?? VERIFY_RETRY_DELAY_MS;
  logUpload(session, 'verification started', {
    txId: prepared.id,
    dataSize: prepared.dataSize,
    expectedHash,
    expectedRoot: prepared.dataRoot,
    gateways,
    rounds: Number.isFinite(maxRounds) ? maxRounds : null,
    timeoutMs,
    retryDelayMs: retryDelay,
    metadataTimeoutMs: options.metadataTimeoutMs ?? VERIFY_METADATA_TIMEOUT_MS,
    dataTimeoutMs: options.dataTimeoutMs ?? VERIFY_DATA_TIMEOUT_MS,
  });
  let lastFailure: UploadVerificationResult = { verified: false, reason: 'pending' };
  let definitiveFailure: UploadVerificationResult | null = null;
  let round = 0;
  let nextDelay = retryDelay;

  while (Date.now() - started < timeoutMs && round < maxRounds) {
    if (round > 0) {
      // Back off gently so a tx that needs a minute is not hammered every 2.5s,
      // and never wait past the overall deadline.
      const waitMs = Math.min(nextDelay, Math.max(0, started + timeoutMs - Date.now()));
      await delay(waitMs, options.signal);
    }
    round += 1;
    logUpload(session, 'verification round started', {
      txId: prepared.id,
      round,
      gateways,
      elapsedMs: elapsedMs(started),
    });
    for (const gateway of gateways) {
      if (options.signal?.aborted) throw abortError();
      const result = await verifyOnGateway(
        prepared,
        gateway,
        expectedHash,
        { ...options, sessionId: session, round },
      );
      if (result.verified) {
        logUpload(session, 'verification succeeded', {
          txId: prepared.id,
          gateway: result.gateway,
          round,
          elapsedMs: elapsedMs(started),
        });
        return result;
      }
      lastFailure = result;
      if (!result.verified && isDefinitiveVerificationFailure(result.reason) && !definitiveFailure) {
        definitiveFailure = result;
      }
    }
    if (definitiveFailure) {
      logUploadWarn(session, 'verification stopped on a definitive mismatch', {
        txId: prepared.id,
        ...definitiveFailure,
        elapsedMs: elapsedMs(started),
      });
      return definitiveFailure;
    }
    nextDelay = Math.min(nextDelay * 1.6, VERIFY_RETRY_DELAY_MAX_MS);
  }

  logUploadWarn(session, 'verification failed on all gateways', {
    txId: prepared.id,
    ...lastFailure,
    rounds: round,
    elapsedMs: elapsedMs(started),
  });
  return lastFailure;
}
