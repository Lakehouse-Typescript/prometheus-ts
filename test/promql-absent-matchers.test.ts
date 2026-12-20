import { expect, test } from 'vitest';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const storage: Queryable = {
  selectInstant: () => [], selectRange: () => [], selectSeries: () => [],
  labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(storage);

test.each([
  ['absent(missing{job="a",job="b",foo="bar"})', ['foo']],
  ['absent(missing{job="a",job="a",job="c",foo="bar"})', ['foo']],
  ['absent(missing{job=~"a",job="b",foo="bar"})', ['foo', 'job']],
  ['absent(missing{job="a",job=~"b",foo="bar"})', ['foo']],
  ['absent_over_time(missing{job="a",job="b",foo="bar"}[1m])', ['foo']],
])('keeps uniquely matched labels for %s', async (query, names) => {
  const result = engine.evaluate(query, 1_000);
  expect(result.kind).toBe('vector');
  if (result.kind !== 'vector') {throw new Error('Expected vector');}
  expect(result.samples[0]?.labels.map(({ name }) => name)).toEqual(names);
  const asyncResult = await engine.evaluateRangeAsync(
    query, 1_000, 2_000, 1_000,
  );
  expect(asyncResult.series.map(({ labels }) => labels.map(({ name }) => name)))
    .toEqual([names]);
});
