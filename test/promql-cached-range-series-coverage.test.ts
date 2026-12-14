import { describe, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type {
  CachedRangeSelectorSeries,
  CachedSimpleRangeAggregateGroup,
  CachedSimpleRangeAggregatePlan,
  CachedSimpleRangeFunctionName,
} from '../src/promql/engine/engine-query-cost.js';
import {
  advanceCachedSimpleRangeSeries,
  cachedRollingAverageValue,
  cachedRollingSumValue,
  cachedSimpleAggregateValue,
  cachedSimpleAggregateVector,
  cachedSimpleRangeAggregateWindowState,
  cachedSmallSimpleRangeValue,
  canReuseCachedSimpleRangeAggregate,
  createAlignedSimpleRangeAggregatePlan,
  hasSampleTimestampCrossed,
  resetCachedSimpleRangeAggregate,
  updateCachedSimpleRangeAggregate,
} from '../src/promql/engine/engine-cached-range-series.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'cached_metric' },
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

function group(): CachedSimpleRangeAggregateGroup {
  return {
    labels,
    sum: { value: 0, correction: 0 },
    count: 0,
    extreme: Number.NaN,
    dropName: false,
  };
}

function aggregate(
  operator: CachedSimpleRangeAggregatePlan['operator'] = 'sum',
): CachedSimpleRangeAggregatePlan {
  return { operator, groupIndexes: [0, 0], groups: [group()] };
}

describe('cached PromQL range series', () => {
  test('builds aligned accumulators for supported functions and rejects unsafe inputs', () => {
    const reference = [sample(1_000, 1), sample(2_000, 2)];
    const left = series(reference);
    const right = series([sample(1_000, 3), sample(2_000, 4)]);
    const checkTimeout = vi.fn();
    const plan = (
      name: CachedSimpleRangeFunctionName,
      operator: CachedSimpleRangeAggregatePlan['operator'] = 'sum',
    ) =>
      createAlignedSimpleRangeAggregatePlan(
        name,
        operator,
        [left, right],
        [0, 0],
        1,
        checkTimeout,
      );

    expect(plan('sum_over_time')?.groupValues[0]).toEqual(
      new Float64Array([4, 6]),
    );
    expect(plan('avg_over_time')?.seriesCounts).toEqual([2]);
    expect(plan('count_over_time')?.seriesCounts).toEqual([2]);
    expect(plan('present_over_time')?.seriesCounts).toEqual([2]);
    expect(plan('min_over_time', 'min')?.minimumValues[0]).toEqual(
      new Float64Array([1, 2]),
    );
    expect(plan('max_over_time', 'max')?.maximumValues[0]).toEqual(
      new Float64Array([3, 4]),
    );
    expect(checkTimeout).toHaveBeenCalled();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [series([sample(1_000, 1)]), series([sample(1_000, 1e16)])],
        [0, 0],
        1,
        vi.fn(),
      )?.groupValues[0]?.[0],
    ).toBe(1e16);

    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [],
        [],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [series([])],
        [0],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [left],
        [0],
        0,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'min',
        [left],
        [0],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'ts_of_min_over_time',
        'sum',
        [left],
        [0],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [left],
        [-1],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [left],
        [1],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'count_over_time',
        'sum',
        [series([reference[0]!]), right],
        [0, 0],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(createAlignedSimpleRangeAggregatePlan(
      'sum_over_time', 'sum', [series([sample(1_000, -1)])], [0], 1, vi.fn(),
    )).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [series([sample(1_000, Number.NaN)])],
        [0],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [series([sample(1_000, 1e308)]), series([sample(1_000, 1e308)])],
        [0, 0],
        1,
        vi.fn(),
      ),
    ).toBeUndefined();
    expect(createAlignedSimpleRangeAggregatePlan(
      'min_over_time', 'min', [series([histogram(1_000)])], [0], 1, vi.fn(),
    )).toBeUndefined();
    expect(createAlignedSimpleRangeAggregatePlan(
      'count_over_time', 'sum', [series([histogram(1_000)])], [0], 1, vi.fn(),
    )?.seriesCounts).toEqual([1]);
    expect(
      createAlignedSimpleRangeAggregatePlan(
        'sum_over_time',
        'sum',
        [series([sample(1_000, 1)])],
        [0],
        262_145,
        vi.fn(),
      ),
    ).toBeUndefined();
  });

  test('reuses range window state only when no sample timestamp is crossed', () => {
    const items = [
      series([sample(3_000, 3), sample(1_000, 1)]),
      series([sample(2_000, 2)]),
    ];
    const plan = aggregate();
    const state = cachedSimpleRangeAggregateWindowState(plan, items);
    expect(cachedSimpleRangeAggregateWindowState(plan, items)).toBe(state);
    expect(state.sampleTimestamps).toEqual([1_000, 2_000, 3_000]);
    expect(canReuseCachedSimpleRangeAggregate(undefined, 0, 1)).toBe(false);
    expect(canReuseCachedSimpleRangeAggregate(state, 0, 1)).toBe(false);
    state.lastRangeStart = 1_000;
    state.lastRangeEnd = 2_000;
    expect(canReuseCachedSimpleRangeAggregate(state, 1_000, 2_000)).toBe(true);
    expect(canReuseCachedSimpleRangeAggregate(state, 1_500, 2_500)).toBe(true);
    expect(canReuseCachedSimpleRangeAggregate(state, 2_000, 2_000)).toBe(false);
    expect(hasSampleTimestampCrossed([], 1, 2)).toBe(false);
    expect(hasSampleTimestampCrossed([2, 4, 6], 1, 2)).toBe(true);
    expect(hasSampleTimestampCrossed([2, 4, 6], 4, 3)).toBe(true);
    expect(hasSampleTimestampCrossed([2, 4, 6], 4, 5)).toBe(false);

    const aligned = {
      referenceSamples: [sample(1_000, 1), sample(2_000, 2)],
      groupValues: [], minimumValues: [], maximumValues: [], seriesCounts: [],
      windowStartIndex: 0, windowEndIndex: 0,
    };
    const alignedPlan: CachedSimpleRangeAggregatePlan = {
      ...aggregate(),
      aligned,
    };
    expect(
      cachedSimpleRangeAggregateWindowState(alignedPlan, []).sampleTimestamps,
    ).toEqual([1_000, 2_000]);
  });

  test('updates aggregate groups and advances rolling sample indexes', () => {
    const sum = aggregate('sum');
    const active: number[] = [];
    updateCachedSimpleRangeAggregate(sum, 0, 2, active, false);
    updateCachedSimpleRangeAggregate(sum, 1, 3, active, true);
    expect(active).toEqual([0]);
    expect(sum.groups[0]).toMatchObject({ count: 2, dropName: true });
    expect(cachedSimpleAggregateValue(sum, sum.groups[0]!)).toBe(5);
    expect(cachedSimpleAggregateVector(sum, active, 7_000)).toMatchObject({
      samples: [{ timestamp: 7_000, value: 5 }],
    });

    const min = aggregate('min');
    updateCachedSimpleRangeAggregate(min, 0, Number.NaN, [], false);
    updateCachedSimpleRangeAggregate(min, 1, 5, [], false);
    updateCachedSimpleRangeAggregate(min, 1, 3, [], false);
    expect(cachedSimpleAggregateValue(min, min.groups[0]!)).toBe(3);
    const max = aggregate('max');
    updateCachedSimpleRangeAggregate(max, 0, 5, [], false);
    updateCachedSimpleRangeAggregate(max, 1, 3, [], false);
    expect(cachedSimpleAggregateValue(max, max.groups[0]!)).toBe(5);
    expect(
      cachedSimpleAggregateValue(sum, {
        ...group(),
        sum: { value: Infinity, correction: 0 },
      }),
    ).toBe(Infinity);

    resetCachedSimpleRangeAggregate(sum);
    expect(sum.groups[0]).toMatchObject({
      count: 0,
      dropName: false,
      sum: { value: 0, correction: 0 },
    });
    expect(Number.isNaN(sum.groups[0]?.extreme)).toBe(true);

    const rolling = series(
      [sample(1_000, 1), sample(2_000, 2), sample(3_000, 3)],
      0,
      0,
    );
    expect(advanceCachedSimpleRangeSeries(rolling, 1_000, 2_000)).toBe(1);
    expect(rolling).toMatchObject({ startIndex: 1, endIndex: 2 });
    expect(advanceCachedSimpleRangeSeries(rolling, 1_500, 3_000)).toBe(2);
    expect(rolling).toMatchObject({ startIndex: 1, endIndex: 3 });
  });

  test('uses fast small-window math and falls back for unsupported samples', () => {
    const values = [sample(1_000, 0), sample(2_000, 2), sample(3_000, 4)];
    expect(cachedSmallSimpleRangeValue('sum_over_time', values, 0, 1)).toBe(0);
    expect(cachedSmallSimpleRangeValue('avg_over_time', values, 1, 2)).toBe(2);
    expect(cachedSmallSimpleRangeValue('sum_over_time', values, 0, 3)).toBe(6);
    expect(cachedSmallSimpleRangeValue('avg_over_time', values, 0, 3)).toBe(2);
    expect(
      cachedSmallSimpleRangeValue('sum_over_time', [histogram(1_000)], 0, 1),
    ).toBeUndefined();
    expect(
      cachedSmallSimpleRangeValue(
        'sum_over_time',
        [sample(1_000, 1), histogram(2_000)],
        0,
        2,
      ),
    ).toBeUndefined();
    expect(
      cachedSmallSimpleRangeValue(
        'avg_over_time',
        [sample(1_000, 1), histogram(2_000)],
        0,
        2,
      ),
    ).toBeUndefined();
    expect(
      cachedSmallSimpleRangeValue(
        'sum_over_time',
        [sample(1_000, 1e308), sample(2_000, 1e308)],
        0,
        2,
      ),
    ).toBe(Infinity);
  });

  test('retains rolling sums for non-negative finite windows and rejects unsafe windows', () => {
    const rolling = series(
      [sample(1_000, 1), sample(2_000, 2), sample(3_000, 3)],
      0,
      2,
    );
    expect(cachedRollingSumValue(rolling)).toBe(3);
    expect(cachedRollingAverageValue(rolling, 2)).toBe(1.5);
    rolling.startIndex = 1;
    rolling.endIndex = 3;
    expect(cachedRollingSumValue(rolling)).toBe(5);
    expect(cachedRollingAverageValue(rolling, 2)).toBe(2.5);
    expect(cachedRollingAverageValue(rolling, 0)).toBeUndefined();

    const allZero = series([sample(1_000, 0)], 0, 1);
    expect(cachedRollingSumValue(allZero)).toBeUndefined();
    expect(cachedRollingAverageValue(allZero, 1)).toBe(0);
    expect(cachedRollingAverageValue(rolling, 1e-308)).toBeUndefined();

    expect(
      cachedRollingSumValue(series([sample(1_000, -1)], 0, 1)),
    ).toBeUndefined();
    expect(
      cachedRollingAverageValue(series([sample(1_000, -1)], 0, 1), 1),
    ).toBeUndefined();
    expect(
      cachedRollingSumValue(series([sample(1_000, Number.NaN)], 0, 1)),
    ).toBeUndefined();
    expect(
      cachedRollingSumValue(series([sample(1_000, Infinity)], 0, 1)),
    ).toBeUndefined();
    expect(
      cachedRollingSumValue(series([histogram(1_000)], 0, 1)),
    ).toBeUndefined();
    expect(
      cachedRollingSumValue(
        series([sample(1_000, 1), sample(2_000, 2_000_000)], 0, 2),
      ),
    ).toBeUndefined();

    const rewound = series([sample(1_000, 1), sample(2_000, 2)], 0, 2);
    expect(cachedRollingSumValue(rewound)).toBe(3);
    rewound.startIndex = 1;
    expect(cachedRollingSumValue(rewound)).toBe(2);
    rewound.endIndex = 1;
    expect(cachedRollingSumValue(rewound)).toBeUndefined();

    const removableSamples = [sample(1_000, 1), sample(2_000, 2)];
    const removal = series(removableSamples, 0, 1);
    expect(cachedRollingSumValue(removal)).toBe(1);
    removableSamples[0] = sample(1_000, -1);
    removal.startIndex = 1;
    expect(cachedRollingSumValue(removal)).toBeUndefined();

    const appendSamples = [sample(1_000, 1)];
    const addition = series(appendSamples, 0, 1);
    expect(cachedRollingSumValue(addition)).toBe(1);
    appendSamples.push(sample(2_000, -1));
    addition.endIndex = 2;
    expect(cachedRollingSumValue(addition)).toBeUndefined();

    const recomputeSamples = [sample(1_000, 1)];
    const recompute = series(recomputeSamples, 0, 1);
    expect(cachedRollingSumValue(recompute)).toBe(1);
    for (let iteration = 0; iteration < 31; iteration += 1) {
      cachedRollingSumValue(recompute);
    }
    recomputeSamples[0] = sample(1_000, -1);
    expect(cachedRollingSumValue(recompute)).toBeUndefined();

    const reused = series([sample(1_000, 1), sample(2_000, 2)], 0, 2);
    expect(cachedRollingAverageValue(reused, 2)).toBe(1.5);
    for (let iteration = 0; iteration < 32; iteration += 1) {
      expect(cachedRollingSumValue(reused)).toBe(3);
    }
  });
});
