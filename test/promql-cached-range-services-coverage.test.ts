import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample } from '../src/model/sample.js';
import type {
  CachedRangeSelectorSeries,
  CachedRateAggregatePlan,
  CachedSimpleRangeAggregatePlan,
  CachedRegressionRangeCall,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCachedRangeAggregateService,
} from '../src/promql/engine/engine-cached-range-aggregates.js';
import {
  PromQLCachedRegressionRangeService,
} from '../src/promql/engine/engine-cached-regression-range.js';
import {
  cachedSimpleRangeAggregateWindowState,
} from '../src/promql/engine/engine-cached-range-series.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'cached_metric' },
  { name: 'job', value: 'api' },
]);

function sample(timestamp: number, value: number): FloatSample {
  return createSample({ labels, timestamp, value });
}

function series(
  samples: readonly FloatSample[],
  startIndex = 0,
  endIndex = samples.length,
): CachedRangeSelectorSeries {
  return { labels, samples, startIndex, endIndex };
}

function aggregate(
  operator: CachedSimpleRangeAggregatePlan['operator'] = 'sum',
): CachedSimpleRangeAggregatePlan {
  return {
    operator,
    groupIndexes: [0],
    groups: [
      {
        labels,
        sum: { value: 99, correction: 3 },
        count: 4,
        extreme: 6,
        dropName: false,
      },
    ],
    aligned: {
      referenceSamples: [sample(1_000, 0), sample(2_000, 0), sample(3_000, 0)],
      groupValues: [new Float64Array([2, 4, 6])],
      minimumValues: [new Float64Array([8, 1, 3])],
      maximumValues: [new Float64Array([2, 4, 9])],
      seriesCounts: [2],
      windowStartIndex: 0,
      windowEndIndex: 0,
    },
  };
}

function fakeContext(checkTimeout = vi.fn()): PromQLQueryContext {
  return { checkTimeout } as unknown as PromQLQueryContext;
}

function finish<T>(generator: Generator<'checkpoint', T>): T {
  let result = generator.next();
  while (!result.done) {result = generator.next();}
  return result.value;
}

