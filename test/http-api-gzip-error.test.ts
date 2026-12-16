import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';

vi.mock('node:zlib', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:zlib')>();
  const gzip = ((...args: unknown[]) => {
    const callback = args.at(-1) as (
      error: Error | null,
      result: Buffer,
    ) => void;
    callback(new Error('forced gzip failure'), Buffer.alloc(0));
  }) as unknown as typeof original.gzip;
  return { ...original, gzip };
});

import { parsePrometheusConfig } from '../src/config/index.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { OtlpMetricsReceiver } from '../src/otlp/receiver.js';
import {
  closeHttpServer,
  createPrometheusHttpServer,
  listen,
  type PrometheusHttpServer,
} from '../src/server/http.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('returns an HTTP error when OTLP response compression fails', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-http-gzip-error-'),
  );
  const database = await TimeSeriesDatabase.open({ directory });
  let server: PrometheusHttpServer | undefined;
  try {
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: { getMetrics: () => ({ pools: [] }) } as never,
      config: parsePrometheusConfig({}),
      enableOtlpReceiver: true,
      otlpReceiver: new OtlpMetricsReceiver(database),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/v1/otlp/v1/metrics`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept-encoding': 'gzip',
        },
        body: '{}',
      },
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toBe('application/x-protobuf');
    expect(await response.text()).toContain('Internal server error');
  } finally {
    if (server) {
      await closeHttpServer(server);
    }
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
