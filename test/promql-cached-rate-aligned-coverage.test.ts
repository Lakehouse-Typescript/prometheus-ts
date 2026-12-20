import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample } from '../src/model/sample.js';
import type {
  AggregateExpression,
  CallExpression,
  SelectorExpression,
} from '../src/promql/ast.js';
import {
  evaluateAlignedCachedRateAggregate,
  cachedCounterExtrapolationFactor,
} from '../src/promql/engine/engine-cached-rate-aligned-aggregate.js';
import type {
  CachedRateAggregatePlan,
  CachedRateRangeCall,
  CachedRateRangeSeries,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'odd_counter' },
  { name: 'job', value: 'api' },
]);
const selector: SelectorExpression = {
  kind: 'selector',
  name: 'odd_counter',
  matchers: [],
  rangeMs: 2_000,
  offsetMs: 0,
};
const call: CallExpression = {
  kind: 'call',
  name: 'rate',
  arguments: [selector],
};
const aggregateExpression: AggregateExpression = {
  kind: 'aggregate',
  operator: 'sum',
  expression: call,
};

function sample(timestamp: number, value = 0): FloatSample {
  return createSample({ labels, timestamp, value });
}

function series(
  groupedRateSafe = true,
  metricNameAnnotated = false,
): CachedRateRangeSeries {
  return {
    labels,
    outputLabels: normalizeLabels([{ name: 'job', value: 'api' }]),
    samples: [sample(1_000), sample(2_000), sample(3_000)],
    resetIndexes: [],
    startIndex: 0,
    endIndex: 0,
    resetStartIndex: 0,
    resetEndIndex: 0,
    highestReadEndIndex: 0,
    metricNameAnnotated,
    groupedRateSafe,
  };
}

function plan(
  name: CachedRateRangeCall['name'] = 'rate',
  overrides: Partial<CachedRateAggregatePlan['aligned']> = {},
  seriesItems: readonly CachedRateRangeSeries[] = [series()],
  rangeMs = 2_000,
): CachedRateRangeCall {
  const aligned = {
    referenceSamples: [sample(1_000), sample(2_000), sample(3_000)],
    cumulativeValues: [new Float64Array([0, 10, 30])],
    safeGroupCounts: [1],
    fallbackSeriesIndexes: [],
    windowStartIndex: 0,
    windowEndIndex: 0,
    ...overrides,
  };
  return {
    expression: { ...call, name },
    name,
    selector,
    rangeMs,
    series: seriesItems,
    aggregate: {
      expression: aggregateExpression,
      groupIndexes: seriesItems.map(() => 0),
      groups: [{
        labels: normalizeLabels([{ name: 'job', value: 'api' }]),
        sum: { value: 99, correction: 2 },
        count: 4,
        dropName: true,
      }],
      aligned,
    },
  };
}

function context(costTracker?: unknown): PromQLQueryContext {
  return {
    annotations: new Set<string>(),
    checkTimeout: vi.fn(),
    rangeEvaluation:
      costTracker === undefined ? undefined : ({ costTracker } as never),
  } as unknown as PromQLQueryContext;
}

function evaluate(
  cache: CachedRateRangeCall,
  queryContext = context(),
  extra: Partial<Parameters<typeof evaluateAlignedCachedRateAggregate>[0]> = {},
) {
  return evaluateAlignedCachedRateAggregate({
    cache,
    timestamp: 3_000,
    rangeStart: 1_000,
    rangeEnd: 3_000,
    context: queryContext,
    enableDelayedNameRemoval: false,
    enableTypeAndUnitLabels: false,
    evaluateFallback: vi.fn(),
    consumeSamples: vi.fn(),
    ...extra,
  });
}

