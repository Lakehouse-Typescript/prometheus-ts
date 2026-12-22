import { createServer, type Server } from 'node:http';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { AlertmanagerNotifier } from '../src/notifier/index.js';
import type { AlertStatus } from '../src/rules/manager.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) =>
    new Promise<void>((resolve) => server.close(() => resolve()))));
});

function alert(index: number): AlertStatus {
  return {
    name: 'Latency', state: 'firing',
    labels: { alertname: 'Latency', instance: String(index) },
    annotations: { summary: `Latency on instance ${index}` },
    activeAt: 1_700_000_000_000, firedAt: undefined, value: 1,
  };
}

test('discards obsolete asynchronous updates while resolving alerts',
  async () => {
    const notifier = new AlertmanagerNotifier([]);
    const alerts = Array.from({ length: 4_100 }, (_, index) => alert(index));
    notifier.update(alerts, 1_700_000_001_000);
    const resolving = notifier.updateAsync([], 1_700_000_002_000);
    await yieldToEventLoop();
    notifier.update([alert(9_999)], 1_700_000_003_000);
    await resolving;
    expect(notifier.getMetrics()).toMatchObject({ activeAlerts: 1 });
    await notifier.updateAsync([], 1_700_000_004_000);
    expect(notifier.getMetrics()).toMatchObject({
      activeAlerts: 0, resolvedAlerts: 4_101,
    });
    const retaining = notifier.updateAsync([], 1_700_000_005_000);
    await yieldToEventLoop();
    notifier.update([alert(1)], 1_700_000_006_000);
    await retaining;
    expect(notifier.getMetrics()).toMatchObject({
      activeAlerts: 1, resolvedAlerts: 4_100,
    });
    await notifier.stop();
  });

test('sends complete alert payloads in bounded requests', async () => {
  const payloads: Array<Array<{ labels: { instance: string } }>> = [];
  let receive!: () => void;
  const received = new Promise<void>((resolve) => { receive = resolve; });
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {chunks.push(Buffer.from(chunk));}
    payloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (payloads.flat().length === 1_100) {receive();}
    response.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {throw new Error('No address');}
  const config = parsePrometheusConfig({ alerting: { alertmanagers: [{
    static_configs: [{ targets: [`127.0.0.1:${address.port}`] }],
  }] } });
  const notifier = new AlertmanagerNotifier(config.alertmanagerConfigs);
  const alerts = Array.from({ length: 1_100 }, (_, index) => alert(index));
  try {
    await notifier.updateAsync(alerts, 1_700_000_001_000);
    await notifier.start();
    await received;
    expect(payloads.map((payload) => payload.length)).toEqual([256, 256, 256,
      256, 76]);
    expect(payloads.flat()[1_099]?.labels.instance).toBe('1099');
  } finally {
    await notifier.stop();
  }
});

test.each(['active', 'resolved'] as const)(
  'finishes a superseded %s delivery snapshot', async (kind) => {
    const notifier = new AlertmanagerNotifier([]);
    const request = vi.fn(async () => new Response(null, { status: 200 }));
    const endpoint = {
      url: 'http://alerts.example/api/v2/alerts', timeoutMs: 1_000,
    };
    const internal = notifier as unknown as {
      endpoints: readonly typeof endpoint[];
      requestSettings: Map<string, { client: {
        request: typeof request; close: () => Promise<void>;
      } }>;
      sendCurrentAlerts(signal: AbortSignal): Promise<void>;
    };
    internal.endpoints = [endpoint];
    internal.requestSettings.set(endpoint.url, {
      client: { request, close: async () => undefined },
    });
    const alerts = Array.from({ length: 1_025 }, (_, index) => alert(index));
    try {
      notifier.update(alerts, 1_700_000_001_000);
      if (kind === 'resolved') {notifier.update([], 1_700_000_002_000);}
      const sending = internal.sendCurrentAlerts(new AbortController().signal);
      notifier.update([alert(9_999)], 1_700_000_003_000);
      await sending;
      expect(request).toHaveBeenCalledTimes(5);
      await internal.sendCurrentAlerts(AbortSignal.abort());
      expect(request).toHaveBeenCalledTimes(5);
      await internal.sendCurrentAlerts(new AbortController().signal);
      const expectedRequests = kind === 'active' ? 10 : 6;
      expect(request).toHaveBeenCalledTimes(expectedRequests);
      expect(notifier.getMetrics().sent).toBe(expectedRequests);
    } finally {
      await notifier.stop();
    }
  },
);
