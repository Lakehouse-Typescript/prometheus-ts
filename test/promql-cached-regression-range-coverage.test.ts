import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample } from '../src/model/sample.js';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import type {
  CachedRangeSelectorSeries,
  CachedRegressionRangeCall,
  CachedSimpleRangeAggregatePlan,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCachedRegressionRangeService,
} from '../src/promql/engine/engine-cached-regression-range.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'regression_metric' },
  { name: 'job', value: 'api' },
]);
const floatHistogram: NativeHistogramInput = {
  representation: 'float',
  schema: 0,
  count: 1,
  sum: 1,
  zeroCount: 0,
  zeroThreshold: 0,
  negativeSpans: [],
  negativeCounts: [],
  positiveSpans: [{ offset: 0, length: 1 }],
  positiveCounts: [1],
  customValues: [],
};

function sample(timestamp: number, value: number): FloatSample {
  return createSample({ labels, timestamp, value });
}

function uncheckedSample(timestamp: number, value: number): FloatSample {
  return { labels, timestamp, value } as FloatSample;
}

function series(
  samples: readonly FloatSample[],
  startIndex = 0,
  endIndex = 0,
): CachedRangeSelectorSeries {
  return { labels, samples, startIndex, endIndex };
}

function regressionCache(
  seriesItems: readonly CachedRangeSelectorSeries[],
  name: 'deriv' | 'predict_linear' = 'deriv',
): CachedRegressionRangeCall {
  return { name, selector: {} as never, rangeMs: 2_000, series: seriesItems };
}

function aggregate(
  seriesCount: number,
  groupCount = 1,
): CachedSimpleRangeAggregatePlan {
  return {
    operator: 'sum',
    groupIndexes: Array.from({ length: seriesCount }, () => 0),
    groups: Array.from({ length: groupCount }, (_, index) => ({
      labels: normalizeLabels([{ name: 'group', value: String(index) }]),
      sum: { value: 5, correction: 2 },
      count: 4,
      extreme: 9,
      dropName: true,
    })),
  };
}

function context(checkTimeout = vi.fn()): PromQLQueryContext {
  return {
    checkTimeout,
    annotations: new Set<string>(),
  } as unknown as PromQLQueryContext;
}

function finish<T>(generator: Generator<'checkpoint', T>): T {
  let result = generator.next();
  while (!result.done) {result = generator.next();}
  return result.value;
}

function service(
  bounds: () => { rangeStart: number; rangeEnd: number } | undefined,
  options: {
    enableDelayedNameRemoval?: boolean;
    enableTypeAndUnitLabels?: boolean;
  } = {},
) {
  const consumeSamples = vi.fn();
  const state = {
    enableDelayedNameRemoval: options.enableDelayedNameRemoval ?? false,
    enableTypeAndUnitLabels: options.enableTypeAndUnitLabels ?? false,
  };
  const subject = new PromQLCachedRegressionRangeService({
    state,
    subqueries: { consumeSamples },
    cachedRateBounds: { rangeSelectorBounds: vi.fn(bounds) },
  } as never);
  return { subject, consumeSamples, state };
}

function alignedPlan(
  referenceSamples: readonly FloatSample[],
  groupValues: readonly Float64Array[],
  seriesCounts: readonly number[],
  groupCount = groupValues.length,
) {
  const groups = aggregate(0, groupCount);
  return {
    aggregate: groups,
    alignedAggregate: {
      referenceSamples,
      groupValues,
      seriesCounts,
      windowStartIndex: 0,
      windowEndIndex: 0,
    },
  };
}

