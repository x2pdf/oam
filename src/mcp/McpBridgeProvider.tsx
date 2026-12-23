import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useAppContext } from '../context/AppContext';
import { useThemePreference } from '../context/ThemeContext';
import { DEFAULT_MCP_CONFIG, loadMcpConfig, saveMcpConfig } from './config';
import { executeMcpTool, type McpRuntimeDeps } from './handlers';
import { McpApprovalModal } from './McpApprovalModal';
import {
  loadMcpAuditLog,
  recordMcpAudit,
  summarizeMcpArgs,
  summarizeMcpResult,
} from './auditLog';
import {
  isTauriDesktop,
  type McpConfig,
  type McpServerStatus,
  type McpToolCallEvent,
} from './types';

interface McpContextValue {
  supported: boolean;
  config: McpConfig;
  status: McpServerStatus | null;
  busy: boolean;
  error: string | null;
  refreshStatus: () => Promise<void>;
  updateConfig: (patch: Partial<McpConfig>) => Promise<void>;
  regenerateToken: () => Promise<void>;
}

const McpContext = createContext<McpContextValue | undefined>(undefined);

export const McpBridgeProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const supported = isTauriDesktop();
  const { state } = useAppContext();
  const { themeMode, setThemeMode, fontScale, setFontScale } = useThemePreference();

  const [config, setConfig] = useState<McpConfig>(DEFAULT_MCP_CONFIG);
  const [status, setStatus] = useState<McpServerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep latest reactive values in refs so the Tauri event listener never uses stale closures.
  const configRef = useRef(config);
  configRef.current = config;
  const stateRef = useRef(state);
  stateRef.current = state;
  const themeModeRef = useRef(themeMode);
  themeModeRef.current = themeMode;
  const fontScaleRef = useRef(fontScale);
  fontScaleRef.current = fontScale;
  const setThemeModeRef = useRef(setThemeMode);
  setThemeModeRef.current = setThemeMode;
  const setFontScaleRef = useRef(setFontScale);
  setFontScaleRef.current = setFontScale;

  const refreshStatus = useCallback(async () => {
    if (!supported) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const next = await invoke<McpServerStatus>('mcp_get_status');
      setStatus(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [supported]);

  const applyServerState = useCallback(
    async (nextConfig: McpConfig): Promise<McpConfig> => {
      if (!supported) return nextConfig;
      const { invoke } = await import('@tauri-apps/api/core');
      if (nextConfig.enabled) {
        const nextStatus = await invoke<McpServerStatus>('mcp_start', {
          port: nextConfig.port,
          token: nextConfig.token || null,
          outputDir: nextConfig.outputDir || null,
          allowedUploadDirs: nextConfig.allowedUploadDirs,
        });
        setStatus(nextStatus);
        const synced: McpConfig = {
          ...nextConfig,
          port: nextStatus.port,
          token: nextStatus.token,
          outputDir: nextStatus.outputDir,
          allowedUploadDirs: nextStatus.allowedUploadDirs,
        };
        return synced;
      } else {
        await invoke<McpServerStatus>('mcp_set_upload_dirs', {
          dirs: nextConfig.allowedUploadDirs,
        }).catch(() => {});
        const nextStatus = await invoke<McpServerStatus>('mcp_stop');
        setStatus(nextStatus);
        const synced: McpConfig = {
          ...nextConfig,
          token: nextConfig.token || nextStatus.token,
          outputDir: nextConfig.outputDir || nextStatus.outputDir,
          allowedUploadDirs: nextStatus.allowedUploadDirs,
        };
        return synced;
      }
    },
    [supported],
  );

  // Initialize on desktop mount.
  useEffect(() => {
    if (!supported) return;
    let cancelled = false;

    void (async () => {
      try {
        await loadMcpAuditLog();
        const loaded = await loadMcpConfig();
        if (cancelled) return;
        setConfig(loaded);
        const synced = await applyServerState(loaded);
        if (cancelled) return;
        setConfig(synced);
        await saveMcpConfig(synced);
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
          await refreshStatus();
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [supported, applyServerState, refreshStatus]);

  // Listen to Rust MCP tool-call events and reply via `mcp_respond`.
  useEffect(() => {
    if (!supported) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;

    const deps: McpRuntimeDeps = {
      getConfig: () => configRef.current,
      getProfile: () => stateRef.current.profile,
      getArProfile: () => stateRef.current.arProfile,
      getSubscriptions: () => stateRef.current.subscriptions,
      getFavoriteCount: () => stateRef.current.favorites.length,
      getDraftCount: () => stateRef.current.drafts.length,
      getThemeMode: () => themeModeRef.current,
      setThemeMode: (mode) => setThemeModeRef.current(mode),
      getFontScale: () => fontScaleRef.current,
      setFontScale: (scale) => setFontScaleRef.current(scale),
    };

    void (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const { invoke } = await import('@tauri-apps/api/core');
      if (disposed) return;

      unlisten = await listen<McpToolCallEvent>('mcp:tool-call', async (event) => {
        const { requestId, name, arguments: args } = event.payload;
        const startedAt = Date.now();
        const argsSummary = summarizeMcpArgs(args);
        try {
          const result = await executeMcpTool(name, args ?? {}, deps);
          const durationMs = Date.now() - startedAt;
          const resultObj =
            result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
          const outcome =
            resultObj?.status === 'pending_approval' ? 'pending_approval' : 'ok';
          recordMcpAudit({
            tool: name,
            outcome,
            durationMs,
            argsSummary,
            summary: summarizeMcpResult(result),
          });
          await invoke('mcp_respond', {
            requestId,
            ok: true,
            contentJson: JSON.stringify(result, null, 2),
            errorMessage: null,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          recordMcpAudit({
            tool: name,
            outcome: 'error',
            durationMs: Date.now() - startedAt,
            argsSummary,
            summary: message.slice(0, 200),
          });
          await invoke('mcp_respond', {
            requestId,
            ok: false,
            contentJson: '',
            errorMessage: message,
          });
        }
      });
    })();

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [supported]);

  const updateConfig = useCallback(
    async (patch: Partial<McpConfig>) => {
      if (!supported) return;
      setBusy(true);
      setError(null);
      try {
        const candidate: McpConfig = { ...configRef.current, ...patch };
        const needsServerSync =
          patch.enabled !== undefined ||
          patch.port !== undefined ||
          patch.token !== undefined ||
          patch.outputDir !== undefined ||
          patch.allowedUploadDirs !== undefined;

        const finalConfig = needsServerSync
          ? await applyServerState(candidate)
          : candidate;

        setConfig(finalConfig);
        await saveMcpConfig(finalConfig);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        await refreshStatus();
      } finally {
        setBusy(false);
      }
    },
    [supported, applyServerState, refreshStatus],
  );

  const regenerateToken = useCallback(async () => {
    if (!supported) return;
    setBusy(true);
    setError(null);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const nextStatus = await invoke<McpServerStatus>('mcp_regenerate_token');
      setStatus(nextStatus);
      const nextConfig: McpConfig = {
        ...configRef.current,
        token: nextStatus.token,
      };
      setConfig(nextConfig);
      await saveMcpConfig(nextConfig);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [supported]);

  const value = useMemo<McpContextValue>(
    () => ({
      supported,
      config,
      status,
      busy,
      error,
      refreshStatus,
      updateConfig,
      regenerateToken,
    }),
    [supported, config, status, busy, error, refreshStatus, updateConfig, regenerateToken],
  );

  return (
    <McpContext.Provider value={value}>
      {children}
      {supported ? <McpApprovalModal /> : null}
    </McpContext.Provider>
  );
};

export function useMcp(): McpContextValue {
  const ctx = useContext(McpContext);
  if (!ctx) {
    throw new Error('useMcp must be used within a McpBridgeProvider');
  }
  return ctx;
}
