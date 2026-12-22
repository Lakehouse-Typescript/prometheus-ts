import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parsePrometheusConfig } from '../dist/config/index.js';
import { ScrapeManager } from '../dist/scrape/manager.js';
import { createTargetLists } from '../dist/scrape/targets.js';
import { TimeSeriesDatabase } from '../dist/tsdb/index.js';

const count = Number(process.argv[2] ?? 100_000);
const timeout = process.argv[3] ?? '2s';
if (!Number.isSafeInteger(count) || count < 1) {
  throw new RangeError('Series count must be a positive integer');
}
const body = '# TYPE bench gauge\n' + Array.from(
  { length: count }, (_, index) => `bench{key="${index}"} ${index}\n`,
).join('');
const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
  response.end(body);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const directory = await mkdtemp(join(tmpdir(), 'prometheus-scrape-benchmark-'));
let database;
let manager;
try {
  const address = server.address();
  const config = parsePrometheusConfig({
    global: { scrape_interval: timeout, scrape_timeout: timeout },
    scrape_configs: [{
      job_name: 'bench',
      static_configs: [{ targets: [`127.0.0.1:${address.port}`] }],
    }],
  });
  const target = createTargetLists(config).activeTargets[0];
  database = await TimeSeriesDatabase.open({ directory });
  manager = new ScrapeManager(config, database, directory);
  const signal = new AbortController().signal;
  const start = Date.now();
  const before = performance.now();
  const cycle = await manager.scrapeTarget(target, signal);
  const scraped = performance.now();
  const error = await manager.recordScrapeCycle(
    target, cycle, start, Date.now(), !cycle.errorText, signal,
  );
  const end = performance.now();
  console.log(JSON.stringify({
    series: count, timeout, samples: cycle.samples.length, error,
    scrapeMs: Math.round(scraped - before), storeMs: Math.round(end - scraped),
    rssBytes: process.memoryUsage().rss, node: process.version,
  }, null, 2));
} finally {
  if (manager) {
    await Promise.allSettled(
      [...manager.scrapeHttpClients.values()].map((client) => client.close()),
    );
    await manager.stop();
  }
  await database?.close();
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  await rm(directory, { recursive: true, force: true });
}