describe('cached PromQL range services', () => {
  test('evaluates aligned aggregate windows, reuses cached output and resets groups', () => {
    const consumeSamples = vi.fn();
    const service = new PromQLCachedRangeAggregateService({
      state: { enableDelayedNameRemoval: true } as never,
      subqueries: { consumeSamples },
    });
    const context = fakeContext();
    for (const [name, operator, expected] of [
      ['sum_over_time', 'sum', 10], ['avg_over_time', 'sum', 5],
      ['count_over_time', 'sum', 4], ['present_over_time', 'sum', 2],
      ['min_over_time', 'min', 1], ['max_over_time', 'max', 9],
    ] as const) {
      const plan = aggregate(operator);
      const state = cachedSimpleRangeAggregateWindowState(plan, []);
      const result = service.evaluateAlignedCachedSimpleRangeAggregate(
        name, plan, 1_000, 3_000, 3_000, context, state,
      );
      expect(result?.samples[0]?.value, name).toBe(expected);
      expect(plan.groups[0]).toMatchObject({
        count: 1,
        extreme: expected,
        dropName: true,
      });
      expect(state).toMatchObject({
        lastRangeStart: 1_000,
        lastRangeEnd: 3_000,
        lastSamplesRead: 4,
        activeGroupIndexes: [0],
      });
    }
    expect(
      service.evaluateAlignedCachedSimpleRangeAggregate(
        'sum_over_time',
        { ...aggregate(), aligned: undefined },
        1_000,
        3_000,
        3_000,
        context,
        cachedSimpleRangeAggregateWindowState(aggregate(), []),
      ),
    ).toBeUndefined();

    const plan = aggregate();
    const state = cachedSimpleRangeAggregateWindowState(plan, []);
    state.lastRangeStart = 1_000;
    state.lastRangeEnd = 3_000;
    state.lastSamplesRead = 4;
    state.activeGroupIndexes = [0];
    expect(
      service.cachedAggregateVectorForWindow(
        plan,
        state,
        1_000,
        3_000,
        4_000,
        context,
      )?.samples[0]?.value,
    ).toBe(102);
    expect(
      service.cachedAggregateVectorForWindow(
        undefined,
        state,
        1_000,
        3_000,
        4_000,
        context,
      ),
    ).toBeUndefined();
    expect(
      service.cachedAggregateVectorForWindow(
        plan,
        undefined,
        1_000,
        3_000,
        4_000,
        context,
      ),
    ).toBeUndefined();

    const noValues = aggregate();
    noValues.aligned!.groupValues = [];
    expect(service.evaluateAlignedCachedSimpleRangeAggregate(
      'sum_over_time', noValues, 1_000, 3_000, 3_000, context,
      cachedSimpleRangeAggregateWindowState(noValues, []),
    )).toBeUndefined();
    const noMinima = aggregate('min');
    noMinima.aligned!.minimumValues = [];
    expect(service.evaluateAlignedCachedSimpleRangeAggregate(
      'min_over_time', noMinima, 1_000, 3_000, 3_000, context,
      cachedSimpleRangeAggregateWindowState(noMinima, []),
    )).toBeUndefined();
    expect(service.evaluateAlignedCachedSimpleRangeAggregate(
      'min_over_time', aggregate(), 1_000, 3_000, 3_000, context,
      cachedSimpleRangeAggregateWindowState(aggregate(), []),
    )).toBeUndefined();
    expect(consumeSamples).toHaveBeenCalled();
  });

  test('combines cached rate aggregates and clears their mutable accumulators', () => {
    const service = new PromQLCachedRangeAggregateService({
      state: {} as never,
      subqueries: { consumeSamples: vi.fn() },
    });
    const plan: CachedRateAggregatePlan = {
      groupIndexes: [0, 1],
      groups: [
        {
          labels: normalizeLabels([{ name: 'job', value: 'api' }]),
          sum: { value: 2, correction: 0.5 },
          count: 4,
          dropName: true,
        },
        {
          labels: normalizeLabels([{ name: 'job', value: 'worker' }]),
          sum: { value: Infinity, correction: 1 },
          count: 2,
          dropName: false,
        },
      ],
    };
    expect(service.cachedAggregateVector(plan, [0, 1], 10)).toMatchObject({
      samples: [
        { value: 2.5, labels: [{ name: 'job', value: 'api' }] },
        { value: Infinity },
      ],
    });
    service.resetCachedAggregateGroups(plan);
    expect(plan.groups).toMatchObject([
      { sum: { value: 0, correction: 0 }, count: 0, dropName: false },
      { sum: { value: 0, correction: 0 }, count: 0, dropName: false },
    ]);
    expect(service.cachedAggregateVector(plan, [], 10).samples).toEqual([]);
  });

  test('evaluates cached deriv and predict-linear windows while advancing rolling moments', () => {
    let rangeStart = 0;
    let rangeEnd = 10_000;
    const consumeSamples = vi.fn();
    const service = new PromQLCachedRegressionRangeService({
      state: {} as never,
      subqueries: { consumeSamples },
      cachedRateBounds: {
        rangeSelectorBounds: () => ({ rangeStart, rangeEnd }),
      } as never,
    });
    const values = Array.from({ length: 50 }, (_, index) =>
      sample(index * 1_000, index * 3 + 1),
    );
    const cached = series(values);
    const cache: CachedRegressionRangeCall = {
      name: 'deriv',
      selector: {} as never,
      rangeMs: 10_000,
      series: [cached],
    };
    const context = fakeContext();
    const first = finish(
      service.evaluateCachedRegressionRangeSteps(cache, 10_000, context),
    );
    expect(first.samples[0]?.value).toBeCloseTo(3);
    for (let index = 1; index < 34; index += 1) {
      rangeStart = index * 1_000;
      rangeEnd = (index + 10) * 1_000;
      const result = finish(
        service.evaluateCachedRegressionRangeSteps(cache, rangeEnd, context),
      );
      expect(result.samples[0]?.value).toBeCloseTo(3);
    }

    cache.name = 'predict_linear';
    cache.predictSeconds = 5;
    const predicted = finish(
      service.evaluateCachedRegressionRangeSteps(cache, rangeEnd, context),
    );
    expect(predicted.samples[0]?.value).toBeCloseTo(145);
    expect(consumeSamples).toHaveBeenCalled();
  });

  test('handles missing bounds, sparse groups, aligned aggregates, and rolling extremes', () => {
    const context = fakeContext();
    const service = new PromQLCachedRegressionRangeService({
      state: { enableDelayedNameRemoval: true } as never,
      subqueries: { consumeSamples: vi.fn() },
      cachedRateBounds: { rangeSelectorBounds: () => undefined } as never,
    });
    const cache: CachedRegressionRangeCall = {
      name: 'deriv',
      selector: {} as never,
      rangeMs: 1_000,
      series: [],
    };
    expect(
      finish(service.evaluateCachedRegressionRangeSteps(cache, 1_000, context))
        .samples,
    ).toEqual([]);

    const alignedAggregate: CachedSimpleRangeAggregatePlan = {
      operator: 'sum',
      groupIndexes: [0],
      groups: [
        {
          labels,
          sum: { value: 0, correction: 0 },
          count: 0,
          extreme: Number.NaN,
          dropName: false,
        },
      ],
    };
    const referenceSamples = [
      sample(1_000, 1),
      sample(2_000, 2),
      sample(3_000, 3),
    ];
    cache.aggregate = alignedAggregate;
    cache.alignedAggregate = {
      referenceSamples,
      groupValues: [new Float64Array([3, 6, 9])],
      seriesCounts: [2],
      windowStartIndex: 0,
      windowEndIndex: 0,
    };
    const alignedService = new PromQLCachedRegressionRangeService({
      state: {} as never,
      subqueries: { consumeSamples: vi.fn() },
      cachedRateBounds: {
        rangeSelectorBounds: () => ({ rangeStart: 1_000, rangeEnd: 3_000 }),
      } as never,
    });
    expect(
      alignedService.evaluateAlignedCachedRegressionAggregate(
        cache,
        1_000,
        3_000,
        3_000,
        context,
      )?.samples[0]?.value,
    ).toBeCloseTo(3);
    expect(
      alignedService.evaluateAlignedCachedRegressionAggregate(
        { ...cache, aggregate: { ...alignedAggregate, operator: 'min' } },
        1_000,
        3_000,
        3_000,
        context,
      ),
    ).toBeUndefined();

    const extremeSamples = Array.from({ length: 3_000 }, (_, index) =>
      sample(index, index),
    );
    const rolling = series(extremeSamples, 2_000, 3_000);
    expect(
      alignedService.cachedRollingExtremeValue(
        'max_over_time',
        rolling,
        context,
      ),
    ).toBe(2_999);
    rolling.startIndex = 2_500;
    expect(
      alignedService.cachedRollingExtremeValue(
        'max_over_time',
        rolling,
        context,
      ),
    ).toBe(2_999);
    expect(
      alignedService.cachedRollingExtremeValue(
        'min_over_time',
        series([sample(1, Number.NaN)], 0, 1),
        context,
      ),
    ).toBeNaN();

    const sparseCache: CachedRegressionRangeCall = {
      name: 'deriv', selector: {} as never, rangeMs: 2_000,
      series: [series([sample(1_000, 1)])],
    };
    const selectedService = new PromQLCachedRegressionRangeService({
      state: {} as never,
      subqueries: { consumeSamples: vi.fn() },
      cachedRateBounds: {
        rangeSelectorBounds: () => ({ rangeStart: 0, rangeEnd: 2_000 }),
      } as never,
    });
    expect(
      finish(
        selectedService.evaluateCachedRegressionRangeSteps(
          sparseCache,
          2_000,
          context,
        ),
      ).samples,
    ).toEqual([]);
  });
});
