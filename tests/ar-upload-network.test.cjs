const assert = require('node:assert/strict');
const test = require('node:test');
const loadTypeScript = require('./helpers/load-typescript.cjs');
const uploadLogger = require('./helpers/upload-logger-mock.cjs');

function loadNetworkModule(fetchImpl) {
  return loadTypeScript('src/arweave/upload/networkProbe.ts', {
    imports: {
      '../gateway': {
        orderedArweaveGateways: (limit) => [
          'https://a.test/', 'https://b.test/', 'https://c.test/',
          'https://d.test/', 'https://e.test/', 'https://f.test/',
        ].slice(0, limit),
      },
      './uploadLogger': uploadLogger,
    },
    globals: { fetch: fetchImpl },
  });
}

function response() {
  return { ok: true, status: 200, text: async () => '{"info":"ok"}' };
}

test('latency tiers use HTTP RTT thresholds', () => {
  const { classifyUploadLatency } = loadNetworkModule(async () => response());
  assert.equal(classifyUploadLatency(null), 'offline');
  assert.equal(classifyUploadLatency(-1), 'offline');
  assert.equal(classifyUploadLatency(0), 'excellent');
  assert.equal(classifyUploadLatency(500), 'excellent');
  assert.equal(classifyUploadLatency(501), 'good');
  assert.equal(classifyUploadLatency(1500), 'good');
  assert.equal(classifyUploadLatency(1501), 'fair');
  assert.equal(classifyUploadLatency(3000), 'fair');
  assert.equal(classifyUploadLatency(3001), 'poor');
});

test('gateway probe takes the median of several samples and measures jitter', async () => {
  let now = 1000;
  const delays = [100, 300, 200, 400];
  let index = 0;
  const urls = [];
  const api = loadNetworkModule(async (url) => {
    urls.push(url);
    now += delays[index++];
    return response();
  });

  const probe = await api.probeGatewayLatency('https://a.test/', {
    samples: 3,
    sampleGapMs: 0,
    now: () => now,
  });

  assert.deepEqual(urls, [
    'https://a.test/info',
    'https://a.test/info',
    'https://a.test/info',
  ]);
  assert.deepEqual([...probe.samples], [100, 300, 200]);
  assert.equal(probe.medianMs, 200);
  assert.equal(probe.jitterMs, 200);
});

test('probe reports the fastest reachable gateway and flags unstable jitter', async () => {
  let now = 0;
  const latencyByGateway = {
    'https://a.test/info': [220, 230, 225],
    'https://b.test/info': [80, 700, 90],
  };
  const apiState = { count: {} };
  const api = loadNetworkModule(async (url) => {
    const samples = latencyByGateway[url];
    if (!samples) return { ok: false, status: 404 };
    const index = (apiState.count[url] = (apiState.count[url] ?? 0) + 1) - 1;
    now += samples[index % samples.length];
    return response();
  });

  const result = await api.probeUploadNetwork({
    gateways: ['https://a.test/', 'https://b.test/'],
    samples: 3,
    sampleGapMs: 0,
    now: () => now,
  });

  // The best median is gateway A (~225ms); B's median (~90ms) wins, but its jitter is high.
  assert.equal(result.tier, 'excellent');
  assert.equal(result.latencyMs, 90);
  assert.equal(result.jitterMs, 620);
  assert.equal(result.unstable, true);
  assert.equal(result.reachableGateways, 2);
  assert.equal(result.checkedGateways, 2);
  assert.equal(result.bestGateway, 'https://b.test/');
});

test('timeouts and unreachable gateways produce an offline card state', async () => {
  const api = loadNetworkModule(async () => ({ ok: false, status: 503 }));
  const unreachable = await api.probeUploadNetwork({
    gateways: ['https://a.test/', 'https://b.test/'],
    samples: 1,
    sampleGapMs: 0,
  });
  assert.equal(unreachable.tier, 'offline');
  assert.equal(unreachable.latencyMs, null);
  assert.equal(unreachable.unstable, false);
  assert.equal(unreachable.checkedGateways, 2);

  const stalled = loadNetworkModule(() => new Promise(() => {}));
  const timedOut = await stalled.probeUploadNetwork({
    gateways: ['https://a.test/'],
    samples: 1,
    sampleTimeoutMs: 10,
    sampleGapMs: 0,
  });
  assert.equal(timedOut.tier, 'offline');
});

test('an external abort stops the probe', async () => {
  const controller = new AbortController();
  const api = loadNetworkModule((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  }));

  const pending = api.probeUploadNetwork({
    gateways: ['https://a.test/'],
    samples: 3,
    sampleGapMs: 0,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, (error) => /abort/i.test(error.message));
});

test('probe uses the configured gateway order by default', async () => {
  const urls = [];
  const api = loadNetworkModule(async (url) => {
    urls.push(url);
    return response();
  });
  await api.probeUploadNetwork({ samples: 1, sampleGapMs: 0 });
  assert.deepEqual(urls, [
    'https://a.test/info',
    'https://b.test/info',
    'https://c.test/info',
    'https://d.test/info',
    'https://e.test/info',
    'https://f.test/info',
  ]);
});
