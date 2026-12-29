import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { OtlpMetricsReceiver } from '../src/otlp/index.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { ScrapeManager } from '../src/scrape/manager.js';
import {
  closeHttpServer, createPrometheusHttpServer, listen,
} from '../src/server/http.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

const traceId = '000102030405060708090a0b0c0d0e0f';
const spanId = '0011223344556677';
const point = {
  timeUnixNano: '1700000001000000000',
  count: '1',
  sum: 0.5,
  explicitBounds: [0.1, 0.5],
  bucketCounts: ['0', '1', '0'],
  exemplars: [{
    traceId, spanId, timeUnixNano: '1700000000125000000', asDouble: 0.5,
    filteredAttributes: [{
      key: 'detail', value: { stringValue: 'a'.repeat(100) },
    }],
  }],
};
const metric = {
  name: 'checkout.duration', unit: 's',
  histogram: { aggregationTemporality: 2, dataPoints: [point] },
};
const json = JSON.stringify({
  resourceMetrics: [{ scopeMetrics: [{ metrics: [metric] }] }],
});

// The same request serialized by opentelemetry-typescript's Protobuf codec.
const protobuf = Buffer.from(
  'Co4CEosCEogCChFjaGVja291dC5kdXJhdGlvbhoBc0rvAQrqARkAysRx/pyXFyEB' +
  'AAAAAAAAACkAAAAAAADgPzIYAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAOhCamZmZ' +
  'mZm5PwAAAAAAAOA/QqABEUBZnT3+nJcXGQAAAAAAAOA/IggAESIzRFVmdyoQAAEC' +
  'AwQFBgcICQoLDA0ODzpwCgZkZXRhaWwSZgpkYWFhYWFhYWFhYWFhYWFhYWFhYWFh' +
  'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFh' +
  'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYRAC',
  'base64',
);

async function withServer(
  directory: string,
  run: (origin: string) => Promise<void>,
) {
  const database = await TimeSeriesDatabase.open({
    directory, maxExemplars: 8,
  });
  const config = parsePrometheusConfig({});
  const server = createPrometheusHttpServer({
    database, config, queryEngine: new PromQLQueryEngine(database),
    scrapeManager: new ScrapeManager(config, database),
    enableOtlpReceiver: true, enableExemplarStorage: true,
    otlpReceiver: new OtlpMetricsReceiver(database),
  });
  try {
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP listener');
    }
    await run(`http://127.0.0.1:${address.port}/api/v1`);
  } finally {
    try {await closeHttpServer(server);}
    finally {await database.close();}
  }
}

const query = 'checkout_duration_seconds_bucket';

async function checkSeries(origin: string) {
  const time = '1700000001';
  const start = '1700000000.125';
  const selector = encodeURIComponent(`${query}{le="0.5"}`);
  const samples = await fetch(`${origin}/query?query=${selector}&time=${time}`);
  expect(samples.status).toBe(200);
  expect((await samples.json()).data.result).toEqual([{
    metric: { __name__: query, le: '0.5' }, value: [Number(time), '1'],
  }]);

  // The exemplar is earlier than the sample. Both time bounds are inclusive.
  const params = new URLSearchParams({ query, start, end: start });
  const links = await fetch(`${origin}/query_exemplars?${params}`);
  expect(links.status).toBe(200);
  expect((await links.json()).data).toEqual([{
    seriesLabels: { __name__: query, le: '0.5' },
    exemplars: [{
      labels: { trace_id: traceId, span_id: spanId },
      value: '0.5', timestamp: Number(start),
    }],
  }]);
}

for (const [type, body] of [
  ['application/json', json],
  ['application/x-protobuf', protobuf],
] as const) {
  test(`${type} retains trace links across histogram WAL replay`, async () => {
    const path = await mkdtemp(join(tmpdir(), 'prometheus-otlp-'));
    try {
      await withServer(path, async (origin) => {
        const response = await fetch(`${origin}/otlp/v1/metrics`, {
          method: 'POST', headers: { 'content-type': type }, body,
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(type === 'application/json'
          ? '{}'
          : '');
        await checkSeries(origin);
      });
      await withServer(path, checkSeries);
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  });
}
