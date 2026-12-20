import { expect, test } from 'vitest';
import {
  labelsFingerprint, matchesLabels, normalizeLabels,
} from '../src/model/labels.js';
import {
  createSample, isNativeHistogramSample, type Sample, type TimeSeries,
} from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable, TimeRange } from '../src/storage/interfaces.js';
import type { LabelMatcher } from '../src/model/labels.js';

const patterns: Record<string, readonly number[]> = {
  wide: [1e308, 1.2e308, 1.4e308, 1.6e308, 1.1e308],
  alternating: [1e308, -1e308, 1, -1, 0],
  nonfinite: [Infinity, 3, -Infinity, NaN, 4],
  zero: [-0, 0, -0, 0, -0],
  ordinary: [1, 2, 3, 4, 5],
};

const series: TimeSeries[] = [];
for (const [job, values] of Object.entries(patterns)) {
  for (let instance = 0; instance < 2; instance += 1) {
    const labels = normalizeLabels([
      { name: '__name__', value: 'measurement' },
      { name: 'job', value: job },
      { name: 'instance', value: String(instance) },
    ]);
    const samples = Array.from({ length: 16 }, (_, index) => createSample({
      labels, timestamp: index * 1_000,
      value: values[(index + instance) % values.length]!,
    }));
    series.push({ labels, samples });
  }
}

function selectRange(matchers: readonly LabelMatcher[], range: TimeRange) {
  return series.filter(({ labels }) => matchesLabels(labels, matchers))
    .map(({ labels, samples }) => ({ labels, samples: samples.filter((sample) =>
      sample.timestamp >= range.start && sample.timestamp <= range.end) }))
    .filter(({ samples }) => samples.length > 0);
}

const storage: Queryable = {
  selectRange,
  selectInstant: (matchers, timestamp, lookback) => series
    .filter(({ labels }) => matchesLabels(labels, matchers))
    .map(({ samples }) => samples.findLast((sample) =>
      sample.timestamp <= timestamp && sample.timestamp > timestamp - lookback))
    .filter((sample): sample is Sample => sample !== undefined),
  selectSeries: (matchers) => series.filter(({ labels }) =>
    matchesLabels(labels, matchers)),
  labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(storage);

function project(samples: readonly Sample[]) {
  return samples.map((sample) => {
    if (isNativeHistogramSample(sample)) {throw new Error('Expected a float');}
    return { labels: labelsFingerprint(sample.labels), value: sample.value };
  }).sort((left, right) => left.labels.localeCompare(right.labels));
}

function closeEnough(left: number, right: number): boolean {
  return Object.is(left, right) || (Number.isFinite(left)
    && Number.isFinite(right)
    && Math.abs(left - right)
      <= 1e-10 * Math.max(1, Math.abs(left), Math.abs(right)));
}

test.each([
  'sum_over_time', 'avg_over_time', 'min_over_time', 'max_over_time',
  'count_over_time', 'present_over_time',
  'stddev_over_time', 'stdvar_over_time',
  'rate', 'deriv', 'predict_linear',
])('matches instant %s across extreme range windows', async (name) => {
  const parameter = name === 'predict_linear' ? ', 3' : '';
  const query = `sum by(job)(${name}(measurement[5s]${parameter}))`;
  const range = await engine.evaluateRangeAsync(
    query, 4_000, 15_000, 1_000,
  );
  for (let timestamp = 4_000; timestamp <= 15_000; timestamp += 1_000) {
    const instant = engine.evaluate(query, timestamp);
    if (instant.kind !== 'vector') {throw new Error('Expected a vector');}
    const expected = project(instant.samples);
    const actual = project(range.series.flatMap(({ samples }) =>
      samples.filter((sample) => sample.timestamp === timestamp)));
    expect(actual.map(({ labels }) => labels)).toEqual(
      expected.map(({ labels }) => labels),
    );
    for (let index = 0; index < actual.length; index += 1) {
      const left = actual[index]!.value;
      const right = expected[index]!.value;
      expect(closeEnough(left, right), `${query} at ${timestamp}`).toBe(true);
    }
  }
});
