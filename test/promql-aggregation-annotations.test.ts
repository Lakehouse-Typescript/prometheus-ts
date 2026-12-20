import { expect, test } from 'vitest';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = normalizeLabels([{ name: '__name__', value: 'metric' }]);
const sample = createSample({ labels, timestamp: 0, value: 1 });
const storage: Queryable = {
  selectInstant: (matchers) => matchesLabels(labels, matchers) ? [sample] : [],
  selectRange: () => [], selectSeries: () => [],
  labelNames: () => [], labelValues: () => [],
};

test('reports aggregation parameter warnings at their source position', async () => {
  const engine = new PromQLQueryEngine(storage, {
    enableExperimentalFunctions: true,
  });
  for (const [query, warning] of [
    ['count(limit_ratio(1.1, metric))',
      'PromQL warning: ratio value should be between -1 and 1, '
      + 'got 1.1, capping to 1 (1:19)'],
    ['limit_ratio(-1.1, metric)',
      'PromQL warning: ratio value should be between -1 and 1, '
      + 'got -1.1, capping to -1 (1:13)'],
    ['quantile without(point)(NaN, metric)',
      'PromQL warning: quantile value should be between 0 and 1, '
      + 'got NaN (1:25)'],
  ]) {
    const messages: string[] = [];
    const options = { onAnnotation: ({ message }: { message: string }) =>
      messages.push(message) };
    const result = engine.evaluate(query!, 1_000, options);
    expect(messages).toEqual([warning]);
    messages.length = 0;
    expect(await engine.evaluateAsync(query!, 1_000, options)).toEqual(result);
    expect(messages).toEqual([warning]);
  }
});
