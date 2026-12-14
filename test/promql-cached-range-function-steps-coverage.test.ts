import { describe, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type { SelectorExpression, PromQLVector } from '../src/promql/ast.js';
import type {
  CachedRangeSelector,
  CachedRangeSelectorSeries,
  CachedSimpleRangeAggregatePlan,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  cachedSimpleRangeAggregateWindowState,
} from '../src/promql/engine/engine-cached-range-series.js';
import {
  PromQLCachedRangeFunctionStepsService,
} from
  '../src/promql/engine/engine-cached-range-function-steps.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'steps_metric' },
  { name: 'job', value: 'api' },
]);
const histogramInput: NativeHistogramInput = {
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
const selector = {
  kind: 'selector', matchers: [], offsetMs: 0, rangeMs: 2_000,
} as unknown as SelectorExpression;

function sample(timestamp: number, value: number): Sample {
  return createSample({ labels, timestamp, value });
}

function histogram(timestamp: number): Sample {
  return createNativeHistogramSample({
    labels,
    timestamp,
    histogram: histogramInput,
  });
}

function series(
  samples: readonly Sample[],
  startIndex = 0,
  endIndex = samples.length,
): CachedRangeSelectorSeries {
  return { labels, samples, startIndex, endIndex };
}

function cached(
  seriesList: readonly CachedRangeSelectorSeries[],
  containsHistograms = false,
): CachedRangeSelector {
  return { expression: selector, series: seriesList, containsHistograms };
}

function contextFor(cache?: CachedRangeSelector): PromQLQueryContext {
  return {
    checkTimeout: vi.fn(),
    rangeEvaluation:
      cache === undefined
        ? {}
        : { rangeSelectors: new Map([[selector, cache]]) },
  } as unknown as PromQLQueryContext;
}

function drain<T>(generator: Generator<'checkpoint', T>): {
  value: T;
  checkpoints: number;
} {
  let checkpoints = 0;
  let current = generator.next();
  while (!current.done) {
    checkpoints += 1;
    current = generator.next();
  }
  return { value: current.value, checkpoints };
}

function aggregatePlan(): CachedSimpleRangeAggregatePlan {
  return {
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
}

describe('cached range function step coverage', () => {
  test('selects fast simple-range values and falls back safely for histograms', () => {
    const cachedExtreme = vi.fn(
      (_name: string, _series: CachedRangeSelectorSeries) => 7,
    );
    const service = new PromQLCachedRangeFunctionStepsService({
      cachedRegressionRange: { cachedRollingExtremeValue: cachedExtreme },
      cachedRateBounds: {
        rangeSelectorBounds: () => ({ rangeStart: 1_000, rangeEnd: 3_000 }),
      },
      cachedRangeAggregate: {
        cachedAggregateVectorForWindow: () => undefined,
        evaluateAlignedCachedSimpleRangeAggregate: () => undefined,
      },
      state: {
        enableDelayedNameRemoval: false,
        enableTypeAndUnitLabels: false,
      },
      subqueries: { consumeSamples: vi.fn() },
    } as never);
    const floats = series([
      sample(1_000, 1),
      sample(2_000, 2),
      sample(3_000, 3),
    ]);
    const context = contextFor();

    expect(
      service.cachedSimpleRangeFastValue('min_over_time', floats, 3, context),
    ).toBe(7);
    expect(
      service.cachedSimpleRangeFastValue('max_over_time', floats, 3, context),
    ).toBe(7);
    expect(
      service.cachedSimpleRangeFastValue('count_over_time', floats, 3, context),
    ).toBe(3);
    expect(
      service.cachedSimpleRangeFastValue(
        'present_over_time',
        floats,
        3,
        context,
      ),
    ).toBe(1);
    expect(
      service.cachedSimpleRangeFastValue('sum_over_time', floats, 3, context),
    ).toBe(6);
    expect(
      service.cachedSimpleRangeFastValue('avg_over_time', floats, 3, context),
    ).toBe(2);
    const oneSample = series([sample(1_000, 5)]);
    expect(
      service.cachedSimpleRangeFastValue(
        'sum_over_time',
        oneSample,
        1,
        context,
      ),
    ).toBe(5);
    expect(
      service.cachedSimpleRangeFastValue(
        'avg_over_time',
        oneSample,
        1,
        context,
      ),
    ).toBe(5);
    expect(
      service.cachedSimpleRangeFastValue(
        'ts_of_min_over_time',
        floats,
        33,
        context,
      ),
    ).toBeUndefined();

    const histogramSeries = series([histogram(1_000), histogram(2_000)]);
    expect(
      service.cachedSimpleRangeFastValue(
        'sum_over_time',
        histogramSeries,
        2,
        context,
      ),
    ).toBeUndefined();
    expect(
      service.cachedSimpleRangeFastValue(
        'avg_over_time',
        histogramSeries,
        2,
        context,
      ),
    ).toBeUndefined();
    expect(cachedExtreme).toHaveBeenCalledTimes(2);
  });

  test('handles missing caches, histogram restrictions, bounds and aligned aggregate reuse', () => {
    const output: PromQLVector = { kind: 'vector', samples: [] };
    let aggregateOutput: PromQLVector | undefined;
    const aggregateVector = vi.fn(() => aggregateOutput);
    let alignedOutput: PromQLVector | undefined = output;
    const alignedAggregate = vi.fn(() => alignedOutput);
    const bounds = vi.fn(() => ({ rangeStart: 0, rangeEnd: 3_000 }));
    const service = new PromQLCachedRangeFunctionStepsService({
      cachedRegressionRange: { cachedRollingExtremeValue: () => undefined },
      cachedRateBounds: { rangeSelectorBounds: bounds },
      cachedRangeAggregate: {
        cachedAggregateVectorForWindow: aggregateVector,
        evaluateAlignedCachedSimpleRangeAggregate: alignedAggregate,
      },
      state: {
        enableDelayedNameRemoval: false,
        enableTypeAndUnitLabels: false,
      },
      subqueries: { consumeSamples: vi.fn() },
    } as never);
    const value = series([sample(1_000, 1), sample(2_000, 2)]);
    const emptyContext = contextFor();
    expect(
      drain(
        service.evaluateCachedSimpleRangeFunctionSteps(
          'sum_over_time',
          selector,
          3_000,
          emptyContext,
        ),
      ).value,
    ).toBeUndefined();

    const histogramCache = cached([series([histogram(1_000)])], true);
    expect(drain(service.evaluateCachedSimpleRangeFunctionSteps(
      'sum_over_time', selector, 3_000, contextFor(histogramCache),
    )).value).toBeUndefined();
    expect(drain(service.evaluateCachedSimpleRangeFunctionSteps(
      'count_over_time', selector, 3_000, contextFor(histogramCache),
    )).value?.samples[0]?.value).toBe(1);

    const rangeContext = contextFor(cached([value]));
    bounds.mockReturnValueOnce(undefined);
    expect(
      drain(
        service.evaluateCachedSimpleRangeFunctionSteps(
          'sum_over_time',
          selector,
          3_000,
          rangeContext,
        ),
      ).value,
    ).toBeUndefined();
    const modifiedSelector = {
      ...selector,
      rangeModifier: 'anchored',
    } as SelectorExpression;
    const modifiedContext = {
      rangeEvaluation: {
        rangeSelectors: new Map([[modifiedSelector, cached([value])]]),
      },
      checkTimeout: vi.fn(),
    } as unknown as PromQLQueryContext;
    expect(drain(service.evaluateCachedSimpleRangeFunctionSteps(
      'sum_over_time', modifiedSelector, 3_000, modifiedContext,
    )).value).toBeUndefined();

    const plan = aggregatePlan();
    aggregateOutput = output;
    expect(drain(service.evaluateCachedSimpleRangeFunctionSteps(
      'sum_over_time', selector, 3_000, contextFor(cached([value])), plan,
    )).value).toBe(output);
    expect(aggregateVector).toHaveBeenCalled();
    aggregateOutput = undefined;

    const alignedPlan = {
      ...aggregatePlan(),
      aligned: {
        referenceSamples: [sample(1_000, 1), sample(2_000, 2)],
        groupValues: [new Float64Array([3, 5])],
        minimumValues: [new Float64Array([1, 2])],
        maximumValues: [new Float64Array([2, 3])],
        seriesCounts: [1, 1],
        windowStartIndex: 0,
        windowEndIndex: 0,
      },
    } as CachedSimpleRangeAggregatePlan;
    const alignedState = cachedSimpleRangeAggregateWindowState(alignedPlan, [
      value,
    ]);
    alignedState.lastRangeStart = 1_000;
    alignedState.lastRangeEnd = 3_000;
    const alignedService = new PromQLCachedRangeFunctionStepsService({
      cachedRegressionRange: { cachedRollingExtremeValue: () => undefined },
      cachedRateBounds: {
        rangeSelectorBounds: () => ({ rangeStart: 1_000, rangeEnd: 3_000 }),
      },
      cachedRangeAggregate: {
        cachedAggregateVectorForWindow: () => undefined,
        evaluateAlignedCachedSimpleRangeAggregate: alignedAggregate,
      },
      state: {
        enableDelayedNameRemoval: false,
        enableTypeAndUnitLabels: false,
      },
      subqueries: { consumeSamples: vi.fn() },
    } as never);
    expect(
      drain(
        alignedService.evaluateCachedSimpleRangeFunctionSteps(
          'sum_over_time',
          selector,
          3_000,
          contextFor(cached([value])),
          alignedPlan,
        ),
      ).value,
    ).toBe(output);
    expect(alignedAggregate).toHaveBeenCalled();
    alignedOutput = undefined;
    const alignedFallback = drain(
      alignedService.evaluateCachedSimpleRangeFunctionSteps(
        'sum_over_time',
        selector,
        3_000,
        contextFor(cached([value])),
        alignedPlan,
      ),
    ).value;
    expect(alignedFallback?.samples[0]?.value).toBe(2);
  });

  test('runs fallback sums, means, extrema and timestamp extrema at checkpoints', () => {
    const service = new PromQLCachedRangeFunctionStepsService({
      cachedRegressionRange: { cachedRollingExtremeValue: () => undefined },
      cachedRateBounds: {
        rangeSelectorBounds: () => ({ rangeStart: -1, rangeEnd: 100_000 }),
      },
      cachedRangeAggregate: {
        cachedAggregateVectorForWindow: () => undefined,
        evaluateAlignedCachedSimpleRangeAggregate: () => undefined,
      },
      state: {
        enableDelayedNameRemoval: false,
        enableTypeAndUnitLabels: false,
      },
      subqueries: { consumeSamples: vi.fn() },
    } as never);
    const context = contextFor();
    const fallbackSamples = Array.from({ length: 33 }, (_, index) =>
      sample(index * 1_000, index === 0 ? -1 : 1),
    );
    const fallbackSeries = series(fallbackSamples);
    const sums = drain(service.evaluateCachedSimpleRangeSeriesSteps(
      'sum_over_time', [fallbackSeries], -1, 32_000, 32_000, context,
    ));
    expect(sums.value?.samples[0]?.value).toBe(31);
    const means = drain(service.evaluateCachedSimpleRangeSeriesSteps(
      'avg_over_time', [fallbackSeries], -1, 32_000, 32_000, context,
    ));
    expect(means.value?.samples[0]?.value).toBeCloseTo(31 / 33);
    for (const [name, expected] of [
      ['count_over_time', 33],
      ['present_over_time', 1],
      ['min_over_time', -1],
      ['max_over_time', 1],
    ] as const) {
      const result = drain(
        service.cachedSimpleRangeValueSteps(
          name,
          fallbackSamples,
          0,
          fallbackSamples.length,
          context,
        ),
      );
      expect(result.value, name).toBe(expected);
    }
    expect(
      drain(
        service.cachedSumOverTimeSteps(
          [sample(1_000, Infinity)],
          0,
          1,
          context,
        ),
      ).value,
    ).toBe(Infinity);
    expect(
      drain(service.cachedSumOverTimeSteps([histogram(1_000)], 0, 1, context))
        .value,
    ).toBeUndefined();
    expect(
      drain(service.cachedAvgOverTimeSteps([histogram(1_000)], 0, 1, context))
        .value,
    ).toBeUndefined();
    expect(
      drain(
        service.cachedExtremeOverTimeSteps(
          'max_over_time',
          [histogram(1_000)],
          0,
          1,
          context,
        ),
      ).value,
    ).toBeUndefined();
    expect(
      drain(
        service.cachedSimpleRangeValueSteps(
          'ts_of_min_over_time',
          [sample(1_000, 1)],
          0,
          1,
          context,
        ),
      ).value,
    ).toBe(1);

    const plan = aggregatePlan();
    const state = cachedSimpleRangeAggregateWindowState(plan, []);
    const aggregateResult = drain(
      service.evaluateCachedSimpleRangeSeriesSteps(
        'sum_over_time',
        [series([sample(1_000, 2), sample(2_000, 3)])],
        -1,
        2_000,
        2_000,
        context,
        plan,
        state,
      ),
    );
    expect(aggregateResult.value?.samples[0]?.value).toBe(5);
    expect(state).toMatchObject({
      lastRangeStart: -1,
      lastRangeEnd: 2_000,
      lastSamplesRead: 2,
      activeGroupIndexes: [0],
    });
    const withoutWindowState = drain(
      service.evaluateCachedSimpleRangeSeriesSteps(
        'sum_over_time',
        [series([sample(1_000, 2)])],
        -1,
        2_000,
        2_000,
        context,
        aggregatePlan(),
      ),
    );
    expect(withoutWindowState.value?.samples[0]?.value).toBe(2);

    const delayedNameService = new PromQLCachedRangeFunctionStepsService({
      cachedRegressionRange: { cachedRollingExtremeValue: () => undefined },
      cachedRateBounds: { rangeSelectorBounds: () => undefined },
      cachedRangeAggregate: {
        cachedAggregateVectorForWindow: () => undefined,
        evaluateAlignedCachedSimpleRangeAggregate: () => undefined,
      },
      state: { enableDelayedNameRemoval: true, enableTypeAndUnitLabels: false },
      subqueries: { consumeSamples: vi.fn() },
    } as never);
    const delayedNames = drain(
      delayedNameService.evaluateCachedSimpleRangeSeriesSteps(
        'count_over_time',
        [series([sample(1_000, 1)])],
        -1,
        2_000,
        2_000,
        context,
      ),
    );
    expect(delayedNames.value?.samples[0]?.labels).toBe(labels);

    const manySeries = [
      series([]),
      ...Array.from({ length: 8_193 }, (_, index) =>
        series([sample(index + 1, 1)]),
      ),
    ];
    const many = drain(service.evaluateCachedSimpleRangeSeriesSteps(
      'count_over_time', manySeries, -1, 10_000, 10_000, context,
    ));
    expect(many.value?.samples).toHaveLength(8_193);
    expect(many.checkpoints).toBe(1);
    expect(
      (context.checkTimeout as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThan(0);
    expect(drain(service.evaluateCachedSimpleRangeSeriesSteps(
      'sum_over_time', [series([histogram(1_000)])], -1, 2_000, 2_000, context,
    )).value).toBeUndefined();

    const values = [
      sample(1_000, Number.NaN),
      sample(2_000, 5),
      sample(3_000, 3),
      sample(4_000, 5),
    ];
    expect(
      drain(
        service.cachedExtremeOverTimeSteps(
          'min_over_time',
          values,
          0,
          values.length,
          context,
        ),
      ).value,
    ).toBe(3);
    expect(
      drain(
        service.cachedExtremeOverTimeSteps(
          'max_over_time',
          values,
          0,
          values.length,
          context,
        ),
      ).value,
    ).toBe(5);
    expect(
      drain(
        service.cachedTimestampExtremeSteps(
          'ts_of_min_over_time',
          values,
          0,
          values.length,
          context,
        ),
      ).value,
    ).toBe(3);
    expect(
      drain(
        service.cachedTimestampExtremeSteps(
          'ts_of_max_over_time',
          values,
          0,
          values.length,
          context,
        ),
      ).value,
    ).toBe(4);
    expect(
      drain(
        service.cachedTimestampExtremeSteps(
          'ts_of_min_over_time',
          [sample(1_000, 1), histogram(2_000)],
          0,
          2,
          context,
        ),
      ).value,
    ).toBeUndefined();

    const longSamples = Array.from({ length: 8_193 }, (_, index) =>
      sample(index, 1),
    );
    const longSum = drain(
      service.cachedSumOverTimeSteps(
        longSamples,
        0,
        longSamples.length,
        context,
      ),
    );
    const longAverage = drain(
      service.cachedAvgOverTimeSteps(
        longSamples,
        0,
        longSamples.length,
        context,
      ),
    );
    expect(longSum).toMatchObject({ value: 8_193, checkpoints: 1 });
    expect(longAverage).toMatchObject({ value: 1, checkpoints: 1 });
    expect(
      drain(
        service.cachedExtremeOverTimeSteps(
          'max_over_time',
          longSamples,
          0,
          longSamples.length,
          context,
        ),
      ),
    ).toMatchObject({ value: 1, checkpoints: 1 });
    expect(
      drain(
        service.cachedTimestampExtremeSteps(
          'ts_of_max_over_time',
          longSamples,
          0,
          longSamples.length,
          context,
        ),
      ),
    ).toMatchObject({ value: 8.192, checkpoints: 1 });
  });
});
