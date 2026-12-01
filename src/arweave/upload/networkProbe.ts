import { orderedArweaveGateways } from '../gateway';
import { logUpload } from './uploadLogger';

/** Latency tiers for the upload status card. These are HTTP round-trip times, not bandwidth. */
export type UploadNetworkTier = 'excellent' | 'good' | 'fair' | 'poor' | 'offline';

export const UPLOAD_NETWORK_EXCELLENT_MS = 500;
export const UPLOAD_NETWORK_GOOD_MS = 1500;
export const UPLOAD_NETWORK_FAIR_MS = 3000;
export const UPLOAD_NETWORK_UNSTABLE_JITTER_MS = 500;

export const UPLOAD_NETWORK_PROBE_SAMPLES = 3;
export const UPLOAD_NETWORK_PROBE_TIMEOUT_MS = 5000;
export const UPLOAD_NETWORK_PROBE_GAP_MS = 100;
/** Re-check while the upload screen is focused; uploads are paused while one is running. */
export const UPLOAD_NETWORK_REFRESH_MS = 45_000;
/** Probe every gateway the uploader can try, so the fastest candidate is never missed. */
export const UPLOAD_NETWORK_PROBE_GATEWAYS = 6;

export type GatewayLatencyProbe = {
  gateway: string;
  samples: number[];
  medianMs: number | null;
  jitterMs: number | null;
};

export type UploadNetworkProbeResult = {
  tier: UploadNetworkTier;
  latencyMs: number | null;
  jitterMs: number | null;
  unstable: boolean;
  reachableGateways: number;
  checkedGateways: number;
  checkedAt: number;
  /** Fastest reachable gateway; uploads should use it, not just display it. */
  bestGateway: string | null;
};

export type UploadNetworkProbeOptions = {
  gateways?: string[];
  samples?: number;
  sampleTimeoutMs?: number;
  sampleGapMs?: number;
  signal?: AbortSignal;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
};

class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = 'RequestTimeoutError';
  }
}

function abortError(): Error {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

/** Bounds the whole request, including body reads that some platforms do not abort promptly. */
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
  // If the timeout wins the race, the aborted request may still reject later.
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

export function classifyUploadLatency(latencyMs: number | null): UploadNetworkTier {
  if (latencyMs === null || !Number.isFinite(latencyMs) || latencyMs < 0) return 'offline';
  if (latencyMs <= UPLOAD_NETWORK_EXCELLENT_MS) return 'excellent';
  if (latencyMs <= UPLOAD_NETWORK_GOOD_MS) return 'good';
  if (latencyMs <= UPLOAD_NETWORK_FAIR_MS) return 'fair';
  return 'poor';
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function measureGatewaySample(
  gateway: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  now: () => number,
): Promise<number> {
  const startedAt = now();
  await runWithTimeout(timeoutMs, signal, async (requestSignal) => {
    const response = await fetch(`${gateway}info`, { signal: requestSignal });
    if (!response.ok) {
      throw new Error(`Gateway info request failed with status ${response.status}`);
    }
    // Consume the body so the sample includes the full round trip.
    await response.text();
  });
  return now() - startedAt;
}

/** Probes one gateway with several samples; failed samples are ignored. */
export async function probeGatewayLatency(
  gateway: string,
  options: UploadNetworkProbeOptions = {},
): Promise<GatewayLatencyProbe> {
  const sampleCount = Math.max(1, options.samples ?? UPLOAD_NETWORK_PROBE_SAMPLES);
  const timeoutMs = options.sampleTimeoutMs ?? UPLOAD_NETWORK_PROBE_TIMEOUT_MS;
  const gapMs = options.sampleGapMs ?? UPLOAD_NETWORK_PROBE_GAP_MS;
  const now = options.now ?? Date.now;
  const samples: number[] = [];

  for (let index = 0; index < sampleCount; index++) {
    if (options.signal?.aborted) throw abortError();
    try {
      samples.push(await measureGatewaySample(gateway, timeoutMs, options.signal, now));
    } catch (error) {
      // An external abort is not a gateway failure; stop the whole probe.
      if (options.signal?.aborted) throw error;
    }
    if (index < sampleCount - 1) {
      await delay(gapMs, options.signal);
    }
  }

  if (samples.length === 0) {
    return { gateway, samples, medianMs: null, jitterMs: null };
  }
  return {
    gateway,
    samples,
    medianMs: median(samples),
    jitterMs: Math.max(...samples) - Math.min(...samples),
  };
}

function offlineResult(checkedGateways: number, checkedAt: number): UploadNetworkProbeResult {
  return {
    tier: 'offline',
    latencyMs: null,
    jitterMs: null,
    unstable: false,
    reachableGateways: 0,
    checkedGateways,
    checkedAt,
    bestGateway: null,
  };
}

/**
 * Probes the first few gateways serially and reports the best one. Serial
 * probes avoid making the gateways compete with each other, which would inflate
 * the very latency being measured. Uploads fail over between gateways, so the
 * fastest reachable gateway is the most useful estimate of the connection.
 */
export async function probeUploadNetwork(
  options: UploadNetworkProbeOptions = {},
): Promise<UploadNetworkProbeResult> {
  const gateways = (options.gateways ?? orderedArweaveGateways(UPLOAD_NETWORK_PROBE_GATEWAYS))
    .slice(0, UPLOAD_NETWORK_PROBE_GATEWAYS);
  const now = options.now ?? Date.now;

  if (gateways.length === 0) {
    logUpload('network', 'upload network probe skipped: no gateways');
    return offlineResult(0, now());
  }

  const probes: GatewayLatencyProbe[] = [];
  for (const gateway of gateways) {
    const probe = await probeGatewayLatency(gateway, options);
    probes.push(probe);
    logUpload('network', 'gateway latency probe', {
      gateway,
      medianMs: probe.medianMs,
      jitterMs: probe.jitterMs,
    });
  }
  const reachable = probes.filter(
    (probe): probe is GatewayLatencyProbe & { medianMs: number; jitterMs: number } =>
      probe.medianMs !== null && probe.jitterMs !== null,
  );

  if (reachable.length === 0) {
    logUpload('network', 'upload network probe finished offline', {
      checkedGateways: gateways.length,
    });
    return offlineResult(gateways.length, now());
  }

  const best = reachable.reduce((current, candidate) =>
    candidate.medianMs < current.medianMs ? candidate : current,
  );
  const latencyMs = Math.round(best.medianMs);
  const jitterMs = Math.round(best.jitterMs);
  const tier = classifyUploadLatency(best.medianMs);
  logUpload('network', 'upload network probe finished', {
    tier,
    latencyMs,
    jitterMs,
    unstable: jitterMs > UPLOAD_NETWORK_UNSTABLE_JITTER_MS,
    reachableGateways: reachable.length,
    checkedGateways: gateways.length,
    bestGateway: best.gateway,
  });

  return {
    tier,
    latencyMs,
    jitterMs,
    unstable: jitterMs > UPLOAD_NETWORK_UNSTABLE_JITTER_MS,
    reachableGateways: reachable.length,
    checkedGateways: gateways.length,
    checkedAt: now(),
    bestGateway: best.gateway,
  };
}
