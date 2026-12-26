import { mkdir, mkdtemp, open, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { labelsFingerprint, normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { readMemorySnapshot } from '../src/tsdb/memory-snapshot.js';
import { writePrometheusBlock } from '../src/tsdb/prometheus-block.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import {
  DuplicateSampleError,
  OutOfOrderSampleError,
  TimeSeriesDatabase,
} from '../src/tsdb/database.js';
import {
  DatabaseHeadReadService,
} from '../src/tsdb/database/services/head-read.js';
import type { HeadSeries } from '../src/tsdb/database/early.js';
import type { DatabaseHeadReadContext } from '../src/tsdb/database/runtime.js';
import type { QueryExecutionContext } from '../src/storage/interfaces.js';
import { directoryByteSize } from '../src/tsdb/database/options.js';

const directories: string[] = [];

async function database(options: Omit<Parameters<typeof TimeSeriesDatabase.open>[0], 'directory'> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-db-'));
  directories.push(directory);
  return { directory, db: await TimeSeriesDatabase.open({ directory, ...options }) };
}

function sample(metric: string, timestamp: number, value: number, labels: Record<string, string> = {}, startTimestamp?: number) {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: metric },
      ...Object.entries(labels).map(([name, labelValue]) => ({ name, value: labelValue })),
    ]),
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value,
  });
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('TSDB head, selectors and metadata', () => {
  test('keeps an in-progress series iterator on its original head during compaction', () => {
    const firstLabels = normalizeLabels([
      { name: '__name__', value: 'snapshot_series' },
      { name: 'instance', value: 'first' },
      { name: 'job', value: 'api' },
    ]);
    const secondLabels = normalizeLabels([
      { name: '__name__', value: 'snapshot_series' },
      { name: 'instance', value: 'second' },
      { name: 'job', value: 'api' },
    ]);
    const first: HeadSeries = {
      labels: firstLabels,
      sampleIndexes: undefined,
      store: new HeadSampleStore(),
    };
    const second: HeadSeries = {
      labels: secondLabels,
      sampleIndexes: undefined,
      store: new HeadSampleStore(),
    };
    const firstKey = labelsFingerprint(firstLabels);
    const secondKey = labelsFingerprint(secondLabels);
    const series = new Map([[firstKey, first], [secondKey, second]]);
    const labelIndex = new Map([
      ['job', new Map([['api', new Set([firstKey, secondKey])]])],
    ]);
    const state = {
      series,
      labelIndex,
      blocks: [],
      blockIndexes: new Map(),
    };
    const runtime = { state } as unknown as DatabaseHeadReadContext;
    const reader = new DatabaseHeadReadService(runtime);
    const iterator = reader.iterateMatchingSeries([
      { name: 'job', operator: '=', value: 'api' },
    ]);

    expect(iterator.next()).toEqual({ done: false, value: first });
    state.series = new Map();
    state.labelIndex = new Map();
    expect(iterator.next()).toEqual({ done: false, value: second });
    expect(iterator.next()).toEqual({ done: true, value: undefined });
  });

  test('creates zero-valued integer and float histograms at their created timestamps', async () => {
    const { db } = await database({ storeStartTimestamps: true, enableCreatedTimestampZeroIngestion: true });
    const integerLabels = normalizeLabels([{ name: '__name__', value: 'created_integer_histogram' }]);
    const floatLabels = normalizeLabels([{ name: '__name__', value: 'created_float_histogram' }]);
    const highSchemaLabels = normalizeLabels([{ name: '__name__', value: 'high_schema_histogram' }]);
    await db.append([
      createNativeHistogramSample({
        labels: integerLabels,
        timestamp: 1_000,
        startTimestamp: 500,
        histogram: {
          representation: 'integer', schema: 0, count: 3n, sum: 3, zeroCount: 0n, zeroThreshold: 0,
          negativeSpans: [{ offset: -1, length: 1 }], negativeDeltas: [1n], positiveSpans: [{ offset: 0, length: 1 }],
          positiveDeltas: [2n], customValues: [], counterResetHint: 'unknown',
        },
      }),
      createNativeHistogramSample({
        labels: floatLabels,
        timestamp: 1_000,
        startTimestamp: 500,
        histogram: {
          representation: 'float', schema: 0, count: 3, sum: 3, zeroCount: 0, zeroThreshold: 0,
          negativeSpans: [{ offset: -1, length: 1 }], negativeCounts: [1], positiveSpans: [{ offset: 0, length: 1 }],
          positiveCounts: [2], customValues: [], counterResetHint: 'unknown',
        },
      }),
      createNativeHistogramSample({
        labels: highSchemaLabels,
        timestamp: 1_000,
        histogram: {
          representation: 'float', schema: 12, count: 1, sum: 1, zeroCount: 0, zeroThreshold: 0,
          negativeSpans: [], negativeCounts: [], positiveSpans: [{ offset: 0, length: 1 }],
          positiveCounts: [1], customValues: [], counterResetHint: 'unknown',
        },
      }),
    ]);

    const samples = db.selectRange([], { start: 500, end: 1_000 }).flatMap(({ samples: series }) => series);
    expect(samples).toHaveLength(5);
    expect(samples).toContainEqual(expect.objectContaining({
      labels: highSchemaLabels,
      histogram: expect.objectContaining({ schema: 8 }),
    }));
    expect(samples.filter((sample) => sample.timestamp === 500)).toEqual(expect.arrayContaining([
      expect.objectContaining({ startTimestamp: 500, histogram: expect.objectContaining({
        representation: 'integer', count: 0n, sum: 0, negativeDeltas: [0n], positiveDeltas: [0n],
      }) }),
      expect.objectContaining({ startTimestamp: 500, histogram: expect.objectContaining({
        representation: 'float', count: 0, sum: 0, negativeCounts: [0], positiveCounts: [0],
      }) }),
    ]));
    await db.close();

    const withoutStartTimestamps = await database({ enableCreatedTimestampZeroIngestion: true });
    await withoutStartTimestamps.db.append([sample('created_without_start_timestamp', 1_000, 7, {}, 500)]);
    expect(withoutStartTimestamps.db.selectRange([], { start: 500, end: 1_000 })
      .flatMap(({ samples: series }) => series)).toEqual([
      expect.objectContaining({ timestamp: 500, value: 0 }),
      expect.objectContaining({ timestamp: 1_000, value: 7 }),
    ]);
    await withoutStartTimestamps.db.close();
  });

  test('validates database limits and query time arguments', async () => {
    const invalidOptions = [
      { outOfOrderTimeWindowMs: -1 },
      { blockDurationMs: 0 },
      { blockDurationMs: 2_000, maxBlockDurationMs: 1_999 },
      { maxBlockDurationMs: Number.NaN },
      { retentionDurationMs: -1 },
      { agentRetentionMinTimeMs: -1 },
      { agentMode: true, agentRetentionMinTimeMs: 0, retentionDurationMs: 1 },
      { retentionSizeBytes: -1 },
      { maxExemplars: -1 },
    ];
    for (const [index, options] of invalidOptions.entries()) {
      await expect(TimeSeriesDatabase.open({ directory: join(tmpdir(), `prometheus-ts-invalid-db-${index}`), ...options })).rejects.toThrow();
    }

    const { db } = await database();
    expect(db.cardinalityStats().headStats).toMatchObject({ minTime: 0, maxTime: 0 });
    await db.append([sample('argument_metric', 1_000, 1)]);
    expect(() => db.selectInstant([], Number.NaN, 0)).toThrow('safe integer milliseconds');
    expect(() => db.selectInstant([], 1_000, -1)).toThrow('lookbackMs');
    expect(() => db.cardinalityStats(10_001)).toThrow('status limit');
    await db.close();
    await expect(db.deleteSeries({
      matchers: [[{ name: '__name__', operator: '=', value: 'argument_metric' }]], start: 0, end: 1_000,
    })).rejects.toThrow('closed');
    await expect(db.snapshot()).rejects.toThrow('closed');
    await expect(db.exportBlock()).rejects.toThrow('closed');
    await expect(db.compact()).rejects.toThrow('closed');
  });

  test('applies the moving head timestamp bound and configured out-of-order window', async () => {
    const bounded = await database({ blockDurationMs: 2_000 });
    await bounded.db.append([sample('head_timestamp_bound', 10_000, 1)]);
    await expect(bounded.db.append([sample('too_old_new_series', 8_999, 1)]))
      .rejects.toBeInstanceOf(OutOfOrderSampleError);
    await expect(bounded.db.appendWithData([sample('too_old_scrape_series', 8_999, 1)], [], [], 'scrape'))
      .resolves.toBe(0);
    await bounded.db.append([sample('boundary_new_series', 9_000, 1)]);
    expect(bounded.db.stats().samples).toBe(2);
    await bounded.db.close();

    const outOfOrder = await database({ blockDurationMs: 2_000, outOfOrderTimeWindowMs: 1_500 });
    await outOfOrder.db.append([sample('head_timestamp_bound', 10_000, 1)]);
    await outOfOrder.db.append([sample('within_out_of_order_window', 8_900, 1)]);
    await expect(outOfOrder.db.append([sample('outside_out_of_order_window', 8_499, 1)]))
      .rejects.toBeInstanceOf(OutOfOrderSampleError);
    expect(outOfOrder.db.stats().samples).toBe(2);
    await outOfOrder.db.close();
  });

  test('bounds late samples by the global head while admitting in-order samples', async () => {
    const { db } = await database({ blockDurationMs: 2_000, outOfOrderTimeWindowMs: 200 });
    await db.append([sample('slow', 9_500, 1)]);
    await db.append([sample('fast', 10_000, 1)]);
    await expect(db.append([sample('slow', 9_400, 2)])).rejects.toBeInstanceOf(OutOfOrderSampleError);
    await expect(db.appendWithData([sample('slow', 9_400, 2)], [], [], 'scrape')).resolves.toBe(0);
    await db.append([sample('slow', 9_600, 3)]);
    await db.append([sample('fast', 9_800, 4)]);
    await expect(db.append([sample('fast', 9_799, 5)])).rejects.toBeInstanceOf(OutOfOrderSampleError);
    expect(db.stats().samples).toBe(4);
    await db.close();
  });

  test('appends samples with metadata through the metadata convenience method', async () => {
    const { db } = await database();
    const metadata = createMetricMetadata({
      metricFamilyName: 'metadata_wrapper', type: 'gauge', help: 'Metadata append helper', unit: 'items',
    });
    await db.appendWithMetadata([sample('metadata_wrapper', 1_000, 4)], [metadata]);
    expect(db.selectInstant([{ name: '__name__', operator: '=', value: 'metadata_wrapper' }], 1_000, 1_000))
      .toMatchObject([{ value: 4 }]);
    expect(db.metricMetadata()).toEqual([metadata]);
    await db.close();
  });

  test('filters and limits metric metadata by family and source', async () => {
    const { db } = await database();
    const metadata = (type: 'counter' | 'gauge', help: string, unit: string) =>
      createMetricMetadata({ metricFamilyName: 'metadata_variants', type, help, unit });
    await db.appendWithMetadata([], [metadata('gauge', 'z help', 'seconds')], 'scrape');
    await db.appendWithMetadata([], [metadata('counter', 'a help', 'items')], 'remote_write');
    await db.appendWithMetadata([], [metadata('counter', 'a help', 'items'), metadata('counter', 'a help', 'items')], 'remote_write');
    await db.appendWithMetadata([], [metadata('counter', 'a help', 'zitems')], 'remote_write');
    await db.appendWithMetadata([], [metadata('counter', 'b help', 'items')], 'remote_write');
    await db.appendWithMetadata([], [createMetricMetadata({
      metricFamilyName: 'other_metadata', type: 'info', help: 'other family', unit: '',
    })], 'otlp');

    expect(db.metricMetadata({ source: 'scrape' })).toEqual([metadata('gauge', 'z help', 'seconds')]);
    expect(db.metricMetadata()).toEqual([
      metadata('counter', 'a help', 'items'),
      metadata('counter', 'a help', 'zitems'),
      metadata('counter', 'b help', 'items'),
      metadata('gauge', 'z help', 'seconds'),
      createMetricMetadata({ metricFamilyName: 'other_metadata', type: 'info', help: 'other family', unit: '' }),
    ]);
    expect(db.metricMetadata({ metricNames: ['metadata_variants'], limit: 1, limitPerMetric: 1 }))
      .toEqual([metadata('counter', 'a help', 'items')]);
    expect(db.metricMetadata({ metricNames: ['missing_family'] })).toEqual([]);
    await db.close();
  });

  test('indexes samples, serves selectors, estimates costs and retains append data', async () => {
    const { db } = await database({
      outOfOrderTimeWindowMs: 3_000,
      blockDurationMs: 2_000,
      maxExemplars: 2,
      storeStartTimestamps: true,
      enableCreatedTimestampZeroIngestion: true,
    });
    const series = normalizeLabels([{ name: '__name__', value: 'requests_total' }, { name: 'job', value: 'api' }]);
    const exemplar = (time: number, trace: string) => createExemplar({
      seriesLabels: series,
      labels: [{ name: 'trace_id', value: trace }],
      value: time / 1_000,
      timestamp: time,
    });
    const metadata = createMetricMetadata({ metricFamilyName: 'requests', type: 'counter', help: 'Requests', unit: 'requests' });
    const events: unknown[] = [];
    const unsubscribe = db.onAppend((event) => { events.push(event); });

    await db.appendWithData([
      sample('requests_total', 1_000, 5, { job: 'api' }, 500),
      sample('requests_total', 2_000, 9, { job: 'api' }, 500),
      sample('errors_total', 2_000, 1, { job: 'api', code: '500' }),
    ], [exemplar(1_000, 'a'), exemplar(2_000, 'b'), exemplar(2_100, 'c')], [metadata], 'remote_write');

    expect(events).toHaveLength(1);
    expect(db.stats()).toMatchObject({ series: 2, samples: 4, exemplarCount: 2, startTime: 500, endTime: 2_000 });
    expect(db.metricMetadata()).toEqual([metadata]);
    expect(db.metricMetadata({ source: 'scrape' })).toEqual([]);
    expect(db.metricMetadata({ metricNames: ['missing'] })).toEqual([]);
    expect(db.metricMetadata({ limit: 1, limitPerMetric: 1 })).toEqual([metadata]);
    expect(() => db.metricMetadata({ limit: -1 })).toThrow('Metadata limit');
    expect(() => db.metricMetadata({ limitPerMetric: 1.5 })).toThrow('Per-metric metadata limit');
    const replay = await db.remoteWriteReplayData();
    expect(replay.samples).toHaveLength(4);
    expect(replay.exemplars).toHaveLength(2);
    expect(replay.metadata).toEqual([metadata]);
    await expect(db.withRemoteWriteReplay((data) => data.samples.length)).resolves.toBe(4);

    const matchers = [{ name: '__name__', operator: '=' as const, value: 'requests_total' }];
    const reads: number[] = [];
    const readSeries: string[] = [];
    const context: QueryExecutionContext = {
      checkTimeout: () => undefined,
      onSampleRead: (entry) => reads.push(entry.timestamp),
      onSeriesRead: (labels) => readSeries.push(labels[0]?.value ?? ''),
    };
    expect(db.selectInstant(matchers, 2_000, 1_000, context)).toHaveLength(1);
    await db.append([createSample({ labels: normalizeLabels([{ name: 'job', value: 'api' }]), timestamp: 2_000, value: 3 })]);
    expect(db.selectInstant([], 2_000, 1_000)).toHaveLength(3);
    expect(db.selectRawRange([], { start: 500, end: 2_000 })).toHaveLength(3);
    expect(db.selectInstant(matchers, 499, 1_000)).toEqual([]);
    expect(db.selectInstant(matchers, 2_000, 1_000)[0]?.startTimestamp).toBe(500);
    expect(db.selectRange(matchers, { start: 500, end: 2_000 }, context)[0]?.samples).toHaveLength(3);
    expect(db.selectRawRange(matchers, { start: 500, end: 2_000 })).toHaveLength(1);
    expect(reads.length).toBeGreaterThan(0);
    expect(readSeries.length).toBeGreaterThan(0);
    expect(db.selectExemplars(matchers, { start: 0, end: 3_000 }).map(({ timestamp }) => timestamp)).toEqual([2_000, 2_100]);
    await db.reconfigure({
      outOfOrderTimeWindowMs: 3_000,
      retentionDurationMs: db.stats().retentionDurationMs,
      maxExemplars: 1,
    });
    expect(db.stats().exemplarCount).toBe(1);
    await db.reconfigure({
      outOfOrderTimeWindowMs: 3_000,
      retentionDurationMs: db.stats().retentionDurationMs,
      maxExemplars: 1,
    });
    expect(db.labelNames()).toEqual(['__name__', 'code', 'job']);
    expect(db.labelValues('job')).toEqual(['api']);
    expect(db.labelValues('missing')).toEqual([]);
    expect(db.searchLabelNames([], { start: 500, end: 3_000 })).toEqual(['__name__', 'code', 'job']);
    expect(db.searchLabelValues('code', [], { start: 500, end: 3_000 })).toEqual(['500']);
    expect(db.searchLabelValues('missing')).toEqual([]);
    expect(db.searchLabelValues('job', [{ name: '__name__', operator: '=', value: 'missing' }])).toEqual([]);
    expect([...db.iterateSearchLabelNames([matchers])]).toContain('__name__');
    expect([...db.iterateSearchLabelValues('job', [matchers])]).toEqual(['api']);
    expect([...db.iterateSearchLabelValues('job', [matchers], { start: 500, end: 2_000 })]).toEqual(['api']);

    const estimateContext: QueryExecutionContext = { checkTimeout: () => undefined };
    expect(db.estimateQueryCost([{
      start: 500, end: 2_000, matchers, estimatedEvaluations: 2, sampleWindowMs: 500,
    }], estimateContext).seriesTouched).toBe(1);
    expect(db.estimateQueryCost([{
      start: 500, end: 2_000, matchers, estimatedEvaluations: 2, instantSamplesPerEvaluation: 1,
    }], estimateContext).samplesRead).toBeGreaterThan(0);
    expect(db.estimateQueryCost([{ start: 0, end: 10, matchers }], estimateContext))
      .toEqual({ seriesTouched: 0, samplesRead: 0 });
    const status = db.cardinalityStats(1);
    expect(status.headStats.numSeries).toBe(3);
    expect(status.seriesCountByMetricName).toHaveLength(1);
    expect(() => db.cardinalityStats(-1)).toThrow('status limit');
    expect(db.cardinalityStats(0).headStats.numLabelPairs).toBeGreaterThan(0);

    const staleOnlyLabels = normalizeLabels([{ name: '__name__', value: 'stale_only' }]);
    await db.append([createSample({ labels: staleOnlyLabels, timestamp: 3_000, value: Number.NaN, stale: true })]);
    const staleOnlyMatcher = [{ name: '__name__', operator: '=', value: 'stale_only' }];
    expect(db.searchLabelNames(staleOnlyMatcher, { start: 3_000, end: 3_000 }))
      .toEqual([]);
    expect(db.searchLabelValues('__name__', staleOnlyMatcher, { start: 3_000, end: 3_000 }))
      .toEqual([]);
    expect(db.searchLabelNames(staleOnlyMatcher, { start: 0, end: 2_000 })).toEqual([]);
    expect(db.searchLabelValues('__name__', staleOnlyMatcher, { start: 0, end: 2_000 })).toEqual([]);
    expect(db.estimateQueryCost([{
      start: 3_000,
      end: 3_000,
      matchers: staleOnlyMatcher,
      instantSamplesPerEvaluation: 1,
    }], estimateContext).samplesRead).toBe(0);
    expect(db.selectRange([{ name: '__name__', operator: '=', value: 'stale_only' }], { start: 3_000, end: 3_000 }))
      .toEqual([]);
    expect(db.selectSeries([{ name: '__name__', operator: '=', value: 'requests_total' }], { start: 500, end: 2_000 }))
      .toHaveLength(1);

    const downsampleLabels = normalizeLabels([{ name: '__name__', value: 'downsample_metric' }]);
    await db.append(Array.from({ length: 101 }, (_unused, index) => createSample({
      labels: downsampleLabels,
      timestamp: 4_000 + index,
      value: index === 50 ? Number.NaN : index,
      ...(index === 50 ? { stale: true as const } : {}),
    })));
    expect(db.estimateQueryCost([{
      start: 4_000,
      end: 4_100,
      matchers: [{ name: '__name__', operator: '=', value: 'downsample_metric' }],
    }], estimateContext).samplesRead).toBeGreaterThan(0);
    const allStaleLabels = normalizeLabels([{ name: '__name__', value: 'all_stale_metric' }]);
    await db.append([createSample({ labels: allStaleLabels, timestamp: 4_200, value: Number.NaN, stale: true })]);
    expect(db.estimateQueryCost([{
      start: 4_200,
      end: 4_200,
      matchers: [{ name: '__name__', operator: '=', value: 'all_stale_metric' }],
    }], estimateContext).samplesRead).toBe(0);

    await db.append([sample('requests_total', 1_500, 7, { job: 'api' }, 500)]);
    await db.append([sample('requests_total', 3_000, 11, { job: 'api' })]);
    expect(db.selectRawRange(matchers, { start: 500, end: 2_000 })).toHaveLength(1);
    expect(db.selectRawRange([{ name: '__name__', operator: '=', value: 'stale_only' }], { start: 0, end: 2_000 }))
      .toEqual([]);
    expect(db.selectRange(matchers, { start: 0, end: 2_000 })[0]?.samples.map(({ timestamp }) => timestamp))
      .toEqual([500, 1_000, 1_500, 2_000]);
    await expect(db.append([sample('requests_total', 1_000, 100, { job: 'api' })])).rejects.toBeInstanceOf(DuplicateSampleError);
    await expect(db.append([sample('requests_total', 100, 1, { job: 'api' })])).rejects.toBeInstanceOf(OutOfOrderSampleError);
    expect(() => db.selectRange([], { start: 2, end: 1 })).toThrow('start <= end');

    unsubscribe();
    expect(() => db.onAppend(() => undefined)).not.toThrow();
    await db.close();
    await expect(db.append([])).rejects.toThrow('closed');
    expect(() => db.onAppend(() => undefined)).toThrow('closed');
  });

  test('ranks tied cardinality counts and selects the smallest indexed candidate set', async () => {
    const ranked = await database();
    await ranked.db.append([
      sample('z_metric', 1_000, 1),
      sample('a_metric', 1_000, 1),
    ]);
    const rankInternal = ranked.db as unknown as { walSamples: Sample[]; cachedTsdbStatus: unknown };
    rankInternal.cachedTsdbStatus = undefined;
    expect(ranked.db.cardinalityStats().seriesCountByMetricName.map(({ name }) => name))
      .toEqual(['a_metric', 'z_metric']);
    await ranked.db.close();

    const indexed = await database();
    await indexed.db.append([
      sample('indexed_candidates', 1_000, 1, { job: 'api', zone: 'east' }),
      sample('indexed_candidates', 1_001, 2, { job: 'api', zone: 'east', shard: 'two' }),
      sample('indexed_candidates', 1_002, 3, { job: 'api', zone: 'west' }),
      sample('indexed_candidates', 1_003, 4, { job: 'batch', zone: 'north' }),
    ]);
    const job = { name: 'job', operator: '=', value: 'api' } as const;
    const east = { name: 'zone', operator: '=', value: 'east' } as const;
    expect(indexed.db.selectSeries([job, east])).toHaveLength(2);
    expect(indexed.db.selectSeries([east, job])).toHaveLength(2);
    expect(indexed.db.selectSeries([{ name: 'job', operator: '=', value: 'missing' }])).toEqual([]);
    expect(indexed.db.selectSeries([{ name: 'job', operator: '=', value: '' }])).toEqual([]);
    expect(indexed.db.selectSeries([{ name: 'job', operator: '!=', value: 'batch' }])).toHaveLength(3);
    await indexed.db.close();
  });

  test('orders blocks with tied time ranges deterministically', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-db-'));
    directories.push(directory);
    const labels = normalizeLabels([{ name: '__name__', value: 'duplicate_aligned_block' }]);
    const blockSample = createSample({ labels, timestamp: 1_000, value: 1 });
    const series = [{ labels, samples: [blockSample] }];
    const blockDirectory = join(directory, 'blocks');
    await writePrometheusBlock(blockDirectory, series, { timeRange: { minTime: 0, maxTime: 2_000 } });
    await writePrometheusBlock(blockDirectory, series, { timeRange: { minTime: 0, maxTime: 2_000 } });

    const db = await TimeSeriesDatabase.open({
      directory,
      blockDurationMs: 2_000,
      retentionDurationMs: 100_000,
      retentionSizeBytes: 1_000_000,
    });
    const ulids = db.blockMetadata().map(({ ulid }) => ulid);
    expect(ulids).toHaveLength(2);
    expect(ulids).toEqual([...ulids].sort());
    (db as unknown as { maintenanceNeeded: boolean }).maintenanceNeeded = true;
    await expect(db.compact()).resolves.toEqual([]);
    await db.close();
  });

  test('does not recreate aligned blocks containing only deleted samples', async () => {
    const { db } = await database({ blockDurationMs: 2_000, retentionDurationMs: 100_000 });
    const matcher = [{ name: '__name__', operator: '=', value: 'fully_deleted_window' }];
    await db.append([
      sample('fully_deleted_window', 1_000, 1),
      sample('fully_deleted_window', 3_000, 3),
    ]);
    await db.compact();
    await db.deleteSeries({ matchers: [matcher], start: 1_000, end: 1_000 });
    await db.compact();

    expect(db.blockMetadata().map(({ minTime }) => minTime)).toEqual([]);
    expect(db.selectSeries(matcher).flatMap(({ samples }) => samples.map(({ timestamp }) => timestamp)))
      .toEqual([3_000]);
    await db.close();
  });

  test('promotes aligned base blocks into larger compaction ranges', async () => {
    const { db } = await database({
      blockDurationMs: 2_000,
      maxBlockDurationMs: 8_000,
      retentionDurationMs: 100_000,
    });
    await db.append([
      sample('larger_compaction_metric', 1_000, 1),
      sample('larger_compaction_metric', 3_000, 3),
      sample('larger_compaction_metric', 5_000, 5),
      sample('larger_compaction_metric', 7_000, 7),
      sample('larger_compaction_metric', 9_000, 9),
    ]);

    await db.compact();
    const promoted = db.blockMetadata().filter((block) => (
      block.compaction.level > 1 && block.maxTime - block.minTime === 6_000
    ));
    expect(promoted).toHaveLength(1);
    expect(promoted[0]).toMatchObject({ minTime: 0, maxTime: 6_000 });
    const values = db.selectRange(
      [{ name: '__name__', operator: '=', value: 'larger_compaction_metric' }],
      { start: 0, end: 9_000 },
    ).flatMap(({ samples }) => samples.map(({ value }) => value));
    expect(values).toEqual([1, 3, 5, 7, 9]);
    await db.close();
  });

  test('filters tombstoned samples left in the WAL sample cache', async () => {
    const { db } = await database({ blockDurationMs: 2_000 });
    const staleWalSample = sample('stale_wal_tombstone', 1_000, 1);
    const matcher = [{ name: '__name__', operator: '=', value: 'stale_wal_tombstone' }];
    await db.append([staleWalSample]);
    await db.deleteSeries({ matchers: [matcher], start: 1_000, end: 1_000 });
    const runtime = (db as any).runtime;
    runtime.state.walSamples.append(staleWalSample);
    runtime.state.maintenanceNeeded = true;

    await expect(db.compact()).resolves.toEqual([]);
    expect(db.stats().headSamples).toBe(0);
    await db.close();
  });

  test('removes a deleted legacy block whose sample is near the safe integer limit', async () => {
    const { db } = await database({
      blockDurationMs: 2_000, maxFutureTimeMs: Number.MAX_SAFE_INTEGER,
    });
    const timestamp = Number.MAX_SAFE_INTEGER - 1;
    const matcher = [{ name: '__name__', operator: '=', value: 'legacy_safe_limit' }];
    await db.append([sample('legacy_safe_limit', timestamp, 1)]);
    await db.exportBlock();
    await db.deleteSeries({ matchers: [matcher], start: timestamp, end: timestamp });
    await expect(db.compact()).resolves.toEqual([]);
    expect(db.blockMetadata()).toEqual([]);
    await db.close();
  });

  test('deletes matching time ranges, exports and reloads compacted blocks and snapshots', async () => {
    const { directory, db } = await database({ blockDurationMs: 2_000, retentionDurationMs: 100_000 });
    await db.append([
      sample('keep_metric', 1_000, 1, { team: 'api' }),
      sample('keep_metric', 4_000, 4, { team: 'api' }),
      sample('delete_metric', 1_000, 2, { team: 'api' }),
      sample('delete_metric', 2_000, 3, { team: 'api' }),
    ]);
    const matcherSet = [[{ name: '__name__', operator: '=' as const, value: 'delete_metric' }]];
    const metadata = createMetricMetadata({ metricFamilyName: 'delete_metadata', type: 'gauge', help: 'Keep through delete', unit: '' });
    await db.appendWithMetadata([], [metadata]);
    await expect(db.deleteSeries({ matchers: [], start: 0, end: 1 })).rejects.toThrow('matcher set');
    await expect(db.deleteSeries({ matchers: matcherSet, start: 2, end: 1 })).rejects.toThrow('start <= end');
    await db.deleteSeries({ matchers: matcherSet, start: 2_000, end: 2_000 });
    expect(db.selectInstant(matcherSet[0]!, 2_000, 1_000)).toHaveLength(0);
    expect(db.selectInstant(matcherSet[0]!, 1_000, 1_000)).toHaveLength(1);
    expect(db.selectInstant([{ name: '__name__', operator: '=', value: 'keep_metric' }], 1_000, 1_000)).toHaveLength(1);
    expect(db.metricMetadata()).toEqual([metadata]);
    const snapshot = await db.snapshot();
    expect(await stat(join(directory, 'snapshots', snapshot.name, 'wal'))).toBeDefined();
    const skipHead = await db.snapshot({ skipHead: true });
    await expect(stat(join(directory, 'snapshots', skipHead.name, 'wal'))).rejects.toThrow();
    const exported = await db.exportBlock(join(directory, 'exported'));
    expect(exported.meta.stats.numSeries).toBeGreaterThan(0);
    expect(await readdir(join(directory, 'exported'))).toContain(exported.meta.ulid);
    await db.compact();
    expect(db.blockMetadata().length).toBeGreaterThan(0);
    const blockSnapshot = await db.snapshot({ skipHead: true });
    expect(await readdir(join(directory, 'snapshots', blockSnapshot.name, 'blocks')))
      .toEqual(expect.arrayContaining(db.blockMetadata().map(({ ulid }) => ulid)));
    await db.cleanTombstones();
    await db.close();

    const reopened = await TimeSeriesDatabase.open({ directory, blockDurationMs: 2_000, retentionDurationMs: 100_000 });
    expect(reopened.selectInstant([{ name: '__name__', operator: '=', value: 'keep_metric' }], 4_000, 1_000))
      .toHaveLength(1);
    expect(reopened.selectInstant(matcherSet[0]!, 2_000, 1_000)).toHaveLength(0);
    await reopened.close();
  });

  test('restores deleted ranges from full and blocks-only snapshots', async () => {
    const { directory, db } = await database({ blockDurationMs: 2_000 });
    const matcher = [{
      name: '__name__', operator: '=' as const, value: 'snapshot_delete',
    }];
    await db.append([
      sample('snapshot_delete', 1_000, 1),
      sample('snapshot_delete', 1_500, 2),
      sample('snapshot_delete', 3_000, 3),
    ]);
    await db.compact();
    expect(db.blockMetadata().length).toBeGreaterThan(0);
    await db.deleteSeries({ matchers: [matcher], start: 1_000, end: 1_000 });
    const full = await db.snapshot();
    const blocks = await db.snapshot({ skipHead: true });
    await db.close();

    for (const [snapshot, expected] of [
      [full, [1_500, 3_000]],
      [blocks, [1_500]],
    ] as const) {
      const restored = await TimeSeriesDatabase.open({
        directory: join(directory, 'snapshots', snapshot.name),
        blockDurationMs: 2_000,
      });
      try {
        const samples = restored.selectRange(matcher, { start: 0, end: 3_000 });
        const timestamps = samples.flatMap(
          (series) => series.samples.map(({ timestamp }) => timestamp),
        );
        expect(timestamps).toEqual(expected);
      } finally {
        await restored.close();
      }
    }
  });

  test('handles snapshot filesystem failures and aggregates shutdown errors', async () => {
    const empty = await database();
    const snapshot = await empty.db.snapshot();
    expect(await stat(join(empty.directory, 'snapshots', snapshot.name))).toBeDefined();
    await expect(empty.db.compact()).resolves.toEqual([]);
    await empty.db.close();

    const badBlocks = await database();
    const blockDirectory = join(badBlocks.directory, 'blocks');
    await rm(blockDirectory, { recursive: true, force: true });
    await writeFile(blockDirectory, 'not a directory');
    await expect(badBlocks.db.snapshot()).rejects.toThrow();
    await badBlocks.db.close();

    const badJournal = await database();
    await mkdir(join(badJournal.directory, 'deletions.json'));
    await expect(badJournal.db.snapshot()).rejects.toThrow();
    await badJournal.db.close();

    const singleFailure = await database();
    const singleWal = (singleFailure.db as any).runtime.state.wal as { close(): Promise<void> };
    const closeWal = singleWal.close.bind(singleWal);
    vi.spyOn(singleWal, 'close').mockImplementation(async () => {
      await closeWal();
      throw new Error('WAL close failed');
    });
    await expect(singleFailure.db.close()).rejects.toThrow('WAL close failed');
    await expect(singleFailure.db.close()).resolves.toBeUndefined();

    const multipleFailures = await database();
    const multipleRuntime = (multipleFailures.db as any).runtime;
    multipleRuntime.state.blockQueue = Promise.reject(new Error('block operation failed'));
    const closeInternalWal = multipleRuntime.state.wal.close.bind(multipleRuntime.state.wal);
    vi.spyOn(multipleRuntime.state.wal, 'close').mockImplementation(async () => {
      await closeInternalWal();
      throw new Error('second WAL close failed');
    });
    await expect(multipleFailures.db.close()).rejects.toBeInstanceOf(AggregateError);

    const snapshotFailure = await database({ enableMemorySnapshotOnShutdown: true });
    const snapshotWal = (snapshotFailure.db as any).runtime.state.wal as {
      close(): Promise<void>;
      createMemorySnapshot(snapshot: unknown): Promise<void>;
    };
    const closeSnapshotWal = vi.spyOn(snapshotWal, 'close');
    vi.spyOn(snapshotWal, 'createMemorySnapshot').mockRejectedValue(new Error('snapshot creation failed'));
    await expect(snapshotFailure.db.close()).rejects.toThrow('snapshot creation failed');
    expect(closeSnapshotWal).toHaveBeenCalledOnce();
  });

  test('rewrites exported legacy blocks and reloads multiple aligned blocks', async () => {
    const options = { blockDurationMs: 2_000, retentionDurationMs: 100_000 };
    const { directory, db } = await database(options);
    await db.append([
      sample('rewrite_keep_metric', 1_000, 1),
      sample('rewrite_delete_metric', 1_500, 2),
      sample('rewrite_keep_metric', 5_000, 3),
      sample('rewrite_keep_metric', 9_000, 4),
    ]);
    await db.exportBlock();
    await db.exportBlock();
    await db.deleteSeries({
      matchers: [[{ name: '__name__', operator: '=', value: 'rewrite_delete_metric' }]],
      start: 1_500,
      end: 1_500,
    });
    await expect(db.compact()).resolves.toHaveLength(3);
    expect(db.blockMetadata().length).toBeGreaterThanOrEqual(2);
    expect(db.selectSeries([{ name: '__name__', operator: '=', value: 'rewrite_delete_metric' }])).toEqual([]);
    await expect(db.appendWithData([sample('too_old_scrape', 1_000, 1)], [], [], 'scrape')).resolves.toBe(0);
    await expect(db.append([sample('too_old_new_series', 1_000, 1)])).rejects.toBeInstanceOf(OutOfOrderSampleError);
    await db.compact();
    await db.close();

    const reopened = await TimeSeriesDatabase.open({ directory, ...options });
    expect(reopened.blockMetadata().length).toBeGreaterThanOrEqual(2);
    expect(reopened.selectSeries([{ name: '__name__', operator: '=', value: 'rewrite_keep_metric' }])).toHaveLength(1);
    await reopened.close();
  });

  test('deduplicates stale WAL samples against persisted block samples', async () => {
    const { db } = await database({ blockDurationMs: 2_000, retentionDurationMs: 100_000 });
    const persisted = sample('indexed_window_metric', 1_000, 1);
    await db.append([persisted, sample('indexed_window_metric', 3_000, 3)]);
    await expect(db.compact()).resolves.toHaveLength(1);

    const runtime = (db as any).runtime;
    runtime.state.walSamples.append(persisted);
    runtime.state.maintenanceNeeded = true;
    await expect(db.compact()).resolves.toEqual([]);

    expect(db.selectInstant([{ name: '__name__', operator: '=', value: 'indexed_window_metric' }], 1_000, 1_000))
      .toMatchObject([{ value: 1 }]);
    await db.close();
  });

  test('reports deletion journal write failures and block directory read failures', async () => {
    const failedDelete = await database();
    const failedDeleteSample = sample('failed_delete_metric', 1_000, 1);
    await failedDelete.db.appendWithExemplars([failedDeleteSample], [createExemplar({
      seriesLabels: failedDeleteSample.labels,
      labels: [{ name: 'trace_id', value: 'failed-delete' }],
      timestamp: 1_000,
      value: 1,
    })]);
    await rm(failedDelete.directory, { recursive: true, force: true });
    await expect(failedDelete.db.deleteSeries({
      matchers: [[{ name: '__name__', operator: '=', value: 'failed_delete_metric' }]], start: 0, end: 2_000,
    })).rejects.toThrow();
    await failedDelete.db.close();

    const failedWrite = await database();
    const failedWriteSample = sample('failed_write_metric', 1_000, 1);
    await failedWrite.db.appendWithExemplars([failedWriteSample], [createExemplar({
      seriesLabels: failedWriteSample.labels,
      labels: [{ name: 'trace_id', value: 'failed-write' }],
      timestamp: 1_000,
      value: 1,
    })]);
    const probe = await open(join(failedWrite.directory, 'file-handle-probe'), 'w');
    const fileHandlePrototype = Object.getPrototypeOf(probe);
    await probe.close();
    const writeFailure = vi.spyOn(fileHandlePrototype, 'writeFile').mockRejectedValueOnce(new Error('journal write failed'));
    try {
      await expect(failedWrite.db.deleteSeries({
        matchers: [[{ name: '__name__', operator: '=', value: 'failed_write_metric' }]], start: 0, end: 2_000,
      })).rejects.toThrow('journal write failed');
    } finally {
      writeFailure.mockRestore();
    }
    await failedWrite.db.close();

    const failedRename = await database();
    await failedRename.db.append([sample('failed_rename_metric', 1_000, 1)]);
    await mkdir(join(failedRename.directory, 'deletions.json'));
    await expect(failedRename.db.deleteSeries({
      matchers: [[{ name: '__name__', operator: '=', value: 'failed_rename_metric' }]], start: 0, end: 2_000,
    })).rejects.toThrow();
    await failedRename.db.close();

    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-block-path-'));
    directories.push(directory);
    const blockPath = join(directory, 'blocks-file');
    await writeFile(blockPath, 'not a directory');
    await expect(TimeSeriesDatabase.open({ directory, blockDirectory: blockPath })).rejects.toThrow();
  });

  test('clears deletion state after removing the last sample', async () => {
    const { db } = await database();
    const deleted = sample('delete_last_sample', 1_000, 1);
    await db.append([deleted]);
    await db.deleteSeries({
      matchers: [[{ name: '__name__', operator: '=', value: 'delete_last_sample' }]],
      start: 1_000,
      end: 1_000,
    });
    expect(db.stats().endTime).toBeUndefined();
    await db.append([deleted]);
    expect(db.selectSeries([{ name: '__name__', operator: '=', value: 'delete_last_sample' }])).toEqual([]);
    await db.close();
  });

  test('ignores symlinks while syncing snapshots and measuring retained blocks', async () => {
    const options = {
      blockDurationMs: 2_000,
      retentionDurationMs: 100_000,
      retentionSizeBytes: 1_000_000,
    };
    const { directory, db } = await database(options);
    await db.append([sample('symlink_block_metric', 1_000, 1), sample('symlink_block_metric', 3_000, 2)]);
    await db.compact();
    await db.close();

    const blockPath = join(directory, 'blocks', db.blockMetadata()[0]!.ulid);
    await symlink('missing-block-target', join(blockPath, 'ignored-link'));
    const reopened = await TimeSeriesDatabase.open({ directory, ...options });
    expect(reopened.stats().blockBytes).toBeGreaterThan(0);
    const walDirectory = ((reopened as any).runtime.state.wal as { filename: string }).filename;
    await symlink('missing-wal-target', join(walDirectory, 'ignored-link'));
    await expect(reopened.snapshot()).resolves.toMatchObject({ name: expect.any(String) });
    await reopened.close();
  });

  test('preserves TSDB state after obsolete-directory cleanup fails', async () => {
    const { directory, db } = await database();
    await mkdir(join(directory, 'blocks', '.tmp-01ARZ3NDEKTSV4RRFFQ69G5FAV-cleanup-failure'), { recursive: true });
    const runtime = (db as any).runtime;
    runtime.state.maintenanceNeeded = true;
    vi.spyOn(runtime.storageState, 'removeObsoleteBlockPath').mockRejectedValue(new Error('cleanup failed'));
    await expect(db.compact()).rejects.toThrow('Unable to remove obsolete TSDB blocks');
    await db.close();

    const failedReload = await database();
    await mkdir(join(failedReload.directory, 'blocks', '.tmp-01ARZ3NDEKTSV4RRFFQ69G5FAV-cleanup-failure'), { recursive: true });
    const failedRuntime = (failedReload.db as any).runtime;
    failedRuntime.state.maintenanceNeeded = true;
    const cleanupFailure = vi.spyOn(failedRuntime.storageState, 'removeObsoleteBlockPath').mockRejectedValue(new Error('cleanup failed'));
    await expect(failedReload.db.compact()).rejects.toThrow('Unable to remove obsolete TSDB blocks');
    cleanupFailure.mockRestore();
    await expect(failedReload.db.compact()).resolves.toEqual([]);
    await failedReload.db.close();
  });

  test('ignores missing obsolete blocks and surfaces other rename failures', async () => {
    const { directory, db } = await database();
    const runtime = (db as any).runtime;

    await expect(runtime.storageState.removeObsoleteBlockPath(join(directory, 'missing-block'))).resolves.toBeUndefined();

    const source = join(directory, 'source-block');
    const blockDirectoryFile = join(directory, 'blocks-file');
    await mkdir(source);
    await writeFile(blockDirectoryFile, 'not a directory');
    const originalBlockDirectory = runtime.state.blockDirectory;
    runtime.state.blockDirectory = blockDirectoryFile;
    await expect(runtime.storageState.removeObsoleteBlockPath(source)).rejects.toMatchObject({ code: 'ENOTDIR' });
    runtime.state.blockDirectory = originalBlockDirectory;
    await db.close();
  });

  test('registers an in-database export block and discards exemplars when retention is disabled', async () => {
    const { db } = await database({ maxExemplars: 0 });
    const labels = normalizeLabels([{ name: '__name__', value: 'export_metric' }]);
    const exemplar = createExemplar({
      seriesLabels: labels,
      labels: [{ name: 'trace_id', value: 'trace-export' }],
      timestamp: 1_000,
      value: 1,
    });
    await db.appendWithExemplars([createSample({ labels, timestamp: 1_000, value: 1 })], [exemplar]);
    expect(db.stats().exemplarCount).toBe(0);

    const block = await db.exportBlock();
    expect(db.blockMetadata().map(({ ulid }) => ulid)).toContain(block.meta.ulid);
    expect(db.stats().blockCount).toBe(1);
    await db.close();
  });

  test('skips a conflicting synthetic creation sample and removes deleted exemplars', async () => {
    const { db } = await database({ storeStartTimestamps: true, enableCreatedTimestampZeroIngestion: true });
    const createdLabels = normalizeLabels([{ name: '__name__', value: 'created_conflict' }]);
    await db.append([createSample({ labels: createdLabels, timestamp: 1_000, value: 7 })]);
    await db.append([sample('created_conflict', 2_000, 8, {}, 1_000)]);
    expect(db.selectRange([], { start: 0, end: 2_000 })
      .find(({ labels }) => labels.some(({ name, value }) => name === '__name__' && value === 'created_conflict'))?.samples)
      .toMatchObject([{ timestamp: 1_000, value: 7 }, { timestamp: 2_000, value: 8 }]);

    const exemplarLabels = normalizeLabels([{ name: '__name__', value: 'exemplified_for_delete' }]);
    const exemplar = createExemplar({
      seriesLabels: exemplarLabels,
      labels: [{ name: 'trace_id', value: 'remove-me' }],
      timestamp: 2_000,
      value: 9,
    });
    await db.appendWithExemplars([createSample({ labels: exemplarLabels, timestamp: 2_000, value: 9 })], [exemplar]);
    expect(db.selectExemplars([], { start: 0, end: 2_000 })).toHaveLength(1);
    await db.deleteSeries({
      matchers: [[{ name: '__name__', operator: '=', value: 'exemplified_for_delete' }]],
      start: 2_000,
      end: 2_000,
    });
    expect(db.selectExemplars([], { start: 0, end: 2_000 })).toEqual([]);
    await db.close();
  });

  test('applies a persisted deletion journal after restart and removes it after tombstone cleanup', async () => {
    const { directory, db } = await database();
    const deletedMatchers = [[{ name: '__name__', operator: '=' as const, value: 'journal_metric' }]];
    await db.append([
      sample('journal_metric', 1_000, 1),
      sample('journal_metric', 2_000, 2),
      sample('retained_metric', 2_000, 3),
    ]);
    await db.deleteSeries({ matchers: deletedMatchers, start: 2_000, end: 2_000 });
    await expect(stat(join(directory, 'deletions.json'))).resolves.toBeDefined();
    await db.close();

    const reopened = await TimeSeriesDatabase.open({ directory });
    expect(reopened.selectRange(deletedMatchers[0]!, { start: 0, end: 2_000 })[0]?.samples.map(({ timestamp }) => timestamp))
      .toEqual([1_000]);
    await reopened.cleanTombstones();
    await expect(stat(join(directory, 'deletions.json'))).rejects.toThrow();
    await reopened.close();

    const replayed = await TimeSeriesDatabase.open({ directory });
    try {
      expect(replayed.selectRange(deletedMatchers[0]!, { start: 0, end: 2_000 })[0]?.samples.map(({ timestamp }) => timestamp))
        .toEqual([1_000]);
      expect(replayed.selectSeries([{ name: '__name__', operator: '=', value: 'retained_metric' }])).toHaveLength(1);
    } finally {
      await replayed.close();
    }
  });

  test('rejects malformed deletion journals and compacts data by time and size retention', async () => {
    const invalidJournals = [
      '{',
      '[]',
      JSON.stringify({ version: 2, deletions: [] }),
      JSON.stringify({ version: 1, deletions: {} }),
      JSON.stringify({ version: 1, deletions: [null] }),
      JSON.stringify({ version: 1, deletions: [{ start: Number.MAX_SAFE_INTEGER + 1, end: 1, matchers: [[]] }] }),
      JSON.stringify({ version: 1, deletions: [{ start: 2, end: 1, matchers: [[]] }] }),
      JSON.stringify({ version: 1, deletions: [{ start: 1, end: 2, matchers: [] }] }),
      JSON.stringify({ version: 1, deletions: [{ start: 1, end: 2, matchers: [[]] }] }),
      JSON.stringify({ version: 1, deletions: [{ start: 1, end: 2, matchers: [[null]] }] }),
      JSON.stringify({ version: 1, deletions: [{ start: 1, end: 2, matchers: [[{ name: 'job', value: 'api', operator: '>' }]] }] }),
    ];
    for (const contents of invalidJournals) {
      const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-invalid-journal-'));
      directories.push(directory);
      await writeFile(join(directory, 'deletions.json'), contents);
      await expect(TimeSeriesDatabase.open({ directory })).rejects.toThrow();
    }

    const { db, directory } = await database({
      blockDurationMs: 2_000, retentionDurationMs: 100_000,
    });
    await db.append([
      sample('retention_metric', 1_000, 1),
      sample('retention_metric', 3_000, 2),
      sample('retention_metric', 5_000, 3),
      sample('retention_metric', 7_000, 4),
      sample('retention_metric', 9_000, 5),
    ]);
    await db.compact();
    expect(db.blockMetadata().map(({ minTime }) => minTime)).toEqual([0, 2_000, 4_000, 6_000]);
    await db.reconfigure({ outOfOrderTimeWindowMs: 0, retentionDurationMs: 4_000, retentionSizeBytes: 0, maxExemplars: 0 });
    await db.compact();
    expect(db.blockMetadata().map(({ minTime }) => minTime)).toEqual([4_000, 6_000]);

    const bytes = db.stats().blockBytes;
    expect(bytes).toBeGreaterThan(0);
    const blocks = db.blockMetadata();
    const walBytes = await directoryByteSize(db.stats().walPath);
    const newestBytes = await directoryByteSize(
      join(directory, 'blocks', blocks.at(-1)!.ulid),
    );
    const oldestBytes = await directoryByteSize(
      join(directory, 'blocks', blocks[0]!.ulid),
    );
    await db.reconfigure({
      outOfOrderTimeWindowMs: 0,
      retentionDurationMs: 100_000,
      retentionSizeBytes: Number(walBytes + newestBytes + oldestBytes / 2n),
      maxExemplars: 0,
    });
    await db.compact();
    expect(db.stats().sizeRetentionsTotal).toBe(1);
    expect(db.blockMetadata().length).toBeGreaterThan(0);
    expect(db.blockMetadata().length).toBeLessThan(2);
    expect(db.selectSeries([
      { name: '__name__', operator: '=', value: 'retention_metric' },
    ])).toHaveLength(1);
    await db.close();
  });

  test('applies time and size retention while compacting WAL samples', async () => {
    const byTime = await database({ blockDurationMs: 2_000, retentionDurationMs: 4_000 });
    await byTime.db.append([
      sample('time_retention_metric', 1_000, 1),
      sample('time_retention_metric', 3_000, 2),
      sample('time_retention_metric', 5_000, 3),
      sample('time_retention_metric', 7_000, 4),
      sample('time_retention_metric', 9_000, 5),
    ]);
    await byTime.db.compact();
    expect(byTime.db.blockMetadata().map(({ minTime }) => minTime)).toEqual([4_000, 6_000]);
    expect(byTime.db.stats().headSamples).toBe(1);
    await byTime.db.close();

    const bySize = await database({
      blockDurationMs: 2_000,
      retentionDurationMs: 100_000,
      retentionSizeBytes: 1,
    });
    await bySize.db.append([
      sample('size_retention_metric', 1_000, 1),
      sample('size_retention_metric', 3_000, 2),
    ]);
    await bySize.db.compact();
    expect(bySize.db.blockMetadata()).toEqual([]);
    expect(bySize.db.stats().sizeRetentionsTotal).toBe(1);
    expect(bySize.db.stats().headSamples).toBe(1);
    await bySize.db.close();
  });

  test('enforces runtime limits and agent-mode storage constraints', async () => {
    const { db } = await database({ maxExemplars: 4 });
    await expect(db.reconfigure({ outOfOrderTimeWindowMs: -1, retentionDurationMs: 1, maxExemplars: 1 }))
      .rejects.toThrow('outOfOrderTimeWindowMs');
    await expect(db.reconfigure({ outOfOrderTimeWindowMs: 0, retentionDurationMs: -1, maxExemplars: 1 }))
      .rejects.toThrow('retentionDurationMs');
    await expect(db.reconfigure({ outOfOrderTimeWindowMs: 0, retentionDurationMs: 1, retentionSizeBytes: -1, maxExemplars: 1 }))
      .rejects.toThrow('retentionSizeBytes');
    await expect(db.reconfigure({ outOfOrderTimeWindowMs: 0, retentionDurationMs: 1, maxExemplars: -1 }))
      .rejects.toThrow('maxExemplars');
    await db.reconfigure({ outOfOrderTimeWindowMs: 5, retentionDurationMs: 10_000, maxExemplars: 0 });
    expect(db.stats().retentionDurationMs).toBe(10_000);
    await db.close();
    await expect(db.reconfigure({ outOfOrderTimeWindowMs: 0, retentionDurationMs: 1, maxExemplars: 0 }))
      .rejects.toThrow('closed');

    const agent = await database({
      agentMode: true,
      agentRetentionMinTimeMs: 100,
      retentionDurationMs: 1_000,
      outOfOrderTimeWindowMs: 1_000,
    });
    const now = Date.now();
    await agent.db.append([sample('agent_metric', now - 600_000, 1), sample('agent_metric', now - 599_000, 2)]);
    expect(agent.db.stats()).toMatchObject({ blockCount: 0, samples: 2 });
    await expect(agent.db.compact(Number.NaN)).rejects.toThrow('Remote write timestamp must be a safe integer');
    await expect(agent.db.deleteSeries({
      matchers: [[{ name: '__name__', operator: '=', value: 'agent_metric' }]], start: 0, end: now,
    })).rejects.toThrow('Agent mode');
    await expect(agent.db.exportBlock()).rejects.toThrow('Agent mode');
    expect(await agent.db.compact(now)).toEqual([]);
    expect(agent.db.stats().samples).toBe(0);
    await agent.db.close();
  });

  test('drops conflicting scrape samples best-effort in agent mode', async () => {
    const { db } = await database({ agentMode: true, outOfOrderTimeWindowMs: 0 });
    const original = sample('best_effort_scrape', 10_000, 1);
    await db.append([original]);

    await expect(db.appendWithData([
      sample('best_effort_scrape', 10_000, 2),
      sample('best_effort_scrape', 9_000, 3),
      sample('best_effort_scrape', 11_000, 4),
    ], [], [], 'scrape')).resolves.toBe(0);

    expect(db.selectInstant([{ name: '__name__', operator: '=', value: 'best_effort_scrape' }], 11_000, 10_000))
      .toMatchObject([{ timestamp: 11_000, value: 4 }]);
    await db.close();
  });

  test('replays agent samples and fingerprints integer histograms and stale markers', async () => {
    const agent = await database({ agentMode: true, outOfOrderTimeWindowMs: 1_000 });
    const histogramLabels = normalizeLabels([{ name: '__name__', value: 'agent_integer_histogram' }]);
    const staleLabels = normalizeLabels([{ name: '__name__', value: 'agent_stale' }]);
    const histogram = createNativeHistogramSample({
      labels: histogramLabels,
      timestamp: 1_000,
      histogram: {
        representation: 'integer', schema: 0, count: 1n, sum: 1, zeroCount: 0n, zeroThreshold: 0,
        negativeSpans: [], negativeDeltas: [], positiveSpans: [{ offset: 0, length: 1 }],
        positiveDeltas: [1n], customValues: [], counterResetHint: 'unknown',
      },
    });
    const stale = createSample({ labels: staleLabels, timestamp: 1_000, value: Number.NaN, stale: true });
    await agent.db.append([histogram, stale]);
    await expect(agent.db.remoteWriteReplayData()).resolves.toMatchObject({ samples: [histogram, stale] });
    await agent.db.append([histogram, stale]);

    const conflicting = createNativeHistogramSample({
      ...histogram,
      histogram: { ...histogram.histogram, count: 2n, positiveDeltas: [2n] },
    });
    await expect(agent.db.append([conflicting])).rejects.toBeInstanceOf(DuplicateSampleError);
    await agent.db.close();

    const replayed = await TimeSeriesDatabase.open({ directory: agent.directory, agentMode: true, outOfOrderTimeWindowMs: 1_000 });
    expect(replayed.stats().samples).toBe(2);
    await replayed.close();
  });

  test('filters deleted samples while replaying the write-ahead log', async () => {
    const { directory, db } = await database();
    const matcher = { name: '__name__', value: 'replay_deleted_metric', operator: '=' as const };
    await db.append([sample('replay_deleted_metric', 1_000, 1)]);
    await db.append([sample('replay_retained_metric', 1_000, 2)]);
    await db.close();
    await writeFile(join(directory, 'deletions.json'), JSON.stringify({
      version: 1,
      deletions: [{ start: 1_000, end: 1_000, matchers: [[matcher]] }],
    }));

    const reopened = await TimeSeriesDatabase.open({ directory });
    expect(reopened.selectSeries([matcher])).toEqual([]);
    expect(reopened.selectSeries([{ name: '__name__', operator: '=', value: 'replay_retained_metric' }])).toHaveLength(1);
    await reopened.close();
  });

  test('skips deleted samples stored in blocks during startup', async () => {
    const options = { blockDurationMs: 2_000, retentionDurationMs: 100_000 };
    const { directory, db } = await database(options);
    await db.append([
      sample('block_tombstone_metric', 1_000, 1),
      sample('block_tombstone_metric', 3_000, 3),
    ]);
    await db.compact();
    expect(db.blockMetadata()).toHaveLength(1);
    await db.deleteSeries({
      matchers: [[{ name: '__name__', operator: '=', value: 'block_tombstone_metric' }]],
      start: 1_000,
      end: 1_000,
    });
    await db.close();

    const reopened = await TimeSeriesDatabase.open({ directory, ...options });
    expect(reopened.selectRange([{ name: '__name__', operator: '=', value: 'block_tombstone_metric' }], {
      start: 0,
      end: 3_000,
    })[0]?.samples.map(({ timestamp }) => timestamp)).toEqual([3_000]);
    await reopened.close();
  });

  test('ignores duplicate WAL records and rejects conflicting duplicate records on replay', async () => {
    const duplicate = await database({ agentMode: true });
    const duplicateSample = sample('wal_duplicate', 1_000, 1);
    const duplicateWal = (duplicate.db as any).runtime.state.wal as {
      append(samples: readonly unknown[], exemplars: readonly unknown[], metadata: readonly unknown[]): Promise<void>;
    };
    await duplicateWal.append([duplicateSample, duplicateSample], [], []);
    await duplicate.db.close();
    const duplicateReplay = await TimeSeriesDatabase.open({ directory: duplicate.directory, agentMode: true });
    expect(duplicateReplay.stats().samples).toBe(1);
    await duplicateReplay.close();

    const conflicting = await database({ agentMode: true });
    const conflictingWal = (conflicting.db as any).runtime.state.wal as {
      append(samples: readonly unknown[], exemplars: readonly unknown[], metadata: readonly unknown[]): Promise<void>;
    };
    await conflictingWal.append([
      sample('wal_conflict', 1_000, 1),
      sample('wal_conflict', 1_000, 2),
    ], [], []);
    await conflicting.db.close();
    await expect(TimeSeriesDatabase.open({ directory: conflicting.directory, agentMode: true }))
      .rejects.toBeInstanceOf(DuplicateSampleError);

    const standard = await database();
    const standardSample = sample('standard_wal_duplicate', 1_000, 1);
    const standardWal = (standard.db as any).runtime.state.wal as {
      append(samples: readonly unknown[], exemplars: readonly unknown[], metadata: readonly unknown[]): Promise<void>;
    };
    await standardWal.append([standardSample, standardSample], [], []);
    await standard.db.close();
    const standardReplay = await TimeSeriesDatabase.open({ directory: standard.directory });
    expect(standardReplay.stats().samples).toBe(1);
    await standardReplay.close();

    const standardConflict = await database();
    const standardConflictWal = (standardConflict.db as any).runtime.state.wal as {
      append(samples: readonly unknown[], exemplars: readonly unknown[], metadata: readonly unknown[]): Promise<void>;
    };
    await standardConflictWal.append([
      sample('standard_wal_conflict', 1_000, 1),
      sample('standard_wal_conflict', 1_000, 2),
    ], [], []);
    await standardConflict.db.close();
    await expect(TimeSeriesDatabase.open({ directory: standardConflict.directory }))
      .rejects.toBeInstanceOf(DuplicateSampleError);
  });

  test('replays samples that predate a reduced agent ordering window', async () => {
    const wideWindow = await database({ agentMode: true, outOfOrderTimeWindowMs: 10_000 });
    await wideWindow.db.append([sample('window_replay_metric', 10_000, 1)]);
    await wideWindow.db.append([sample('window_replay_metric', 1_000, 2)]);
    await wideWindow.db.close();

    const replayed = await TimeSeriesDatabase.open({
      directory: wideWindow.directory,
      agentMode: true,
      outOfOrderTimeWindowMs: 1_000,
    });
    expect(replayed.stats().samples).toBe(2);
    await replayed.close();
  });

  test('recalculates agent head statistics after compacting multiple retained buckets', async () => {
    const agent = await database({
      agentMode: true,
      agentRetentionMinTimeMs: 300_000,
      retentionDurationMs: 600_000,
      outOfOrderTimeWindowMs: 1_000,
    });
    const now = Date.now();
    const minute = 60_000;
    const bucketBoundary = Math.floor(now / minute) * minute;
    const expired = sample('agent_expired', bucketBoundary - 500_000, 1, { job: 'agent' });
    const retained = sample('agent_retained', bucketBoundary - 120_000, 2, { job: 'agent' });
    const recent = sample('agent_recent', bucketBoundary - 30_000, 3, { job: 'agent' });
    const exemplar = (entry: ReturnType<typeof sample>) => createExemplar({
      seriesLabels: entry.labels,
      labels: [{ name: 'trace_id', value: `trace-${entry.timestamp}` }],
      timestamp: entry.timestamp,
      value: entry.value,
    });
    await agent.db.appendWithExemplars([expired, recent, retained], [exemplar(expired), exemplar(recent), exemplar(retained)]);

    await agent.db.compact(now);

    expect(agent.db.stats().samples).toBe(2);
    expect(agent.db.stats().exemplarCount).toBe(2);
    expect(agent.db.cardinalityStats().headStats.numSeries).toBe(2);
    expect(agent.db.selectSeries([{ name: '__name__', operator: '=', value: 'agent_retained' }])).toHaveLength(1);
    expect(agent.db.selectSeries([{ name: '__name__', operator: '=', value: 'agent_expired' }])).toHaveLength(0);
    await expect(agent.db.compact(now)).resolves.toEqual([]);
    await agent.db.close();

    const minimumFirst = await database({
      agentMode: true,
      agentRetentionMinTimeMs: 300_000,
      retentionDurationMs: 600_000,
      outOfOrderTimeWindowMs: 1_000,
    });
    await minimumFirst.db.appendWithExemplars(
      [expired, retained, recent],
      [exemplar(expired), exemplar(retained), exemplar(recent)],
    );
    await minimumFirst.db.compact(now);
    await minimumFirst.db.close();
  });

  test('replays old agent samples without retaining out-of-window fingerprints', async () => {
    const original = await database({ agentMode: true, outOfOrderTimeWindowMs: 10_000 });
    await original.db.append([sample('agent_window_replay', 10_000, 10)]);
    await original.db.append([sample('agent_window_replay', 5_000, 5)]);
    await original.db.close();

    const replayed = await TimeSeriesDatabase.open({
      directory: original.directory,
      agentMode: true,
      outOfOrderTimeWindowMs: 0,
    });
    expect(replayed.stats().samples).toBe(2);
    (replayed as any).runtime.headInsert.insert(sample('agent_window_replay', 0, 0));
    expect(replayed.stats().samples).toBe(3);
    await replayed.close();
  });

  test('compacts an empty WAL checkpoint without a head timestamp', async () => {
    const { db } = await database();
    (db as any).runtime.state.walCheckpointNeeded = true;
    await expect(db.compact()).resolves.toEqual([]);
    await db.close();
  });

  test('keeps timestamps near the safe integer boundary in the head', async () => {
    const { db } = await database({
      blockDurationMs: 2_000, maxFutureTimeMs: Number.MAX_SAFE_INTEGER,
    });
    await db.append([sample('safe_boundary_metric', Number.MAX_SAFE_INTEGER, 1)]);
    await expect(db.compact()).resolves.toEqual([]);
    expect(db.blockMetadata()).toEqual([]);
    expect(db.stats().endTime).toBe(Number.MAX_SAFE_INTEGER);
    await db.close();
  });

  test('keeps timestamps near the lower safe integer boundary in the head', async () => {
    const { db } = await database({ outOfOrderTimeWindowMs: 1 });
    await db.append([sample('lower_safe_boundary_metric', Number.MIN_SAFE_INTEGER, 1)]);
    await expect(db.compact()).resolves.toEqual([]);
    expect(db.stats().startTime).toBe(Number.MIN_SAFE_INTEGER);
    await db.close();
  });

  test('writes and replays a clean shutdown memory snapshot', async () => {
    const { directory, db } = await database({ enableMemorySnapshotOnShutdown: true });
    await db.append([sample('shutdown_snapshot_metric', 1_000, 7)]);
    await db.close();

    const snapshot = await readMemorySnapshot(join(directory, 'memory-snapshot.json'));
    expect(snapshot?.samples).toEqual(expect.arrayContaining([expect.objectContaining({ timestamp: 1_000 })]));

    const replayed = await TimeSeriesDatabase.open({ directory, enableMemorySnapshotOnShutdown: true });
    expect(replayed.selectInstant(
      [{ name: '__name__', operator: '=', value: 'shutdown_snapshot_metric' }],
      1_000,
      1_000,
    )).toMatchObject([{ value: 7 }]);
    await replayed.close();
  });
});

test('instant head queries seek by time, respect stale markers and report reads in label order', async () => {
  const { db } = await database();
  try {
    const stale = createSample({ ...sample('b', 41, Number.NaN), stale: true });
    await db.append([
      ...Array.from({ length: 40 }, (_, i) => sample('b', i + 1, i)),
      stale, sample('b', 43, 42), sample('a', 20, 100),
    ]);
    const reads: number[] = [];
    expect(db.selectInstant([], 21, 2, {
      checkTimeout() {},
      onSampleRead: (point) => reads.push(point.timestamp),
    }).map((point) => point.value)).toEqual([100, 20]);
    expect(reads).toEqual([20, 21]);
    expect(db.selectInstant([], 22, 2).map((point) => point.value))
      .toEqual([21]);
    expect(db.selectInstant([], 40, 0)).toEqual([]);
    expect(db.selectInstant([], 42, 10)).toEqual([]);
    expect(db.selectInstant([], 44, 2).map((point) => point.value))
      .toEqual([42]);
    expect(
      db.selectInstant([], Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    ).toHaveLength(2);
  } finally {
    await db.close();
  }
});
