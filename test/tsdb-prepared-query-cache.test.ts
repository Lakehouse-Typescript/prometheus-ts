import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { DatabaseQueryPreparationCacheService } from
  '../src/tsdb/database/services/query-preparation-cache.js';
import type { PreparedQueryState } from
  '../src/tsdb/database/services/query-preparation-state.js';
import type { MutableSeries } from '../src/tsdb/database/early.js';

function series(name: string, count: number): MutableSeries {
  const labels = normalizeLabels([{ name: '__name__', value: name }]);
  return {
    labels,
    samples: Array.from({ length: count }, (_, index) => createSample({
      labels, timestamp: index * 10, value: index === 3 ? NaN : index,
      ...(index === 3 ? { stale: true as const } : {}),
    })),
  };
}

function state(items: MutableSeries[]): PreparedQueryState {
  return {
    context: { checkTimeout: () => undefined }, selectors: [],
    deletionsSnapshot: [], preparedByFingerprint: new Map(items.map((item) =>
      [item.labels[0]!.value, item])),
    seriesNeedingNormalization: new Set(),
    preparedSeriesByMatcherKey: new Map(), preparedSeriesAreLabelOrdered: false,
    instantSampleCursors: new WeakMap(), checkHeadOrdering: false,
    pendingPreparationReservationUnits: 0, preparedSampleUnits: 0,
    pendingPreparedSeries: 0, pendingPreparedSeriesBytes: 0,
    processedSamples: 0,
    processedSeries: 0, hasNativeHistograms: false,
  };
}

const service = new DatabaseQueryPreparationCacheService({
  storageState: { validateRange: () => undefined },
} as never);

test('sorts and caches large prepared matches cooperatively', async () => {
  const items = Array.from({ length: 4_097 }, (_, index) =>
    series(`metric_${String(4_096 - index).padStart(4, '0')}`, 1));
  const prepared = state(items);
  let yielded = false;
  setImmediate(() => {yielded = true;});
  const context = { checkTimeout: vi.fn() };
  const matches = await service.matchingPreparedSeriesAsync(
    prepared, [], context,
  );
  expect(yielded).toBe(true);
  expect(matches.map((item) => item.labels[0]!.value)).toEqual(
    items.map((item) => item.labels[0]!.value).reverse(),
  );
  expect(await service.matchingPreparedSeriesAsync(prepared, [], context))
    .toBe(matches);
  expect(service.matchingPreparedSeries(prepared, [])).toBe(matches);
});

test('discards partial matches when preparation is cancelled', async () => {
  const prepared = state(Array.from({ length: 4_097 }, (_, index) =>
    series(`metric_${index}`, 0)));
  let cancelled = false;
  setImmediate(() => {cancelled = true;});
  const context = { checkTimeout: () => {
    if (cancelled) {throw new Error('query cancelled');}
  } };
  await expect(service.matchingPreparedSeriesAsync(prepared, [], context))
    .rejects.toThrow('query cancelled');
  expect(prepared.preparedSeriesByMatcherKey.size).toBe(0);
});

test('seeks across cached cursors and filters stale range samples', () => {
  const item = series('metric', 130);
  const prepared = state([item]);
  for (const [timestamp, index] of [
    [-1, -1], [0, 0], [35, 3], [1_000, 100], [20, 2], [1_290, 129],
    [2_000, 129], [0, 0],
  ]) {
    expect(service.instantPositionAtOrBefore(prepared, item, timestamp!))
      .toBe(index);
  }
  expect(service.queryPreparedSeries(prepared, [], { start: 20, end: 40 },
    undefined, false)[0]?.samples.map((sample) => sample.timestamp))
    .toEqual([20, 40]);
  expect(service.queryPreparedSeries(prepared, [], { start: 30, end: 30 },
    undefined, false)).toEqual([]);
});
