import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample } from '../src/model/sample.js';
import type {
  AggregateExpression,
  CallExpression,
  SelectorExpression,
} from '../src/promql/ast.js';
import type {
  CachedRateAggregatePlan,
  CachedRateRangeCall,
  CachedRateRangeSeries,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCachedRangeAggregateService,
} from '../src/promql/engine/engine-cached-range-aggregates.js';
import {
  PromQLCachedRateHelperService,
} from '../src/promql/engine/engine-create-cached-rate-range-helper.js';
import {
  PromQLCachedRateCallService,
} from '../src/promql/engine/engine-create-cached-rate-range-call.js';
import type {
  PromQLCachedRegressionRangeService,
} from '../src/promql/engine/engine-cached-regression-range.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'request_count' },
  { name: 'job', value: 'api' },
]);
const outputLabels = normalizeLabels([{ name: 'job', value: 'api' }]);
const selector: SelectorExpression = {
  kind: 'selector',
  name: 'request_count',
  matchers: [],
  rangeMs: 2_000,
  offsetMs: 0,
};
const callExpression: CallExpression = {
  kind: 'call',
  name: 'rate',
  arguments: [selector],
};
const aggregateExpression: AggregateExpression = {
  kind: 'aggregate', operator: 'sum', expression: callExpression,
};

function sample(
  timestamp: number,
  value: number,
  startTimestamp?: number,
): FloatSample {
  return createSample({
    labels,
    timestamp,
    value,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
  });
}

function series(
  samples: readonly FloatSample[] = [
    sample(1_000, 10),
    sample(2_000, 20),
    sample(3_000, 30),
  ],
  overrides: Partial<CachedRateRangeSeries> = {},
): CachedRateRangeSeries {
  return {
    labels,
    outputLabels,
    samples,
    resetIndexes: [],
    startIndex: 0,
    endIndex: 0,
    resetStartIndex: 0,
    resetEndIndex: 0,
    highestReadEndIndex: 0,
    metricNameAnnotated: false,
    groupedRateSafe: false,
    ...overrides,
  };
}

function aggregatePlan(
  seriesCount: number,
  options: {
    omitExpression?: boolean;
    aligned?: CachedRateAggregatePlan['aligned'];
  } = {},
): CachedRateAggregatePlan {
  return {
    ...(options.omitExpression ? {} : { expression: aggregateExpression }),
    groupIndexes: Array.from({ length: seriesCount }, () => 0),
    groups: [
      {
        labels: outputLabels,
        sum: { value: 0, correction: 0 },
        count: 0,
        dropName: false,
      },
    ],
    ...(options.aligned === undefined ? {} : { aligned: options.aligned }),
  };
}

function cache(
  name: CachedRateRangeCall['name'] = 'rate',
  seriesList: readonly CachedRateRangeSeries[] = [series()],
  aggregate?: CachedRateAggregatePlan,
  rangeMs = 2_000,
  selectorValue: SelectorExpression = selector,
): CachedRateRangeCall {
  return {
    expression: { ...callExpression, name, arguments: [selectorValue] },
    name,
    selector: selectorValue,
    rangeMs,
    series: seriesList,
    ...(aggregate === undefined ? {} : { aggregate }),
  };
}

