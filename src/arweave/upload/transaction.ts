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

/** Offline helpers only (winston ↔ AR); network calls go through withArweaveGateways. */
const arweaveUnits = getArweaveClient(PRIMARY_ARWEAVE_GATEWAY);

const readOptions = { timeoutMs: ARWEAVE_READ_TIMEOUT_MS };

export type UploadTag = { name: string; value: string };

/** Derive every confirmation value from the same fee and balance responses. */
export async function getUploadQuote(address: string, dataSize: number) {
  const [balanceWinston, feeWinston] = await Promise.all([
    getUploadWalletBalanceWinston(address),
    estimateUploadFeeWinston(dataSize),
  ]);
  return {
    balanceAr: arweaveUnits.ar.winstonToAr(balanceWinston),
    feeAr: arweaveUnits.ar.winstonToAr(feeWinston),
    feeWinston,
    insufficientBalance: isUploadBalanceInsufficient(balanceWinston, feeWinston),
  };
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

export function uploadBase64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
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
export function treatAcceptedChunksAsUploaded(client: { api: { post: Function } }): void {
  const api = client.api as ChunkAwareApi;
  if (patchedChunkApis.has(api)) return;
  const original = api.post.bind(api);
  api.post = async (endpoint, body, config) => {
    const response = await original(endpoint, body, config);
    if (isChunkEndpoint(endpoint) && isSuccessStatus(response.status) && response.status !== 200) {
      return { status: 200, statusText: response.statusText, data: response.data };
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

async function postToGateway(gateway: string, transaction: object): Promise<void> {
  const client = getArweaveClient(gateway);
  treatAcceptedChunksAsUploaded(client);
  const response = await client.transactions.post(transaction);
  if (!isSuccessStatus(response.status)
    && !isDuplicateTransactionResponse(response.status, response.data)) {
    throw new Error(`Upload failed with status ${response.status}`);
  }
}

/**
 * Fail over when a gateway errors or goes quiet, same as the other Arweave calls.
 * A quiet attempt is not cancelled. If it later comes back accepted, that still
 * counts: the dialog follows the node, and the timeout still switches gateways.
 * Returns the gateway that accepted the transaction so verification can try it first.
 */
async function postSignedUpload(transaction: object): Promise<string> {
  let successGateway: string | null = null;
  let resolveSuccess: (gateway: string) => void = () => {};
  const success = new Promise<string>((resolve) => {
    resolveSuccess = resolve;
  });
  let lastError: unknown;

  for (const gateway of orderedArweaveGateways()) {
    if (successGateway) break;
    const attempt = postToGateway(gateway, transaction).then(() => {
      if (!successGateway) {
        successGateway = gateway;
        resolveSuccess(gateway);
      }
    });
    void attempt.catch((error: unknown) => {
      lastError = error;
    });
    try {
      await boundAttempt(Promise.race([attempt, success]), ARWEAVE_POST_TIMEOUT_MS);
    } catch (error) {
      lastError = error;
    }
    if (successGateway) break;
  }

  await Promise.resolve();
  if (successGateway) {
    markArweaveGatewayOk(successGateway);
    return successGateway;
  }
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
): Promise<PreparedUpload> {
  // Anchor + price come from whichever gateway answers first; the signed tx is valid on any of them.
  const transaction = await withArweaveGateways(async (gateway) => {
    const tx = await getArweaveClient(gateway).createTransaction({ data }, jwk);
    for (const tag of tags) {
      tx.addTag(tag.name, tag.value);
    }
    return tx;
  }, readOptions);
  if (BigInt(transaction.reward) > BigInt(maxRewardWinston)) {
    const err = new Error(`Gateway reward ${transaction.reward} exceeds the quoted fee bound ${maxRewardWinston}`);
    err.name = UPLOAD_FEE_TOO_HIGH_ERROR;
    throw err;
  }
  await arweaveUnits.transactions.sign(transaction, jwk);

  return {
    transaction,
    id: transaction.id,
    data,
    dataSize: data.byteLength,
    dataRoot: transaction.data_root,
  };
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
export async function submitPreparedUpload(prepared: PreparedUpload): Promise<{ gateway: string }> {
  try {
    const gateway = await postSignedUpload(prepared.transaction);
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
  const prepared = await prepareUploadTransaction(jwk, data, tags, maxRewardWinston);
  await submitPreparedUpload(prepared);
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
const VERIFY_ROUNDS = 2;
const VERIFY_RETRY_DELAY_MS = 2_500;

export type UploadVerificationFailureReason =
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
  rounds?: number;
  retryDelayMs?: number;
  metadataTimeoutMs?: number;
  dataTimeoutMs?: number;
  signal?: AbortSignal;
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
): Promise<Uint8Array> {
  return runWithTimeout(timeoutMs, signal, async (requestSignal) => {
    const response = await fetch(`${gateway}${id}`, { signal: requestSignal });
    if (!response.ok) {
      throw new GatewayHttpError(response.status);
    }
    return new Uint8Array(await response.arrayBuffer());
  });
}

function failure(
  reason: UploadVerificationFailureReason,
  gateway: string,
): UploadVerificationResult {
  return { verified: false, reason, gateway };
}

function isDefinitiveFailure(reason: UploadVerificationFailureReason): boolean {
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

  try {
    const metadata = await readGatewayMetadata(gateway, prepared.id, metadataTimeout, options.signal);
    if (metadata.status === 404) return failure('not_found', gateway);
    if (metadata.status === 410) return failure('failed', gateway);
    if (metadata.status !== 200 || !metadata.data) {
      return failure('metadata_unavailable', gateway);
    }

    // The signed tx is the source of truth: a mismatched size/root means the
    // gateway has a different transaction than the one the user signed.
    const remoteSize = metadata.data.data_size;
    if (remoteSize != null && String(remoteSize) !== String(prepared.dataSize)) {
      return failure('metadata_mismatch', gateway);
    }
    const remoteRoot = metadata.data.data_root;
    if (prepared.dataRoot && typeof remoteRoot === 'string' && remoteRoot
      && remoteRoot !== prepared.dataRoot) {
      return failure('metadata_mismatch', gateway);
    }

    let bytes: Uint8Array;
    try {
      bytes = await readGatewayData(gateway, prepared.id, dataTimeout, options.signal);
    } catch (error) {
      if (error instanceof GatewayHttpError) {
        return failure(error.status === 410 ? 'failed' : 'data_unavailable', gateway);
      }
      return failure('data_unavailable', gateway);
    }

    if (bytes.byteLength !== prepared.dataSize) {
      return failure('size_mismatch', gateway);
    }
    if (await sha256Hex(bytes) !== expectedHash) {
      return failure('hash_mismatch', gateway);
    }
    return { verified: true, gateway, dataSize: prepared.dataSize };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return failure('metadata_unavailable', gateway);
  }
}

/**
 * Requires the complete signed bytes to be readable from a gateway and to match
 * the local SHA-256. Transient misses are retried once on the same gateways;
 * definitive mismatches stop immediately.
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
    return { verified: false, reason: 'metadata_unavailable' };
  }

  const expectedHash = await sha256Hex(prepared.data);
  const rounds = Math.max(1, options.rounds ?? VERIFY_ROUNDS);
  const retryDelay = options.retryDelayMs ?? VERIFY_RETRY_DELAY_MS;
  let lastFailure: UploadVerificationResult = { verified: false, reason: 'metadata_unavailable' };
  let definitiveFailure: UploadVerificationResult | null = null;

  for (let round = 0; round < rounds; round++) {
    if (round > 0) {
      await delay(retryDelay, options.signal);
    }
    for (const gateway of gateways) {
      if (options.signal?.aborted) throw abortError();
      const result = await verifyOnGateway(prepared, gateway, expectedHash, options);
      if (result.verified) {
        return result;
      }
      lastFailure = result;
      if (!result.verified && isDefinitiveFailure(result.reason) && !definitiveFailure) {
        definitiveFailure = result;
      }
    }
    if (definitiveFailure) {
      return definitiveFailure;
    }
  }

  return lastFailure;
}
