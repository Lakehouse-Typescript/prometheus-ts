import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = normalizeLabels([{ name: '__name__', value: 'counter' }]);

test('detects histogram resets once across repeated subquery samples', async () => {
  const counts = [100, 103, 106, 109, 112, 3, 6, 9, 12, 15, 18, 21];
  const samples = counts.map((count, index) => createNativeHistogramSample({
    labels, timestamp: index * 60_000,
    histogram: {
      representation: 'float', schema: 0, count, sum: count,
      zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [count],
      customValues: [], counterResetHint: index === 5 ? 'reset' : 'no-reset',
    },
  }));
  const storage: Queryable = {
    selectInstant: (matchers, timestamp) => {
      const sample = samples.findLast((item) => item.timestamp <= timestamp);
      return sample && matchesLabels(sample.labels, matchers) ? [sample] : [];
    },
    selectRange: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  };
  const engine = new PromQLQueryEngine(storage);
  const query = 'increase(counter[10m:15s])';
  const result = engine.evaluate(query, 600_000);
  expect(result).toMatchObject({
    kind: 'vector',
    samples: [{ histogram: { count: expect.closeTo(30.769230769230766) } }],
  });
  expect(await engine.evaluateAsync(query, 600_000)).toEqual(result);
  expect(samples[5]?.histogram.counterResetHint).toBe('reset');
});
