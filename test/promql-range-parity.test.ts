import { expect, test } from 'vitest';
import { createNativeHistogramSample } from
  '../src/model/histogram.js';
import {
  labelsFingerprint, matchesLabels, normalizeLabels,
} from '../src/model/labels.js';
import {
  createSample, isNativeHistogramSample, type Sample, type TimeSeries,
} from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable, TimeRange } from '../src/storage/interfaces.js';
import type { LabelMatcher } from '../src/model/labels.js';

let seed = 1_337;
function random(): number {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4_294_967_296;
}

const series: TimeSeries[] = [];
for (const metric of ['requests_total', 'latency']) {
  for (let instance = 0; instance < 4; instance += 1) {
    const labels = normalizeLabels([
      { name: '__name__', value: metric },
      { name: 'instance', value: String(instance) },
      { name: 'job', value: instance % 2 === 0 ? 'a' : 'b' },
    ]);
    const samples: Sample[] = [];
    let value = 0;
    let secondBucket = 0;
    for (let second = 0; second < 16; second += 1) {
      if (random() < 0.13) {continue;}
      if (random() < 0.15) {value = 0; secondBucket = 0;}
      value += Math.floor(random() * 5);
      secondBucket += Math.floor(random() * 5);
      const timestamp = second * 1_000 + Math.floor(random() * 200);
      if (metric === 'latency') {
        samples.push(createNativeHistogramSample({
          labels, timestamp,
          histogram: {
            representation: 'float', schema: 0,
            count: value + secondBucket, sum: value * 0.75 + secondBucket * 1.5,
            zeroCount: 0, zeroThreshold: 0,
            negativeSpans: [], negativeCounts: [], customValues: [],
            positiveSpans: [{ offset: 0, length: 2 }],
            positiveCounts: [value, secondBucket],
            counterResetHint: instance === 3 ? 'gauge' : 'unknown',
          },
        }));
      } else {
        const stale = random() < 0.05;
        samples.push(createSample({
          labels, timestamp, value: stale ? Number.NaN : value,
          ...(stale ? { stale: true } : {}),
        }));
      }
    }
    series.push({ labels, samples });
  }
}

function selectRange(
  matchers: readonly LabelMatcher[], range: TimeRange, raw = false,
): readonly TimeSeries[] {
  return series.filter(({ labels }) => matchesLabels(labels, matchers))
    .map(({ labels, samples }) => ({
      labels,
      samples: samples.filter((sample) => sample.timestamp >= range.start
        && sample.timestamp <= range.end && (raw || !sample.stale)),
    })).filter(({ samples }) => samples.length > 0);
}

const storage: Queryable = {
  selectRange: (matchers, range) => selectRange(matchers, range),
  selectRawRange: (matchers, range) => selectRange(matchers, range, true),
  selectInstant: (matchers, timestamp, lookback) => series
    .filter(({ labels }) => matchesLabels(labels, matchers))
    .map(({ samples }) => samples.findLast((s) => s.timestamp <= timestamp))
    .filter((sample): sample is Sample => sample !== undefined
      && !sample.stale && sample.timestamp > timestamp - lookback),
  selectSeries: (matchers) => series.filter(({ labels }) =>
    matchesLabels(labels, matchers)),
  labelNames: () => [], labelValues: () => [],
};

const engine = new PromQLQueryEngine(storage, {
  enableExperimentalFunctions: true,
  enablePromQLBinopFillModifiers: true,
});

function project(samples: readonly Sample[]) {
  return samples.map((sample) => ({
    labels: labelsFingerprint(sample.labels),
    value: isNativeHistogramSample(sample) ? sample.histogram : sample.value,
  })).sort((left, right) => left.labels.localeCompare(right.labels));
}

function equivalent(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {return true;}
  if (typeof left === 'number' && typeof right === 'number') {
    return Number.isFinite(left) && Number.isFinite(right)
      && Math.abs(left - right)
        <= 1e-9 * Math.max(1, Math.abs(left), Math.abs(right));
  }
  if (!left || !right
    || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => equivalent(a[key], b[key]));
}

