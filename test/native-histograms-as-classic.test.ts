import { describe, expect, test, vi } from 'vitest';
import { labelsFingerprint, matchesLabels, normalizeLabels, type LabelMatcher } from '../src/model/labels.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { createSample, type Sample, type TimeSeries } from '../src/model/sample.js';
import {
  nativeHistogramsAsClassicQueryable,
} from '../src/storage/native-histograms-as-classic.js';
import {
  estimateSelectedRanges, estimateSelectedRangesCooperatively,
  mergeTimeSeriesCooperatively,
} from '../src/storage/native-histograms-as-classic-operations.js';
import type {
  QueryExecutionContext,
  QuerySelectorRange,
  Queryable,
} from '../src/storage/interfaces.js';

function histogram(
  timestamp: number,
  customValues: readonly number[] = [0.5, 1],
  bucketDeltas: readonly bigint[] = [2n, 3n],
  stale = false,
  startTimestamp?: number,
) {
  return createNativeHistogramSample({
    labels: normalizeLabels([{ name: '__name__', value: 'latency' }, { name: 'job', value: 'api' }]),
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    ...(stale ? { stale: true as const } : {}),
    histogram: {
      representation: 'integer',
      schema: -53,
      count: bucketDeltas.reduce((sum, value, index) => sum + value * BigInt(bucketDeltas.length - index), 0n),
      sum: stale ? Number.NaN : 4,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: customValues.length === 0 ? [] : [{ offset: 0, length: customValues.length }],
      positiveDeltas: [...bucketDeltas],
      negativeDeltas: [],
      customValues: [...customValues],
      counterResetHint: 'unknown',
    },
  });
}

function float(metricName: string, timestamp: number, value: number, extra: Readonly<Record<string, string>> = {}) {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: metricName },
      ...Object.entries(extra).map(([name, labelValue]) => ({ name, value: labelValue })),
    ]),
    timestamp,
    value,
  });
}

function selector(metricName: string, extra: readonly LabelMatcher[] = []): readonly LabelMatcher[] {
  return [{ name: '__name__', operator: '=', value: metricName }, ...extra];
}

function fakeStorage(samples: readonly Sample[], extras: Readonly<{
  classic?: readonly Sample[];
  estimate?: (selectors: readonly QuerySelectorRange[], context: QueryExecutionContext) => { seriesTouched: number; samplesRead: number };
}> = {}) {
  const allSamples = [...samples, ...(extras.classic ?? [])];
  const grouped = new Map<string, { labels: TimeSeries['labels']; samples: Sample[] }>();
  for (const sample of allSamples) {
    const key = labelsFingerprint(sample.labels);
    const series = grouped.get(key) ?? { labels: sample.labels, samples: [] };
    series.samples.push(sample);
    grouped.set(key, series);
  }
  const sampleSeries: readonly TimeSeries[] = [...grouped.values()];
  const storage: Queryable = {
    prepareQuery: vi.fn(async () => storage),
    estimateQueryCost: extras.estimate ? vi.fn(extras.estimate) : undefined,
    selectInstant: vi.fn((matchers, timestamp, lookback) => allSamples.filter((sample) =>
      sample.timestamp <= timestamp && sample.timestamp >= timestamp - lookback
      && matchesLabels(sample.labels, matchers))),
    selectRange: vi.fn((matchers, range) => sampleSeries
      .filter((series) => matchesLabels(series.labels, matchers))
      .map((series) => ({
        ...series,
        samples: series.samples.filter((sample) => sample.timestamp >= range.start && sample.timestamp <= range.end),
      }))
      .filter((series) => series.samples.length > 0)),
    selectSeries: vi.fn((_matchers, range) => sampleSeries.filter((series) =>
      range === undefined || series.samples.some((sample) => sample.timestamp >= range.start && sample.timestamp <= range.end))),
    labelNames: vi.fn(() => ['__name__', 'job']),
    labelValues: vi.fn(() => ['api']),
  };
  return storage;
}

