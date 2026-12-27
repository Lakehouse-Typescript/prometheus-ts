import { expect, test } from 'vitest';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = normalizeLabels([{ name: '__name__', value: 'counter_total' }]);
const samples = [
  createSample({ labels, timestamp: 1_000, startTimestamp: 500, value: 10 }),
  createSample({ labels, timestamp: 2_000, startTimestamp: 750, value: 20 }),
  createSample({ labels, timestamp: 3_000, startTimestamp: 750, value: 30 }),
];
const storage: Queryable = {
  selectInstant: (matchers, timestamp, lookback) => {
    const sample = samples.findLast((item) => item.timestamp <= timestamp);
    return sample && matchesLabels(labels, matchers)
      && sample.timestamp > timestamp - lookback ? [sample] : [];
  },
  selectRange: (matchers, { start, end }) => {
    const selected = samples.filter((item) =>
      item.timestamp > start && item.timestamp <= end);
    return selected.length && matchesLabels(labels, matchers)
      ? [{ labels, samples: selected }] : [];
  },
  selectSeries: () => [], labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(storage, {
  useStartTimestamps: true, enableExperimentalFunctions: true,
});

test('grouped irate sees a restart even when the counter rises', async () => {
  const restarted = [
    samples[0]!,
    createSample({
      labels, timestamp: 2_000, startTimestamp: 1_500, value: 20,
    }),
  ];
  const queryEngine = new PromQLQueryEngine({
    ...storage, selectRange: () => [{ labels, samples: restarted }],
  }, { useStartTimestamps: true });
  const query = 'sum(irate(counter_total[2s]))';
  for (const useStartTimestamps of [true, false]) {
    const options = { useStartTimestamps };
    const value = useStartTimestamps ? 20 : 10;
    expect(queryEngine.evaluate(query, 2_000, options))
      .toMatchObject({ samples: [{ value }] });
    const expected = { series: [{ samples: [{ value }] }] };
    const args = [query, 2_000, 2_000, 1_000, options] as const;
    expect(queryEngine.evaluateRange(...args)).toMatchObject(expected);
    expect(await queryEngine.evaluateRangeAsync(...args))
      .toMatchObject(expected);
  }
});

test('preserves start timestamps on selectors and drops them in subqueries', async () => {
  const instant = 'start_timestamp(counter_total)';
  const result = engine.evaluate(instant, 3_000);
  expect(result).toMatchObject({ samples: [{ value: 0.75 }] });
  expect(await engine.evaluateAsync(instant, 3_000)).toEqual(result);
  const query = 'counter_total[3s:1s]';
  const matrix = engine.evaluate(query, 3_000);
  expect(matrix.kind).toBe('matrix');
  if (matrix.kind === 'matrix') {
    expect(matrix.series[0]?.samples).toHaveLength(3);
    expect(matrix.series[0]?.samples.every((sample) =>
      sample.startTimestamp === undefined)).toBe(true);
  }
  expect(await engine.evaluateAsync(query, 3_000)).toEqual(matrix);
});

test('reports overlapping starts only within rate and increase windows', async () => {
  for (const [query, position] of [
    ['rate(counter_total[3s])', '1:6'],
    ['increase(counter_total[3s])', '1:10'],
  ]) {
    const messages: string[] = [];
    const options = { onAnnotation: ({ message }: { message: string }) =>
      messages.push(message) };
    const expected = 'PromQL warning: sample has start time that overlaps '
      + 'with previous sample timestamp for metric "counter_total" '
      + `(${position})`;
    const result = engine.evaluate(query!, 3_000, options);
    expect(messages).toEqual([expected]);
    messages.length = 0;
    expect(await engine.evaluateAsync(query!, 3_000, options)).toEqual(result);
    expect(messages).toEqual([expected]);
    messages.length = 0;
    const range = engine.evaluateRange(query!, 2_000, 5_000, 1_000, options);
    expect(messages).toEqual([expected]);
    messages.length = 0;
    const asyncRange = await engine.evaluateRangeAsync(
      query!, 2_000, 5_000, 1_000, options,
    );
    expect(asyncRange).toEqual(range);
    expect(messages).toEqual([expected]);
    messages.length = 0;
    engine.evaluate(query!, 5_000, options);
    engine.evaluate(query!, 3_000, { ...options, useStartTimestamps: false });
    engine.evaluate('irate(counter_total[3s])', 3_000, options);
    expect(messages).toEqual([]);
  }
});
