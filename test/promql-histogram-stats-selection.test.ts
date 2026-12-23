import { expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample, createPromQLNativeHistogram,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { parsePromQL } from '../src/promql/parser.js';
import type { Expression } from '../src/promql/ast.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  collectHistogramStatsSelectors, withHistogramStatsSelectors,
} from '../src/promql/engine/engine-histogram-stats-selectors.js';
import {
  histogramStatsInstantSamples,
  histogramStatsInstantSamplesCooperatively,
  histogramStatsRangeSamples,
  histogramStatsRangeSamplesCooperatively,
} from '../src/promql/engine/engine-histogram-stats-hints.js';
import { collectSelectorRanges } from
  '../src/promql/engine/engine-selector-range-collector.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = normalizeLabels([{ name: '__name__', value: 'hist' }]);

function histogram(timestamp: number, count: number,
  counterResetHint: 'unknown' | 'reset' | 'no-reset' | 'gauge' = 'unknown') {
  return createNativeHistogramSample({
    labels, timestamp,
    histogram: {
      representation: 'float', schema: 0, count, sum: count,
      zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [count],
      customValues: [], counterResetHint,
    },
  });
}

function context(): PromQLQueryContext {
  return { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;
}

function selectorNames(expression: Expression): string[] {
  switch (expression.kind) {
    case 'selector':
      return [expression.name ?? ''];
    case 'subquery':
    case 'unary':
      return selectorNames(expression.expression);
    case 'call':
      return expression.arguments.flatMap(selectorNames);
    case 'aggregate':
      return [
        ...(expression.parameter ? selectorNames(expression.parameter) : []),
        ...selectorNames(expression.expression),
      ];
    case 'binary':
      return [
        ...selectorNames(expression.left), ...selectorNames(expression.right),
      ];
    default:
      return [];
  }
}

// Mirrors TestDetectHistogramStatsDecoding from Prometheus v3.17.0.
test('selects histogram statistics only when buckets are unnecessary', () => {
  const cases: readonly [string, boolean, Readonly<Record<string, boolean>>?][]
    = [
      ['metric', false],
      ['histogram_count(metric)', true],
      ['histogram_sum(metric)', true],
      ['histogram_avg(metric)', true],
      ['histogram_count(rate(metric[1m]))', true],
      ['histogram_count(sum(rate(metric[1m])))', true],
      ['histogram_avg(sum by (job) (increase(metric[5m] @ 100)))', true],
      ['histogram_count(-metric * 2 / 3)', true],
      ['histogram_count((metric or other) unless third)', true],
      ['histogram_count(label_replace(last_over_time(metric[5m]), '
        + '"x", "$1", "y", "(.*)"))', true],
      ['histogram_count(limitk(1, avg_over_time(metric[5m])))', true],
      ['histogram_count(metric and count_over_time(other[5m]))', true],
      ['histogram_count(irate(metric[5m]) and delta(other[5m]) '
        + 'unless idelta(third[5m]))', true],
      ['histogram_count(sum_over_time(metric[5m]) '
        + 'or first_over_time(other[5m]))', true],
      ['histogram_count(metric and present_over_time(other[5m]) '
        + 'unless absent_over_time(third[5m]))', true],
      ['histogram_count(metric and ts_of_first_over_time(other[5m]) '
        + 'and ts_of_last_over_time(third[5m]))', true],
      ['histogram_count(sort_by_label(label_join(metric, "x", "-", "job"), '
        + '"x") or sort_by_label_desc(other, "job"))', true],
      ['histogram_count(avg(metric) and on() count(other) '
        + 'and on() group(third))', true],
      ['histogram_count(limit_ratio(0.5, metric))', true],
      ['histogram_count(info(rate(metric[5m])))', true],
      ['histogram_avg(info(metric, {env="prod"}))', true],
      ['histogram_count(sort(metric))', false],
      ['histogram_count(topk(2, metric))', false],
      ['histogram_quantile(0.9, metric)', false],
      ['histogram_fraction(0, 0.5, metric)', false],
      ['timestamp(metric)', true],
      ['start_timestamp(metric)', true],
      ['absent(metric)', true],
      ['histogram_stddev(metric)', false],
      ['histogram_stdvar(metric)', false],
      ['timestamp(histogram_stddev(metric))', false],
      ['timestamp(histogram_stdvar(metric))', false],
      ['histogram_count(last_over_time(metric[5m:1m]))', false],
      ['max_over_time(histogram_count(metric)[5m:1m])', false],
      ['histogram_count(metric == other)', false],
      ['histogram_count(metric != other)', false],
      ['timestamp(metric != other)', false],
      ['absent(metric == other)', false],
      ['histogram_count(metric + other)', false],
      ['histogram_count(first_over_time(metric[2m]) '
        + '- last_over_time(metric[2m]))', false],
      ['histogram_count(metric + (other - third))', false],
      ['timestamp(changes(metric[5m]))', false],
      ['timestamp(count_values("value", metric))', false],
      ['timestamp(resets(metric[5m]) > 0)', false],
      ['absent(resets(metric[5m]) > 0)', false],
      ['histogram_count(metric and changes(other[5m]) > 0)', true,
        { other: false }],
      ['histogram_count(metric and on() count_values("value", other))', true,
        { other: false }],
      ['histogram_count(metric) + histogram_quantile(0.9, other)', true,
        { other: false }],
      ['histogram_sum(metric </ 5)', false],
      ['histogram_count(increase(metric[5m])) == 0', true],
      ['histogram_sum(rate(metric[5m])) != 0', true],
      ['histogram_count(metric) > 0', true],
      ['histogram_count(metric) == histogram_count(other)', true],
      ['histogram_count(metric) != histogram_sum(other)', true],
      ['count_values("value", histogram_sum(metric))', true],
      ['timestamp(metric) == 0', true],
      ['histogram_quantile(0.9, histogram_count(metric))', true],
    ];
  for (const [query, skip, overrides = {}] of cases) {
    const expression = parsePromQL(query, {
      enableExperimentalFunctions: true,
    });
    const selected = new Set(
      [...collectHistogramStatsSelectors(expression)]
        .map((selector) => selector.name),
    );
    for (const name of selectorNames(expression)) {
      expect(selected.has(name), `${query}: ${name}`)
        .toBe(overrides[name] ?? skip);
    }
  }

  const selector = parsePromQL('a');
  const shared = {
    kind: 'binary', operator: '+', bool: false, left: {
      kind: 'call', name: 'histogram_count', arguments: [selector],
    }, right: selector,
  } satisfies Expression;
  expect(collectHistogramStatsSelectors(shared).size).toBe(0);
  const base = context();
  expect(withHistogramStatsSelectors(base, selector)).toBe(base);
  expect(withHistogramStatsSelectors(base, parsePromQL('histogram_count(a)')))
    .toHaveProperty('histogramStatsSelectors');
});

test('infers reset hints across mixed samples in both execution modes',
  async () => {
    const first = histogram(1_000, 5);
    const stale = createSample({
      labels, timestamp: 2_000, value: NaN, stale: true,
    });
    const reset = histogram(3_000, 2);
    const explicit = histogram(4_000, 4, 'no-reset');
    const gauge = histogram(5_000, 1, 'gauge');
    const last = histogram(6_000, 3);
    const samples = [first, stale, reset, explicit, gauge, last];
    const ctx = context();
    const result = histogramStatsRangeSamples(samples, ctx);
    expect(await histogramStatsRangeSamplesCooperatively(samples, ctx))
      .toEqual(result);
    expect(result.map((sample) => 'histogram' in sample
      ? sample.histogram.counterResetHint : 'float'))
      .toEqual(['unknown', 'float', 'reset', 'no-reset', 'gauge', 'no-reset']);

    const history = [{ labels, samples: samples.slice(0, 4) }];
    const selected = [first, stale, reset, explicit];
    const instant = histogramStatsInstantSamples(selected, history, ctx);
    const cooperative = await histogramStatsInstantSamplesCooperatively(
      selected, history, ctx,
    );
    expect(cooperative).toEqual(instant);
    expect(instant[2]).toMatchObject({
      histogram: { counterResetHint: 'reset' },
    });
    expect(instant[0]).toBe(first);
    expect(instant[1]).toBe(stale);
    expect(instant[3]).toBe(explicit);
    expect(histogramStatsInstantSamples([last], [], ctx)).toEqual([last]);
    expect(await histogramStatsInstantSamplesCooperatively([last], [], ctx))
      .toEqual([last]);
  });

test('preserves query histogram identity and yields for large inputs',
  async () => {
    const first = histogram(1_000, 4);
    const next = histogram(2_000, 2);
    const queryHistogram = createPromQLNativeHistogram(next.histogram);
    const signedHistogram = createPromQLNativeHistogram({
      ...queryHistogram, representation: 'float', count: -2, zeroCount: 0,
      negativeCounts: [], positiveCounts: [-2],
    });
    const signed = { ...next, histogram: signedHistogram };
    const ctx = context();
    const result = histogramStatsRangeSamples([first, signed], ctx);
    expect(result[1]).toMatchObject({
      histogram: { counterResetHint: 'reset' },
    });
    if (result[1] && 'histogram' in result[1]) {
      expect(() => createNativeHistogramSample(result[1])).toThrow();
    }
    const floats: Sample[] = Array.from({ length: 1_025 }, (_, index) =>
      createSample({ labels, timestamp: index, value: index }));
    expect(await histogramStatsRangeSamplesCooperatively(floats, ctx))
      .toEqual(floats);
    expect(await histogramStatsInstantSamplesCooperatively(floats, [], ctx))
      .toEqual(floats);
    expect(ctx.checkTimeout).toHaveBeenCalled();
  });

test('keeps instant lookback windows inside safe timestamp bounds',
  async () => {
    const minimum = Number.MIN_SAFE_INTEGER;
    const samples = [histogram(minimum, 5), histogram(minimum + 1_000, 2)];
    const ranges: { start: number; end: number }[] = [];
    const storage: Queryable = {
      selectInstant: (_matchers, timestamp, lookback) => samples
        .filter((sample) => sample.timestamp <= timestamp
          && timestamp - sample.timestamp < lookback).slice(-1),
      selectRange: (_matchers, range) => {
        ranges.push(range);
        if (!Number.isSafeInteger(range.start)) {throw new RangeError();}
        return [{ labels, samples: samples.filter((sample) =>
          sample.timestamp >= range.start && sample.timestamp <= range.end) }];
      },
      selectSeries: () => [], labelNames: () => [], labelValues: () => [],
    };
    const query = 'histogram_count(hist)';
    const selectors = collectSelectorRanges(
      parsePromQL(query), minimum, minimum + 1_000, {}, 1_000, 300_000,
    );
    expect(selectors[0]).toMatchObject({
      start: minimum, end: minimum + 1_000,
    });
    const engine = new PromQLQueryEngine(storage);
    const sync = engine.evaluate(query, minimum + 1_000);
    expect(await engine.evaluateAsync(query, minimum + 1_000)).toEqual(sync);
    expect(ranges.length).toBeGreaterThanOrEqual(2);
    expect(ranges.every(({ start }) => start === minimum)).toBe(true);
  });
