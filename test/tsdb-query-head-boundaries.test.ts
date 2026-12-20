import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  DatabaseQueryPreparationStateService,
} from '../src/tsdb/database/services/query-preparation-state.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const matchers = [
  { name: '__name__', operator: '=' as const, value: 'requests' },
];

function fixture(count: number, latestSampleOnly = false) {
  const samples = Array.from({ length: count }, (_, index) => createSample({
    labels, timestamp: index + 1, value: index + 1,
  }));
  const series = { labels };
  const runtime = {
    state: { deletions: [] },
    storageState: { validateRange: vi.fn() },
    headState: {
      headSeriesSampleCount: () => samples.length,
      headSeriesSampleAt: (_: unknown, index: number) => samples[index],
      headSeriesTimestampAt: (_: unknown, index: number) =>
        samples[index]?.timestamp,
      lowerBoundHeadSeries: (_: unknown, timestamp: number) =>
        Math.max(0, Math.min(samples.length, timestamp - 1)),
    },
  };
  const context = { checkTimeout: vi.fn(), onPreparedSampleUnits: vi.fn() };
  const service = new DatabaseQueryPreparationStateService(runtime as never);
  const state = service.createPreparedQueryState([
    { start: 2, end: count - 1, matchers, latestSampleOnly },
  ], context);
  return { service, state, series: series as never, context };
}

test('filters deleted samples in small and large head series', async () => {
  for (const count of [8, 300]) {
    const { service, state, series } = fixture(count);
    state.deletionsSnapshot = [{ start: 2, end: 4, matchers: [matchers] }];
    await service.prepareHeadSeries(state, series, 2, count - 1);
    const selected = [...state.preparedByFingerprint.values()][0]!;
    expect(selected.samples.map(({ timestamp }) => timestamp))
      .toEqual(Array.from({ length: count - 5 }, (_, index) => index + 5));
  }

  const { service, state, series } = fixture(8);
  state.deletionsSnapshot = [{ start: 0, end: 10, matchers: [matchers] }];
  await service.prepareHeadSeries(state, series, 2, 7);
  expect(state.preparedByFingerprint.size).toBe(0);
});

test('selects the latest head sample within an inclusive range', async () => {
  for (const end of [0, 4, 8, 12]) {
    const { service, state, series } = fixture(8, true);
    await service.prepareHeadSeries(state, series, 2, end);
    const selected = [...state.preparedByFingerprint.values()][0];
    expect(selected?.samples.map(({ timestamp }) => timestamp) ?? [])
      .toEqual(end < 2 ? [] : [Math.min(end, 8)]);
  }
});

test('observes cancellation while preparing a large head series', async () => {
  const { service, state, series, context } = fixture(4_100);
  const failure = new Error('query cancelled');
  let cancelled = false;
  setImmediate(() => {cancelled = true;});
  context.checkTimeout.mockImplementation(() => {
    if (cancelled) {throw failure;}
  });
  await expect(service.prepareHeadSeries(state, series, 2, 4_099))
    .rejects.toBe(failure);
  expect(state.preparedByFingerprint.size).toBe(0);
});