describe('cached PromQL regression coverage', () => {
  test('advances rolling moments across disjoint windows and falls back on invalid samples', () => {
    let rangeStart = 0;
    let rangeEnd = 2_000;
    const cachedSeries = series([
      sample(1_000, 1), sample(2_000, 2), sample(3_000, 3), sample(4_000, 4),
    ]);
    const cache = regressionCache([cachedSeries]);
    const cachedService = service(() => ({ rangeStart, rangeEnd }));
    const queryContext = context();
    expect(
      finish(
        cachedService.subject.evaluateCachedRegressionRangeSteps(
          cache,
          2_000,
          queryContext,
        ),
      ).samples[0]?.value,
    ).toBeCloseTo(1);
    expect(cachedSeries.regressionCache).toMatchObject({
      startIndex: 0,
      endIndex: 2,
    });
    rangeStart = 2_000;
    rangeEnd = 4_000;
    expect(
      finish(
        cachedService.subject.evaluateCachedRegressionRangeSteps(
          cache,
          4_000,
          queryContext,
        ),
      ).samples[0]?.value,
    ).toBeCloseTo(1);
    expect(cachedSeries.regressionCache).toMatchObject({
      startIndex: 2,
      endIndex: 4,
    });
    cachedSeries.regressionCache = undefined;
    expect(
      finish(
        cachedService.subject.evaluateCachedRegressionRangeSteps(
          cache,
          4_000,
          queryContext,
        ),
      ).samples[0]?.value,
    ).toBeCloseTo(1);

    let rebuildStart = 0;
    let rebuildEnd = 10_000;
    const rebuildSamples = Array.from({ length: 50 }, (_, index) =>
      sample(index * 1_000, index),
    );
    const rebuildSeries = series(rebuildSamples);
    const rebuildCache = regressionCache([rebuildSeries]);
    const rebuildService = service(() => ({
      rangeStart: rebuildStart,
      rangeEnd: rebuildEnd,
    }));
    finish(
      rebuildService.subject.evaluateCachedRegressionRangeSteps(
        rebuildCache,
        rebuildEnd,
        context(),
      ),
    );
    for (let index = 1; index <= 31; index += 1) {
      rebuildStart = index * 1_000;
      rebuildEnd = (index + 10) * 1_000;
      finish(
        rebuildService.subject.evaluateCachedRegressionRangeSteps(
          rebuildCache,
          rebuildEnd,
          context(),
        ),
      );
    }
    (rebuildSamples as FloatSample[])[35] = sample(35_000, NaN);
    rebuildStart = 32_000;
    rebuildEnd = 42_000;
    expect(finish(rebuildService.subject.evaluateCachedRegressionRangeSteps(
      rebuildCache, rebuildEnd, context(),
    )).samples).toHaveLength(1);

    let invalidStart = 0;
    let invalidEnd = 2_000;
    const invalidSamples = [
      sample(1_000, 1),
      sample(2_000, 2),
      sample(3_000, NaN),
      sample(4_000, 4),
    ];
    const invalidSeries = series(invalidSamples);
    const invalidCache = regressionCache([invalidSeries]);
    const invalidService = service(() => ({
      rangeStart: invalidStart,
      rangeEnd: invalidEnd,
    }));
    expect(
      finish(
        invalidService.subject.evaluateCachedRegressionRangeSteps(
          invalidCache,
          2_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);
    invalidStart = 1_000;
    invalidEnd = 3_000;
    expect(invalidSeries).toMatchObject({ startIndex: 0, endIndex: 2 });
    expect(
      finish(
        invalidService.subject.evaluateCachedRegressionRangeSteps(
          invalidCache,
          3_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);
    expect(invalidSeries).toMatchObject({ startIndex: 1, endIndex: 3 });
    invalidStart = 2_000;
    invalidEnd = 4_000;
    expect(
      finish(
        invalidService.subject.evaluateCachedRegressionRangeSteps(
          invalidCache,
          4_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);

    let removeStart = 0;
    let removeEnd = 2_000;
    const removalSamples = [
      sample(1_000, 1),
      sample(2_000, 2),
      sample(3_000, 3),
      sample(4_000, 4),
    ];
    const removalSeries = series(removalSamples);
    const removalCache = regressionCache([removalSeries]);
    const removalService = service(() => ({
      rangeStart: removeStart,
      rangeEnd: removeEnd,
    }));
    finish(
      removalService.subject.evaluateCachedRegressionRangeSteps(
        removalCache,
        2_000,
        context(),
      ),
    );
    (removalSamples as FloatSample[])[0] = sample(1_000, NaN);
    removeStart = 1_000;
    removeEnd = 3_000;
    expect(
      finish(
        removalService.subject.evaluateCachedRegressionRangeSteps(
          removalCache,
          3_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);
    removeStart = 2_000;
    removeEnd = 4_000;
    expect(
      finish(
        removalService.subject.evaluateCachedRegressionRangeSteps(
          removalCache,
          4_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);

    const nonFiniteTime = series([
      sample(1_000, 1),
      uncheckedSample(Infinity, 2),
    ]);
    const nonFiniteTimeService = service(() => ({
      rangeStart: 0,
      rangeEnd: Infinity,
    }));
    expect(
      finish(
        nonFiniteTimeService.subject.evaluateCachedRegressionRangeSteps(
          regressionCache([nonFiniteTime]),
          10_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);
    const nonFiniteSlope = series([
      sample(1_000, 1e308),
      sample(1_001, -1e308),
    ]);
    const nonFiniteSlopeService = service(() => ({
      rangeStart: 0,
      rangeEnd: 2_000,
    }));
    expect(
      finish(
        nonFiniteSlopeService.subject.evaluateCachedRegressionRangeSteps(
          regressionCache([nonFiniteSlope]),
          2_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);
    const overflowSlope = series([sample(1_000, 0), sample(1_001, 1e308)]);
    expect(
      finish(
        nonFiniteSlopeService.subject.evaluateCachedRegressionRangeSteps(
          regressionCache([overflowSlope]),
          2_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);
    const zeroVariance = series([sample(1_000, 1), sample(1_000, 2)]);
    expect(
      finish(
        nonFiniteSlopeService.subject.evaluateCachedRegressionRangeSteps(
          regressionCache([zeroVariance]),
          2_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);

    const removeOverflowSamples = [
      sample(1_000, 1e308),
      sample(2_000, 1e308),
      sample(3_000, 3),
    ];
    const removeOverflowSeries = series(removeOverflowSamples);
    const removeOverflowCache = regressionCache([removeOverflowSeries]);
    let overflowStart = 0;
    let overflowEnd = 2_000;
    const removeOverflowService = service(() => ({
      rangeStart: overflowStart,
      rangeEnd: overflowEnd,
    }));
    finish(
      removeOverflowService.subject.evaluateCachedRegressionRangeSteps(
        removeOverflowCache,
        2_000,
        context(),
      ),
    );
    (removeOverflowSamples as FloatSample[])[0] = sample(
      1_000,
      -Number.MAX_VALUE,
    );
    overflowStart = 1_000;
    overflowEnd = 3_000;
    expect(
      finish(
        removeOverflowService.subject.evaluateCachedRegressionRangeSteps(
          removeOverflowCache,
          3_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);

    let addStart = 0;
    let addEnd = 2_000;
    const addSamples = [
      sample(1_000, 1),
      sample(2_000, 2),
      sample(3_000, 3),
      sample(4_000, 4),
    ];
    const addSeries = series(addSamples);
    const addCache = regressionCache([addSeries]);
    const addService = service(() => ({
      rangeStart: addStart,
      rangeEnd: addEnd,
    }));
    finish(
      addService.subject.evaluateCachedRegressionRangeSteps(
        addCache,
        2_000,
        context(),
      ),
    );
    (addSamples as FloatSample[])[2] = sample(3_000, NaN);
    addStart = 1_000;
    addEnd = 3_000;
    expect(
      finish(
        addService.subject.evaluateCachedRegressionRangeSteps(
          addCache,
          3_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);
    addStart = 2_000;
    addEnd = 4_000;
    expect(
      finish(
        addService.subject.evaluateCachedRegressionRangeSteps(
          addCache,
          4_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);

    let createStart = 0;
    let createEnd = 2_000;
    const createSeries = series([
      sample(1_000, 1),
      sample(2_000, NaN),
      sample(3_000, 3),
    ]);
    const createCache = regressionCache([createSeries]);
    const createService = service(() => ({
      rangeStart: createStart,
      rangeEnd: createEnd,
    }));
    expect(
      finish(
        createService.subject.evaluateCachedRegressionRangeSteps(
          createCache,
          2_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);
    createStart = 1_000;
    createEnd = 3_000;
    expect(
      finish(
        createService.subject.evaluateCachedRegressionRangeSteps(
          createCache,
          3_000,
          context(),
        ),
      ).samples,
    ).toHaveLength(1);

    const rollingTimeout = vi.fn();
    const largeRollingSeries = series(
      Array.from({ length: 4_097 }, (_, index) => sample(index + 1, index)),
    );
    expect(
      finish(
        service(() => ({
          rangeStart: 0,
          rangeEnd: 4_097,
        })).subject.evaluateCachedRegressionRangeSteps(
          regressionCache([largeRollingSeries]),
          4_097,
          context(rollingTimeout),
        ),
      ).samples,
    ).toHaveLength(1);
    expect(rollingTimeout).toHaveBeenCalledTimes(2);
  });

  test('aggregates regression values and yields while scanning large series sets', () => {
    const range = { rangeStart: 0, rangeEnd: 2_000 };
    const groupedSeries = [
      series([sample(1_000, 1), sample(2_000, 2)]),
      series([sample(1_000, 10), sample(2_000, 12)]),
    ];
    const groupedCache = regressionCache(groupedSeries);
    groupedCache.aggregate = aggregate(2);
    const groupedService = service(() => range, {
      enableDelayedNameRemoval: true,
    });
    const grouped = finish(
      groupedService.subject.evaluateCachedRegressionRangeSteps(
        groupedCache,
        2_000,
        context(),
      ),
    );
    expect(grouped.samples).toMatchObject([{ value: 3 }]);
    expect(groupedCache.aggregate?.groups[0]).toMatchObject({
      count: 2,
      dropName: true,
    });

    const delayedService = service(() => range, {
      enableDelayedNameRemoval: true,
    });
    const delayedResult = finish(
      delayedService.subject.evaluateCachedRegressionRangeSteps(
        regressionCache([series([sample(1_000, 1), sample(2_000, 2)])]),
        2_000,
        context(),
      ),
    );
    expect(delayedResult.samples[0]?.labels).toEqual(labels);

    const checkTimeout = vi.fn();
    const manySeries = Array.from({ length: 1_025 }, () =>
      series([sample(1_000, 1)]),
    );
    const manyResult = finish(
      service(() => range).subject.evaluateCachedRegressionRangeSteps(
        regressionCache(manySeries),
        2_000,
        context(checkTimeout),
      ),
    );
    expect(manyResult.samples).toHaveLength(0);
    expect(checkTimeout).toHaveBeenCalled();
  });

  test('evaluates aligned aggregates, resets stale windows, and falls back when moments fail', () => {
    const referenceSamples = [
      sample(1_000, 0),
      sample(2_000, 0),
      sample(3_000, 0),
    ];
    const base = regressionCache([]);
    Object.assign(
      base,
      alignedPlan(referenceSamples, [new Float64Array([0, 1, 2])], [1]),
    );
    const alignedService = service(() => ({
      rangeStart: 1_000,
      rangeEnd: 3_000,
    }));
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      base, 1_000, 3_000, 3_000, context(),
    )?.samples[0]?.value).toBeCloseTo(1);
    base.name = 'predict_linear';
    base.predictSeconds = 5;
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      base, 1_000, 3_000, 3_000, context(),
    )?.samples).toHaveLength(1);

    const fallbackBounds = { rangeStart: 0, rangeEnd: 2_000 };
    const fallbackCache = regressionCache([
      series([sample(1_000, 1), sample(2_000, 2)]),
    ]);
    Object.assign(fallbackCache, alignedPlan(
      [sample(1_000, 0), sample(1_000, 0), sample(3_000, 0)],
      [new Float64Array([1, 1, 1])],
      [1],
    ));
    Object.assign(fallbackCache.aggregate!, { groupIndexes: [0] });
    const fallbackService = service(() => fallbackBounds);
    expect(finish(fallbackService.subject.evaluateCachedRegressionRangeSteps(
      fallbackCache, 2_000, context(),
    )).samples).toHaveLength(1);

    const singleSamplePlan = alignedPlan(
      [sample(1_000, 1)],
      [new Float64Array([1])],
      [1],
    );
    const singleSampleCache = regressionCache([]);
    Object.assign(singleSampleCache, singleSamplePlan);
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      singleSampleCache, 0, 1_000, 1_000, context(),
    )?.samples).toHaveLength(0);

    const checkTimeout = vi.fn();
    const manyGroups = alignedPlan(
      referenceSamples,
      Array.from(
        { length: 1_025 },
        (_, index) => new Float64Array([index, index + 1, index + 2]),
      ),
      [1, ...new Array<number>(1_024).fill(0)],
      1_025,
    );
    const manyGroupCache = regressionCache([]);
    Object.assign(manyGroupCache, manyGroups);
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      manyGroupCache, 1_000, 3_000, 3_000, context(checkTimeout),
    )?.samples).toHaveLength(1);
    expect(checkTimeout).toHaveBeenCalled();

    const resetWindow = alignedPlan(
      referenceSamples,
      [new Float64Array([0, 1, 2])],
      [1],
    );
    resetWindow.alignedAggregate.windowEndIndex = 3;
    resetWindow.alignedAggregate.windowStartIndex = 3;
    const resetWindowCache = regressionCache([]);
    Object.assign(resetWindowCache, resetWindow);
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      resetWindowCache, 1_000, 2_000, 2_000, context(),
    )?.samples).toHaveLength(0);
    resetWindowCache.alignedAggregate!.windowStartIndex = 2;
    resetWindowCache.alignedAggregate!.windowEndIndex = 3;
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      resetWindowCache, 1_500, 3_000, 3_000, context(),
    )?.samples).toHaveLength(1);

    const invalidAlignedPlan = alignedPlan(
      [sample(1_000, 0), sample(1_000, 0)],
      [new Float64Array([1, 2])],
      [1],
    );
    const invalidAlignedCache = regressionCache([]);
    Object.assign(invalidAlignedCache, invalidAlignedPlan);
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      invalidAlignedCache, 0, 2_000, 2_000, context(),
    )).toBeUndefined();

    const predictOverflow = regressionCache([], 'predict_linear');
    predictOverflow.predictSeconds = Infinity;
    Object.assign(
      predictOverflow,
      alignedPlan(referenceSamples, [new Float64Array([0, 1, 2])], [1]),
    );
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      predictOverflow, 1_000, 3_000, 3_000, context(),
    )).toBeUndefined();

    const alignedTimeout = vi.fn();
    const largeReferenceSamples = Array.from({ length: 4_097 }, (_, index) =>
      sample(index * 1_000, 0),
    );
    const largeAligned = alignedPlan(
      largeReferenceSamples,
      [Float64Array.from({ length: 4_097 }, (_, index) => index)],
      [1],
    );
    const largeAlignedCache = regressionCache([]);
    Object.assign(largeAlignedCache, largeAligned);
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      largeAlignedCache, -1, 4_096_000, 4_096_000, context(alignedTimeout),
    )?.samples).toHaveLength(1);
    expect(alignedTimeout).toHaveBeenCalledTimes(3);

    const nonFiniteAligned = alignedPlan(
      [sample(1_000, 0), sample(2_000, 0)],
      [new Float64Array([NaN, 1])],
      [1],
    );
    const nonFiniteAlignedCache = regressionCache([]);
    Object.assign(nonFiniteAlignedCache, nonFiniteAligned);
    expect(alignedService.subject.evaluateAlignedCachedRegressionAggregate(
      nonFiniteAlignedCache, 0, 2_000, 2_000, context(),
    )).toBeUndefined();
  });

  test('maintains rolling min and max queues across NaNs, histograms, and large windows', () => {
    const cachedService = service(() => ({ rangeStart: 0, rangeEnd: 10_000 }));
    expect(
      cachedService.subject.cachedRollingExtremeValue(
        'max_over_time',
        series([sample(1_000, 1), sample(2_000, 2)], 0, 2),
        context(),
      ),
    ).toBe(2);
    expect(
      cachedService.subject.cachedRollingExtremeValue(
        'max_over_time',
        series([sample(1_000, 2), sample(2_000, 1)], 0, 2),
        context(),
      ),
    ).toBe(2);
    expect(
      cachedService.subject.cachedRollingExtremeValue(
        'min_over_time',
        series([sample(1_000, 2), sample(2_000, 1)], 0, 2),
        context(),
      ),
    ).toBe(1);
    const histogram = createNativeHistogramSample({
      labels,
      timestamp: 2_000,
      histogram: floatHistogram,
    });
    expect(
      cachedService.subject.cachedRollingExtremeValue(
        'max_over_time',
        series([sample(1_000, 1), histogram as never], 0, 2),
        context(),
      ),
    ).toBeUndefined();

    const descending = Array.from({ length: 3_000 }, (_, index) =>
      sample(index + 1, 3_000 - index),
    );
    const compacting = series(descending, 2_000, 3_000);
    expect(
      cachedService.subject.cachedRollingExtremeValue(
        'max_over_time',
        compacting,
        context(),
      ),
    ).toBe(1_000);
    expect(compacting.extremeQueueHead).toBe(0);
    const nonCompacting = series(descending, 1_500, 3_000);
    expect(
      cachedService.subject.cachedRollingExtremeValue(
        'max_over_time',
        nonCompacting,
        context(),
      ),
    ).toBe(1_500);

    const checkTimeout = vi.fn();
    const largeSamples = Array.from({ length: 8_193 }, (_, index) =>
      sample(index, index),
    );
    expect(
      cachedService.subject.cachedRollingExtremeValue(
        'max_over_time',
        series(largeSamples, 0, largeSamples.length),
        context(checkTimeout),
      ),
    ).toBe(8_192);
    expect(checkTimeout).toHaveBeenCalled();
  });
});
