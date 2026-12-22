import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parsePrometheusConfig } from '../dist/config/index.js';
import { ScrapeManager } from '../dist/scrape/manager.js';
import { TimeSeriesDatabase } from '../dist/tsdb/database.js';

const targetCount = Number(process.argv[2] ?? 1_000);
const durationSeconds = Number(process.argv[3] ?? 8);
if (
  !Number.isSafeInteger(targetCount) ||
  targetCount < 1 ||
  !Number.isSafeInteger(durationSeconds) ||
  durationSeconds < 1
) {
  throw new RangeError('Target count and duration must be positive integers');
}
let requests = 0;
const server = createServer((_request, response) => {
  requests += 1;
  response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
  response.end('# TYPE benchmark_value gauge\nbenchmark_value 1\n');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const directory = await mkdtemp(join(tmpdir(), 'prometheus-scrape-benchmark-'));
let database;
let manager;
try {
  const address = `127.0.0.1:${server.address().port}`;
  const config = parsePrometheusConfig({
    global: { scrape_interval: '1s', scrape_timeout: '900ms' },
    scrape_configs: [
      {
        job_name: 'bench',
        static_configs: Array.from({ length: targetCount }, (_, index) => ({
          targets: [address],
          labels: { target_id: String(index) },
        })),
      },
    ],
  });
  database = await TimeSeriesDatabase.open({ directory });
  manager = new ScrapeManager(config, database, directory);
  const start = Date.now();
  await manager.start();
  await delay(durationSeconds * 1_000);
  const metrics = manager.getMetrics();
  await manager.stop();
  const up = database.selectRange(
    [{ name: '__name__', operator: '=', value: 'up' }],
    { start, end: Date.now() },
  );
  const scrapesStored = up.reduce(
    (count, series) => count + series.samples.length,
    0,
  );
  console.log(
    JSON.stringify({
      targetCount,
      durationSeconds,
      requests,
      scrapesStored,
      targetsWithSamples: up.length,
      missed: metrics.scrapeIterationsMissedTotal,
      node: process.version,
    }),
  );
} finally {
  await manager?.stop();
  await database?.close();
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await rm(directory, { recursive: true, force: true });
}
