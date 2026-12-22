import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { normalizeLabels } from '../dist/model/labels.js';
import { createSample } from '../dist/model/sample.js';
import { TimeSeriesDatabase } from '../dist/tsdb/database.js';

const seriesCount = Number(process.argv[2] ?? 5_000);
if (!Number.isSafeInteger(seriesCount) || seriesCount < 1) {
  throw new RangeError('Series count must be a positive integer');
}
const directory = await mkdtemp(
  join(tmpdir(), 'prometheus-compaction-benchmark-'),
);
let database;
try {
  database = await TimeSeriesDatabase.open({
    directory,
    blockDurationMs: 10_000,
    retentionDurationMs: 0,
  });
  const labels = Array.from({ length: seriesCount }, (_, index) =>
    normalizeLabels([
      { name: '__name__', value: 'requests' },
      { name: 'instance', value: String(index) },
    ]),
  );
  for (let step = 0; step < 7; step += 1) {
    await database.append(
      labels.map((seriesLabels, index) =>
        createSample({
          labels: seriesLabels,
          timestamp: 100_000 + step * 10_000,
          value: index + step,
        }),
      ),
    );
  }
  global.gc?.();
  const before = process.memoryUsage();
  const started = performance.now();
  const blocks = await database.compact(0, { includeSeries: false });
  const elapsedMs = Math.round(performance.now() - started);
  global.gc?.();
  const after = process.memoryUsage();
  console.log(
    JSON.stringify({
      seriesCount,
      blocks: blocks.length,
      elapsedMs,
      heapBeforeBytes: before.heapUsed,
      heapAfterBytes: after.heapUsed,
      rssAfterBytes: after.rss,
      node: process.version,
    }),
  );
} finally {
  await database?.close();
  await rm(directory, { recursive: true, force: true });
}
