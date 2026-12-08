import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import Transaction from 'arweave/web/lib/transaction';
import type { PreparedUpload, UploadTransaction } from './transaction';
import { uploadBase64ToUint8Array } from './transaction';
import { errorDetails, logUpload, logUploadWarn } from './uploadLogger';

/**
 * Persistent upload queue: the signed transaction, its chunk progress and a
 * copy of the file bytes live here until the upload is complete. That is what
 * lets an interrupted upload continue later — even after the app restarts —
 * without signing again or paying a second fee.
 */

const QUEUE_KEY = 'arweave.upload.queue.v1';
const UPLOAD_DIR = FileSystem.documentDirectory
  ? `${FileSystem.documentDirectory}arweave-uploads/`
  : '';
const MAX_QUEUED_UPLOADS = 5;

export type QueuedUploadRecord = {
  /** Queue id; equals the transaction id once the transaction is signed. */
  id: string;
  txId: string;
  label: string;
  /** Signed transaction JSON with the data field emptied. */
  txJson: Record<string, unknown> | null;
  dataRoot: string;
  dataSize: number;
  totalChunks: number;
  txPosted: boolean;
  chunkIndex: number;
  submittedGateway: string | null;
  attempts: number;
  lastError: string | null;
  /** A gateway rejected the data permanently; never auto-resume this record. */
  fatal?: boolean;
  createdAt: number;
  updatedAt: number;
};

/** Files can only be persisted on device storage; web keeps them in memory. */
export function canPersistUploadFiles(): boolean {
  return Platform.OS !== 'web' && UPLOAD_DIR.length > 0;
}

function dataPath(id: string): string {
  return `${UPLOAD_DIR}${id}.bin`;
}

export async function persistUploadData(id: string, base64: string): Promise<boolean> {
  if (!canPersistUploadFiles()) return false;
  try {
    await FileSystem.makeDirectoryAsync(UPLOAD_DIR, { intermediates: true });
    await FileSystem.writeAsStringAsync(dataPath(id), base64, {
      encoding: FileSystem.EncodingType.Base64,
    });
    return true;
  } catch (error) {
    logUploadWarn('queue', 'could not persist upload data', { id, ...errorDetails(error) });
    return false;
  }
}

export async function deleteUploadData(id: string): Promise<void> {
  if (!canPersistUploadFiles()) return;
  try {
    await FileSystem.deleteAsync(dataPath(id), { idempotent: true });
  } catch {
    // A missing or unreadable file is already the desired state.
  }
}

export async function hasUploadData(id: string): Promise<boolean> {
  if (!canPersistUploadFiles()) return false;
  try {
    const info = await FileSystem.getInfoAsync(dataPath(id));
    return info.exists;
  } catch {
    return false;
  }
}

export async function readUploadData(id: string): Promise<Uint8Array | null> {
  if (!canPersistUploadFiles()) return null;
  try {
    const base64 = await FileSystem.readAsStringAsync(dataPath(id), {
      encoding: FileSystem.EncodingType.Base64,
    });
    return uploadBase64ToUint8Array(base64);
  } catch (error) {
    logUploadWarn('queue', 'could not read persisted upload data', { id, ...errorDetails(error) });
    return null;
  }
}

/** Strips the (possibly huge) data field; chunks are rebuilt from the file. */
export function serializeTransaction(transaction: UploadTransaction): Record<string, unknown> | null {
  if (!transaction.toJSON) return null;
  // toJSON() would base64url the whole file; zero the data just for this call
  // so signing a large upload does not allocate a second copy of it.
  const data = transaction.data;
  try {
    transaction.data = new Uint8Array(0);
    return { ...transaction.toJSON(), data: '' };
  } finally {
    transaction.data = data;
  }
}

/** Rebuilds the signed transaction and its chunks from persisted state. */
export async function loadPreparedUploadFromQueue(
  record: QueuedUploadRecord,
): Promise<PreparedUpload | null> {
  if (!record.txJson) return null;
  const data = await readUploadData(record.id);
  if (!data || data.byteLength !== record.dataSize) return null;
  try {
    const transaction = new Transaction(record.txJson);
    await transaction.prepareChunks(data);
    if (transaction.data_root !== record.dataRoot) {
      logUploadWarn('queue', 'persisted upload data does not match the signed transaction', {
        id: record.id,
        dataRoot: transaction.data_root,
        expectedRoot: record.dataRoot,
      });
      return null;
    }
    logUpload('queue', 'restored signed upload from disk', {
      id: record.id,
      dataSize: data.byteLength,
      chunkIndex: record.chunkIndex,
      txPosted: record.txPosted,
    });
    return {
      transaction: transaction as unknown as UploadTransaction,
      id: record.txId,
      data,
      dataSize: data.byteLength,
      dataRoot: transaction.data_root,
    };
  } catch (error) {
    logUploadWarn('queue', 'could not restore signed upload', { id: record.id, ...errorDetails(error) });
    return null;
  }
}

function isRecord(value: unknown): value is QueuedUploadRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<QueuedUploadRecord>;
  return typeof record.id === 'string'
    && typeof record.txId === 'string'
    && typeof record.dataSize === 'number'
    && typeof record.chunkIndex === 'number';
}

// AsyncStorage reads/writes are serialized so per-chunk progress updates cannot
// overwrite each other.
let queueOp: Promise<unknown> = Promise.resolve();

function serialized<T>(run: () => Promise<T>): Promise<T> {
  const next = queueOp.then(run, run);
  queueOp = next.catch(() => {});
  return next;
}

async function readAll(): Promise<QueuedUploadRecord[]> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
  } catch {
    return [];
  }
}

async function writeAll(records: QueuedUploadRecord[]): Promise<void> {
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(records));
}

export function listQueuedUploads(): Promise<QueuedUploadRecord[]> {
  return serialized(readAll);
}

export function saveQueuedUpload(record: QueuedUploadRecord): Promise<void> {
  return serialized(async () => {
    const records = await readAll();
    await writeAll([record, ...records.filter((item) => item.id !== record.id)].slice(0, MAX_QUEUED_UPLOADS));
  });
}

export function updateQueuedUpload(
  id: string,
  patch: Partial<QueuedUploadRecord>,
): Promise<void> {
  return serialized(async () => {
    const records = await readAll();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) return;
    records[index] = { ...records[index], ...patch, updatedAt: Date.now() };
    await writeAll(records);
  });
}

export function removeQueuedUpload(id: string): Promise<void> {
  return serialized(async () => {
    const records = await readAll();
    await writeAll(records.filter((item) => item.id !== id));
  });
}