function context(
  options: { useStartTimestamps?: boolean; costTracker?: unknown } = {},
): PromQLQueryContext {
  return {
    checkTimeout: vi.fn(),
    annotations: new Set<string>(),
    useStartTimestamps: options.useStartTimestamps ?? false,
    rangeEvaluation:
      options.costTracker === undefined
        ? {}
        : { costTracker: options.costTracker },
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

function service() {
  const state = {
    enableDelayedNameRemoval: false,
    enableTypeAndUnitLabels: false,
  };
  const subqueries = {
    consumeSamples: vi.fn(),
    resolveAtTimestamp: vi.fn(() => 3_000),
  };
  return new PromQLCachedRateCallService({
    cachedRangeAggregate: new PromQLCachedRangeAggregateService({
      state,
      subqueries,
    } as never),
    cachedRateHelpers: new PromQLCachedRateHelperService({ state } as never),
    cachedRegressionRange: {} as PromQLCachedRegressionRangeService,
    state,
    subqueries,
  } as never);
}

describe('cached rate call service coverage', () => {
  test('advances range indexes and evaluates rate, irate, resets, and start timestamps', () => {
    const rateService = service();
    const rateSeries = series();
    expect(rateService.advanceCachedRateSeries(rateSeries, 1_000, 3_000)).toBe(
      2,
    );
    expect(rateSeries).toMatchObject({ startIndex: 1, endIndex: 3 });

    const resetSeries = series(
      [sample(1_000, 10), sample(2_000, 2), sample(3_000, 5)],
      { resetIndexes: [1] },
    );
    const resetCache = cache('rate', [resetSeries]);
    const resetValue = rateService.evaluateCachedRateSeriesValueFast(
      resetCache,
      resetSeries,
      0,
      3_000,
      context(),
    );
    expect(resetValue).toBeGreaterThan(0);

    const increaseSeries = series([sample(1_000, 10), sample(2_000, 20)]);
    expect(rateService.evaluateCachedRateSeriesValueFast(
      cache('increase', [increaseSeries]), increaseSeries, 0, 2_000, context(),
    )).toBe(20);
    const startTimestampFastSeries = series([sample(1_000, 5, 500)]);
    expect(rateService.evaluateCachedRateSeriesValueFast(
      cache('increase', [startTimestampFastSeries], undefined, 1_000),
      startTimestampFastSeries,
      0,
      1_000,
      context({ useStartTimestamps: true }),
    )).toBe(5);
    const startTimestampRateSamples = [];
    rateService.evaluateCachedRateSeriesFast(
      cache('increase', [startTimestampFastSeries], undefined, 1_000),
      series([sample(1_000, 5, 500)]),
      0,
      1_000,
      0,
      1_000,
      context({ useStartTimestamps: true }),
      startTimestampRateSamples,
      [],
    );
    expect(startTimestampRateSamples).toHaveLength(1);

    const irateSeries = series([sample(1_000, 10), sample(2_000, 2)], {
      resetIndexes: [1],
    });
    const irateCache = cache('irate', [irateSeries]);
    expect(
      rateService.evaluateCachedRateSeriesValueFast(
        irateCache,
        irateSeries,
        0,
        2_000,
        context(),
      ),
    ).toBe(2);
    const ordinaryIrateSeries = series([sample(1_000, 10), sample(2_000, 20)]);
    expect(
      rateService.evaluateCachedRateSeriesValueFast(
        cache('irate', [ordinaryIrateSeries]),
        ordinaryIrateSeries,
        0,
        2_000,
        context(),
      ),
    ).toBe(10);
    const oneSampleIrate = series([sample(1_000, 10)]);
    expect(rateService.evaluateCachedRateSeriesValueFast(
      cache('irate', [oneSampleIrate]), oneSampleIrate, 0, 1_000, context(),
    )).toBeUndefined();

    const resetCountSeries = series([sample(1_000, 1), sample(2_000, 2)], {
      resetIndexes: [1],
    });
    expect(
      rateService.evaluateCachedRateSeriesValueFast(
        cache('resets', [resetCountSeries]),
        resetCountSeries,
        0,
        2_000,
        context(),
      ),
    ).toBe(1);
    const noRangeSeries = series([sample(1_000, 1)]);
    expect(rateService.evaluateCachedRateSeriesValueFast(
      cache('rate', [noRangeSeries]), noRangeSeries, 1_000, 1_000, context(),
    )).toBeUndefined();
    expect(
      rateService.evaluateCachedRateSeriesValueFast(
        cache('rate', [series([sample(1_000, 1)])]),
        series([sample(1_000, 1)]),
        0,
        1_000,
        context(),
      ),
    ).toBeUndefined();

    const preAnnotated = series([sample(1_000, 1), sample(2_000, 2)], {
      metricNameAnnotated: true,
    });
    expect(rateService.evaluateCachedRateSeriesValueFast(
      cache('rate', [preAnnotated]), preAnnotated, 0, 2_000, context(),
    )).toBeGreaterThan(0);

    const malformedResetSeries = series(
      [sample(1_000, 1), sample(2_000, 2), sample(3_000, 3)],
      { resetIndexes: [99], resetEndIndex: 1 },
    );
    const malformedResetSamples = [];
    rateService.evaluateCachedRateSeriesFast(
      cache('rate', [malformedResetSeries]),
      malformedResetSeries,
      0,
      3_000,
      0,
      3_000,
      context(),
      malformedResetSamples,
      [],
    );
    expect(malformedResetSamples).toHaveLength(1);
    expect(
      rateService.evaluateCachedRateSeriesValueFast(
        cache('rate', [malformedResetSeries]),
        malformedResetSeries,
        0,
        3_000,
        context(),
      ),
    ).toBeGreaterThan(0);
    expect(
      drain(
        rateService.cachedCounterRangeDelta(
          malformedResetSeries,
          context(),
          false,
        ),
      ).value,
    ).toBe(2);

    const resetCounterSamples = [];
    const resetCounterSeries = series(
      [sample(1_000, 10), sample(2_000, 2), sample(3_000, 5)],
      { resetIndexes: [1] },
    );
    rateService.evaluateCachedRateSeriesFast(
      cache('increase', [resetCounterSeries]),
      resetCounterSeries,
      0,
      3_000,
      0,
      3_000,
      context(),
      resetCounterSamples,
      [],
    );
    expect(resetCounterSamples).toHaveLength(1);

    const resetAppendSamples = [];
    const resetAppendSeries = series([sample(1_000, 1), sample(2_000, 2)], {
      resetIndexes: [1],
    });
    drain(
      rateService.evaluateCachedRateSeries(
        cache('resets', [resetAppendSeries]),
        resetAppendSeries,
        0,
        2_000,
        0,
        2_000,
        context(),
        resetAppendSamples,
        [],
      ),
    );
    expect(resetAppendSamples).toMatchObject([{ value: 1 }]);
    const resetFastSamples = [];
    const resetFastSeries = series([sample(1_000, 1), sample(2_000, 2)], {
      resetIndexes: [1],
    });
    rateService.evaluateCachedRateSeriesFast(
      cache('resets', [resetFastSeries]),
      resetFastSeries,
      0,
      2_000,
      0,
      2_000,
      context(),
      resetFastSamples,
      [],
    );
    expect(resetFastSamples).toMatchObject([{ value: 1 }]);
    const lowerLevelIrateSeries = series([sample(1_000, 1), sample(2_000, 2)]);
    rateService.advanceCachedRateSeries(lowerLevelIrateSeries, 0, 2_000);
    const lowerLevelIrateSamples = [];
    rateService.appendCounterRateValue(
      cache('irate', [lowerLevelIrateSeries]),
      lowerLevelIrateSeries,
      0,
      2_000,
      0,
      2_000,
      false,
      1,
      context(),
      lowerLevelIrateSamples,
      [],
    );
    expect(lowerLevelIrateSamples).toMatchObject([{ value: 2 }]);
    const resetAdvance = series([sample(1_000, 1), sample(2_000, 2)], {
      resetIndexes: [1],
    });
    rateService.advanceCachedRateSeries(resetAdvance, 2_000, 2_000);
    expect(resetAdvance.resetStartIndex).toBe(1);

    const startTimestampSeries = series([sample(1_000, 5, 500)]);
    const startTimestampSamples = [];
    const startTimestampResult = drain(rateService.evaluateCachedRateSeries(
      cache('increase', [startTimestampSeries], undefined, 1_000),
      startTimestampSeries,
      0,
      1_000,
      0,
      1_000,
      context({ useStartTimestamps: true }),
      startTimestampSamples,
      [],
    ));
    expect(startTimestampResult.value).toBe(1);
    expect(startTimestampSamples).toHaveLength(1);

    const emptySeries = series([]);
    expect(drain(rateService.evaluateCachedRateSeries(
      cache(), emptySeries, 0, 1_000, 0, 1_000, context(), [], [],
    )).value).toBe(0);
    const singleRateSamples = [];
    expect(
      drain(
        rateService.evaluateCachedRateSeries(
          cache(),
          series([sample(1_000, 1)]),
          0,
          1_000,
          0,
          1_000,
          context(),
          singleRateSamples,
          [],
        ),
      ).value,
    ).toBe(1);
    expect(singleRateSamples).toHaveLength(0);
    const singleIrateSamples = [];
    expect(drain(rateService.evaluateCachedRateSeries(
      cache('irate', [series([sample(1_000, 1)])]),
      series([sample(1_000, 1)]),
      0,
      1_000,
      0,
      1_000,
      context(),
      singleIrateSamples,
      [],
    )).value).toBe(1);
    expect(singleIrateSamples).toHaveLength(0);

    const resetOutsideRange = series(
      [sample(1_000, 1), sample(2_000, 2), sample(3_000, 3)],
      { resetIndexes: [2] },
    );
    expect(rateService.evaluateCachedRateSeriesValueFast(
      cache(), resetOutsideRange, 0, 2_000, context(),
    )).toBeGreaterThan(0);
  });

  test('runs cooperative rate ranges, grouped irate, and reset checkpoints', async () => {
    const rateService = service();
    const normalCache = cache('rate', [series()]);
    const normalContext = context();
    const sync = rateService.evaluateCachedRateRange(
      normalCache,
      3_000,
      normalContext,
    );
    expect(sync.samples).toHaveLength(1);
    expect(
      (
        await rateService.evaluateCachedRateRangeCooperatively(
          normalCache,
          3_000,
          context(),
        )
      ).samples,
    ).toHaveLength(1);
    expect(
      rateService.evaluateCachedRateRange(
        cache('increase', [series([sample(1_000, 10), sample(2_000, 20)])]),
        2_000,
        context(),
      ).samples,
    ).toHaveLength(1);
    expect(rateService.evaluateCachedRateRange(
      cache('rate', [series([sample(2_000, 1)])]), 2_000, context(),
    ).samples).toHaveLength(0);
    expect(
      rateService.evaluateCachedRateRange(
        cache('irate', [series([sample(1_000, 10), sample(2_000, 20)])]),
        2_000,
        context(),
      ).samples,
    ).toHaveLength(1);
    expect(
      rateService.evaluateCachedRateRange(
        cache('irate', [
          series([sample(1_000, 10), sample(2_000, 2)], { resetIndexes: [1] }),
        ]),
        2_000,
        context(),
      ).samples,
    ).toMatchObject([{ value: 2 }]);

    const groupedSeries = series([
      sample(1_000, 10),
      sample(2_000, 20),
      sample(3_000, 30),
    ]);
    const grouped = cache('irate', [groupedSeries], aggregatePlan(1));
    const groupedResult = drain(
      rateService.evaluateCachedRateRangeSteps(grouped, 3_000, context()),
    );
    expect(groupedResult.value.samples).toHaveLength(1);
    expect(groupedResult.value.samples[0]?.value).toBe(10);

    const trackedGrouped = cache('irate', [series()], aggregatePlan(1));
    const tracked = drain(
      rateService.evaluateCachedRateRangeSteps(
        trackedGrouped,
        3_000,
        context({ costTracker: { recordOptimizedRangeWindow: vi.fn() } }),
      ),
    );
    expect(tracked.value.samples).toHaveLength(1);

    const alignedSeries = series(
      [sample(1_000, 10), sample(2_000, 20), sample(3_000, 30)],
      { groupedRateSafe: true },
    );
    const aligned = {
      referenceSamples: alignedSeries.samples,
      cumulativeValues: [new Float64Array([0, 10, 20, 30])],
      safeGroupCounts: [1],
      fallbackSeriesIndexes: [],
      windowStartIndex: 0,
      windowEndIndex: 0,
    };
    const alignedCache = cache(
      'rate',
      [alignedSeries],
      aggregatePlan(1, { aligned }),
    );
    expect(
      rateService.evaluateCachedRateRange(alignedCache, 3_000, context())
        .samples,
    ).toHaveLength(1);
    const fallbackSeries = series(
      [sample(1_000, 10), sample(2_000, 20), sample(3_000, 30)],
      { groupedRateSafe: false },
    );
    const fallbackAligned = {
      referenceSamples: fallbackSeries.samples,
      cumulativeValues: [new Float64Array([0, 0, 0, 0])],
      safeGroupCounts: [0],
      fallbackSeriesIndexes: [0],
      windowStartIndex: 0,
      windowEndIndex: 0,
    };
    expect(
      rateService.evaluateCachedRateRange(
        cache(
          'rate',
          [fallbackSeries],
          aggregatePlan(1, { aligned: fallbackAligned }),
        ),
        3_000,
        context(),
      ).samples,
    ).toHaveLength(1);

    const atSelector = { ...selector, at: {} as never };
    expect(rateService.evaluateCachedRateRange(
      cache('rate', [series()], undefined, 2_000, atSelector), 3_000, context(),
    ).samples).toHaveLength(1);

    const infiniteAggregate = (value: number) => cache(
      'increase',
      [series([sample(1_000, 10), sample(2_000, value)])],
      aggregatePlan(1, { omitExpression: true }),
    );
    expect(
      rateService.evaluateCachedRateRange(
        infiniteAggregate(Infinity),
        2_000,
        context(),
      ).samples[0]?.value,
    ).toBe(Infinity);
    expect(
      rateService.evaluateCachedRateRange(
        infiniteAggregate(-Infinity),
        2_000,
        context(),
      ).samples[0]?.value,
    ).toBe(-Infinity);

    const manyGroupedSeries = Array.from({ length: 8_193 }, (_, index) => {
      if (index === 0) {return series([sample(2_000, 10), sample(3_000, 20)]);}
      if (index === 1) {return series([sample(2_000, 10), sample(3_000, 2)]);}
      return series([sample(2_000, 1)]);
    });
    const largeGrouped = cache(
      'irate',
      manyGroupedSeries,
      aggregatePlan(manyGroupedSeries.length, { omitExpression: true }),
    );
    const largeGroupedResult =
      await rateService.evaluateCachedRateRangeCooperatively(
        largeGrouped,
        3_000,
        context(),
      );
    expect(largeGroupedResult.samples).toMatchObject([{ value: 12 }]);

    const emptySeriesList = Array.from({ length: 8_193 }, () => series([]));
    const largeEmptyResult =
      await rateService.evaluateCachedRateRangeCooperatively(
        cache('rate', emptySeriesList),
        3_000,
        context(),
      );
    expect(largeEmptyResult.samples).toHaveLength(0);

    const manySamples = Array.from({ length: 1_026 }, (_, index) =>
      sample(1_000 + index, index + 1),
    );
    const resetIndexes = Array.from({ length: 1_025 }, (_, index) => index + 1);
    const resetHeavySeries = series(manySamples, { resetIndexes });
    const resetHeavyCache = cache('rate', [resetHeavySeries], undefined, 2_000);
    const resetHeavyContext = context();
    const cooperative = await rateService.evaluateCachedRateRangeCooperatively(
      resetHeavyCache,
      2_025,
      resetHeavyContext,
    );
    expect(cooperative.samples).toHaveLength(1);
    expect(
      (resetHeavyContext.checkTimeout as ReturnType<typeof vi.fn>).mock.calls
        .length,
    ).toBeGreaterThan(0);
    expect(
      rateService.evaluateCachedRateRange(resetHeavyCache, 2_025, context())
        .samples,
    ).toHaveLength(1);
  });
});