describe('aligned cached rate aggregation coverage', () => {
  test('evaluates rate, increase, and irate windows and annotates eligible series once', () => {
    for (const [name, expected] of [
      ['rate', 20],
      ['increase', 40],
      ['irate', 20],
    ] as const) {
      const queryContext = context();
      const cache = plan(name);
      const consumeSamples = vi.fn();
      const result = evaluate(cache, queryContext, {
        consumeSamples,
        enableDelayedNameRemoval: true,
      });
      expect(result?.samples).toMatchObject([
        { value: expected, timestamp: 3_000 },
      ]);
      expect(consumeSamples).toHaveBeenCalledWith(2);
      expect(cache.aggregate?.groups[0]).toMatchObject({
        sum: { value: expected, correction: 0 },
        count: 1,
        dropName: true,
      });
      expect(cache.aggregate?.aligned).toMatchObject({
        windowStartIndex: 1,
        windowEndIndex: 3,
      });
      if (name !== 'irate') {
        expect(queryContext.annotations.size).toBe(1);
        evaluate(cache, queryContext);
        expect(queryContext.annotations.size).toBe(1);
      }
    }
    const noDelayedNameRemoval = plan('rate');
    evaluate(noDelayedNameRemoval);
    expect(noDelayedNameRemoval.aggregate?.groups[0]?.dropName).toBe(false);
  });

  test('includes fallback series, skips unsafe groups, and handles empty windows', () => {
    const safe = series(false);
    const cache = plan(
      'rate',
      {
        safeGroupCounts: [0],
        fallbackSeriesIndexes: Array.from(
          { length: 1_025 },
          (_, index) => index,
        ),
      },
      [safe],
    );
    const queryContext = context();
    const evaluateFallback = vi.fn((_seriesIndex: number, active: number[]) => {
      const group = cache.aggregate!.groups[0]!;
      group.sum.value += 2;
      if (active.length === 0) {active.push(0);}
    });
    const result = evaluate(cache, queryContext, { evaluateFallback });
    expect(result?.samples).toMatchObject([{ value: 2_050, timestamp: 3_000 }]);
    expect(evaluateFallback).toHaveBeenCalledTimes(1_025);
    expect(queryContext.checkTimeout).toHaveBeenCalled();

    const infiniteCache = plan(
      'rate',
      { safeGroupCounts: [0], fallbackSeriesIndexes: [0] },
      [safe],
    );
    const infiniteResult = evaluate(infiniteCache, context(), {
      evaluateFallback: (_seriesIndex, active) => {
        infiniteCache.aggregate!.groups[0]!.sum.value = Infinity;
        active.push(0);
      },
    });
    expect(infiniteResult?.samples[0]?.value).toBe(Infinity);

    const emptyCache = plan();
    const empty = evaluate(emptyCache, context(), {
      rangeStart: 3_000,
      rangeEnd: 3_000,
    });
    expect(empty?.samples).toEqual([]);
    expect(emptyCache.aggregate?.groups[0]).toMatchObject({
      sum: { value: 0, correction: 0 },
      count: 0,
      dropName: false,
    });
  });

  test('returns undefined for incomplete plans, tracked queries, and non-finite aligned values', () => {
    const complete = plan();
    expect(evaluate({ ...complete, aggregate: undefined })).toBeUndefined();
    expect(
      evaluate({
        ...complete,
        aggregate: { ...complete.aggregate!, aligned: undefined },
      }),
    ).toBeUndefined();
    expect(
      evaluate({
        ...complete,
        aggregate: { ...complete.aggregate!, expression: undefined },
      }),
    ).toBeUndefined();
    expect(evaluate(plan('resets'))).toBeUndefined();
    expect(evaluate(complete, context({}))).toBeUndefined();

    const infiniteRate = plan('rate', {}, [series()], 0);
    expect(evaluate(infiniteRate)).toBeUndefined();
  });

  test('falls back when a window delta is too small for grouped totals', () => {
    const cache = plan('rate', {
      cumulativeValues: [new Float64Array([0, 1e12, 1e12 + 0.001])],
    });
    expect(evaluate(cache)).toBeUndefined();
    expect(cache.aggregate?.aligned?.windowEndIndex).toBe(0);
  });

  test('covers counter extrapolation boundaries and virtual zero timestamps', () => {
    expect(
      cachedCounterExtrapolationFactor(
        2_000,
        3_000,
        2,
        0,
        5_000,
        10,
        100,
        undefined,
      ),
    ).toBeCloseTo(1.6);
    expect(
      cachedCounterExtrapolationFactor(
        2_000,
        3_000,
        2,
        1_000,
        4_000,
        0,
        0,
        1_500,
      ),
    ).toBeCloseTo(5 / 3);
    expect(
      cachedCounterExtrapolationFactor(
        1_000,
        1_000,
        2,
        0,
        2_000,
        0,
        0,
        undefined,
      ),
    ).toBeNaN();
    expect(
      cachedCounterExtrapolationFactor(
        1_000,
        2_000,
        1,
        0,
        3_000,
        0,
        0,
        undefined,
      ),
    ).toBeCloseTo(1);
    expect(
      cachedCounterExtrapolationFactor(2_000, 3_000, 2, 1_000, 4_000, 0, 0, 0),
    ).toBeCloseTo(3);
    expect(
      cachedCounterExtrapolationFactor(
        2_000,
        3_000,
        2,
        800,
        4_000,
        -1,
        2,
        undefined,
      ),
    ).toBeCloseTo(2.5);
    expect(
      cachedCounterExtrapolationFactor(
        2_000,
        3_000,
        2,
        1_000,
        3_000,
        10,
        1,
        undefined,
      ),
    ).toBeCloseTo(2);
  });
});
