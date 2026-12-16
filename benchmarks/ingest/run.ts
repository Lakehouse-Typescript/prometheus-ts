import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { normalizeLabels, type Label } from '../../src/model/labels.js';
import { createSample } from '../../src/model/sample.js';
import { TimeSeriesDatabase } from '../../src/tsdb/database.js';

function positiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

const seriesCount = positiveInteger('INGEST_SERIES', 300_000);
const measuredSamples = positiveInteger('INGEST_SAMPLES', 10_000);
const batchSize = positiveInteger('INGEST_BATCH_SIZE', 1_000);
const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-ingest-'));
let database: TimeSeriesDatabase | undefined;

function memory() {
  global.gc?.();
  return process.memoryUsage();
}

async function appendSamples(
  labels: readonly (readonly Label[])[],
  count: number,
  timestamp: number,
): Promise<number> {
  const start = performance.now();
  for (let offset = 0; offset < count; offset += batchSize) {
    const length = Math.min(batchSize, count - offset);
    const samples = Array.from({ length }, (_, index) =>
      createSample({
        labels: labels[(offset + index) % labels.length]!,
        timestamp,
        value: 1,
      }),
    );
    await database!.append(samples);
  }
  return (performance.now() - start) / 1_000;
}

try {
  database = await TimeSeriesDatabase.open({ directory });
  const initialMemory = memory();
  const labels = Array.from({ length: seriesCount }, (_, index) =>
    normalizeLabels([
      { name: '__name__', value: 'benchmark_requests_total' },
      { name: 'instance', value: `instance-${index}` },
    ]),
  );
  const timestamp = Date.now();
  const seedSeconds = await appendSamples(labels, seriesCount, timestamp);
  const seededMemory = memory();
  const seconds = await appendSamples(labels, measuredSamples, timestamp + 1);
  const backing = database.headStorageBackingBytes();
  console.log(
    JSON.stringify(
      {
        series: seriesCount,
        batchSize,
        seedSamplesPerSecond: Math.round(seriesCount / seedSeconds),
        measuredSamples,
        samplesPerSecond: Math.round(measuredSamples / seconds),
        headSampleBackingBytes: backing?.sampleStore,
        headIndexBackingBytes: backing?.packedIndexes,
        heapIncreaseBytes: seededMemory.heapUsed - initialMemory.heapUsed,
        arrayBufferIncreaseBytes:
          seededMemory.arrayBuffers - initialMemory.arrayBuffers,
        rssIncreaseBytes: seededMemory.rss - initialMemory.rss,
      },
      null,
      2,
    ),
  );
} finally {
  await database?.close();
  await rm(directory, { recursive: true, force: true });
}
