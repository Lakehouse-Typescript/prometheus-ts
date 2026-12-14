import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import type {
  CallExpression,
  PromQLVector,
  SelectorExpression,
} from '../src/promql/ast.js';
import type {
  CachedRateRangeSeries,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCachedRateCacheService,
} from '../src/promql/engine/engine-create-cached-rate-range-cache.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests_total' }]);
const selector: SelectorExpression = {
  kind: 'selector',
  name: 'requests_total',
  matchers: [],
  rangeMs: 2_000,
  offsetMs: 0,
};
const rateCall: CallExpression = {
  kind: 'call',
  name: 'rate',
  arguments: [selector],
};
const increaseCall: CallExpression = {
  kind: 'call',
  name: 'increase',
  arguments: [selector],
};
const rangeBounds = {
  selector,
  rangeMs: 2_000,
  selectRange: { start: 0, end: 3_000 },
};
const rangeItem = { labels, samples: [] };
const outputVector = [] as unknown as PromQLVector;

function context(): PromQLQueryContext {
  return { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;
}

function cachedSeries(
  seriesLabels = labels,
  samples: readonly never[] = [],
): CachedRateRangeSeries {
  return {
    labels: seriesLabels,
    outputLabels: seriesLabels,
    samples,
    resetIndexes: [],
    startIndex: 0,
    endIndex: 0,
    resetStartIndex: 0,
    resetEndIndex: 0,
    highestReadEndIndex: 0,
    metricNameAnnotated: false,
    groupedRateSafe: false,
  };
}

function checkpointed<T>(value: T): Generator<'checkpoint', T> {
  return (function* () {
    yield 'checkpoint';
    yield 'checkpoint';
    return value;
  })();
}

function harness(calls: readonly CallExpression[] = [rateCall]) {
  const queryExecution = { cacheableRangeRateCalls: vi.fn(() => calls) };
  const cachedRateBounds = {
    cachedRateRangeBounds: vi.fn(() => rangeBounds),
    createCachedRateRangeSeries: vi.fn(() => cachedSeries()),
    createCachedRateRangeSeriesCooperatively: vi.fn(async () => cachedSeries()),
    createCachedRateAggregatePlan: vi.fn(() => undefined),
  };
  const cachedRangeFunctionSteps = {
    evaluateCachedSimpleRangeFunctionSteps: vi.fn(() =>
      checkpointed(outputVector),
    ),
  };
  const cachedRegressionRange = {
    evaluateCachedRegressionRangeSteps: vi.fn(() => checkpointed(outputVector)),
  };
  return {
    subject: new PromQLCachedRateCacheService({
      queryExecution,
      cachedRateBounds,
      cachedRangeFunctionSteps,
      cachedRegressionRange,
    } as never),
    queryExecution,
    cachedRateBounds,
    cachedRangeFunctionSteps,
    cachedRegressionRange,
  };
}

function storage(items = [rangeItem]) {
  return { selectRange: vi.fn(() => items) };
}

describe('cached rate range cache service coverage', () => {
  test('covers empty, rejected, successful, and large synchronous cache preparation', () => {
    const emptyHarness = harness([]);
    expect(
      emptyHarness.subject.createCachedRateRangeCalls(
        rateCall,
        0,
        3_000,
        1_000,
        context(),
        storage() as never,
      ),
    ).toBeUndefined();

    const rejectedHarness = harness();
    rejectedHarness.cachedRateBounds.cachedRateRangeBounds.mockReturnValue(
      undefined as never,
    );
    const rejectedContext = context();
    expect(
      rejectedHarness.subject.createCachedRateRangeCalls(
        rateCall,
        0,
        3_000,
        1_000,
        rejectedContext,
        storage() as never,
      ),
    ).toBeUndefined();
    expect(rejectedContext.checkTimeout).toHaveBeenCalledWith(true);

    const unsupportedHarness = harness([rateCall, increaseCall]);
    unsupportedHarness.cachedRateBounds.createCachedRateRangeSeries
      .mockReturnValueOnce(undefined as never)
      .mockReturnValueOnce(cachedSeries() as never);
    const unsupportedStorage = storage();
    unsupportedStorage.selectRange
      .mockReturnValueOnce([rangeItem])
      .mockReturnValueOnce([rangeItem]);
    const unsupportedResult =
      unsupportedHarness.subject.createCachedRateRangeCalls(
        rateCall,
        0,
        3_000,
        1_000,
        context(),
        unsupportedStorage as never,
      );
    expect(unsupportedResult?.has(rateCall)).toBe(false);
    expect(unsupportedResult?.has(increaseCall)).toBe(true);

    const largeHarness = harness();
    const plan = { groups: [] } as never;
    largeHarness.cachedRateBounds.createCachedRateAggregatePlan.mockReturnValue(
      plan,
    );
    const manyItems = Array.from({ length: 129 }, () => rangeItem);
    const largeContext = context();
    const largeResult = largeHarness.subject.createCachedRateRangeCalls(
      rateCall, 0, 3_000, 1_000, largeContext, storage(manyItems) as never,
    );
    expect(largeResult?.get(rateCall)).toMatchObject({
      rangeMs: 2_000,
      aggregate: plan,
    });
    expect(
      largeHarness.cachedRateBounds.createCachedRateRangeSeries,
    ).toHaveBeenCalledTimes(129);
    expect(largeContext.checkTimeout).toHaveBeenCalledTimes(2);
  });

  test('covers cooperative iteration, unsupported values, and fallback storage scans', async () => {
    const emptyHarness = harness([]);
    await expect(emptyHarness.subject.createCachedRateRangeCallsCooperatively(
      rateCall, 0, 3_000, 1_000, context(), storage() as never,
    )).resolves.toBeUndefined();

    const rejectedHarness = harness();
    rejectedHarness.cachedRateBounds.cachedRateRangeBounds.mockReturnValue(
      undefined as never,
    );
    await expect(
      rejectedHarness.subject.createCachedRateRangeCallsCooperatively(
        rateCall,
        0,
        3_000,
        1_000,
        context(),
        storage() as never,
      ),
    ).resolves.toBeUndefined();

    const streamedHarness = harness();
    const streamedPlan = { groups: [] } as never;
    streamedHarness.cachedRateBounds
      .createCachedRateAggregatePlan
      .mockReturnValue(streamedPlan);
    streamedHarness.cachedRateBounds.createCachedRateRangeSeriesCooperatively
      .mockResolvedValueOnce(null)
      .mockImplementation(async () => cachedSeries() as never);
    const streamedContext = context();
    const streamedStorage = {
      async *iterateRawRange() {
        for (let index = 0; index < 4_096; index += 1) { yield rangeItem; }
      },
    };
    const streamedResult =
      await streamedHarness.subject.createCachedRateRangeCallsCooperatively(
        rateCall,
        0,
        3_000,
        1_000,
        streamedContext,
        streamedStorage as never,
      );
    expect(streamedResult?.get(rateCall)?.series).toHaveLength(4_095);
    expect(streamedResult?.get(rateCall)?.aggregate).toBe(streamedPlan);
    expect(streamedContext.checkTimeout).toHaveBeenCalledTimes(4_098);

    const unsupportedHarness = harness();
    unsupportedHarness.cachedRateBounds.createCachedRateRangeSeriesCooperatively
      .mockResolvedValueOnce(undefined as never);
    const unsupportedResult =
      await unsupportedHarness.subject.createCachedRateRangeCallsCooperatively(
        rateCall,
        0,
        3_000,
        1_000,
        context(),
        {
          async *iterateRawRange() {
            yield rangeItem;
            yield rangeItem;
          },
        } as never,
      );
    expect(unsupportedResult).toBeUndefined();

    const fallbackHarness = harness();
    const fallbackContext = context();
    fallbackHarness.cachedRateBounds
      .createCachedRateRangeSeriesCooperatively
      .mockResolvedValueOnce(null);
    const fallbackResult =
      await fallbackHarness.subject.createCachedRateRangeCallsCooperatively(
        rateCall,
        0,
        3_000,
        1_000,
        fallbackContext,
        storage(Array.from({ length: 129 }, () => rangeItem)) as never,
      );
    expect(fallbackResult?.get(rateCall)?.series).toHaveLength(128);
    expect(fallbackContext.checkTimeout).toHaveBeenCalledTimes(3);

    const fallbackUnsupportedHarness = harness();
    fallbackUnsupportedHarness.cachedRateBounds
      .createCachedRateRangeSeriesCooperatively
      .mockResolvedValueOnce(undefined as never);
    expect(
      await fallbackUnsupportedHarness.subject
        .createCachedRateRangeCallsCooperatively(
        rateCall,
        0,
        3_000,
        1_000,
        context(),
        storage([rangeItem, rangeItem]) as never,
      ),
    ).toBeUndefined();
  });

  test('runs simple and regression range wrappers in sync and cooperative modes', async () => {
    const { subject, cachedRangeFunctionSteps, cachedRegressionRange } =
      harness();
    const queryContext = context();
    expect(
      subject.evaluateCachedSimpleRangeFunction(
        'avg_over_time',
        selector,
        1_000,
        queryContext,
      ),
    ).toBe(outputVector);
    expect(
      subject.evaluateCachedRegressionRangeFunction(
        {} as never,
        1_000,
        queryContext,
      ),
    ).toBe(outputVector);
    await expect(subject.evaluateCachedSimpleRangeFunctionCooperatively(
      'avg_over_time', selector, 1_000, queryContext,
    )).resolves.toBe(outputVector);
    await expect(subject.evaluateCachedRegressionRangeFunctionCooperatively(
      {} as never, 1_000, queryContext,
    )).resolves.toBe(outputVector);
    expect(
      cachedRangeFunctionSteps.evaluateCachedSimpleRangeFunctionSteps,
    ).toHaveBeenCalledTimes(2);
    expect(
      cachedRegressionRange.evaluateCachedRegressionRangeSteps,
    ).toHaveBeenCalledTimes(2);
    expect(queryContext.checkTimeout).toHaveBeenCalledTimes(8);
  });
});
