import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  DatabaseQueryPreparationStateService,
} from '../src/tsdb/database/services/query-preparation-state.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const sample = (timestamp: number, value = timestamp) =>
  createSample({ labels, timestamp, value });

function setup() {
  const runtime = {
    state: { blocks: [], blockIndexes: new Map(), deletions: [] },
    storageState: { validateRange: vi.fn(), acquireBlockReadLease: vi.fn() },
  };
  const service = new DatabaseQueryPreparationStateService(runtime as never);
  const context = {
    checkTimeout: vi.fn(), onSamplePrepared: vi.fn(),
    onPreparedSampleUnits: vi.fn(),
  };
  const state = service.createPreparedQueryState([
    { start: 0, end: 100, matchers: [] },
  ], context);
  return { runtime, service, context, state };
}

test('merges, sorts and deduplicates large prepared series', async () => {
  const { service, state, context } = setup();
  const samples = Array.from({ length: 16_385 }, (_, i) => sample(i));
  await service.mergePreparedBlockSeries(state, { labels, samples });
  await service.mergePreparedBlockSeries(state, {
    labels, samples: [sample(2), sample(1)],
  });
  await service.normalizePreparedSeries(state);
  const selected = [...state.preparedByFingerprint.values()][0]!;
  expect(selected.samples).toHaveLength(samples.length);
  expect(selected.samples[2]).toEqual(sample(2));
  expect(context.checkTimeout).toHaveBeenCalled();
});

test('keeps the first conflicting duplicate during normalization', async () => {
  const { service, state } = setup();
  await service.mergePreparedBlockSeries(state, {
    labels, samples: [sample(2), sample(3)],
  });
  await service.mergePreparedBlockSeries(state, {
    labels, samples: [sample(1), sample(2, 42), sample(3, 43), sample(4)],
  });
  await service.normalizePreparedSeries(state);
  expect([...state.preparedByFingerprint.values()][0]?.samples)
    .toEqual([sample(1), sample(2), sample(3), sample(4)]);
  expect(state.processedSamples).toBe(12);
});

test('batches short series and checks cancellation during normalization', async () => {
  const { service, context, state } = setup();
  const earlier = sample(1);
  const later = sample(2);
  for (let i = 0; i < 4_096; i += 1) {
    state.seriesNeedingNormalization.add({ labels, samples: [later, earlier] });
  }
  const timeout = new Error('Query timed out');
  setImmediate(() => {
    context.checkTimeout.mockImplementation(() => {throw timeout;});
  });
  await expect(service.normalizePreparedSeries(state)).rejects.toBe(timeout);
  expect(state.processedSamples).toBeGreaterThan(2);
  expect(state.processedSamples).toBeLessThan(8_192);
});

test('batches reservations and applies deletion ranges', () => {
  const { service, state, context } = setup();
  state.deletionsSnapshot = [{ matchers: [[]], start: 5, end: 10 }];
  expect(service.isQueryDeleted(state, sample(4))).toBe(false);
  expect(service.isQueryDeleted(state, sample(5))).toBe(true);
  expect(service.isQueryDeleted(state, sample(10))).toBe(true);
  expect(service.isQueryDeleted(state, sample(11))).toBe(false);
  service.recordPreparedSampleUnits(state, 63);
  expect(context.onPreparedSampleUnits).not.toHaveBeenCalled();
  service.recordPreparedSampleUnits(state, 2);
  expect(context.onPreparedSampleUnits).toHaveBeenCalledWith(65);
  service.recordPreparedSampleUnits(state, 3);
  service.flushPreparedSampleReservations(state);
  expect(context.onPreparedSampleUnits).toHaveBeenLastCalledWith(3);
  service.flushPreparedSampleReservations(state);
  expect(context.onPreparedSampleUnits).toHaveBeenCalledTimes(2);
});

test('releases acquired block leases when a later index is missing', () => {
  const { runtime, service, state } = setup();
  const release = vi.fn();
  runtime.storageState.acquireBlockReadLease.mockReturnValue(release);
  runtime.state.blocks = [
    { meta: { ulid: 'a', minTime: 0, maxTime: 100 } },
    { meta: { ulid: 'b', minTime: 0, maxTime: 100 } },
  ] as never;
  runtime.state.blockIndexes.set('a' as never, {} as never);
  expect(() => service.blockSnapshots(state)).toThrow('Missing query index');
  expect(release).toHaveBeenCalledOnce();
});

test('indexes and sorts large sets of prepared series by matcher', async () => {
  const { service, state, context } = setup();
  state.selectors = [{
    matchers: [{ name: '__name__', operator: '=', value: 'requests' }],
    ranges: [{ minTime: 0, maxTime: 100 }],
  }];
  for (let i = 4_095; i >= 0; i -= 1) {
    const seriesLabels = normalizeLabels([
      ...labels, { name: 'instance', value: String(i) },
    ]);
    state.preparedByFingerprint.set(String(i), {
      labels: seriesLabels, samples: [],
    });
  }
  await service.indexPreparedSeriesByMatcher(state);
  const result = [...state.preparedSeriesByMatcherKey.values()][0]!;
  expect(result).toHaveLength(4_096);
  expect(result[0]!.labels[1]!.value).toBe('0');
  expect(context.checkTimeout).toHaveBeenCalled();
  await service.indexPreparedSeriesByMatcher(state);
  expect(state.preparedSeriesByMatcherKey.size).toBe(1);
});