describe('native histogram projection into classic selectors', () => {
  test('filters projected buckets and handles storage without iterators',
    async () => {
      const native = histogram(1_000);
      const storage = fakeStorage([native]);
      const context: QueryExecutionContext = { checkTimeout: vi.fn() };
      const matchers = selector('latency_bucket', [
        { name: 'le', operator: '=~', value: '0.*' },
      ]);
      const selectors = [{ matchers, start: 0, end: 2_000 }];
      const estimate = await estimateSelectedRangesCooperatively(
        storage, selectors, context,
      );
      const expected = estimateSelectedRanges(storage, selectors, context);
      expect(estimate).toEqual(expected);

      storage.iterateInstant = async function* (labels, time, lookback, ctx) {
        yield* storage.selectInstant(labels, time, lookback, ctx);
      };
      storage.iterateRawRange = async function* (labels, range, ctx) {
        yield* storage.selectRange(labels, range, ctx);
      };
      const queryable = nativeHistogramsAsClassicQueryable(storage);
      const instant: Sample[] = [];
      const instantStream = queryable.iterateInstant!(matchers, 1_000, 5_000);
      for await (const item of instantStream) {
        instant.push(item);
      }
      expect(instant).toHaveLength(1);
      expect(instant[0]).toMatchObject({ value: 2 });
      const ranges: TimeSeries[] = [];
      const rangeStream = queryable.iterateRawRange!(matchers, selectors[0]!);
      for await (const item of rangeStream) {
        ranges.push(item);
      }
      expect(ranges).toHaveLength(1);
      expect(ranges[0]?.samples).toEqual(instant);
      const empty = { labels: native.labels, samples: [] };
      const merged = await mergeTimeSeriesCooperatively([empty], [], context);
      expect(merged).toEqual([]);
    });

  test('converts classic count, sum, and custom buckets for instant selectors', () => {
    const native = histogram(1_000);
    const storage = fakeStorage([native]);
    const queryable = nativeHistogramsAsClassicQueryable(storage);
    const context: QueryExecutionContext = {
      checkTimeout: vi.fn(),
      onSeriesRead: vi.fn(),
      onSampleRead: vi.fn(),
      signal: new AbortController().signal,
    };

    expect(queryable.selectInstant(selector('latency_count'), 1_000, 5_000, context)).toMatchObject([
      { labels: expect.arrayContaining([{ name: '__name__', value: 'latency_count' }, { name: 'job', value: 'api' }]), value: 7 },
    ]);
    expect(queryable.selectInstant(selector('latency_sum'), 1_000, 5_000)[0]).toMatchObject({ value: 4 });
    const buckets = queryable.selectInstant(selector('latency_bucket'), 1_000, 5_000);
    expect(buckets).toHaveLength(3);
    expect(buckets.find((sample) => sample.labels.some(({ name, value }) => name === 'le' && value === '0.5'))?.value).toBe(2);
    expect(buckets.find((sample) => sample.labels.some(
      ({ name, value }) => name === 'le' && value === '1.0',
    ))?.value).toBe(7);
    expect(buckets.find((sample) => sample.labels.some(({ name, value }) => name === 'le' && value === '+Inf'))?.value).toBe(7);
    expect(context.onSeriesRead).toHaveBeenCalled();
    expect(context.onSampleRead).toHaveBeenCalled();
    expect(storage.selectInstant.mock.calls[0]?.[3]).not.toHaveProperty('onSampleRead');
    expect(storage.selectInstant.mock.calls[0]?.[3]).toHaveProperty('signal', context.signal);
  });

  test('formats scientific float boundaries as classic decimal labels', () => {
    const sample = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency' }, { name: 'job', value: 'api' }]),
      timestamp: 3_000,
      histogram: {
        representation: 'float',
        schema: -53,
        count: 7,
        sum: 4,
        zeroCount: 0,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 2 }],
        negativeCounts: [],
        positiveCounts: [2, 5],
        customValues: [-1e-7, 1e21],
        counterResetHint: 'unknown',
      },
    });
    const queryable = nativeHistogramsAsClassicQueryable(fakeStorage([sample]));
    const buckets = queryable.selectInstant(selector('latency_bucket'), 3_000, 5_000);

    expect(buckets).toEqual(expect.arrayContaining([
      expect.objectContaining({
        labels: expect.arrayContaining([{ name: 'le', value: '-1e-07' }]),
        value: 2,
      }),
      expect.objectContaining({
        labels: expect.arrayContaining([{ name: 'le', value: '1e+21' }]),
        value: 7,
      }),
      expect.objectContaining({ labels: expect.arrayContaining([{ name: 'le', value: '+Inf' }]), value: 7 }),
    ]));
  });

  test('formats valid negative infinite and negative zero bucket boundaries', () => {
    const queryable = nativeHistogramsAsClassicQueryable(fakeStorage([
      histogram(4_000, [Number.NEGATIVE_INFINITY, -0], [1n, 2n]),
    ]));
    const buckets = queryable.selectInstant(selector('latency_bucket'), 4_000, 5_000);

    expect(new Set(buckets.map((sample) => sample.labels.find(({ name }) => name === 'le')?.value)))
      .toEqual(new Set(['-0.0', '-Inf', '+Inf']));
  });

  test('respects bucket matchers, non-convertible selectors, stale samples, and classic priority', () => {
    const native = histogram(2_000);
    const existing = float('latency_count', 2_000, 99, { job: 'api' });
    const stale = createSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency_count' }, { name: 'job', value: 'api' }]),
      timestamp: 2_000, value: Number.NaN, stale: true,
    });
    const storage = fakeStorage([native], { classic: [existing, stale] });
    const queryable = nativeHistogramsAsClassicQueryable(storage);
    expect(queryable.selectInstant(selector('latency_count'), 2_000, 5_000)[0]).toMatchObject({ value: 99 });
    const exactBucket = queryable.selectInstant(selector('latency_bucket', [{ name: 'le', operator: '=', value: '0.5' }]), 2_000, 5_000);
    expect(exactBucket).toHaveLength(1);
    expect(exactBucket[0]?.value).toBe(2);
    const filteredCount = queryable.selectInstant(selector('latency_count', [{ name: 'le', operator: '=', value: '0.5' }]), 2_000, 5_000);
    expect(filteredCount).toEqual([]);
    const unsupported = [{ name: '__name__', operator: '=~', value: 'latency_count' }] as const;
    expect(queryable.selectInstant(unsupported, 2_000, 5_000)).toEqual([existing, stale]);
    expect(storage.selectInstant).toHaveBeenCalledWith(unsupported, 2_000, 5_000, undefined);
    expect(queryable.selectRange(unsupported, { start: 1_000, end: 3_000 }))
      .toEqual(storage.selectRange(unsupported, { start: 1_000, end: 3_000 }));
    expect(() => queryable.selectInstant(selector('latency_count'), 2_000, 5_000, {
      checkTimeout: () => { throw new Error('deadline'); },
    })).toThrow('deadline');
  });

  test('projects time series, emits stale markers for disappeared buckets, and merges duplicate timestamps', () => {
    const first = histogram(1_000, [0.5, 1], [2n, 3n]);
    const second = histogram(2_000, [1], [4n], false, 1_500);
    const third = histogram(3_000, [], []);
    const storage = fakeStorage([first, second, third]);
    const queryable = nativeHistogramsAsClassicQueryable(storage);
    const context: QueryExecutionContext = {
      checkTimeout: vi.fn(),
      onSeriesRead: vi.fn(),
      onSampleRead: vi.fn(),
    };
    const series = queryable.selectRange(selector('latency_bucket'), { start: 0, end: 3_000 }, context);
    const halfSecondBucket = series.find((item) => item.labels.some(({ name, value }) => name === 'le' && value === '0.5'));
    expect(halfSecondBucket?.samples).toMatchObject([
      { timestamp: 1_000, value: 2 },
      { timestamp: 2_000, startTimestamp: 1_500, stale: true, value: Number.NaN },
    ]);
    expect(series.find((item) => item.labels.some(
      ({ name, value }) => name === 'le' && value === '1.0',
    ))?.samples.at(-1))
      .toMatchObject({ timestamp: 3_000, stale: true });
    expect(context.onSeriesRead).toHaveBeenCalled();
    expect(context.onSampleRead).toHaveBeenCalled();

    const duplicateClassic = float('latency_count', 1_000, 123, { job: 'api' });
    const duplicate = nativeHistogramsAsClassicQueryable(fakeStorage([first], { classic: [duplicateClassic] }));
    const merged = duplicate.selectRange(selector('latency_count'), { start: 0, end: 2_000 });
    expect(merged[0]?.samples[0]).toMatchObject({ value: 123 });

    const mixed = nativeHistogramsAsClassicQueryable(fakeStorage([
      first,
      float('latency', 4_000, 9, { job: 'api' }),
    ]));
    const mixedBuckets = mixed.selectRange(selector('latency_bucket'), { start: 0, end: 5_000 });
    expect(mixedBuckets.find((item) => item.labels.some(({ name, value }) => name === 'le' && value === '0.5'))?.samples.at(-1))
      .toMatchObject({ timestamp: 4_000, stale: true, value: Number.NaN });
  });

  test('handles stale histogram streams, unsupported schemas, and interruption callbacks', () => {
    const staleHistogram = histogram(2_000, [0.5, 1], [0n, 0n], true, 1_500);
    const nonCustom = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency' }]), timestamp: 3_000,
      histogram: {
        representation: 'integer', schema: 0, count: 0n, sum: 0, zeroCount: 0n, zeroThreshold: 0.001,
        negativeSpans: [], positiveSpans: [], positiveDeltas: [], negativeDeltas: [], customValues: [],
      },
    });
    const queryable = nativeHistogramsAsClassicQueryable(fakeStorage([
      histogram(1_000), staleHistogram, nonCustom, float('latency', 4_000, 9, { le: '' }),
    ]));
    const series = queryable.selectRange(selector('latency_bucket'), { start: 0, end: 4_000 });
    expect(series.flatMap((item) => item.samples).filter((sample) => sample.timestamp === 2_000 && sample.stale)).toHaveLength(3);
    expect(series.flatMap((item) => item.samples).some((sample) => sample.timestamp === 3_000 && sample.stale)).toBe(false);
    expect(queryable.selectInstant(selector('latency_bucket'), 4_000, 5_000)).toBeDefined();
    expect(queryable.selectInstant(selector('latency_sum'), 2_000, 5_000)[0])
      .toMatchObject({ startTimestamp: 1_500, stale: true, value: Number.NaN });
    expect(queryable.selectInstant(selector('latency_count'), 2_000, 5_000)[0])
      .toMatchObject({ startTimestamp: 1_500, stale: true, value: Number.NaN });

    const context: QueryExecutionContext = { checkTimeout: vi.fn(() => { throw new Error('deadline'); }) };
    expect(() => queryable.selectRange(selector('latency_bucket'), { start: 0, end: 4_000 }, context)).toThrow('deadline');
    expect(() => queryable.selectInstant(selector('latency_count'), 1_000, 5_000, context)).toThrow('deadline');
  });

  test('prepares converted selectors, estimates range and instant costs, and delegates metadata queries', async () => {
    const native = histogram(1_000);
    const estimate = vi.fn(() => ({ seriesTouched: 4, samplesRead: 10 }));
    const storage = fakeStorage([native], { estimate });
    const queryable = nativeHistogramsAsClassicQueryable(storage);
    const countSelector: QuerySelectorRange = { matchers: selector('latency_count'), start: 0, end: 2_000 };
    const sumSelector: QuerySelectorRange = { matchers: selector('latency_sum'), start: 0, end: 2_000 };
    const laterSumSelector: QuerySelectorRange = { ...sumSelector, start: 1_000 };
    const untouchedSelector: QuerySelectorRange = { matchers: selector('other'), start: 0, end: 2_000 };
    const context: QueryExecutionContext = { checkTimeout: vi.fn() };
    const prepared = await queryable.prepareQuery?.([
      countSelector, sumSelector, laterSumSelector, untouchedSelector,
    ], context);
    expect(storage.prepareQuery).toHaveBeenCalledWith(expect.arrayContaining([
      countSelector,
      sumSelector,
      laterSumSelector,
      untouchedSelector,
      expect.objectContaining({ matchers: expect.arrayContaining([
        { name: '__name__', operator: '=', value: 'latency' },
        { name: 'le', operator: '=', value: '' },
      ]) }),
    ]), context);
    const preparedSelectors = storage.prepareQuery.mock.calls[0]?.[0] ?? [];
    const nativeSourceSelectors = preparedSelectors.filter(({ matchers }) =>
      matchers.length === 2
      && matchers.some(({ name, operator, value }) => name === '__name__' && operator === '=' && value === 'latency')
      && matchers.some(({ name, operator, value }) => name === 'le' && operator === '=' && value === ''));
    expect(nativeSourceSelectors.map(({ start, end }) => [start, end])).toEqual([
      [0, 2_000],
      [1_000, 2_000],
    ]);
    expect(prepared?.selectInstant(selector('latency_count'), 1_000, 1_000)).toHaveLength(1);

    expect(queryable.estimateQueryCost?.([countSelector], context)).toMatchObject({ seriesTouched: 1, samplesRead: 1 });

    expect(queryable.estimateQueryCost?.([untouchedSelector, countSelector], context)).toMatchObject({ seriesTouched: 5, samplesRead: 11 });
    expect(estimate).toHaveBeenCalledWith([untouchedSelector], context);
    expect(context.checkTimeout).toHaveBeenCalledWith(true);
    expect(queryable.selectSeries(selector('latency'), { start: 0, end: 2_000 })).toHaveLength(1);
    expect(queryable.labelNames()).toEqual(['__name__', 'job']);
    expect(queryable.labelValues('job')).toEqual(['api']);
  });

  test('estimates costs without a storage estimator and handles selector scaling parameters', () => {
    const storage = fakeStorage([histogram(1_000)]);
    storage.estimateQueryCost = undefined;
    const queryable = nativeHistogramsAsClassicQueryable(storage);
    const context: QueryExecutionContext = { checkTimeout: vi.fn() };
    expect(queryable.estimateQueryCost?.([
      { matchers: selector('latency_count'), start: 0, end: 2_000, estimatedEvaluations: 2, instantSamplesPerEvaluation: 3 },
      { matchers: selector('latency_bucket'), start: 0, end: 2_000, estimatedEvaluations: 2, sampleWindowMs: 1_000 },
      { matchers: selector('other'), start: 0, end: 2_000, instantSamplesPerEvaluation: 1 },
    ], context)).toMatchObject({ seriesTouched: 4, samplesRead: 9 });

    const emptySeriesStorage = fakeStorage([]);
    emptySeriesStorage.estimateQueryCost = undefined;
    emptySeriesStorage.selectRange = vi.fn(() => [{
      labels: normalizeLabels([{ name: '__name__', value: 'other' }]),
      samples: [],
    }]);
    const emptySeriesQueryable = nativeHistogramsAsClassicQueryable(emptySeriesStorage);
    expect(emptySeriesQueryable.estimateQueryCost?.([
      { matchers: selector('other'), start: 0, end: 1, instantSamplesPerEvaluation: 1 },
    ], context)).toEqual({ seriesTouched: 1, samplesRead: 0 });
  });

  test('projects async selectors and estimates converted series through storage iterators', async () => {
    const native = histogram(1_000);
    const storage = fakeStorage([native, float('latency', 2_000, 9, { job: 'api' })], {
      classic: [
        float('latency_bucket', 1_000, 99, { job: 'api', le: '0.5' }),
        float('latency_count', 1_000, 101, { job: 'api' }),
      ],
    });
    storage.iterateInstant = async function* (matchers, timestamp, lookbackMs, context) {
      for (const sample of storage.selectInstant(matchers, timestamp, lookbackMs, context)) {yield sample;}
    };
    storage.iterateRawRange = async function* (matchers, range, context) {
      for (const series of storage.selectRange(matchers, range, context)) {yield series;}
    };

    const queryable = nativeHistogramsAsClassicQueryable(storage);
    const instantContext: QueryExecutionContext = {
      checkTimeout: vi.fn(),
      onSeriesRead: vi.fn(),
      onSampleRead: vi.fn(),
    };
    const instant: Sample[] = [];
    for await (const sample of queryable.iterateInstant!(selector('latency_count'), 1_000, 5_000, instantContext)) {
      instant.push(sample);
    }
    expect(instant).toEqual(queryable.selectInstant(selector('latency_count'), 1_000, 5_000));
    expect(instantContext.onSeriesRead).toHaveBeenCalled();
    expect(instantContext.onSampleRead).toHaveBeenCalled();

    const passthroughInstant: Sample[] = [];
    for await (const sample of queryable.iterateInstant!(selector('latency'), 1_000, 5_000)) {
      passthroughInstant.push(sample);
    }
    expect(passthroughInstant).toEqual([native]);

    const rangeContext: QueryExecutionContext = { checkTimeout: vi.fn() };
    const range: TimeSeries[] = [];
    for await (const series of queryable.iterateRawRange!(selector('latency_bucket'), { start: 0, end: 2_000 }, rangeContext)) {
      range.push(series);
    }
    expect(range).toEqual(queryable.selectRange(selector('latency_bucket'), { start: 0, end: 2_000 }));
    expect(range).toHaveLength(3);

    const passthroughRange: TimeSeries[] = [];
    for await (const series of queryable.iterateRawRange!(selector('latency'), { start: 0, end: 2_000 })) {
      passthroughRange.push(series);
    }
    expect(passthroughRange).toEqual(storage.selectRange(selector('latency'), { start: 0, end: 2_000 }));

    const selectors = [
      { matchers: selector('latency_count'), start: 0, end: 2_000 },
      { matchers: selector('other'), start: 0, end: 2_000 },
    ];
    const estimate = await queryable.estimateQueryCostAsync?.(selectors, { checkTimeout: vi.fn() });
    expect(estimate).toEqual({ seriesTouched: 1, samplesRead: 2 });

    const underlyingEstimate = vi.fn(async () => ({ seriesTouched: 2, samplesRead: 3 }));
    storage.estimateQueryCostAsync = underlyingEstimate;
    const estimatedWithUnderlying = await queryable.estimateQueryCostAsync?.(selectors, { checkTimeout: vi.fn() });
    expect(underlyingEstimate).toHaveBeenCalledWith([selectors[1]], expect.anything());
    expect(estimatedWithUnderlying).toEqual({ seriesTouched: 3, samplesRead: 5 });
  });

  test('omits query preparation when the underlying storage does not support it', () => {
    const storage = fakeStorage([]);
    storage.prepareQuery = undefined;

    expect(nativeHistogramsAsClassicQueryable(storage).prepareQuery).toBeUndefined();
  });

  test('preserves stale markers and costs in async projections', async () => {
    const storage = fakeStorage([
      histogram(1_000, [0.5, 1], [2n, 3n]),
      histogram(2_000, [1], [4n]),
      histogram(3_000, [1], [0n], true, 2_500),
      float('latency', 4_000, 9, { job: 'api' }),
    ]);
    storage.iterateRawRange = async function* (matchers, range, context) {
      for (const series of storage.selectRange(matchers, range, context)) {
        yield series;
      }
    };
    const queryable = nativeHistogramsAsClassicQueryable(storage);
    const matchers = selector('latency_bucket');
    const range = { start: 0, end: 4_000 };
    const actual: TimeSeries[] = [];
    for await (const series of queryable.iterateRawRange!(matchers, range)) {
      actual.push(series);
    }
    expect(actual).toEqual(queryable.selectRange(matchers, range));
    expect(actual.flatMap(({ samples }) => samples)
      .filter(({ stale }) => stale)).toHaveLength(3);

    const selectors = [
      { matchers, ...range, estimatedEvaluations: 3, sampleWindowMs: 1_000 },
      {
        matchers, ...range, estimatedEvaluations: 2,
        instantSamplesPerEvaluation: 2,
      },
    ];
    const context = { checkTimeout: vi.fn() };
    expect(await queryable.estimateQueryCostAsync!(selectors, context))
      .toEqual(queryable.estimateQueryCost!(selectors, context));
  });
});
