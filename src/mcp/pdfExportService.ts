import { isAddress } from 'ethers';
import i18n from '../i18n';
import { CONTENT_KIND_I18N_KEY } from '../display';
import { BLACK_HOLE_ADDRESS } from '../utils/address';
import { fetchExportMessages } from '../export/fetchExportMessages';
import { buildExportHtml } from '../export/buildExportHtml';
import { buildExportFilename } from '../export/pdfTypes';
import { generatePdfFromHtml } from '../export/generatePdf';
import { lockSession, unlockSession } from '../wallet/session';
import { loadEncryptedKeystore } from '../wallet/walletManager';
import type { ContentKind, Subscription } from '../types';
import { isTauriDesktop, type McpWriteOutputResult } from './types';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function formatYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function defaultStartYmd(): string {
  const now = new Date();
  const y = now.getFullYear() - 1;
  const m = now.getMonth();
  const d = now.getDate();
  const candidate = new Date(y, m, d);
  if (candidate.getMonth() !== m) {
    return formatYmd(new Date(y, m + 1, 0));
  }
  return formatYmd(candidate);
}

function parseYmd(text: string): { y: number; m: number; d: number } | null {
  const match = DATE_RE.exec(text.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) {
    return null;
  }
  return { y, m, d };
}

function startOfDayUnix(y: number, m: number, d: number): number {
  return Math.floor(new Date(y, m - 1, d, 0, 0, 0).getTime() / 1000);
}

function endOfDayUnix(y: number, m: number, d: number): number {
  return Math.floor(new Date(y, m - 1, d, 23, 59, 59).getTime() / 1000);
}

export interface ExportMessagesPdfInput {
  address: string;
  startDate?: string;
  endDate?: string;
  filename?: string;
  decrypt?: boolean;
  password?: string;
  profile: Subscription | null;
  subscriptions: Subscription[];
}

export interface ValidatedPdfExportRequest {
  address: string;
  startDate: string;
  endDate: string;
  startTs: number;
  endTs: number;
  filename?: string;
  decrypt: boolean;
}

export interface ExportMessagesPdfResult {
  address: string;
  startDate: string;
  endDate: string;
  decrypted: boolean;
  count: number;
  path: string;
  size: number;
}

export async function validatePdfExportRequest(
  input: Pick<ExportMessagesPdfInput, 'address' | 'startDate' | 'endDate' | 'filename' | 'decrypt'>,
): Promise<ValidatedPdfExportRequest> {
  if (!isTauriDesktop()) {
    throw new Error('PDF export via MCP is only supported on desktop');
  }

  const targetAddress = input.address.trim();
  if (!targetAddress || !isAddress(targetAddress)) {
    throw new Error('Valid Ethereum address is required');
  }

  const startDate = input.startDate?.trim() || defaultStartYmd();
  const endDate = input.endDate?.trim() || formatYmd(new Date());
  const parsedStart = parseYmd(startDate);
  const parsedEnd = parseYmd(endDate);
  if (!parsedStart || !parsedEnd) {
    throw new Error('Dates must use YYYY-MM-DD format');
  }

  const startTs = startOfDayUnix(parsedStart.y, parsedStart.m, parsedStart.d);
  const endTs = endOfDayUnix(parsedEnd.y, parsedEnd.m, parsedEnd.d);
  if (startTs > endTs) {
    throw new Error('startDate cannot be later than endDate');
  }

  const decrypt = Boolean(input.decrypt);
  if (decrypt) {
    const keystore = await loadEncryptedKeystore();
    if (!keystore) {
      throw new Error('No writable Ethereum keystore configured for decryption');
    }
  }

  return {
    address: targetAddress,
    startDate,
    endDate,
    startTs,
    endTs,
    filename: input.filename,
    decrypt,
  };
}

export async function exportMessagesPdfToOutput(
  input: ExportMessagesPdfInput,
): Promise<ExportMessagesPdfResult> {
  const validated = await validatePdfExportRequest(input);

  let unlockedForExport = false;
  if (validated.decrypt) {
    if (!input.password) {
      throw new Error('Payment password is required for decrypted PDF export');
    }
    await unlockSession(input.password);
    unlockedForExport = true;
  }

  let items;
  try {
    items = await fetchExportMessages({
      address: validated.address,
      startTs: validated.startTs,
      endTs: validated.endTs,
      decrypt: validated.decrypt,
      userAddress: input.profile?.address,
      isAborted: () => false,
      onProgress: () => {},
    });
  } finally {
    if (unlockedForExport) {
      // Single-use authorization: immediately lock the session after decryption.
      lockSession();
    }
  }

  if (items.length === 0) {
    throw new Error(
      `No messages found for ${validated.address} between ${validated.startDate} and ${validated.endDate}`,
    );
  }

  const t = i18n.t.bind(i18n);
  const addressNames: Record<string, string> = {};
  addressNames[BLACK_HOLE_ADDRESS.toLowerCase()] = t('export.pdfBlackHole');
  for (const sub of input.subscriptions) {
    if (sub.address) {
      addressNames[sub.address.toLowerCase()] = sub.description || sub.address;
    }
  }
  if (input.profile?.address) {
    addressNames[input.profile.address.toLowerCase()] =
      input.profile.description || t('export.pdfSelf');
  }

  const kindLabels: Record<ContentKind, string> = {
    OAMP: t(CONTENT_KIND_I18N_KEY.OAMP),
    OAMP_ENCRYPTED: t(CONTENT_KIND_I18N_KEY.OAMP_ENCRYPTED),
    'UTF-8': t(CONTENT_KIND_I18N_KEY['UTF-8']),
    RAW: t(CONTENT_KIND_I18N_KEY.RAW),
  };

  const nowStr = new Date().toLocaleString();
  const html = await buildExportHtml(items, {
    title: t('export.pdfTitle'),
    exportAddress: validated.address,
    generatedAtLabel: t('export.pdfGeneratedAt', { time: nowStr }),
    itemCountLabel: t('export.pdfCount', { count: items.length }),
    encryptedHint: t('export.pdfEncryptedHint'),
    kindLabels,
    selfLabel: t('export.pdfSelf'),
    blackHoleLabel: t('export.pdfBlackHole'),
    attachmentLabel: t('export.pdfAttachment'),
    addressNames,
  });

  const defaultFilename = buildExportFilename(validated.address);
  const targetFilename =
    validated.filename && validated.filename.trim().length > 0
      ? validated.filename.trim().endsWith('.pdf')
        ? validated.filename.trim()
        : `${validated.filename.trim()}.pdf`
      : defaultFilename;

  const pdfResult = await generatePdfFromHtml(html, targetFilename);
  if (pdfResult.kind !== 'bytes') {
    throw new Error('Desktop PDF export did not produce binary PDF bytes');
  }

  const { invoke } = await import('@tauri-apps/api/core');
  const written = await invoke<McpWriteOutputResult>('mcp_write_output_file', {
    subdir: 'pdf',
    filename: targetFilename,
    bytes: Array.from(pdfResult.bytes),
  });

  return {
    address: validated.address,
    startDate: validated.startDate,
    endDate: validated.endDate,
    decrypted: validated.decrypt,
    count: items.length,
    path: written.path,
    size: written.size,
  };
}
