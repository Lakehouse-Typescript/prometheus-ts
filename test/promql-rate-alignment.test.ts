import { expect, test, vi } from 'vitest';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createSample, isNativeHistogramSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import {
  advanceAlignedRateWindow,
  createAlignedRateWindow,
} from '../src/promql/engine/engine-cached-rate-range-bounds-utils.js';
import type {
  CachedRateRangeSeries,
} from '../src/promql/engine/engine-query-cost.js';
import type { Queryable } from '../src/storage/interfaces.js';

const series = Array.from({ length: 12 }, (_, instance) => {
  const labels = normalizeLabels([
    { name: '__name__', value: 'counter_total' },
    { name: 'instance', value: String(instance) },
  ]);
  return {
    labels,
    samples: Array.from({ length: 16 }, (_, index) => createSample({
      labels, timestamp: (index + 1) * 1_000,
      value: (index % 8) * (instance + 1) + instance * 10,
      ...(index >= 8 ? { startTimestamp: 8_500 } : {}),
    })),
  };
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

function cachedSeries(index: number): CachedRateRangeSeries {
  const { labels, samples } = series[index]!;
  return {
    labels, outputLabels: labels, samples, resetIndexes: [],
    startIndex: 0, endIndex: 0, resetStartIndex: 0, resetEndIndex: 0,
    highestReadEndIndex: 0, metricNameAnnotated: false, groupedRateSafe: false,
  };
}

test('aligns only matching timelines and supports moving windows backward', () => {
  const inputs = Array.from({ length: 8 }, (_, index) => cachedSeries(index));
  const check = vi.fn();
  expect(createAlignedRateWindow(inputs.slice(0, 7), check)).toBeUndefined();
  const changed = { ...inputs[7]!, samples: inputs[7]!.samples.slice(1) };
  expect(createAlignedRateWindow([...inputs.slice(0, 7), changed], check))
    .toBeUndefined();
  const shifted = {
    ...inputs[7]!,
    samples: inputs[7]!.samples.map((sample) => ({
      ...sample, timestamp: sample.timestamp + 1,
    })),
  };
  expect(createAlignedRateWindow([...inputs.slice(0, 7), shifted], check))
    .toBeUndefined();
  const window = createAlignedRateWindow(inputs, check)!;
  expect(advanceAlignedRateWindow(window, 3_000, 6_000))
    .toMatchObject({ startIndex: 3, endIndex: 6 });
  expect(advanceAlignedRateWindow(window, 1_000, 3_000))
    .toMatchObject({ startIndex: 1, endIndex: 3 });
});

test.each([
  'rate(counter_total[4s])', 'irate(counter_total[4s])',
  'increase(counter_total[4s])', 'resets(counter_total[4s])',
  'topk(3, rate(counter_total[4s]))',
  'sum(rate(counter_total[4s] offset 1s))',
  'rate(counter_total[4s] @ 9)',
])('matches instant results on aligned timelines for %s', async (query) => {
  const results = [
    engine.evaluateRange(query, 6_000, 16_000, 1_000),
    await engine.evaluateRangeAsync(query, 6_000, 16_000, 1_000),
  ];
  for (const result of results) {
    for (let timestamp = 6_000; timestamp <= 16_000; timestamp += 1_000) {
      const instant = engine.evaluate(query, timestamp);
      if (instant.kind !== 'vector') {throw new Error('Expected a vector');}
      const expected = new Map(instant.samples.map((sample) => [
        JSON.stringify(sample.labels), sample,
      ]));
      const actual = result.series.flatMap(({ labels, samples }) =>
        samples.filter((sample) => sample.timestamp === timestamp)
          .map((sample) => ({ labels, sample })));
      expect(actual).toHaveLength(expected.size);
      for (const { labels, sample } of actual) {
        const match = expected.get(JSON.stringify(labels));
        if (!match || isNativeHistogramSample(match)) {
          throw new Error('Expected a matching float');
        }
        expect(sample.value).toBeCloseTo(match.value, 9);
      }
    }
  }
});
