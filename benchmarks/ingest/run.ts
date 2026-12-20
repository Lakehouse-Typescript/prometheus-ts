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
const samplesPerSeries = positiveInteger('INGEST_SAMPLES_PER_SERIES', 1);
const measuredSamples = positiveInteger('INGEST_SAMPLES', 10_000);
const batchSize = positiveInteger('INGEST_BATCH_SIZE', 1_000);
const seedSamples = seriesCount * samplesPerSeries;
if (!Number.isSafeInteger(seedSamples)) {
  throw new RangeError('Seed sample count exceeds the safe integer range');
}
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
        value: process.env.INGEST_VARY_VALUES === '1'
          ? timestamp + ((offset + index) % 997)
          : 1,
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
  const timestamp = Date.now() - (samplesPerSeries - 1) * 1_000;
  let seedSeconds = 0;
  for (let point = 0; point < samplesPerSeries; point += 1) {
    seedSeconds += await appendSamples(
      labels, seriesCount, timestamp + point * 1_000,
    );
  }
  const seededMemory = memory();
  const seededBacking = database.headStorageBackingBytes();
  const seconds = await appendSamples(
    labels, measuredSamples, timestamp + samplesPerSeries * 1_000,
  );
  const backing = database.headStorageBackingBytes();
  console.log(
    JSON.stringify(
      {
        series: seriesCount,
        samplesPerSeries,
        seedSamples,
        batchSize,
        seedSamplesPerSecond: Math.round(seedSamples / seedSeconds),
        seededHeadSampleBackingBytes: seededBacking?.sampleStore,
        seededHeadIndexBackingBytes: seededBacking?.packedIndexes,
        seededBackingBytesPerSample: seededBacking === undefined ? undefined :
          (seededBacking.sampleStore + seededBacking.packedIndexes) /
            seedSamples,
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
