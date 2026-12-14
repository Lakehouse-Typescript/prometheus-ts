import { describe, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createSample,
  type Sample,
  type FloatSample,
} from '../src/model/sample.js';
import type { SelectorExpression } from '../src/promql/ast.js';
import type {
  CachedRangeSelector,
  CachedRangeSelectorSeries,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCachedRangeSelectorWindowService,
  rangeSelectorWindowBounds,
} from '../src/promql/engine/engine-cached-range-selector-window.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'window_metric' },
  { name: 'job', value: 'api' },
]);
const selector = {
  kind: 'selector',
  name: 'window_metric',
  matchers: [],
  rangeMs: 2_000,
  offsetMs: 0,
} as unknown as SelectorExpression;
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

function sample(timestamp: number, value: number): FloatSample {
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
  endIndex = 0,
): CachedRangeSelectorSeries {
  return { labels, samples, startIndex, endIndex };
}

function cached(
  items: readonly CachedRangeSelectorSeries[],
  containsHistograms = false,
): CachedRangeSelector {
  return { expression: selector, series: items, containsHistograms };
}

function context(
  cache?: CachedRangeSelector,
  checkTimeout = vi.fn(),
  cacheSelector = selector,
): PromQLQueryContext {
  return {
    checkTimeout,
    rangeEvaluation:
      cache === undefined
        ? {}
        : { rangeSelectors: new WeakMap([[cacheSelector, cache]]) },
  } as unknown as PromQLQueryContext;
}

function makeService(
  options: {
    selectors?: readonly SelectorExpression[];
    readRange?: { start: number; end: number } | undefined;
    bounds?:
      | { start: number; end: number; rangeStart: number; rangeEnd: number }
      | undefined;
    maxSamples?: number;
  } = {},
) {
  const consumeSamples = vi.fn();
  const rangeCachePreparation = {
    collectRangeSelectors: vi.fn(() => options.selectors ?? [selector]),
    createAggregateLabelPlans: vi.fn(),
    createCachedRegressionRangeCalls: vi.fn(),
  };
  const cachedRateBounds = {
    rangeSelectorReadRange: vi.fn(() =>
      options.readRange === undefined
        ? { start: 0, end: 10_000 }
        : options.readRange,
    ),
    rangeSelectorBounds: vi.fn(() =>
      options.bounds === undefined
        ? { start: 0, end: 10_000, rangeStart: 2_000, rangeEnd: 10_000 }
        : options.bounds,
    ),
  };
  return {
    subject: new PromQLCachedRangeSelectorWindowService({
      cachedRateBounds,
      rangeCachePreparation,
      state: { maxSamplesPerQuery: options.maxSamples ?? 1_000_000 },
      subqueries: { consumeSamples },
    } as never),
    consumeSamples,
    rangeCachePreparation,
    cachedRateBounds,
  };
}

