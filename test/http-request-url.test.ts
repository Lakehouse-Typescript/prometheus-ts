import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { parseRequestUrl } from '../src/server/http-request-url.js';
import {
  closeHttpServer, createPrometheusHttpServer, listen,
  type PrometheusHttpServerOptions,
} from '../src/server/http.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('keeps repeated slashes in the request path', () => {
  const url = parseRequestUrl('//');
  expect(url.origin).toBe('http://localhost');
  expect(url.pathname).toBe('//');
  expect(() => parseRequestUrl('http://')).toThrow('Invalid request URL');
});

test('continues serving traced requests after an unusual path', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-http-path-'));
  const database = await TimeSeriesDatabase.open({ directory });
  const tracingManager = {
    enabled: true,
    withServerSpan: async (
      _name: string, _headers: unknown, _attributes: unknown,
      run: (span: undefined) => Promise<void>,
    ) => run(undefined),
  } as unknown as PrometheusHttpServerOptions['tracingManager'];
  const server = createPrometheusHttpServer({
    database, queryEngine: new PromQLQueryEngine(database),
    scrapeManager: {} as PrometheusHttpServerOptions['scrapeManager'],
    config: parsePrometheusConfig({}), tracingManager,
  });
  try {
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No address');
    }
    const status = (path: string) => new Promise<number | undefined>(
      (resolve, reject) => {
        const response = request({ host: '127.0.0.1', port: address.port,
          path });
        response.on('response', (message) => {
          message.resume();
          message.on('end', () => resolve(message.statusCode));
        });
        response.on('error', reject);
        response.end();
      },
    );
    expect(await status('//')).toBe(404);
    expect(await status('/-/healthy')).toBe(200);
  } finally {
    await closeHttpServer(server);
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
