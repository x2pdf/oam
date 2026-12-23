import { withArweaveGateways } from '../arweave/gateway';
import { fetchWithTimeout } from '../datasource/fetchWithTimeout';
import { isTauriDesktop, type McpWriteOutputResult } from './types';

const AR_TX_ID_RE = /^[a-zA-Z0-9_-]{32,64}$/;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100 MB safety guard
const DOWNLOAD_TIMEOUT_MS = 45_000;

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/markdown': 'md',
  'application/json': 'json',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'application/zip': 'zip',
};

function inferExtension(contentType: string): string {
  const mime = contentType.split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[mime] ?? 'bin';
}

export interface DownloadArweaveFileResult {
  txId: string;
  path: string;
  size: number;
  contentType: string;
  gateway: string;
}

export async function downloadArweaveFileToOutput(
  txId: string,
  filename?: string,
): Promise<DownloadArweaveFileResult> {
  if (!isTauriDesktop()) {
    throw new Error('Arweave file download via MCP is only supported on desktop');
  }

  const trimmedId = txId.trim();
  if (!AR_TX_ID_RE.test(trimmedId)) {
    throw new Error('Invalid Arweave transaction ID');
  }

  const fetched = await withArweaveGateways(
    async (gateway) => {
      const base = gateway.replace(/\/+$/, '');
      const url = `${base}/${trimmedId}`;
      const res = await fetchWithTimeout(url, {}, DOWNLOAD_TIMEOUT_MS);
      if (!res.ok) {
        throw new Error(`Gateway ${base} returned HTTP ${res.status}`);
      }
      const lenHeader = res.headers.get('content-length');
      if (lenHeader) {
        const declared = Number(lenHeader);
        if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
          throw new Error(`File exceeds maximum allowed download size (${MAX_DOWNLOAD_BYTES} bytes)`);
        }
      }
      const buf = await res.arrayBuffer();
      if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error(`File exceeds maximum allowed download size (${MAX_DOWNLOAD_BYTES} bytes)`);
      }
      const contentType = res.headers.get('content-type') || 'application/octet-stream';
      return {
        bytes: new Uint8Array(buf),
        contentType,
        gateway: base,
      };
    },
    { timeoutMs: DOWNLOAD_TIMEOUT_MS + 2_000 },
  );

  const ext = inferExtension(fetched.contentType);
  const targetName =
    filename && filename.trim().length > 0 ? filename.trim() : `${trimmedId}.${ext}`;

  const { invoke } = await import('@tauri-apps/api/core');
  const written = await invoke<McpWriteOutputResult>('mcp_write_output_file', {
    subdir: 'arweave',
    filename: targetName,
    bytes: Array.from(fetched.bytes),
  });

  return {
    txId: trimmedId,
    path: written.path,
    size: written.size,
    contentType: fetched.contentType,
    gateway: fetched.gateway,
  };
}
