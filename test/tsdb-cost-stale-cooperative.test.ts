import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  DatabaseQueryPreparationCostService,
} from '../src/tsdb/database/services/query-preparation-cost.js';

test('estimates stale ranges and instant reads cooperatively', async () => {
  const series = Array.from({ length: 513 }, (_, index) => {
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests' },
      { name: 'instance', value: String(index) },
    ]);
    const samples = Array.from({ length: 100 }, (_, timestamp) =>
      createSample({ labels, timestamp, value: NaN, stale: true }));
    return { labels, samples };
  });
  const service = new DatabaseQueryPreparationCostService({
    queryPreparationCache: { matchingPreparedSeriesAsync: async () => series },
  } as never);
  const selector = { start: 0, end: 99, matchers: [] };
  const context = { checkTimeout: vi.fn() };
  for (const query of [
    selector, { ...selector, instantSamplesPerEvaluation: 1 },
  ]) {
    let yielded = false;
    setImmediate(() => {yielded = true;});
    expect(await service.estimatePreparedQueryCostAsync(
      {} as never, [query], context,
    )).toEqual({ seriesTouched: 513, samplesRead: 0 });
    expect(yielded).toBe(true);
  }
  const failure = new Error('query cost cancelled');
  let cancelled = false;
  setImmediate(() => {cancelled = true;});
  await expect(service.estimatePreparedQueryCostAsync({} as never, [selector], {
    checkTimeout: () => {if (cancelled) {throw failure;}},
  })).rejects.toBe(failure);
});
