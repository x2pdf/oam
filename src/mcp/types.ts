import { Platform } from 'react-native';

export const DEFAULT_MCP_PORT = 18765;

export interface McpConfig {
  enabled: boolean;
  port: number;
  token: string;
  allowRead: boolean;
  allowSettings: boolean;
  allowExportAndDownload: boolean;
  allowWriteApproval: boolean;
  outputDir: string;
  allowedUploadDirs: string[];
}

export interface McpServerStatus {
  running: boolean;
  port: number;
  token: string;
  endpoint: string;
  outputDir: string;
  allowedUploadDirs: string[];
}

export interface McpToolCallEvent {
  requestId: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface McpWriteOutputResult {
  path: string;
  size: number;
}

export interface McpReadLocalFileResult {
  canonicalPath: string;
  fileName: string;
  size: number;
  bytes: number[];
}

export type ApprovalKind = 'send_oam_data' | 'upload_arweave_file' | 'export_pdf_decrypt';

export type ApprovalStatus =
  | 'pending_approval'
  | 'executing'
  | 'completed'
  | 'rejected'
  | 'failed';

export interface ApprovalDetailRow {
  labelKey: string;
  value: string;
  mono?: boolean;
  highlight?: boolean;
}

export interface ApprovalSummary {
  kind: ApprovalKind;
  titleKey: string;
  warningKey?: string;
  rows: ApprovalDetailRow[];
  previewText?: string;
}

export interface ApprovalPublicState {
  taskId: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  createdAt: number;
  updatedAt: number;
  result?: unknown;
  error?: string;
}

export function isTauriDesktop(): boolean {
  return (
    Platform.OS === 'web' &&
    typeof window !== 'undefined' &&
    '__TAURI_INTERNALS__' in window
  );
}