const queries = [
  'requests_total', 'sum(requests_total)', 'avg by(job)(requests_total)',
  'topk(2, requests_total)', 'count_values("value", requests_total)',
  'requests_total offset 2s', 'requests_total @ 5',
  'requests_total + 2', '2 - requests_total', 'requests_total > bool 5',
  '5 < requests_total', 'requests_total % 3',
  'requests_total + on(job, instance) requests_total',
  'requests_total / ignoring(__name__) requests_total',
  'requests_total and on(job) latency',
  'requests_total unless on(job) latency',
  'requests_total or on(instance) latency',
  'requests_total + on(job) group_left sum by(job)(requests_total)',
  'sum by(job)(requests_total) + on(job) group_right requests_total',
  'requests_total{instance=~"0|1"} + on(instance) fill(0) ' +
    'requests_total{instance=~"1|2"}',
  'requests_total{instance=~"0|1"} - on(instance) fill_left(3) ' +
    'requests_total{instance=~"1|2"}',
  'requests_total{instance=~"0|1"} > bool on(instance) fill_right(2) ' +
    'requests_total{instance=~"1|2"}',
  'label_replace(requests_total, "copy", "$1", "instance", "(.*)")',
  'label_replace(requests_total, "copy", "$1", "instance", "missing")',
  'label_join(requests_total, "joined", "/", "job", "instance")',
  'timestamp(requests_total)', 'abs(requests_total)',
  'absent(requests_total{instance="missing"})',
  'absent_over_time(requests_total{instance="missing"}[2s])',
  'sum_over_time((requests_total + 1)[3s:1s])',
  'vector(scalar(sum(requests_total)))',
  'histogram_count(latency * 2)', 'histogram_count(2 * latency)',
  'histogram_count(latency / 2)',
  'histogram_count(latency + on(job, instance) latency)',
  'histogram_count(sum by(job)(latency))',
  'sum(rate(requests_total[5s]))', 'histogram_count(sum(latency))',
  'histogram_sum(avg(latency))', 'histogram_quantile(0.5, latency)',
  'histogram_fraction(0.5, 2, latency)',
  'sum by(job)(deriv(requests_total[5s]))',
  'avg by(job)(deriv(requests_total[5s]))',
  'sum by(job)(predict_linear(requests_total[5s], 60))',
  'avg by(job)(predict_linear(requests_total[5s], 60))',
  'sum(deriv(requests_total[5s])) + sum(rate(requests_total[5s]))',
  'sum by(job)(deriv(requests_total[5s] offset 1s))',
  'sum by(job)(predict_linear(requests_total[5s] offset 1s, -2))',
  'sum by(job)(deriv(requests_total[5s])) / count by(job)(requests_total)',
  'max by(job)(deriv(requests_total[5s]))',
  'min by(job)(predict_linear(requests_total[5s], 10))',
  ...[
    'rate', 'increase', 'irate', 'resets', 'delta', 'idelta', 'deriv',
    'changes', 'avg_over_time', 'sum_over_time', 'min_over_time',
    'max_over_time', 'count_over_time', 'stddev_over_time',
    'stdvar_over_time', 'last_over_time', 'present_over_time', 'mad_over_time',
  ].map((name) => `${name}(requests_total[2s])`),
  ...[
    'rate', 'increase', 'irate', 'resets', 'delta', 'idelta', 'changes',
    'avg_over_time', 'sum_over_time',
  ].map((name) => `histogram_count(${name}(latency[5s]))`),
];

test.each(queries)('matches range and instant results for %s',
  async (query) => {
  const range = engine.evaluateRange(query, 3_000, 14_000, 1_000);
  const asyncRange = await engine.evaluateRangeAsync(
    query, 3_000, 14_000, 1_000,
  );
  for (let timestamp = 3_000; timestamp <= 14_000; timestamp += 1_000) {
    const instant = engine.evaluate(query, timestamp);
    expect(instant.kind).toBe('vector');
    if (instant.kind !== 'vector') {continue;}
    const expected = project(instant.samples);
    for (const result of [range, asyncRange]) {
      const actual = project(result.series.flatMap(({ samples }) =>
        samples.filter((sample) => sample.timestamp === timestamp)));
      if (!equivalent(actual, expected)) {
        expect(actual, `${query} at ${timestamp}`).toEqual(expected);
      }
    }
  }
  });

test('rolls quantiles across gaps and large windows', async () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'gauge' }]);
  const values = [NaN, 3, 3, -0, 0, -Infinity, 7, Infinity, 2];
  const samples = Array.from({ length: 600 }, (_, index) => createSample({
    labels,
    timestamp: (index < 300 ? index : index + 400) * 1_000,
    value: values[index % values.length]!,
  }));
  const subject = new PromQLQueryEngine({
    ...storage,
    selectRange: (_, range) => [{
      labels, samples: samples.filter(({ timestamp }) =>
        timestamp >= range.start && timestamp <= range.end),
    }],
  });
  for (const [window, step] of [[5, 13], [90, 7], [270, 11]] as const) {
    const query = `quantile_over_time(0.4, gauge[${window}s])`;
    const range = await subject.evaluateRangeAsync(
      query, 0, 1_000_000, step * 1_000,
    );
    const expected: Sample[] = [];
    for (let t = 0; t <= 1_000_000; t += step * 1_000) {
      const instant = subject.evaluate(query, t);
      if (instant.kind !== 'vector') {throw new Error('Expected a vector');}
      expected.push(...instant.samples);
    }
    expect(range.series).toHaveLength(1);
    expect(range.series[0]!.samples).toEqual(expected);
  }
});
