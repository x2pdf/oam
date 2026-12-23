import AsyncStorage from '@react-native-async-storage/async-storage';
import { STORAGE_KEYS } from '../constants';
import { DEFAULT_MCP_PORT, type McpConfig } from './types';

export const DEFAULT_MCP_CONFIG: McpConfig = {
  enabled: false,
  port: DEFAULT_MCP_PORT,
  token: '',
  allowRead: true,
  allowSettings: true,
  allowExportAndDownload: true,
  allowWriteApproval: false,
  outputDir: '',
  allowedUploadDirs: [],
};

export function normalizeMcpConfig(raw: unknown): McpConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_MCP_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const portNum =
    typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port >= 1024 && obj.port <= 65535
      ? obj.port
      : DEFAULT_MCP_PORT;

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_MCP_CONFIG.enabled,
    port: portNum,
    token: typeof obj.token === 'string' ? obj.token : '',
    allowRead: typeof obj.allowRead === 'boolean' ? obj.allowRead : DEFAULT_MCP_CONFIG.allowRead,
    allowSettings:
      typeof obj.allowSettings === 'boolean' ? obj.allowSettings : DEFAULT_MCP_CONFIG.allowSettings,
    allowExportAndDownload:
      typeof obj.allowExportAndDownload === 'boolean'
        ? obj.allowExportAndDownload
        : DEFAULT_MCP_CONFIG.allowExportAndDownload,
    allowWriteApproval:
      typeof obj.allowWriteApproval === 'boolean'
        ? obj.allowWriteApproval
        : DEFAULT_MCP_CONFIG.allowWriteApproval,
    outputDir: typeof obj.outputDir === 'string' ? obj.outputDir : '',
    allowedUploadDirs: Array.isArray(obj.allowedUploadDirs)
      ? obj.allowedUploadDirs
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
      : [],
  };
}

export async function loadMcpConfig(): Promise<McpConfig> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.MCP_CONFIG);
    if (!raw) return { ...DEFAULT_MCP_CONFIG };
    return normalizeMcpConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_MCP_CONFIG };
  }
}

export async function saveMcpConfig(config: McpConfig): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEYS.MCP_CONFIG, JSON.stringify(config));
}
