import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type {
  DatabaseQueryPreparationStateContext,
} from '../src/tsdb/database/runtime.js';
import {
  DatabaseQueryPreparationStateService,
  type PreparedQueryState,
} from '../src/tsdb/database/services/query-preparation-state.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);

function state(checkTimeout: () => void): PreparedQueryState {
  return {
    context: { checkTimeout }, selectors: [], deletionsSnapshot: [],
    preparedByFingerprint: new Map(), seriesNeedingNormalization: new Set(),
    preparedSeriesByMatcherKey: new Map(), preparedSeriesAreLabelOrdered: false,
    instantSampleCursors: new WeakMap(), checkHeadOrdering: true,
    pendingPreparationReservationUnits: 0, preparedSampleUnits: 0,
    pendingPreparedSeries: 0, pendingPreparedSeriesBytes: 0,
    processedSamples: 0,
    processedSeries: 0, hasNativeHistograms: false,
  };
}

function service(): DatabaseQueryPreparationStateService {
  return new DatabaseQueryPreparationStateService(
    {} as DatabaseQueryPreparationStateContext,
  );
}

test('merges and normalizes large block series cooperatively', async () => {
  const samples = Array.from({ length: 16_384 }, (_, timestamp) =>
    createSample({ labels, timestamp, value: timestamp }));
  const prepared = state(vi.fn());
  const preparation = service();
  await preparation.mergePreparedBlockSeries(prepared, { labels, samples });
  await preparation.mergePreparedBlockSeries(prepared, {
    labels, samples: [samples[1]!, samples[0]!],
  });
  await preparation.normalizePreparedSeries(prepared);
  const result = [...prepared.preparedByFingerprint.values()][0]!;
  expect(result.samples).toHaveLength(samples.length);
  expect(result.samples[0]).toEqual(samples[0]);
  expect(result.samples.at(-1)).toEqual(samples.at(-1));
});

test('honors timeouts after yielding while merging block samples', async () => {
  const timeout = new Error('Query timed out');
  let expired = false;
  const prepared = state(() => {if (expired) {throw timeout;}});
  const samples = Array.from({ length: 16_384 }, (_, timestamp) =>
    createSample({ labels, timestamp, value: timestamp }));
  setImmediate(() => {expired = true;});
  await expect(service().mergePreparedBlockSeries(
    prepared, { labels, samples },
  )).rejects.toBe(timeout);
});
