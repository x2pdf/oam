import { unlockArJwk } from '../arweave/wallet/arUnlock';
import { loadEncryptedArKeystore } from '../arweave/wallet/keystore';
import { UPLOAD_FILE_TYPE_TO_MIME, type UploadFileType } from '../arweave/upload/constants';
import { inferUploadFileType, sniffUploadFileType } from '../arweave/upload/fileTypes';
import { generateGenericFileName } from '../arweave/upload/fileName';
import {
  getUploadQuote,
  maxAcceptableUploadReward,
  prepareUploadTransaction,
} from '../arweave/upload/transaction';
import { startPreparedUpload } from '../arweave/upload/uploadManager';
import { logUpload, newUploadSessionId } from '../arweave/upload/uploadLogger';
import { stripLocationMetadata } from '../privacy/stripLocation';
import { bytesToBase64 } from '../privacy/sanitizeBase64';
import type { Subscription } from '../types';
import { isTauriDesktop, type McpReadLocalFileResult } from './types';

export interface PrepareArweaveUploadInput {
  arProfile: Subscription | null;
  filePath: string;
  note?: string;
  useOriginalName?: boolean;
  keepLocation?: boolean;
}

export interface PreparedArweaveUpload {
  arAddress: string;
  canonicalPath: string;
  originalFileName: string;
  uploadFileName: string;
  fileType: UploadFileType;
  mimeType: string;
  dataBytes: Uint8Array;
  dataSize: number;
  locationStripped: boolean;
  note: string;
  balanceAr: string;
  feeAr: string;
  quotedFeeWinston: string;
}

export interface ExecuteArweaveUploadResult {
  txId: string;
  status: 'completed' | 'pending' | 'aborted' | 'busy' | 'unavailable';
  uploadFileName: string;
  mimeType: string;
  dataSize: number;
  feeAr: string;
}

export async function prepareArweaveUpload(
  input: PrepareArweaveUploadInput,
): Promise<PreparedArweaveUpload> {
  if (!isTauriDesktop()) {
    throw new Error('Arweave upload via MCP is only supported on desktop');
  }

  const arAddress = input.arProfile?.address?.trim() ?? '';
  if (!arAddress) {
    throw new Error('No Arweave wallet configured in OAM');
  }
  const keystore = await loadEncryptedArKeystore();
  if (!keystore) {
    throw new Error('No writable Arweave keystore configured in OAM');
  }

  const filePath = input.filePath?.trim() ?? '';
  if (!filePath) {
    throw new Error('filePath is required');
  }

  const { invoke } = await import('@tauri-apps/api/core');
  const file = await invoke<McpReadLocalFileResult>('mcp_read_local_file', {
    path: filePath,
  });

  const rawBytes = Uint8Array.from(file.bytes);
  const inferredType = inferUploadFileType('application/octet-stream', file.fileName);
  const sniffedType = sniffUploadFileType(rawBytes.subarray(0, 16));
  const fileType: UploadFileType = sniffedType ?? inferredType;
  const mimeType = UPLOAD_FILE_TYPE_TO_MIME[fileType];

  const keepLocation = Boolean(input.keepLocation);
  let dataBytes: Uint8Array = rawBytes;
  let locationStripped = false;
  if (!keepLocation) {
    const stripped = stripLocationMetadata(rawBytes);
    if (stripped.changed) {
      dataBytes = stripped.bytes;
      locationStripped = true;
    }
  }

  const uploadFileName = input.useOriginalName
    ? file.fileName
    : generateGenericFileName(file.fileName);

  const quote = await getUploadQuote(arAddress, dataBytes.byteLength);
  if (quote.insufficientBalance) {
    throw new Error(
      `Insufficient AR balance (balance: ${quote.balanceAr} AR, estimated fee: ${quote.feeAr} AR)`,
    );
  }

  return {
    arAddress,
    canonicalPath: file.canonicalPath,
    originalFileName: file.fileName,
    uploadFileName,
    fileType,
    mimeType,
    dataBytes,
    dataSize: dataBytes.byteLength,
    locationStripped,
    note: (input.note ?? '').trim(),
    balanceAr: quote.balanceAr,
    feeAr: quote.feeAr,
    quotedFeeWinston: quote.feeWinston,
  };
}

/**
 * Unlocks the Arweave JWK with the user-entered payment password, signs the
 * transaction, and hands it off to the resumable uploadManager.
 */
export async function executePreparedArweaveUpload(
  prepared: PreparedArweaveUpload,
  password: string,
): Promise<ExecuteArweaveUploadResult> {
  const sessionId = newUploadSessionId('mcp-up');
  logUpload(sessionId, 'mcp upload approved', {
    fileName: prepared.uploadFileName,
    fileType: prepared.fileType,
    dataSize: prepared.dataSize,
  });

  const jwk = await unlockArJwk(password);
  const tags: { name: string; value: string }[] = [
    { name: 'Content-Type', value: prepared.mimeType },
    { name: 'File-Name', value: prepared.uploadFileName },
  ];
  if (prepared.note) {
    tags.push({ name: 'Note', value: prepared.note });
  }

  const txPrepared = await prepareUploadTransaction(
    jwk,
    prepared.dataBytes,
    tags,
    maxAcceptableUploadReward(prepared.quotedFeeWinston),
    sessionId,
  );

  const dataBase64 = bytesToBase64(prepared.dataBytes);
  const runResult = await startPreparedUpload({
    prepared: txPrepared,
    dataBase64,
    label: prepared.uploadFileName,
    sessionId,
  });

  return {
    txId: txPrepared.id,
    status: runResult,
    uploadFileName: prepared.uploadFileName,
    mimeType: prepared.mimeType,
    dataSize: prepared.dataSize,
    feeAr: prepared.feeAr,
  };
}
