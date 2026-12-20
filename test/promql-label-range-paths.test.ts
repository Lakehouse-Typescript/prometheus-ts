import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import {
  compareLabelSets, labelsFingerprint, matchesLabels, normalizeLabels,
} from '../src/model/labels.js';
import {
  createSample, isNativeHistogramSample, type Sample, type TimeSeries,
} from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable, TimeRange } from '../src/storage/interfaces.js';
import type { LabelMatcher } from '../src/model/labels.js';

const series: TimeSeries[] = [];
for (const [metric, instance] of [
  ['m', 'dense'], ['m', 'sparse'], ['h', 'native'],
] as const) {
  const labels = normalizeLabels([
    { name: '__name__', value: metric },
    { name: 'instance', value: instance },
    { name: 'job', value: 'api' },
  ]);
  const samples: Sample[] = [];
  for (let index = 0; index < 40; index += 1) {
    const timestamp = (index + 1) * 1_000;
    if (instance === 'sparse' && index % 3 === 1) {continue;}
    if (metric === 'h') {
      samples.push(createNativeHistogramSample({
        labels, timestamp,
        histogram: {
          representation: 'float', schema: 0, count: index + 1,
          sum: index + 1, zeroCount: 0, zeroThreshold: 0,
          negativeSpans: [], negativeCounts: [],
          positiveSpans: [{ offset: 0, length: 1 }],
          positiveCounts: [index + 1], customValues: [],
        },
      }));
    } else {
      const stale = instance === 'sparse' && index === 6;
      samples.push(createSample({
        labels, timestamp, value: stale ? NaN : index,
        ...(stale ? { stale: true as const } : {}),
      }));
    }
  }
  series.push({ labels, samples });
}
series.sort((left, right) => compareLabelSets(left.labels, right.labels));

function selectRange(
  matchers: readonly LabelMatcher[], range: TimeRange, raw: boolean,
): TimeSeries[] {
  return series.filter(({ labels }) => matchesLabels(labels, matchers))
    .map(({ labels, samples }) => ({
      labels, samples: samples.filter((sample) =>
        sample.timestamp >= range.start && sample.timestamp <= range.end
        && (raw || !sample.stale)),
    })).filter(({ samples }) => samples.length > 0);
}

function storage(): Queryable {
  return {
    instantSeriesAreLabelOrdered: true, instantSeriesCountHint: series.length,
    async *iterateRawRange(matchers, range) {
      yield* selectRange(matchers, range, true);
    },
    selectRawRange: (matchers, range) => selectRange(matchers, range, true),
    selectRange: (matchers, range) => selectRange(matchers, range, false),
    selectInstant: (matchers, timestamp, lookback) => series
      .filter(({ labels }) => matchesLabels(labels, matchers))
      .map(({ samples }) => samples.findLast((s) => s.timestamp <= timestamp))
      .filter((sample): sample is Sample => sample !== undefined
        && !sample.stale && timestamp - sample.timestamp < lookback),
    selectSeries: () => [], labelNames: () => [], labelValues: () => [],
  };
}

function project(samples: readonly Sample[]) {
  return samples.map((sample) => ({
    labels: labelsFingerprint(sample.labels),
    value: isNativeHistogramSample(sample)
      ? sample.histogram.count : sample.value,
  })).sort((left, right) => left.labels.localeCompare(right.labels));
}

test('matches instant label transformations across dense and sparse ranges',
  async () => {
    const queries = [
      'label_replace(m, "copy", "$1", "instance", "(.*)")',
      'label_replace(m, "copy", "$1", "instance", "no-match")',
      'label_join(m, "joined", "-", "job", "instance")',
      'label_replace(m offset 1s, "copy", "$1", "instance", "(.*)")',
      'label_replace(h, "copy", "$1", "instance", "(.*)")',
    ];
    for (const delayed of [false, true]) {
      const engine = new PromQLQueryEngine(storage(), {
        lookbackDeltaMs: 1_500, enableDelayedNameRemoval: delayed,
      });
      for (const query of queries) {
        const range = await engine.evaluateRangeAsync(
          query, 1_000, 40_000, 1_000,
        );
        for (let timestamp = 1_000; timestamp <= 40_000; timestamp += 1_000) {
          const instant = engine.evaluate(query, timestamp);
          if (instant.kind !== 'vector') {throw new Error('Expected vector');}
          const actual = range.series.flatMap(({ samples }) =>
            samples.filter((sample) => sample.timestamp === timestamp));
          expect(project(actual), `${query} at ${timestamp}`)
            .toEqual(project(instant.samples));
        }
      }
    }
  });

test('reports duplicate label sets after a range transformation', async () => {
  const engine = new PromQLQueryEngine(storage());
  const query = 'label_replace(m, "instance", "same", "job", ".*")';
  expect(() => engine.evaluate(query, 1_000)).toThrow('same labelset');
  await expect(engine.evaluateRangeAsync(query, 1_000, 3_000, 1_000))
    .rejects.toThrow('same labelset');
});
