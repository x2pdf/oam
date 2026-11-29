import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import {
  probeUploadNetwork,
  UPLOAD_NETWORK_REFRESH_MS,
  type UploadNetworkProbeResult,
} from '../networkProbe';

export type UploadNetworkStatus =
  | { kind: 'checking' }
  | { kind: 'ready'; result: UploadNetworkProbeResult };

type UseUploadNetworkStatusResult = {
  status: UploadNetworkStatus;
  refreshing: boolean;
  refresh: () => void;
};

/**
 * Probes gateway latency while the screen is focused and the app is active.
 * `paused` is true during an upload so the probe does not compete for bandwidth.
 */
export function useUploadNetworkStatus(paused: boolean): UseUploadNetworkStatusResult {
  const [status, setStatus] = useState<UploadNetworkStatus>({ kind: 'checking' });
  const [refreshing, setRefreshing] = useState(false);

  const pausedRef = useRef(paused);
  const focusedRef = useRef(false);
  // Treat an unknown initial state as active so the first probe still runs.
  const appActiveRef = useRef(AppState.currentState !== 'background');
  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);

  const runProbe = useCallback(async () => {
    if (pausedRef.current || !focusedRef.current || !appActiveRef.current) return;

    const runId = ++runIdRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRefreshing(true);

    try {
      const result = await probeUploadNetwork({ signal: controller.signal });
      if (runId === runIdRef.current && !controller.signal.aborted) {
        setStatus({ kind: 'ready', result });
      }
    } catch {
      // Aborts are expected when the screen blurs, the app backgrounds, or an upload starts.
    } finally {
      if (runId === runIdRef.current) {
        setRefreshing(false);
      }
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      void runProbe();

      const interval = setInterval(() => {
        if (appActiveRef.current && !pausedRef.current) {
          void runProbe();
        }
      }, UPLOAD_NETWORK_REFRESH_MS);

      const subscription = AppState.addEventListener('change', (next) => {
        appActiveRef.current = next === 'active';
        if (next === 'active') {
          void runProbe();
        }
      });

      return () => {
        focusedRef.current = false;
        clearInterval(interval);
        subscription.remove();
        runIdRef.current++;
        abortRef.current?.abort();
        abortRef.current = null;
        setRefreshing(false);
      };
    }, [runProbe]),
  );

  useEffect(() => {
    pausedRef.current = paused;
    if (paused) {
      runIdRef.current++;
      abortRef.current?.abort();
      abortRef.current = null;
      setRefreshing(false);
      return;
    }
    if (focusedRef.current && appActiveRef.current) {
      void runProbe();
    }
  }, [paused, runProbe]);

  const refresh = useCallback(() => {
    if (pausedRef.current) return;
    void runProbe();
  }, [runProbe]);

  return { status, refreshing, refresh };
}
