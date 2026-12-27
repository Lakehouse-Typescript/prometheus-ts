import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import {
  closeHttpServer, createPrometheusHttpServer, listen,
  type PrometheusHttpServer, type PrometheusHttpServerOptions,
} from '../src/server/http.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

let directory: string;
let database: TimeSeriesDatabase;
let server: PrometheusHttpServer;
let base: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grafana-http-'));
  database = await TimeSeriesDatabase.open({ directory, maxExemplars: 10 });
  const series = ['worker', 'api'].map((job) => normalizeLabels([
    { name: '__name__', value: 'requests_total' }, { name: 'job', value: job },
  ]));
  await database.appendWithExemplars(
    series.flatMap((labels) => [100, 110, 5, 15].map((value, index) =>
      createSample({ labels, timestamp: index * 15_000, value }))),
    series.map((seriesLabels, index) => createExemplar({
      seriesLabels, timestamp: 30_000, value: index,
      labels: [{ name: 'trace_id', value: String(index) }],
    })),
  );
  server = createPrometheusHttpServer({
    database,
    queryEngine: new PromQLQueryEngine(database, { enablePerStepStats: true }),
    config: parsePrometheusConfig({}),
    scrapeManager: {} as PrometheusHttpServerOptions['scrapeManager'],
  });
  await listen(server, { host: '127.0.0.1', port: 0 });
  const address = server.address();
  if (!address || typeof address === 'string') {throw new Error('No address');}
  base = 'http://127.0.0.1:' + address.port + '/api/v1/';
});

afterAll(async () => {
  if (server) {await closeHttpServer(server);}
  await database?.close();
  await rm(directory, { recursive: true, force: true });
});

function post(path: string, params: Record<string, string>) {
  return fetch(base + path, {
    method: 'POST', body: new URLSearchParams(params),
  });
}

test('uses form fields ahead of URL defaults and accepts numeric timeouts',
  async () => {
    for (const timeout of ['2.5', '3e0', '', '5s']) {
      const response = await post('query?query=vector(0)&time=0', {
        query: 'vector(1)', time: '2.125', timeout,
      });
      expect(await response.json()).toMatchObject({
        status: 'success',
        data: { result: [{ metric: {}, value: [2.125, '1'] }] },
      });
    }
  });

test('plots resets at each step and preserves the limit warning and stats',
  async () => {
    const response = await post('query_range', {
      query: 'sum by (job) (rate(requests_total{job=~"api|worker"}[30s]))',
      start: '15', end: '45', step: '15', stats: 'all', limit: '1',
    });
    const body = await response.json();
    expect(body.warnings).toContain('results truncated due to limit');
    expect(body.data.resultType).toBe('matrix');
    expect(body.data.result).toHaveLength(1);
    expect(body.data.result[0].metric).toEqual({ job: 'api' });
    expect(body.data.result[0].values).toEqual([
      [15, String(10 / 15)], [30, String(5 / 15)], [45, '0.5'],
    ]);
    expect(body.data.stats.samples).toMatchObject({
      totalQueryableSamplesPerStep: [[15, 4], [30, 4], [45, 4]],
      samplesReadPerStep: [[15, 4], [30, 2], [45, 2]],
      samplesRead: 8, totalQueryableSamples: 12,
    });
  });

test('finds nested exemplars and unions overlapping selectors in label order',
  async () => {
    const query = 'max_over_time(rate(requests_total[30s])[5m:15s])';
    for (const expression of [query,
      'requests_total{job="worker"} or ' + query,
    ]) {
      const response = await post('query_exemplars', {
        query: expression, start: '30', end: '30',
      });
      const body = await response.json();
      expect(body.data).toEqual(['api', 'worker'].map((job, index) => ({
        seriesLabels: { __name__: 'requests_total', job },
        exemplars: [{
          labels: { trace_id: String(1 - index) },
          timestamp: 30, value: String(1 - index),
        }],
      })));
    }
  });

test('handles repeated matchers, inclusive boundaries and a series limit',
  async () => {
    const params = new URLSearchParams({ start: '30', end: '30', limit: '1' });
    params.append('match[]', 'requests_total{job="worker"}');
    params.append('match[]', 'requests_total');
    for (const path of ['series', 'label/job/values']) {
      const response = path === 'series'
        ? await fetch(base + path, { method: 'POST', body: params })
        : await fetch(base + path + '?' + params);
      expect(await response.json()).toEqual({
        status: 'success', warnings: ['results truncated due to limit'],
        data: path === 'series'
          ? [{ __name__: 'requests_total', job: 'api' }] : ['api'],
      });
    }
  });

test.each(['requests_total[1m]', '"text"', 'rate(requests_total)'])(
  'rejects invalid range expressions before evaluation: %s', async (query) => {
    const response = await post('query_range', {
      query, start: '0', end: '45', step: '15',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ errorType: 'bad_data' });
  });

test.each(['offset 5m', 'offset 0s', '@ 30', 'smoothed'])(
  'rejects variable selector modifiers %s', async (modifier) => {
    const response = await post('series', {
      'match[]': 'requests_total ' + modifier,
    });
    expect(response.status).toBe(400);
  });