describe('cached PromQL range selector windows coverage', () => {
  test('prepares cooperative selector caches from raw and selected storage paths', async () => {
    const empty = makeService({ selectors: [] });
    await expect(empty.subject.createCachedRangeSelectorsCooperatively(
      { kind: 'number', value: 1 }, 0, 10_000, 1_000, context(), {} as never,
    )).resolves.toBeUndefined();

    const skipped = makeService();
    const skippedResult =
      await skipped.subject.createCachedRangeSelectorsCooperatively(
        selector,
        0,
        10_000,
        1_000,
        context(),
        {} as never,
        new Set([selector]),
      );
    expect(skippedResult).toBeUndefined();
    expect(
      skipped.rangeCachePreparation.createAggregateLabelPlans,
    ).not.toHaveBeenCalled();

    const noReadRange = makeService({ readRange: undefined });
    noReadRange.cachedRateBounds.rangeSelectorReadRange.mockReturnValueOnce(
      undefined,
    );
    const noRangeResult =
      await noReadRange.subject.createCachedRangeSelectorsCooperatively(
        selector,
        0,
        10_000,
        1_000,
        context(),
        {} as never,
      );
    expect(noRangeResult?.get(selector)).toBeUndefined();

    const stale = createSample({
      labels,
      timestamp: 2_000,
      value: Number.NaN,
      stale: true,
    });
    const rawService = makeService();
    const rawStorage = {
      async *iterateRawRange() {
        yield {
          labels,
          samples: [
            sample(1_000, 1),
            stale,
            sample(3_000, 3),
            histogram(4_000),
          ],
        };
        yield { labels, samples: [stale] };
      },
    };
    const rawContext = context();
    const raw =
      await rawService.subject.createCachedRangeSelectorsCooperatively(
        selector,
        0,
        10_000,
        1_000,
        rawContext,
        rawStorage as never,
      );
    expect(raw?.get(selector)).toMatchObject({
      containsHistograms: true,
      series: [
        {
          samples: [
            sample(1_000, 1),
            sample(3_000, 3),
            expect.objectContaining({ kind: 'histogram' }),
          ],
        },
      ],
    });
    expect(rawContext.checkTimeout).toHaveBeenCalledWith(true);

    const rawLimited = makeService({ maxSamples: 1 });
    const rawLimitedCache =
      await rawLimited.subject.createCachedRangeSelectorsCooperatively(
        selector,
        0,
        10_000,
        1_000,
        context(),
        {
          async *iterateRawRange() {
            yield { labels, samples: [sample(1_000, 1), sample(2_000, 2)] };
          },
        } as never,
      );
    expect(rawLimitedCache?.get(selector)).toBeUndefined();

    const rawCheckpoint = makeService();
    const rawCheckpointCache =
      await rawCheckpoint.subject.createCachedRangeSelectorsCooperatively(
        selector,
        0,
        10_000,
        1_000,
        context(),
        {
          async *iterateRawRange() {
            for (let index = 0; index < 4_096; index += 1) {
              yield { labels, samples: [sample(index + 1, index)] };
            }
          },
        } as never,
      );
    expect(rawCheckpointCache?.get(selector)?.series).toHaveLength(4_096);

    const limited = makeService({ maxSamples: 1 });
    const limitedResult =
      await limited.subject.createCachedRangeSelectorsCooperatively(
        selector,
        0,
        10_000,
        1_000,
        context(),
        {
          selectRange: () => [
            { labels, samples: [sample(1_000, 1), sample(2_000, 2)] },
          ],
        } as never,
      );
    expect(limitedResult?.get(selector)).toBeUndefined();

    const selected = makeService();
    const selectedItems = Array.from({ length: 130 }, (_, index) => ({
      labels,
      samples:
        index === 1 ? [histogram(index + 1)] : [sample(index + 1, index)],
    }));
    const selectedContext = context();
    const selectedCache =
      await selected.subject.createCachedRangeSelectorsCooperatively(
        selector,
        0,
        10_000,
        1_000,
        selectedContext,
        { selectRange: () => selectedItems } as never,
      );
    expect(selectedCache?.get(selector)).toMatchObject({
      containsHistograms: true,
      series: expect.any(Array),
    });
    expect(selectedContext.checkTimeout).toHaveBeenCalled();
  });

  test('selects and exposes cached windows, counts, and changes with mutable indexes', () => {
    const samples = [
      sample(1_000, 1),
      sample(2_000, 1),
      sample(3_000, 2),
      sample(4_000, 2),
      sample(5_000, 1),
    ];
    const item = series(samples);
    const cache = cached([item]);
    const service = makeService({
      bounds: { start: 2_000, end: 4_000, rangeStart: 2_000, rangeEnd: 4_000 },
    });
    const ctx = context(cache);
    const selected = service.subject.cachedRangeSelectorWindow(
      selector,
      4_000,
      ctx,
    );
    expect(selected?.[0]?.samples).toEqual(samples.slice(2, 4));
    expect(item).toMatchObject({ startIndex: 2, endIndex: 4 });
    expect(service.consumeSamples).toHaveBeenCalledWith(ctx, 2);
    expect(
      service.subject.cachedRangeSelectorWindow(
        selector,
        4_000,
        context(),
        false,
      ),
    ).toBeUndefined();
    const emptyWindowService = makeService({
      bounds: { start: 0, end: 500, rangeStart: 0, rangeEnd: 500 },
    });
    expect(emptyWindowService.subject.cachedRangeSelectorWindow(
      selector, 500, context(cached([series(samples)])),
    )).toEqual([]);

    const viewItem = series(samples);
    const viewContext = context(cached([viewItem]));
    const view = service.subject.cachedRangeSelectorWindowView(
      selector,
      4_000,
      viewContext,
      false,
    );
    expect(view).toHaveLength(1);
    expect(rangeSelectorWindowBounds(view![0]!)).toEqual({ start: 2, end: 4 });
    expect(service.subject.cachedRangeSelectorWindowView(
      { ...selector, rangeModifier: 'anchored' } as SelectorExpression,
      4_000,
      viewContext,
    )).toBeUndefined();
    expect(
      service.subject.cachedRangeSelectorWindowView(selector, 4_000, context()),
    ).toBeUndefined();

    const anchored = {
      ...selector,
      rangeModifier: 'smoothed',
    } as SelectorExpression;
    const modifiedService = makeService({
      bounds: { start: 2_500, end: 4_000, rangeStart: 2_000, rangeEnd: 4_000 },
    });
    const modifiedItem = series(samples);
    expect(modifiedService.subject.cachedRangeSelectorWindow(
      anchored, 4_000, context(cached([modifiedItem]), vi.fn(), anchored),
    )?.[0]?.samples).toEqual(samples.slice(2, 4));

    const countsItem = series(samples);
    const counts = service.subject.cachedRangeSelectorCounts(
      selector, 4_000, context(cached([series([]), countsItem])),
    );
    expect(counts).toEqual([{ labels, count: 2 }]);
    expect(
      service.subject.cachedRangeSelectorCounts(selector, 4_000, context()),
    ).toBeUndefined();
    expect(service.subject.cachedRangeSelectorCounts(
      anchored, 4_000, context(cached([series(samples)]), vi.fn(), anchored),
    ))
      .toBeUndefined();

    const changesItem = series(samples);
    const changes = service.subject.cachedRangeSelectorChanges(
      selector, 4_000, context(cached([series([]), changesItem])),
    );
    expect(changes).toEqual([{ labels, count: 0 }]);
    expect(changesItem.changesPrefix).toBeInstanceOf(Uint32Array);
    expect(
      service.subject.cachedRangeSelectorChanges(
        selector,
        4_000,
        context(cached([changesItem])),
      ),
    ).toEqual([{ labels, count: 0 }]);
    const changedService = makeService({
      bounds: { start: 0, end: 5_000, rangeStart: 1_000, rangeEnd: 5_000 },
    });
    expect(changedService.subject.cachedRangeSelectorChanges(
      selector, 5_000, context(cached([series(samples)])),
    )).toEqual([{ labels, count: 2 }]);
    const largeChanges = makeService({
      bounds: { start: 0, end: 4_097, rangeStart: 0, rangeEnd: 4_097 },
    });
    const largeChangeSamples = Array.from({ length: 4_097 }, (_, index) =>
      sample(index + 1, index),
    );
    const largeCheck = vi.fn();
    expect(largeChanges.subject.cachedRangeSelectorChanges(
      selector,
      4_097,
      context(cached([series(largeChangeSamples)]), largeCheck),
    )?.[0]?.count).toBe(4_096);
    expect(largeCheck).toHaveBeenCalled();
    expect(service.subject.cachedRangeSelectorChanges(
      anchored, 4_000, context(cached([series(samples)]), vi.fn(), anchored),
    ))
      .toBeUndefined();
    expect(
      service.subject.cachedRangeSelectorChanges(
        selector,
        4_000,
        context(cached([series([histogram(1)])], true)),
      ),
    ).toBeUndefined();

    const histogramInside = series([sample(1_000, 1), histogram(2_000)]);
    const histogramService = makeService({
      bounds: { start: 0, end: 2_000, rangeStart: 0, rangeEnd: 2_000 },
    });
    expect(histogramService.subject.cachedRangeSelectorChanges(
      selector, 4_000, context(cached([histogramInside], false)),
    )).toBeUndefined();
    const huge = series(
      Array.from({ length: 262_145 }, (_, index) => sample(index + 1, index)),
    );
    expect(
      service.subject.cachedRangeSelectorChanges(
        selector,
        4_000,
        context(cached([huge])),
      ),
    ).toBeUndefined();
  });

  test('returns undefined for absent caches and invalid bounds', () => {
    const service = makeService({ bounds: undefined });
    service.cachedRateBounds.rangeSelectorBounds.mockReturnValueOnce(undefined);
    const emptyContext = context(cached([]));
    expect(
      service.subject.cachedRangeSelectorWindow(selector, 1_000, emptyContext),
    ).toBeUndefined();
    service.cachedRateBounds.rangeSelectorBounds.mockReturnValueOnce(undefined);
    expect(
      service.subject.cachedRangeSelectorWindowView(
        selector,
        1_000,
        context(cached([])),
      ),
    ).toBeUndefined();
    service.cachedRateBounds.rangeSelectorBounds.mockReturnValueOnce(undefined);
    expect(
      service.subject.cachedRangeSelectorCounts(
        selector,
        1_000,
        context(cached([])),
      ),
    ).toBeUndefined();
    service.cachedRateBounds.rangeSelectorBounds.mockReturnValueOnce(undefined);
    expect(
      service.subject.cachedRangeSelectorChanges(
        selector,
        1_000,
        context(cached([])),
      ),
    ).toBeUndefined();
  });
});
