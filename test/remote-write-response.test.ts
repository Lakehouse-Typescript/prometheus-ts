import { afterEach, expect, test, vi } from 'vitest';
import type { RemoteWriteConfig } from '../src/config/index.js';
import type { QueuedRequest, RemoteResponse } from
  '../src/remote/write-manager-types.js';
import {
  responseResult, retryAfterMs, waitForRetry,
} from '../src/remote/write-manager-utils.js';

afterEach(() => {vi.restoreAllMocks();});

const config = { queueConfig: { retryOnHttp429: true } } as RemoteWriteConfig;
const queued: QueuedRequest = {
  id: 'request', body: Buffer.alloc(0), samples: 2, histograms: 1,
  exemplars: 3, protobufMessage: 'io.prometheus.write.v2.Request', mode: 'none',
};

function response(
  statusCode: number,
  headers: Record<string, string | undefined> = {},
): RemoteResponse {
  return { statusCode, headers, body: '' };
}

test('interprets written counts and asynchronous acceptance', () => {
  const samples = 'x-prometheus-remote-write-samples-written';
  const histograms = 'x-prometheus-remote-write-histograms-written';
  const exemplars = 'x-prometheus-remote-write-exemplars-written';
  expect(responseResult(config, queued, response(202)))
    .toMatchObject({ success: true, permanent: false });
  expect(responseResult(config, queued, response(200)))
    .toMatchObject({ success: false, permanent: true });
  expect(responseResult(config, queued, response(200, {
    [samples]: '2', [histograms]: '1', [exemplars]: '2',
  }))).toMatchObject({ success: true, droppedExemplars: 1 });
  expect(responseResult(config, queued, response(200, {
    [samples]: '1', [histograms]: '1',
  }))).toMatchObject({ success: true, droppedSamples: 1 });
  for (const headers of [
    { [samples]: '3', [histograms]: '1' },
    { [samples]: '2', [histograms]: 'invalid' },
    { [samples]: '2', [histograms]: '1', [exemplars]: '4' },
    { [samples]: '2', [histograms]: '1', [exemplars]: 'invalid' },
  ]) {
    expect(responseResult(config, queued, response(200, headers)))
      .toMatchObject({ success: false, permanent: false });
  }
});

test('applies retry timing and cancellation', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_000);
  expect(retryAfterMs('1.25')).toBe(1_250);
  expect(retryAfterMs(new Date(2_000).toUTCString())).toBe(1_000);
  expect(retryAfterMs(new Date(0).toUTCString())).toBe(0);
  expect(retryAfterMs('invalid')).toBeUndefined();
  expect(responseResult(config, queued, response(429, {
    'retry-after': '2',
  }))).toMatchObject({ success: false, permanent: false, retryAfterMs: 2_000 });
  expect(responseResult(config, queued, response(400)))
    .toMatchObject({ success: false, permanent: true });
  const controller = new AbortController();
  const waiting = waitForRetry(60_000, controller.signal);
  controller.abort();
  await waiting;
  await waitForRetry(60_000, controller.signal);
});
