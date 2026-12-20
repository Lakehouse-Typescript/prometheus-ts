import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

describe('PromQL cooperative range fast paths', () => {
  let directory: string | undefined;
  let database: TimeSeriesDatabase | undefined;

  afterEach(async () => {
    await database?.close();
    database = undefined;
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
    directory = undefined;
  });

  test('evaluates cached range functions, selectors, labels, aggregates and binary expressions', async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-range-coverage-'));
    database = await TimeSeriesDatabase.open({
      directory,
      storeStartTimestamps: true,
    });
    const sample = (
      metric: string,
      timestamp: number,
      value: number,
      labels: Readonly<Record<string, string>>,
      startTimestamp?: number,
    ) =>
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: metric },
          ...Object.entries(labels).map(([name, labelValue]) => ({
            name,
            value: labelValue,
          })),
        ]),
        timestamp,
        ...(startTimestamp === undefined ? {} : { startTimestamp }),
        value,
      });
    const samples = [];
    for (const [timestamp, one, two, counter] of [
      [1_000, 2, 3, 10],
      [2_000, 4, 6, 15],
      [3_000, 8, 9, 20],
    ]) {
      samples.push(
        sample('fast_metric', timestamp!, one!, {
          job: 'api',
          instance: 'one',
        }),
        sample('fast_metric', timestamp!, two!, {
          job: 'api',
          instance: 'two',
        }),
        sample('other_metric', timestamp!, timestamp! / 1_000, {
          job: 'api',
          instance: 'one',
        }),
        sample(
          'counter_total',
          timestamp!,
          counter!,
          { job: 'api', instance: 'one' },
          500,
        ),
      );
    }
    for (const [timestamp, value] of [[1_000, 1], [2_000, 2], [3_000, 3]]) {
      samples.push(
        sample('fast_metric', timestamp!, value!, {
          job: 'api',
          instance: 'three',
        }),
      );
    }
    samples.push(
      sample('average_overflow_metric', 1_000, 1e308, {
        job: 'api',
        instance: 'one',
      }),
      sample('average_overflow_metric', 1_000, 1e308, {
        job: 'api',
        instance: 'two',
      }),
      sample('negative_metric', 1_000, -1, {
        job: 'api',
        instance: 'negative',
      }),
      sample('negative_metric', 2_000, -2, {
        job: 'api',
        instance: 'negative',
      }),
      sample('ratio_metric', 1_000, 1e-12, { job: 'api', instance: 'ratio' }),
      sample('ratio_metric', 2_000, 1, { job: 'api', instance: 'ratio' }),
      sample('ratio_metric', 3_000, 1e308, { job: 'api', instance: 'ratio' }),
      sample('invalid_date_metric', 1_000, 1e100, {
        job: 'api',
        instance: 'invalid',
      }),
    );
    for (let index = 0; index < 66; index += 1) {
      samples.push(
        sample('quantile_series', 1_000 + index * 1_000, index, {
          job: 'api',
          instance: 'quantile',
        }),
      );
    }
    for (let index = 0; index < 35; index += 1) {
      const timestamp = 1_000 + index * 1_000;
      const labels = { job: 'api', instance: 'dense' };
      samples.push(
        sample('dense_metric', timestamp, index + 1, labels),
        sample('dense_metric_right', timestamp, index + 2, labels),
        sample('dense_counter_total', timestamp, index * 5 + 10, labels),
      );
    }
    const histogram: NativeHistogramInput = {
      representation: 'integer',
      schema: 0,
      count: 1n,
      sum: 2,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 1 }],
      customValues: [],
      counterResetHint: 'unknown',
      negativeDeltas: [],
      positiveDeltas: [1n],
    };
    const histogramLabels = normalizeLabels([
      { name: '__name__', value: 'native_histogram' },
      { name: 'job', value: 'api' },
    ]);
    for (const timestamp of [1_000, 2_000, 3_000]) {
      samples.push(
        createNativeHistogramSample({
          labels: histogramLabels,
          timestamp,
          histogram,
        }),
      );
      for (const [bound, value] of [
        ['0.5', 1],
        ['1', 2],
        ['+Inf', 3],
      ] as const) {
        samples.push(
          sample('request_duration_seconds_bucket', timestamp, value, {
            job: 'api',
            instance: 'one',
            le: bound,
          }),
        );
      }
    }
    const floatToHistogramLabels = normalizeLabels([
      { name: '__name__', value: 'mixed_smoothed' },
      { name: 'job', value: 'api' },
      { name: 'instance', value: 'one' },
    ]);
    const histogramToFloatLabels = normalizeLabels([
      { name: '__name__', value: 'histogram_mixed' },
      { name: 'job', value: 'api' },
      { name: 'instance', value: 'one' },
    ]);
    samples.push(
      sample('mixed_smoothed', 1_000, 1, { job: 'api', instance: 'one' }),
      createNativeHistogramSample({
        labels: floatToHistogramLabels,
        timestamp: 3_000,
        histogram,
      }),
      createNativeHistogramSample({
        labels: histogramToFloatLabels,
        timestamp: 1_000,
        histogram,
      }),
      sample('histogram_mixed', 3_000, 2, { job: 'api', instance: 'one' }),
    );
    samples.push(
      sample('reset_counter_total', 1_000, 10, {
        job: 'api',
        instance: 'reset',
      }),
      sample('reset_counter_total', 2_000, 2, {
        job: 'api',
        instance: 'reset',
      }),
      sample('reset_counter_total', 3_000, 4, {
        job: 'api',
        instance: 'reset',
      }),
      sample(
        'start_counter_total',
        3_000,
        5,
        { job: 'api', instance: 'start' },
        2_500,
      ),
      sample(
        'start_counter_total',
        4_000,
        7,
        { job: 'api', instance: 'start' },
        2_500,
      ),
    );
    samples.push(
      sample('target_info', 3_000, 1, {
        job: 'api',
        instance: 'one',
        team: 'infra',
        version: 'v1',
      }),
    );
    await database.append(samples);
    const engine = new PromQLQueryEngine(database, {
      useStartTimestamps: true,
    });
    const queries = [
      'fast_metric',
      'sum by (job) (fast_metric)',
      'avg by (job) (fast_metric)',
      'min by (job) (fast_metric)',
      'max by (job) (fast_metric)',
      'count by (job) (fast_metric)',
      'group by (job) (fast_metric)',
      'stddev by (job) (fast_metric)',
      'stdvar by (job) (fast_metric)',
      'label_replace(fast_metric, "copy", "$1", "instance", "(.*)")',
      'label_join(fast_metric, "joined", "-", "job", "instance")',
      'fast_metric + other_metric',
      'fast_metric - other_metric',
      'fast_metric * other_metric',
      'fast_metric / other_metric',
      'fast_metric % other_metric',
      'fast_metric ^ other_metric',
      'fast_metric atan2 other_metric',
      'fast_metric bitand other_metric',
      'fast_metric bitor other_metric',
      'fast_metric bitxor other_metric',
      'fast_metric + on (job, instance) group_left other_metric',
      'fast_metric > other_metric',
      'other_metric + on (job) group_right fast_metric',
      'sum_over_time(fast_metric[2s])',
      'avg_over_time(fast_metric[2s])',
      'min_over_time(fast_metric[2s])',
      'max_over_time(fast_metric[2s])',
      'count_over_time(fast_metric[2s])',
      'present_over_time(fast_metric[2s])',
      'sum_over_time(native_histogram[2s])',
      'avg_over_time(fast_metric[2s] @ 2)',
      'rate(counter_total[2s] anchored)',
      'rate(counter_total[2s] smoothed)',
      'sum_over_time(negative_metric[2s])',
      'sum_over_time(ratio_metric[2s])',
      'quantile_over_time(0.5, fast_metric[2s])',
      'quantile_over_time(-1, fast_metric[2s])',
      'sum by (job) (sum_over_time(fast_metric[2s]))',
      'min by (job) (max_over_time(fast_metric[2s]))',
      'sum by (job) (deriv(fast_metric[2s]))',
      'sum by (job) (predict_linear(fast_metric[2s], 5))',
      'fast_metric offset 1s',
      'fast_metric @ 2',
      'rate(counter_total[2s])',
      'irate(counter_total[2s])',
      'increase(counter_total[2s])',
      'sum(rate(counter_total[2s]))',
      'rate(reset_counter_total[2s])',
      'irate(reset_counter_total[2s])',
      'increase(reset_counter_total[2s])',
      'resets(reset_counter_total[2s])',
      'sum(irate(reset_counter_total[2s]))',
      'rate(start_counter_total[2s])',
      'deriv(fast_metric[2s])',
      'predict_linear(fast_metric[2s], 5)',
    ];

    for (const query of queries) {
      const result = await engine.evaluateRangeAsync(
        query,
        1_000,
        35_000,
        1_000,
      );
      expect(result.series.length, query).toBeGreaterThan(0);
    }
    const denseLabelCall = await engine.evaluateRangeAsync(
      'label_replace(fast_metric, "copy", "$1", "instance", "(.*)")',
      1_000,
      3_000,
      1_000,
    );
    expect(denseLabelCall.series).toHaveLength(3);
    expect(denseLabelCall.series[0]?.samples).toHaveLength(3);
    const denseLongSelector = await engine.evaluateRangeAsync(
      'dense_metric',
      1_000,
      35_000,
      1_000,
    );
    expect(denseLongSelector.series[0]?.samples).toHaveLength(35);
    const denseLongLabelCall = await engine.evaluateRangeAsync(
      'label_replace(dense_metric, "copy", "$1", "instance", "(.*)")',
      1_000,
      35_000,
      1_000,
    );
    expect(denseLongLabelCall.series[0]?.samples).toHaveLength(35);
    const denseLongBinary = await engine.evaluateRangeAsync(
      'dense_metric + dense_metric_right', 1_000, 35_000, 1_000,
    );
    expect(denseLongBinary.series[0]?.samples).toHaveLength(35);
    const denseLongAverage = await engine.evaluateRangeAsync(
      'avg_over_time(dense_metric[5s])', 1_000, 35_000, 1_000,
    );
    expect(denseLongAverage.series[0]?.samples).toHaveLength(35);
    const denseLongRate = await engine.evaluateRangeAsync(
      'rate(dense_counter_total[5s])', 1_000, 35_000, 1_000,
    );
    expect(denseLongRate.series[0]?.samples.length).toBeGreaterThan(0);
    const denseMatrix = await engine.evaluateRangeAsync(
      'fast_metric[2s:1s]',
      1_000,
      3_000,
      1_000,
      { includeQueryStats: true },
    );
    expect(denseMatrix.series).toHaveLength(3);
    const largeQuantile = await engine.evaluateRangeAsync(
      'quantile_over_time(0.5, quantile_series[65s])',
      66_000,
      66_000,
      1_000,
    );
    expect(largeQuantile.series).toHaveLength(1);
    const overflowingSum = await engine.evaluateRangeAsync(
      'sum by (job) (average_overflow_metric)',
      1_000,
      3_000,
      1_000,
    );
    expect(overflowingSum.series[0]?.samples[0]?.value).toBe(Infinity);
    const overflowingMean = await engine.evaluateRangeAsync(
      'avg by (job) (average_overflow_metric)',
      1_000,
      3_000,
      1_000,
    );
    expect(overflowingMean.series[0]?.samples[0]?.value).toBeCloseTo(1e308);

    const trackedStats: unknown[] = [];
    const trackedQueries = [
      '1',
      'fast_metric',
      'fast_metric + other_metric',
      'sum_over_time(fast_metric[2s])',
      'quantile_over_time(0.5, fast_metric[2s])',
      'stddev_over_time(fast_metric[2s])',
      'deriv(fast_metric[2s])',
      'rate(counter_total[2s])',
      'sum_over_time((fast_metric)[2s:1s])',
      'fast_metric[2s:1s]',
      'sum_over_time(native_histogram[2s])',
      'count_over_time(fast_metric[2s])',
      'present_over_time(fast_metric[2s])',
      'absent_over_time(missing_metric[2s])',
      'absent_over_time(fast_metric[2s])',
      'sort_by_label(fast_metric, "instance")',
      'sort_desc(fast_metric)',
      'sort(native_histogram)',
      'year()',
      'day_of_month(fast_metric)',
      'year(native_histogram)',
      'year(invalid_date_metric)',
      'timestamp(fast_metric)',
      'start_timestamp(counter_total)',
      'start_timestamp(vector(1))',
      'histogram_count(native_histogram)',
      'histogram_avg(native_histogram)',
      'histogram_stddev(native_histogram)',
      'vector(1)',
      'scalar(fast_metric)',
      'pi()',
      'time()',
      'abs(fast_metric)',
    ];
    const trackedExperimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
      useStartTimestamps: true,
    });
    for (const query of trackedQueries) {
      const trackedEngine =
        query.startsWith('sort_by_label') || query.startsWith('start_timestamp')
          ? trackedExperimental
          : engine;
      const result = await trackedEngine.evaluateRangeAsync(
        query,
        1_000,
        3_000,
        1_000,
        {
          includeQueryStats: true,
          onQueryStats: (stats) => trackedStats.push(stats),
        },
      );
      if (
        query === 'absent_over_time(fast_metric[2s])' ||
        query === 'start_timestamp(vector(1))' ||
        query === 'sort(native_histogram)' ||
        query === 'year(native_histogram)'
      ) {
        expect(result.series, query).toEqual([]);
      } else {
        expect(result.series.length, query).toBeGreaterThan(0);
      }
    }
    expect(trackedStats).toHaveLength(trackedQueries.length);
    const delayedTracked = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
      enableDelayedNameRemoval: true,
      useStartTimestamps: true,
    });
    const delayedDate = await delayedTracked.evaluateRangeAsync(
      'year(fast_metric)',
      1_000,
      3_000,
      1_000,
      {
        includeQueryStats: true,
        onQueryStats: (stats) => trackedStats.push(stats),
      },
    );
    expect(delayedDate.series).toHaveLength(3);
    const sortedByInstance = await trackedExperimental.evaluateAsync(
      'sort_by_label(fast_metric, "instance")',
      3_000,
    );
    expect(sortedByInstance.kind).toBe('vector');
    const sortedByMissingLabel = await trackedExperimental.evaluateAsync(
      'sort_by_label(fast_metric, "missing")',
      3_000,
    );
    expect(sortedByMissingLabel.kind).toBe('vector');
    const sortedDescending = await trackedExperimental.evaluateAsync(
      'sort_by_label_desc(fast_metric, "instance")',
      3_000,
    );
    expect(sortedDescending.kind).toBe('vector');

    for (const query of [
      'fast_metric smoothed',
      'fast_metric + 1',
      '1 + fast_metric',
      '1 + 2',
      'native_histogram * 2',
      'native_histogram / 2',
      '2 * native_histogram',
      'native_histogram / 0',
      'native_histogram * -2',
      'native_histogram + 1',
      'native_histogram </ 2',
      '2 </ native_histogram',
      'native_histogram >/ 2',
      'native_histogram + native_histogram',
    ]) {
      const result = await engine.evaluateAsync(query, 3_000);
      expect(result.kind, query).toBe(query === '1 + 2' ? 'scalar' : 'vector');
    }
    const interpolatedFloat = await engine.evaluateAsync(
      'fast_metric smoothed',
      2_500,
    );
    expect(interpolatedFloat.kind).toBe('vector');
    expect(
      interpolatedFloat.kind === 'vector'
        ? interpolatedFloat.samples
            .map((item) => item.value)
            .sort((a, b) => a - b)
        : [],
    ).toEqual([2.5, 6, 7.5]);
    const interpolatedHistogram = await engine.evaluateAsync(
      'native_histogram smoothed',
      2_500,
    );
    expect(interpolatedHistogram).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    const mixedSmoothed = await engine.evaluateAsync(
      'mixed_smoothed smoothed',
      2_000,
    );
    expect(mixedSmoothed).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    const mixedHistogram = await engine.evaluateAsync(
      'histogram_mixed smoothed',
      2_000,
    );
    expect(mixedHistogram).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(
      await engine.evaluateAsync('fast_metric smoothed', 35_000),
    ).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 8 }),
        expect.objectContaining({ value: 9 }),
        expect.objectContaining({ value: 3 }),
      ]),
    });

    for (const query of [
      '1',
      'sqrt(fast_metric)',
      'count_over_time(native_histogram[2s])',
      'sum by (job) (native_histogram)',
    ]) {
      const result = await engine.evaluateRangeAsync(
        query,
        1_000,
        35_000,
        1_000,
      );
      expect(result.series.length, query).toBeGreaterThan(0);
    }

    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    for (const query of [
      'absent(missing_metric)',
      'absent_over_time(missing_metric[2s])',
      'histogram_quantile(0.5, native_histogram)',
      'histogram_fraction(-1, 1, native_histogram)',
      'histogram_quantiles(native_histogram, "quantile", 0.5, 0.9)',
      'histogram_quantile(0.5, request_duration_seconds_bucket)',
      'histogram_fraction(0.25, 0.75, request_duration_seconds_bucket)',
      'histogram_quantiles(request_duration_seconds_bucket, ' +
        '"quantile", 0.5, 0.9)',
      'info(fast_metric)',
      'info(fast_metric, {team="infra"})',
      'info(fast_metric, {__name__="target_info"})',
    ]) {
      const result = await experimental.evaluateRangeAsync(
        query,
        1_000,
        3_000,
        1_000,
      );
      expect(result.series.length, query).toBeGreaterThan(0);
    }
    expect(
      (
        await experimental.evaluateRangeAsync(
          'info(fast_metric, {team="missing"})',
          1_000,
          3_000,
          1_000,
        )
      ).series,
    ).toEqual([]);
    expect(
      (
        await experimental.evaluateRangeAsync(
          'absent(fast_metric)',
          1_000,
          3_000,
          1_000,
        )
      ).series,
    ).toEqual([]);
    expect(
      (
        await experimental.evaluateRangeAsync(
          'absent_over_time(fast_metric[2s])',
          1_000,
          3_000,
          1_000,
        )
      ).series,
    ).toEqual([]);

    const delayed = new PromQLQueryEngine(database, {
      enableDelayedNameRemoval: true,
    });
    for (const query of [
      'sum_over_time(fast_metric[2s])',
      'quantile_over_time(0.5, fast_metric[2s])',
      'label_replace(fast_metric, "copy", "$1", "instance", "(.*)")',
      'fast_metric + other_metric',
      'rate(counter_total[2s])',
    ]) {
      const result = await delayed.evaluateRangeAsync(
        query,
        1_000,
        35_000,
        1_000,
      );
      expect(result.series.length, query).toBeGreaterThan(0);
    }
  });

  test('yields while preparing and aggregating more than a thousand series', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-range-coverage-many-'),
    );
    database = await TimeSeriesDatabase.open({ directory });
    const manySamples = Array.from({ length: 1_025 }, (_, index) => {
      const labels = normalizeLabels([
        { name: 'instance', value: String(index) },
        { name: 'job', value: 'api' },
      ]);
      return [
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'many_series' },
            ...labels,
          ]),
          timestamp: 1_000,
          value: index + 1,
        }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'many_series_right' },
            ...labels,
          ]),
          timestamp: 1_000,
          value: index + 2,
        }),
      ];
    }).flat();
    await database.append(manySamples);
    const engine = new PromQLQueryEngine(database);
    const aggregate = await engine.evaluateRangeAsync(
      'sum by (job) (many_series)',
      1_000,
      3_000,
      1_000,
    );
    expect(aggregate.series).toHaveLength(1);
    expect(aggregate.series[0]?.samples).toHaveLength(3);
    const deviation = await engine.evaluateRangeAsync(
      'stddev by (job) (many_series)',
      1_000,
      400_000,
      100_000,
    );
    expect(deviation.series).toHaveLength(1);
    const selector = await engine.evaluateRangeAsync(
      'many_series',
      1_000,
      1_000,
      1_000,
    );
    expect(selector.series).toHaveLength(1_025);
    const fallbackVector = await engine.evaluateRangeAsync(
      'sort(many_series)',
      1_000,
      3_000,
      1_000,
    );
    expect(fallbackVector.series).toHaveLength(1_025);
    const binary = await engine.evaluateRangeAsync(
      'many_series + many_series_right',
      1_000,
      3_000,
      1_000,
    );
    expect(binary.series).toHaveLength(1_025);
    const transformed = await engine.evaluateRangeAsync(
      'label_join(many_series, "copy", "-", "job", "instance")',
      1_000,
      3_000,
      1_000,
    );
    expect(transformed.series).toHaveLength(1_025);
    const matrix = await engine.evaluateRangeAsync(
      'many_series[2s:1s]',
      1_000,
      3_000,
      1_000,
      { includeQueryStats: true },
    );
    expect(matrix.series).toHaveLength(1_025);
    const cooperativeLabels = await engine.evaluateRangeAsync(
      'label_join(many_series, "copy", "-", "job", "instance")',
      1_000,
      3_000,
      1_000,
      { includeQueryStats: true },
    );
    expect(cooperativeLabels.series).toHaveLength(1_025);
    const cooperativeDates = await engine.evaluateRangeAsync(
      'year(many_series)',
      1_000,
      3_000,
      1_000,
      { includeQueryStats: true },
    );
    expect(cooperativeDates.series).toHaveLength(1_025);
  });

  test('covers large cooperative selector, range, quantile and rate paths', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-range-coverage-cooperative-'),
    );
    database = await TimeSeriesDatabase.open({ directory });
    const samples = [];
    for (let seriesIndex = 0; seriesIndex < 1_025; seriesIndex += 1) {
      const labels = normalizeLabels([
        { name: '__name__', value: 'cooperative_metric' },
        { name: 'instance', value: String(seriesIndex) },
        { name: 'job', value: 'api' },
      ]);
      for (let timestamp = 1_000; timestamp <= 66_000; timestamp += 1_000) {
        samples.push(
          createSample({
            labels,
            timestamp,
            value: seriesIndex + timestamp / 1_000,
          }),
        );
      }
      const counterLabels = normalizeLabels([
        { name: '__name__', value: 'cooperative_counter_total' },
        { name: 'instance', value: String(seriesIndex) },
        { name: 'job', value: 'api' },
      ]);
      for (const [timestamp, value] of [
        [1_000, 10],
        [2_000, 20],
        [3_000, 30],
      ] as const) {
        samples.push(
          createSample({
            labels: counterLabels,
            timestamp,
            value: seriesIndex * 10 + value,
          }),
        );
      }
    }
    await database.append(samples);

    const engine = new PromQLQueryEngine(database);
    const selector = await engine.evaluateRangeAsync(
      'cooperative_metric',
      1_000,
      17_000,
      1_000,
    );
    expect(selector.series).toHaveLength(1_025);
    expect(selector.series[0]?.samples).toHaveLength(17);

    const transformed = await engine.evaluateRangeAsync(
      'label_replace(cooperative_metric, "copy", "$1", "instance", "(.*)")',
      1_000,
      17_000,
      1_000,
    );
    expect(transformed.series).toHaveLength(1_025);
    expect(transformed.series[0]?.samples).toHaveLength(17);

    const average = await engine.evaluateRangeAsync(
      'avg_over_time(cooperative_metric[5s])',
      60_000,
      62_000,
      1_000,
    );
    expect(average.series).toHaveLength(1_025);
    expect(average.series[0]?.samples).toHaveLength(3);

    const quantile = await engine.evaluateRangeAsync(
      'quantile_over_time(0.5, cooperative_metric[66s])',
      66_000,
      66_000,
      1_000,
    );
    expect(quantile.series).toHaveLength(1_025);

    const aggregate = await engine.evaluateRangeAsync(
      'sum by (job) (cooperative_metric)',
      66_000,
      66_000,
      1_000,
    );
    expect(aggregate.series).toHaveLength(1);

    const rate = await engine.evaluateRangeAsync(
      'rate(cooperative_counter_total[2s])',
      3_000,
      3_000,
      1_000,
    );
    expect(rate.series).toHaveLength(1_025);
  });
});
