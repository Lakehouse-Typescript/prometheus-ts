import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import type { QueryExecutionContext } from '../src/storage/interfaces.js';
import {
  BlockSeriesFingerprintIndex,
} from '../src/tsdb/block-series-fingerprint-index.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import type { HeadSeries } from '../src/tsdb/database/early.js';
import type { DatabaseStatsContext } from '../src/tsdb/database/runtime.js';
import { DatabaseStatsService } from '../src/tsdb/database/services/stats.js';
import {
  rankTsdbStatistics, rankTsdbStatisticsAsync,
} from '../src/tsdb/database/options.js';

const directories: string[] = [];
const databases: TimeSeriesDatabase[] = [];

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.close()));
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function open(agentMode = false) {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-stats-'));
  directories.push(directory);
  const database = await TimeSeriesDatabase.open({
    directory, agentMode, blockDurationMs: 2_000,
    retentionDurationMs: 100_000,
    ...(agentMode ? { agentRetentionMinTimeMs: 100 } : {}),
  });
  databases.push(database);
  return database;
}

function sample(job: string, timestamp: number) {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: 'requests' }, { name: 'job', value: job },
    ]),
    timestamp, value: timestamp,
  });
}

test('reports the same head and block statistics in both modes', async () => {
  const database = await open();
  expect(await database.statsAsync()).toEqual(database.stats());
  await database.append([
    sample('api', 1_000), sample('api', 3_000), sample('api', 5_000),
    sample('worker', 1_500), sample('worker', 5_500),
  ]);
  await database.compact();
  const checks = vi.fn();
  const context = { checkTimeout: checks } as unknown as QueryExecutionContext;
  const stats = await database.statsAsync(context);
  expect(stats).toEqual(database.stats());
  expect(stats.blockCount).toBeGreaterThan(0);
  expect(stats.headSamples).toBeGreaterThan(0);
  expect(stats.blockBytes).toBeGreaterThan(0);
  expect(database.headStorageBackingBytes()?.sampleStore).toBeGreaterThan(0);
  expect(database.blockIndexDecodedSeriesCache().limitBytes).toBeGreaterThan(0);
  expect(database.blockIndexDecodedSymbolCache().limitBytes).toBeGreaterThan(0);
  expect(checks).toHaveBeenCalled();
  const cancelled = new Error('cancelled');
  await expect(database.statsAsync({
    checkTimeout: () => {throw cancelled;},
  } as unknown as QueryExecutionContext)).rejects.toBe(cancelled);
});

test('counts chunks across float and histogram transitions', async () => {
  const database = await open();
  const labels = sample('api', 0).labels;
  const values = Array.from({ length: 242 }, (_, timestamp) =>
    timestamp === 119 || timestamp === 240
      ? createNativeHistogramSample({
        labels, timestamp,
        histogram: {
          representation: 'float', schema: 0, count: 1, sum: 1,
          zeroCount: 1, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
          positiveSpans: [], positiveCounts: [], customValues: [],
        },
      })
      : createSample({ labels, timestamp, value: timestamp }));
  await database.append(values);
  const status = await database.cardinalityStatsAsync();
  expect(status.headStats.chunkCount).toBe(5);
  expect(database.cardinalityStats()).toEqual(status);
});

test('reports agent statistics and missing block index information', async () => {
  const database = await open(true);
  await database.append([sample('api', 1_000)]);
  expect(await database.statsAsync()).toEqual(database.stats());
  expect(database.headStorageBackingBytes()).toBeUndefined();

  const service = new DatabaseStatsService({} as DatabaseStatsContext);
  const head = {
    seriesCount: 0, headSamples: 0, headStartTime: undefined,
    headEndTime: undefined, startTime: undefined, endTime: undefined,
  };
  const block = { meta: { ulid: 'missing' } } as never;
  await expect(service.collectAsyncBlockStats([
    { block, index: undefined, size: undefined },
  ], head, undefined)).rejects.toThrow('Missing query index');
  await expect(service.collectAsyncBlockStats([
    { block, index: {} as never, size: undefined },
  ], head, undefined)).rejects.toThrow('Missing byte size');
});

test('yields while collecting large head statistics and observes cancellation',
  async () => {
    const series = Array.from({ length: 4_096 }, (_, index) => ({
      labels: normalizeLabels([{ name: 'job', value: String(index) }]),
      sampleIndexes: index === 0 ? undefined : index,
      store: undefined as never,
    } satisfies HeadSeries));
    const fingerprints = new BlockSeriesFingerprintIndex();
    fingerprints.add(series[0]!.labels);
    const service = new DatabaseStatsService({
      headState: {
        headSeriesSampleCount: (item: HeadSeries) =>
          item.sampleIndexes === undefined ? 0 : 2,
        headSeriesSampleAt: (item: HeadSeries, position: number) => ({
          timestamp: Number(item.sampleIndexes) + position * 10,
        }),
      },
    } as unknown as DatabaseStatsContext);
    const entries = series.map((item, index) => [String(index), item] as const);
    let cancelled = false;
    const cancellation = new Error('statistics cancelled');
    setImmediate(() => {cancelled = true;});
    const context = {
      checkTimeout: () => {if (cancelled) {throw cancellation;}},
    } as unknown as QueryExecutionContext;
    await expect(service.collectAsyncHeadStats(entries, fingerprints, context))
      .rejects.toBe(cancellation);

    const stats = await service.collectAsyncHeadStats(
      entries, fingerprints, undefined,
    );
    expect(stats).toEqual({
      seriesCount: 4_096, headSamples: 8_190,
      headStartTime: 1, headEndTime: 4_105, startTime: 1, endTime: 4_105,
    });
  });

test('reports a missing synchronous block index', () => {
  const service = new DatabaseStatsService({
    state: {
      agentMode: false, series: new Map(),
      blockSeriesFingerprints: new BlockSeriesFingerprintIndex(),
      blocks: [{ meta: { ulid: 'missing' } }], blockIndexes: new Map(),
    },
  } as unknown as DatabaseStatsContext);
  expect(() => service.stats()).toThrow('Missing query index for TSDB block');
});

test('ranks large sets of statistics cooperatively', async () => {
  const counts = new Map(Array.from({ length: 4_097 }, (_, index) =>
    [`label_${index}`, index % 17] as const));
  const cancelled = new Error('ranking cancelled');
  let stopped = false;
  setImmediate(() => {stopped = true;});
  const context = {
    checkTimeout: () => {if (stopped) {throw cancelled;}},
  } as unknown as QueryExecutionContext;
  await expect(rankTsdbStatisticsAsync(counts, undefined, context))
    .rejects.toBe(cancelled);
  expect(await rankTsdbStatisticsAsync(counts, undefined))
    .toEqual(rankTsdbStatistics(counts));
});
