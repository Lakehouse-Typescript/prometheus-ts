import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import {
  createSample,
  type FloatSample,
  type Sample,
} from '../src/model/sample.js';
import type {
  AggregateExpression,
  CallExpression,
  Expression,
  SelectorExpression,
} from '../src/promql/ast.js';
import type {
  CachedRateRangeSeries,
  CachedRangeSelector,
  CachedRangeSelectorSeries,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCachedRateBoundsService,
} from '../src/promql/engine/engine-cached-rate-range-bounds.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'requests_total' },
  { name: '__type__', value: 'counter' },
  { name: '__unit__', value: 'requests' },
  { name: 'job', value: 'api' },
]);
const outputLabels = normalizeLabels([{ name: 'job', value: 'api' }]);
const selector: SelectorExpression = {
  kind: 'selector',
  name: 'requests_total',
  matchers: [],
  rangeMs: 2_000,
  offsetMs: 0,
};
const histogramInput: NativeHistogramInput = {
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

function rateSeries(
  seriesLabels: readonly typeof labels[number][],
  samples: readonly FloatSample[],
  overrides: Partial<CachedRateRangeSeries> = {},
): CachedRateRangeSeries {
  return {
    labels: seriesLabels,
    outputLabels,
    samples,
    resetIndexes: [],
    startIndex: 0,
    endIndex: 0,
    resetStartIndex: 0,
    resetEndIndex: 0,
    highestReadEndIndex: 0,
    metricNameAnnotated: false,
    groupedRateSafe: true,
    ...overrides,
  };
}

function rangeSeries(
  samples: readonly Sample[],
  seriesLabels = labels,
): CachedRangeSelectorSeries {
  return { labels: seriesLabels, samples, startIndex: 0, endIndex: 0 };
}

function rateCall(name = 'rate', arg: Expression = selector): CallExpression {
  return { kind: 'call', name, arguments: [arg] };
}

function aggregate(
  expression: Expression,
  operator = 'sum',
): AggregateExpression {
  return {
    kind: 'aggregate',
    operator,
    grouping: { mode: 'by', labels: ['job'] },
    expression,
  };
}

function context(options: {
  useStartTimestamps?: boolean;
  lookbackDeltaMs?: number;
  rangeSelectors?: WeakMap<SelectorExpression, CachedRangeSelector>;
} = {}): PromQLQueryContext {
  return {
    checkTimeout: vi.fn(),
    useStartTimestamps: options.useStartTimestamps ?? false,
    lookbackDeltaMs: options.lookbackDeltaMs ?? 300_000,
    annotations: new Set<string>(),
    rangeEvaluation:
      options.rangeSelectors === undefined
        ? undefined
        : { rangeSelectors: options.rangeSelectors },
  } as unknown as PromQLQueryContext;
}

function service(options: {
  resolveAtTimestamp?: (at: unknown, timestamp: number) => number;
  enableDelayedNameRemoval?: boolean;
  enableTypeAndUnitLabels?: boolean;
  enableExperimentalFunctions?: boolean;
} = {}) {
  const resolveAtTimestamp = vi.fn(
    options.resolveAtTimestamp ?? ((_at, timestamp) => timestamp),
  );
  const state = {
    enableDelayedNameRemoval: options.enableDelayedNameRemoval ?? false,
    enableTypeAndUnitLabels: options.enableTypeAndUnitLabels ?? false,
    enableExperimentalFunctions: options.enableExperimentalFunctions ?? false,
  };
  return {
    subject: new PromQLCachedRateBoundsService({
      state,
      subqueries: { resolveAtTimestamp },
    } as never),
    state,
    resolveAtTimestamp,
  };
}

describe('cached PromQL range bounds coverage', () => {
  test('computes cached rate ranges and rejects invalid selectors or timestamps', () => {
    const cached = service();
    const call = rateCall();
    expect(
      cached.subject.cachedRateRangeBounds(call, 10_000, 15_000, context()),
    ).toMatchObject({
      rangeMs: 2_000,
      firstRangeEnd: 10_000,
      lastRangeEnd: 15_000,
      selectRange: { start: 8_000, end: 15_000 },
    });
    expect(cached.resolveAtTimestamp).toHaveBeenCalledTimes(2);
    expect(
      cached.subject.cachedRateRangeBounds(
        { ...call, arguments: [] },
        10_000,
        15_000,
        context(),
      ),
    ).toBeUndefined();
    expect(
      cached.subject.cachedRateRangeBounds(
        rateCall('rate', { kind: 'number', value: 1 }),
        0,
        1,
        context(),
      ),
    ).toBeUndefined();
    expect(
      cached.subject.cachedRateRangeBounds(
        rateCall('rate', { ...selector, rangeMs: undefined }),
        0,
        1,
        context(),
      ),
    ).toBeUndefined();
    expect(
      cached.subject.cachedRateRangeBounds(
        rateCall('rate', { ...selector, rangeModifier: 'smoothed' }),
        0,
        1,
        context(),
      ),
    ).toBeUndefined();
    expect(
      cached.subject.cachedRateRangeBounds(
        rateCall('rate', { ...selector, rangeMs: 0 }),
        0,
        1,
        context(),
      ),
    ).toBeUndefined();
    expect(
      cached.subject.cachedRateRangeBounds(
        rateCall('rate', { ...selector, rangeMs: 1.5 }),
        0,
        1,
        context(),
      ),
    ).toBeUndefined();
    const unsafe = service({
      resolveAtTimestamp: () => Number.MAX_SAFE_INTEGER,
    });
    expect(unsafe.subject.cachedRateRangeBounds(
      rateCall('rate', { ...selector, offsetMs: -1 }), 1, 2, context(),
    )).toBeUndefined();
  });

  test('builds synchronous and cooperative rate series with resets, stale samples, and checkpoints', async () => {
    const cached = service();
    const safeSamples = [
      sample(1_000, 100),
      sample(2_000, 101),
      sample(3_000, 102),
    ];
    const safe = cached.subject.createCachedRateRangeSeries(
      labels,
      safeSamples,
      context(),
    );
    expect(safe).toMatchObject({
      groupedRateSafe: true,
      outputLabels: [
        { name: '__type__', value: 'counter' },
        { name: '__unit__', value: 'requests' },
        { name: 'job', value: 'api' },
      ],
    });
    expect(
      cached.subject.createCachedRateRangeSeries(labels, [], context()),
    ).toBeUndefined();
    expect(
      cached.subject.createCachedRateRangeSeries(
        labels,
        [sample(1_000, 10), sample(2_000, 1)],
        context(),
      ),
    ).toMatchObject({ resetIndexes: [1], groupedRateSafe: false });
    expect(
      cached.subject.createCachedRateRangeSeries(
        labels,
        [sample(1_000, 1), sample(2_000, 100)],
        context(),
      ),
    ).toMatchObject({ groupedRateSafe: false });
    expect(
      cached.subject.createCachedRateRangeSeries(
        labels,
        [sample(2_000, 1), sample(1_000, 2)],
        context(),
      ),
    ).toBeUndefined();
    expect(
      cached.subject.createCachedRateRangeSeries(
        labels,
        [sample(1_000, NaN)],
        context(),
      ),
    ).toBeUndefined();
    const histogram = createNativeHistogramSample({
      labels,
      timestamp: 1_000,
      histogram: histogramInput,
    });
    expect(
      cached.subject.createCachedRateRangeSeries(
        labels,
        [histogram],
        context(),
      ),
    ).toBeUndefined();
    const timeout = vi.fn();
    const manySamples = Array.from({ length: 1_025 }, (_, index) =>
      sample(index + 1, index + 1),
    );
    expect(
      cached.subject.createCachedRateRangeSeries(
        labels,
        manySamples,
        contextWithTimeout(timeout),
      ),
    ).toMatchObject({
      samples: manySamples,
    });
    expect(timeout).toHaveBeenCalledTimes(1);

    const delayed = service({
      enableDelayedNameRemoval: true,
      enableTypeAndUnitLabels: true,
    });
    expect(
      delayed.subject.createCachedRateRangeSeries(
        labels,
        safeSamples,
        context(),
      )?.outputLabels,
    ).toBe(labels);
    const startTimestampSamples = [sample(1_000, 10), sample(2_000, 12, 1_500)];
    expect(cached.subject.createCachedRateRangeSeries(
      labels, startTimestampSamples, context({ useStartTimestamps: true }),
    )).toMatchObject({ resetIndexes: [1], groupedRateSafe: false });
    expect(await cached.subject.createCachedRateRangeSeriesCooperatively(
      labels, startTimestampSamples, context({ useStartTimestamps: true }),
    )).toMatchObject({ resetIndexes: [1], groupedRateSafe: false });
    expect(
      await delayed.subject.createCachedRateRangeSeriesCooperatively(
        labels,
        safeSamples,
        context(),
      ),
    ).toMatchObject({ outputLabels: labels });

    const stale = createSample({
      labels,
      timestamp: 2_000,
      value: NaN,
      stale: true,
    });
    const cooperativeContext = contextWithTimeout(vi.fn());
    const withStale =
      await cached.subject.createCachedRateRangeSeriesCooperatively(
        labels,
        [sample(1_000, 1), stale, sample(2_500, 2), stale, sample(3_000, 3)],
        cooperativeContext,
      );
    expect(withStale).toMatchObject({
      samples: [sample(1_000, 1), sample(2_500, 2), sample(3_000, 3)],
      groupedRateSafe: false,
    });
    expect(
      await cached.subject.createCachedRateRangeSeriesCooperatively(
        labels,
        [stale],
        context(),
      ),
    ).toBeNull();
    expect(
      await cached.subject.createCachedRateRangeSeriesCooperatively(
        labels,
        [sample(1_000, NaN)],
        context(),
      ),
    ).toBeUndefined();
    expect(
      await cached.subject.createCachedRateRangeSeriesCooperatively(
        labels,
        [histogram],
        context(),
      ),
    ).toBeUndefined();
    expect(await cached.subject.createCachedRateRangeSeriesCooperatively(
      labels, [sample(2_000, 1), sample(1_000, 2)], context(),
    )).toBeUndefined();
    expect(await cached.subject.createCachedRateRangeSeriesCooperatively(
      labels, [sample(1_000, 10), sample(2_000, 1)], context(),
    )).toMatchObject({ resetIndexes: [1], groupedRateSafe: false });
    const cooperativeTimeout = vi.fn();
    expect(
      await cached.subject.createCachedRateRangeSeriesCooperatively(
        labels,
        Array.from({ length: 4_097 }, (_, index) =>
          sample(index + 1, 100 + index),
        ),
        contextWithTimeout(cooperativeTimeout),
      ),
    ).toMatchObject({ groupedRateSafe: true });
    expect(cooperativeTimeout).toHaveBeenCalledTimes(2);
  });

  test('finds cacheable rate aggregates through nested expressions and groups series', () => {
    const cached = service();
    const rate = rateCall();
    const seriesItems = [
      rateSeries(labels, [
        sample(1_000, 10),
        sample(2_000, 20),
        sample(3_000, 30),
      ]),
      rateSeries(
        normalizeLabels([...labels.slice(0, 3), { name: 'job', value: 'api' }]),
        [sample(1_000, 2), sample(2_000, 4), sample(3_000, 6)],
      ),
    ];
    const grouped = aggregate(rate);
    const nested: Expression = {
      kind: 'unary',
      operator: '+',
      expression: {
        kind: 'binary',
        operator: '+',
        bool: false,
        left: { kind: 'number', value: 1 },
        right: grouped,
      },
    };
    const plan = cached.subject.createCachedRateAggregatePlan(
      nested,
      rate,
      seriesItems,
    );
    expect(plan).toMatchObject({
      groupIndexes: [0, 0],
      groups: [{ labels: outputLabels }],
    });
    expect(plan?.aligned).toBeDefined();
    const aggregateInParameter: AggregateExpression = {
      ...grouped,
      expression: { kind: 'number', value: 1 },
      parameter: aggregate(rate),
    };
    expect(
      cached.subject.createCachedRateAggregatePlan(
        aggregateInParameter,
        rate,
        seriesItems,
      ),
    ).toBeDefined();
    const aggregateWithoutDirectCall: AggregateExpression = {
      ...grouped,
      expression: { kind: 'unary', operator: '+', expression: rate },
      parameter: undefined,
    };
    expect(
      cached.subject.createCachedRateAggregatePlan(
        aggregateWithoutDirectCall,
        rate,
        seriesItems,
      ),
    ).toBeUndefined();
    expect(cached.subject.createCachedRateAggregatePlan({
      kind: 'subquery', expression: grouped, rangeMs: 1_000, offsetMs: 0,
    }, rate, seriesItems)).toBeUndefined();
    expect(
      cached.subject.createCachedRateAggregatePlan(
        aggregate(rate, 'avg'),
        rate,
        seriesItems,
      ),
    ).toBeUndefined();
    expect(cached.subject.createCachedRateAggregatePlan({
      ...grouped, parameter: { kind: 'number', value: 1 },
    }, rate, seriesItems)).toBeUndefined();
    expect(
      cached.subject.createCachedRateAggregatePlan(rate, rate, seriesItems),
    ).toBeUndefined();
    for (const name of ['increase', 'irate']) {
      const call = rateCall(name);
      expect(
        cached.subject.createCachedRateAggregatePlan(
          aggregate(call),
          call,
          seriesItems,
        )?.aligned,
      ).toBeDefined();
    }
    const resets = rateCall('resets');
    const nonAligned = cached.subject.createCachedRateAggregatePlan(
      aggregate(resets),
      resets,
      seriesItems,
    );
    expect(nonAligned?.aligned).toBeUndefined();

    const fallbackSeries = seriesItems.map((item, index) => ({
      ...item,
      groupedRateSafe: index === 0,
    }));
    expect(
      cached.subject.createCachedRateAggregatePlan(
        grouped,
        rate,
        fallbackSeries,
      )?.aligned?.fallbackSeriesIndexes,
    ).toEqual([1]);
  });

  test('prepares simple range calls, aggregate plans, and range selector bounds', () => {
    const cached = service();
    const selectorValue = selector;
    const sumCall = rateCall('sum_over_time', selectorValue);
    const cachedSelector: CachedRangeSelector = {
      expression: selectorValue,
      containsHistograms: false,
      series: [
        rangeSeries([sample(1_000, 1), sample(2_000, 2)]),
        rangeSeries([sample(1_000, 2), sample(2_000, 3)]),
      ],
    };
    const rangeSelectors = new WeakMap<SelectorExpression, CachedRangeSelector>(
      [[selectorValue, cachedSelector]],
    );
    const queryContext = context({ rangeSelectors });
    expect(
      cached.subject.createCachedSimpleRangeCall(sumCall, queryContext),
    ).toMatchObject({ name: 'sum_over_time' });
    expect(
      cached.subject.createCachedSimpleRangeCall(
        aggregate(sumCall),
        queryContext,
      ),
    ).toMatchObject({
      name: 'sum_over_time',
      aggregate: { operator: 'sum' },
    });
    expect(
      cached.subject.createCachedSimpleRangeCall(
        { kind: 'number', value: 1 },
        queryContext,
      ),
    ).toBeUndefined();
    expect(
      cached.subject.createCachedSimpleRangeCall(
        rateCall('avg_over_time'),
        queryContext,
      ),
    ).toMatchObject({ name: 'avg_over_time' });
    expect(
      cached.subject.createCachedSimpleRangeCall(
        rateCall('unknown_range'),
        queryContext,
      ),
    ).toBeUndefined();
    expect(
      cached.subject.createCachedSimpleRangeCall(
        rateCall('sum_over_time', {
          ...selectorValue,
          rangeModifier: 'anchored',
        }),
        queryContext,
      ),
    ).toBeUndefined();
    expect(
      cached.subject.createCachedSimpleRangeCall(
        { ...sumCall, arguments: [] },
        queryContext,
      ),
    ).toBeUndefined();
    expect(
      cached.subject.createCachedSimpleRangeCall(sumCall, context()),
    ).toBeUndefined();
    expect(
      cached.subject.createCachedSimpleRangeCall(
        rateCall('ts_of_min_over_time'),
        queryContext,
      ),
    ).toBeUndefined();
    expect(
      service({
        enableExperimentalFunctions: true,
      }).subject.createCachedSimpleRangeCall(
        rateCall('ts_of_min_over_time'),
        queryContext,
      ),
    ).toMatchObject({ name: 'ts_of_min_over_time' });

    const histogramSelector: SelectorExpression = {
      ...selectorValue,
      name: 'histogram_metric',
    };
    const histogramCall = rateCall('sum_over_time', histogramSelector);
    const histogramMap = new WeakMap<SelectorExpression, CachedRangeSelector>([
      [
        histogramSelector,
        {
          expression: histogramSelector,
          containsHistograms: true,
          series: cachedSelector.series,
        },
      ],
    ]);
    expect(
      cached.subject.createCachedSimpleRangeCall(
        histogramCall,
        context({ rangeSelectors: histogramMap }),
      ),
    ).toBeUndefined();
    const countCall = rateCall('count_over_time', histogramSelector);
    expect(
      cached.subject.createCachedSimpleRangeCall(
        countCall,
        context({ rangeSelectors: histogramMap }),
      ),
    ).toMatchObject({ name: 'count_over_time' });

    const anchored = { ...selectorValue, rangeModifier: 'anchored' as const };
    expect(
      cached.subject.rangeSelectorBounds(anchored, 5_000, context()),
    ).toMatchObject({
      start: 3_000 - 300_000,
      end: 5_000,
      rangeStart: 3_000,
      rangeEnd: 5_000,
    });
    const smoothed = { ...selectorValue, rangeModifier: 'smoothed' as const };
    expect(
      cached.subject.rangeSelectorBounds(smoothed, 5_000, context()),
    ).toMatchObject({
      start: -297_000,
      end: 5_000 + 300_000,
    });
    expect(
      cached.subject.rangeSelectorBounds(
        { ...selectorValue, rangeMs: undefined },
        5_000,
        context(),
      ),
    ).toBeUndefined();
    const unsafe = service({
      resolveAtTimestamp: () => -Number.MAX_SAFE_INTEGER,
    });
    expect(
      unsafe.subject.rangeSelectorBounds(
        { ...selectorValue, rangeMs: Number.MAX_SAFE_INTEGER },
        0,
        context(),
      ),
    ).toBeUndefined();
    expect(
      cached.subject.rangeSelectorReadRange(
        selectorValue,
        5_000,
        10_000,
        context(),
      ),
    ).toEqual({ start: 3_000, end: 10_000 });
    const noRead = service({
      resolveAtTimestamp: () => Number.MAX_SAFE_INTEGER,
    });
    expect(
      noRead.subject.rangeSelectorReadRange(
        { ...selectorValue, offsetMs: -1 },
        0,
        1,
        context(),
      ),
    ).toBeUndefined();
  });

  test('builds simple aggregate plans across grouping labels and aligned cases', () => {
    const cached = service({ enableTypeAndUnitLabels: true });
    const expression = aggregate(rateCall('sum_over_time'));
    const first = rangeSeries([sample(1_000, 1), sample(2_000, 2)]);
    const second = rangeSeries([sample(1_000, 2), sample(2_000, 3)]);
    const third = rangeSeries(
      [sample(1_000, 4), sample(2_000, 5)],
      normalizeLabels([
        { name: '__name__', value: 'other_metric' },
        { name: 'job', value: 'worker' },
      ]),
    );
    const plan = cached.subject.createCachedSimpleRangeAggregatePlan(
      expression,
      [first, second, third],
      context(),
      'sum_over_time',
    );
    expect(plan).toMatchObject({
      operator: 'sum',
      groupIndexes: [0, 0, 1],
      groups: [{}, {}],
    });
    expect(plan.aligned?.seriesCounts).toEqual([2, 1]);
    expect(
      cached.subject.createCachedSimpleRangeAggregatePlan(
        expression,
        [first],
        context(),
      )?.aligned,
    ).toBeUndefined();
    const delayed = service({ enableDelayedNameRemoval: true });
    expect(
      delayed.subject.createCachedSimpleRangeAggregatePlan(
        expression,
        [first],
        context(),
      ),
    ).toBeDefined();
  });
});

function contextWithTimeout(checkTimeout: () => void): PromQLQueryContext {
  return {
    checkTimeout,
    useStartTimestamps: false,
    annotations: new Set<string>(),
    lookbackDeltaMs: 300_000,
  } as unknown as PromQLQueryContext;
}
