import { expect, test } from 'vitest';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const series = [1e16, 100].map((base, instance) => {
  const labels = normalizeLabels([
    { name: '__name__', value: 'counter_total' },
    { name: 'instance', value: String(instance) },
  ]);
  return {
    labels,
    samples: Array.from({ length: 10 }, (_, index) => createSample({
      labels, timestamp: index * 1_000,
      value: base + (instance === 1 ? index * 0.3 : 0),
    })),
  };
});

const sizeLabels = normalizeLabels([{ name: '__name__', value: 'size_bytes' }]);
series.push({
  labels: sizeLabels,
  samples: Array.from({ length: 48 }, (_, index) => createSample({
    labels: sizeLabels, timestamp: index * 1_000,
    value: index < 40 ? 1e16 + index * 2 : index,
  })),
});

const storage: Queryable = {
  selectRange: (matchers, range) => series
    .filter(({ labels }) => matchesLabels(labels, matchers))
    .map(({ labels, samples }) => ({
      labels, samples: samples.filter(({ timestamp }) =>
        timestamp >= range.start && timestamp <= range.end),
    })).filter(({ samples }) => samples.length > 0),
  selectInstant: (matchers, timestamp, lookback) => series
    .filter(({ labels }) => matchesLabels(labels, matchers))
    .map(({ samples }) => samples.findLast((sample) =>
      sample.timestamp <= timestamp && sample.timestamp > timestamp - lookback))
    .filter((sample) => sample !== undefined),
  selectSeries: (matchers) => series.filter(({ labels }) =>
    matchesLabels(labels, matchers)),
  labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(storage);

test.each([
  'deriv(size_bytes[2s])',
  'sum(deriv(size_bytes[4s]))',
  'predict_linear(size_bytes[4s], 60)',
])('keeps %s stable through a large baseline change', async (query) => {
  const expected: number[] = [];
  for (let timestamp = 3_000; timestamp <= 47_000; timestamp += 1_000) {
    const instant = engine.evaluate(query, timestamp);
    if (instant.kind !== 'vector' || !('value' in instant.samples[0]!)) {
      throw new Error('Expected a float vector');
    }
    expected.push(instant.samples[0].value);
  }
  if (query.includes('deriv')) {
    expect(expected.slice(0, 37)).toEqual(new Array(37).fill(2));
    expect(expected.at(-1)).toBe(1);
  }
  const sync = engine.evaluateRange(query, 3_000, 47_000, 1_000);
  const asyncResult = await engine.evaluateRangeAsync(
    query, 3_000, 47_000, 1_000,
  );
  for (const result of [sync, asyncResult]) {
    expect(result.series).toHaveLength(1);
    expect(result.series[0]!.samples.map((sample) => sample.value))
      .toEqual(expected);
  }
});

test.each([
  'sum(rate(counter_total[5s]))',
  'sum(irate(counter_total[5s]))',
  'sum(increase(counter_total[5s]))',
  'sum(deriv(counter_total[5s]))',
  'sum(predict_linear(counter_total[5s], 1))',
])('preserves small changes alongside large values for %s', async (query) => {
  const sync = engine.evaluateRange(query, 5_000, 9_000, 1_000);
  const asyncResult = await engine.evaluateRangeAsync(
    query, 5_000, 9_000, 1_000,
  );
  for (const result of [sync, asyncResult]) {
    const actual = result.series[0]?.samples;
    expect(actual).toHaveLength(5);
    for (const sample of actual!) {
      const instant = engine.evaluate(query, sample.timestamp);
      if (instant.kind !== 'vector' || !('value' in instant.samples[0]!)) {
        throw new Error('Expected a float vector');
      }
      if (query.includes('predict_linear')) {
        expect(Math.abs(sample.value - instant.samples[0].value))
          .toBeLessThanOrEqual(2);
      } else {
        expect(sample.value).toBeCloseTo(instant.samples[0].value, 9);
      }
    }
  }
});

test('preserves tiny slopes after a large value expires', async () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'gauge' }]);
  const samples = [1e6, 1e-15, 2e-15, 3e-15, 4e-15].map((value, i) =>
    createSample({ labels, timestamp: i * 1_000, value }));
  const subject = new PromQLQueryEngine({
    ...storage, selectRange: () => [{ labels, samples }],
  });
  const query = 'deriv(gauge[3s])';
  const sync = subject.evaluateRange(query, 2_000, 4_000, 1_000);
  const result = await subject.evaluateRangeAsync(query, 2_000, 4_000, 1_000);
  for (const range of [sync, result]) {
    const points = range.series[0]!.samples;
    expect(points[1]!.value).toBeCloseTo(1e-15, 25);
    expect(points[2]!.value).toBeCloseTo(1e-15, 25);
  }
});
