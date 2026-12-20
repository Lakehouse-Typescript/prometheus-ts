import { afterEach, expect, test, vi } from 'vitest';
import { AlertmanagerNotifier } from '../src/notifier/index.js';
import type { AlertStatus } from '../src/rules/manager.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function alert(instance: string): AlertStatus {
  return {
    name: 'Latency', state: 'firing',
    labels: { alertname: 'Latency', instance }, annotations: {},
    activeAt: 1_700_000_000_000, firedAt: 1_700_000_000_000,
    value: 1, evaluationIntervalMs: 30_000,
    generatorURL: 'http://localhost/graph?g0.expr=up',
  };
}

test('resends each alert per destination after the delay and sends resolutions immediately', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  const notifier = new AlertmanagerNotifier(
    [], {}, [], 1_000, process.cwd(), 60_000,
  );
  const endpoints = [
    { url: 'http://one.example/api/v2/alerts', timeoutMs: 1_000 },
    { url: 'http://two.example/api/v2/alerts', timeoutMs: 1_000 },
  ];
  const requests: Array<{
    url: string; body: Array<Record<string, unknown>>;
  }> = [];
  let failSecond = true;
  const settings = new Map(endpoints.map(({ url }) => [url, {
    client: {
      close: async () => undefined,
      request: async (target: string, options: { body: Buffer }) => {
        requests.push({
          url: target,
          body: JSON.parse(options.body.toString()) as
            Array<Record<string, unknown>>,
        });
        if (target.includes('two') && failSecond) {
          return new Response('unavailable', { status: 503 });
        }
        return new Response(null, { status: 200 });
      },
    },
  }]));
  const internal = notifier as unknown as {
    endpoints: typeof endpoints;
    requestSettings: typeof settings;
    sendCurrentAlerts(signal: AbortSignal): Promise<void>;
  };
  internal.endpoints = endpoints;
  internal.requestSettings = settings;
  const send = () => internal.sendCurrentAlerts(new AbortController().signal);

  notifier.update([alert('a')], Date.now());
  await send();
  expect(requests.map(({ url }) => url))
    .toEqual(endpoints.map(({ url }) => url));
  expect(requests[0]?.body[0]).toMatchObject({
    generatorURL: 'http://localhost/graph?g0.expr=up',
    endsAt: new Date(Date.now() + 240_000).toISOString(),
  });
  expect(requests[0]?.body[0]).not.toHaveProperty('validityMs');

  failSecond = false;
  await send();
  expect(requests.slice(2).map(({ url }) => url)).toEqual([endpoints[1]!.url]);
  await send();
  expect(requests).toHaveLength(3);

  notifier.update([alert('a'), alert('b')], Date.now());
  await send();
  expect(requests.slice(3).map(({ body }) => body.length)).toEqual([1, 1]);
  expect(requests[3]?.body[0]).toMatchObject({ labels: { instance: 'b' } });

  notifier.update([], Date.now());
  await send();
  expect(requests.slice(5).map(({ body }) => body.length)).toEqual([2, 2]);
  vi.setSystemTime(Date.now() + 60_000);
  await send();
  expect(requests.slice(7).map(({ body }) => body.length)).toEqual([2, 2]);
  await notifier.stop();
});
