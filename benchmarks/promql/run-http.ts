import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parsePrometheusConfig } from '../../src/config/index.js';
import { normalizeLabels } from '../../src/model/labels.js';
import { createSample } from '../../src/model/sample.js';
import { PromQLQueryEngine } from '../../src/promql/engine.js';
import {
  createPrometheusHttpServer,
  type PrometheusHttpServerOptions,
} from '../../src/server/http.js';
import { TimeSeriesDatabase } from '../../src/tsdb/database.js';

const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-http-bench-'));
const database = await TimeSeriesDatabase.open({ directory });
const engine = new PromQLQueryEngine(database);
const server = createPrometheusHttpServer({
  database,
  queryEngine: engine,
  config: parsePrometheusConfig({}),
  scrapeManager: {} as PrometheusHttpServerOptions['scrapeManager'],
});
const seriesCount = 1_000;
const sampleCount = 60;
const interval = 15_000;
const end = Date.now();
const start = end - (sampleCount - 1) * interval;

function median(values: readonly number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

async function measure(operation: () => Promise<unknown>): Promise<number> {
  for (let index = 0; index < 3; index += 1) {
    await operation();
  }
  const durations: number[] = [];
  for (let index = 0; index < 9; index += 1) {
    const before = performance.now();
    await operation();
    durations.push(performance.now() - before);
  }
  return median(durations);
}

try {
  const labels = Array.from({ length: seriesCount }, (_, index) =>
    normalizeLabels([
      { name: '__name__', value: 'requests_total' },
      { name: 'instance', value: `instance-${index}` },
      { name: 'job', value: index % 2 ? 'api' : 'worker' },
    ]),
  );
  for (let index = 0; index < sampleCount; index += 1) {
    await database.append(
      labels.map((seriesLabels, series) =>
        createSample({
          labels: seriesLabels,
          timestamp: start + index * interval,
          value: series + index,
        }),
      ),
    );
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP listener');
  }
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const workloads = [
    { query: 'sum by (job) (requests_total)', range: false },
    { query: 'rate(requests_total[5m])', range: false },
    { query: 'sum by (job) (rate(requests_total[5m]))', range: true },
  ];
  for (const { query, range } of workloads) {
    const params = new URLSearchParams({ query });
    if (range) {
      params.set('start', String(start / 1_000));
      params.set('end', String(end / 1_000));
      params.set('step', String(interval / 1_000));
    } else {
      params.set('time', String(end / 1_000));
    }
    const direct = () =>
      range
        ? engine.evaluateRangeAsync(query, start, end, interval)
        : engine.evaluateAsync(query, end);
    const http = async () => {
      const route = range ? 'query_range' : 'query';
      const response = await fetch(`${base}/${route}?${params}`);
      const body = await response.text();
      if (!response.ok) {
        throw new Error(body);
      }
      return body;
    };
    const directMs = await measure(direct);
    const httpMs = await measure(http);
    console.log(
      JSON.stringify({
        query,
        range,
        directMs,
        httpMs,
        ratio: httpMs / directMs,
      }),
    );
  }
} finally {
  if (server.listening) {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  await database.close();
  await rm(directory, { recursive: true, force: true });
}
