import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { readPrometheusBlockSelections } from '../src/tsdb/prometheus-block.js';
import {
  DatabaseQueryPreparationStateService,
} from '../src/tsdb/database/services/query-preparation-state.js';

vi.mock('../src/tsdb/prometheus-block.js', () => ({
  readPrometheusBlockSelections: vi.fn(),
}));

test('yields while preparing large block selections in each mode', async () => {
  const series = Array.from({ length: 4_096 }, (_, index) => {
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests' },
      { name: 'instance', value: String(index) },
    ]);
    const sample = createSample({ labels, timestamp: 1, value: 1 });
    return { labels, samples: [sample] };
  });
  vi.mocked(readPrometheusBlockSelections).mockResolvedValue(series);
  const service = new DatabaseQueryPreparationStateService({
    state: { deletions: [] }, storageState: { validateRange() {} },
  } as never);
  const selector = { start: 0, end: 2, matchers: [] };
  for (const mode of ['reuse', 'index', 'merge']) {
    for (const cancel of [false, true]) {
      let expired = false;
      const failure = new Error('preparation timed out');
      const state = service.createPreparedQueryState([selector], {
        checkTimeout: () => {if (expired) {throw failure;}},
      });
      if (mode === 'index') {
        state.selectors = [...state.selectors, ...state.selectors];
      }
      const snapshot = {
        block: { directory: '/block' }, index: {},
        selectors: [state.selectors[0]],
      };
      if (cancel) {setImmediate(() => {expired = true;});}
      const preparation = service.readPreparedBlock(
        state, snapshot as never, mode !== 'merge',
      );
      if (cancel) {
        await expect(preparation).rejects.toBe(failure);
      } else {
        await preparation;
        expect(state.processedSeries).toBe(4_096);
        expect(state.processedSamples).toBe(4_096);
        if (mode === 'reuse') {
          expect([...state.preparedSeriesByMatcherKey.values()][0])
            .toBe(series);
        } else {
          expect(state.preparedByFingerprint.size).toBe(4_096);
        }
      }
    }
  }
});
