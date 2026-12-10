import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import {
  closeHttpServer,
  createPrometheusHttpServer,
  listen,
  type PrometheusHttpServer,
  type PrometheusHttpServerOptions,
} from '../src/server/http.js';

describe('instant query result timestamps', () => {
  let directory: string;
  let database: TimeSeriesDatabase;
  let server: PrometheusHttpServer | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-http-test-'));
    database = await TimeSeriesDatabase.open({ directory });
  });

  afterEach(async () => {
    if (server) {await closeHttpServer(server);}
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  test('stamps vector samples with the requested evaluation timestamp', async () => {
    await database.append([createSample({
      labels: normalizeLabels([{ name: '__name__', value: 'request_latency_seconds' }]),
      timestamp: 1_000,
      value: 0.5,
    })]);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {} as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: {} as PrometheusHttpServerOptions['config'],
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('HTTP server did not bind a TCP address');}

    const response = await fetch(
      'http://127.0.0.1:' + address.port + '/api/v1/query?query=request_latency_seconds&time=2',
    );
    const body = await response.json() as {
      data: { result: readonly { value: readonly [number, string] }[] };
    };

    expect(response.status).toBe(200);
    expect(body.data.result[0]?.value).toEqual([2, '0.5']);
  });
});
