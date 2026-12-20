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

test('selects histogram statistics only when buckets are unnecessary', () => {
  const cases: readonly [string, readonly string[]][] = [
    ['a', []],
    ['histogram_count(a + b)', ['a', 'b']],
    ['histogram_count(a == b)', []],
    ['histogram_sum(a != b)', []],
    ['histogram_count(a + (b </ c))', ['a']],
    ['histogram_avg(a + (b >/ c))', ['a']],
    ['histogram_count(sum by(job)(a))', ['a']],
    ['histogram_count(topk(2, a))', ['a']],
    ['histogram_count(count_values("v", a))', []],
    ['histogram_count(sum_over_time(a[5m]))', ['a']],
    ['histogram_count(last_over_time(a[5m:1m]))', []],
    ['histogram_count(changes(a[5m]))', []],
    ['histogram_count(histogram_quantile(0.5, a))', []],
    ['timestamp(-a)', ['a']],
    ['histogram_count(a) + histogram_quantile(0.5, b)', ['a']],
  ];
  for (const [query, names] of cases) {
    const selectors = collectHistogramStatsSelectors(parsePromQL(query));
    expect([...selectors].map((selector) => selector.name), query)
      .toEqual(names);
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
