import { setImmediate as scheduleImmediate } from 'node:timers';
import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels, type LabelMatcher } from '../src/model/labels.js';
import {
  createSample, type FloatSample, type Sample,
} from '../src/model/sample.js';
import {
  classicHistogramSelector,
  projectedSamples,
  projectedSamplesCooperatively,
} from '../src/storage/native-histograms-as-classic-projection.js';

function selector(name: string, extra: readonly LabelMatcher[] = []) {
  return classicHistogramSelector([
    { name: '__name__', operator: '=', value: name }, ...extra,
  ])!;
}

async function collect(samples: AsyncIterable<FloatSample>) {
  const result: FloatSample[] = [];
  for await (const sample of samples) {result.push(sample);}
  return result;
}

test('projects sparse integer and float histograms consistently', async () => {
  const common = {
    schema: -53, sum: 9, zeroThreshold: 0, negativeSpans: [],
    positiveSpans: [{ offset: 0, length: 1 }, { offset: 2, length: 2 }],
    customValues: [0.5, 1, 2, 4],
  };
  const labels = normalizeLabels([{ name: '__name__', value: 'latency' }]);
  const samples: Sample[] = [
    createNativeHistogramSample({
      labels, timestamp: 200, startTimestamp: 100,
      histogram: {
        ...common, representation: 'integer', count: 7n, zeroCount: 0n,
        negativeDeltas: [], positiveDeltas: [2n, 1n, -1n],
      },
    }),
    createNativeHistogramSample({
      labels, timestamp: 200,
      histogram: {
        ...common, representation: 'float', count: 7, zeroCount: 0,
        negativeCounts: [], positiveCounts: [2.5, 3, 1.5],
      },
    }),
    createNativeHistogramSample({
      labels, timestamp: 200, stale: true,
      histogram: {
        ...common, sum: Number.NaN,
        representation: 'integer', count: 0n, zeroCount: 0n,
        negativeDeltas: [], positiveDeltas: [0n, 0n, 0n],
      },
    }),
  ];
  for (const sample of samples) {
    for (const name of ['latency_bucket', 'latency_count', 'latency_sum']) {
      const selected = selector(name);
      expect(await collect(projectedSamplesCooperatively(sample, selected)))
        .toEqual(projectedSamples(sample, selected));
    }
    const filtered = selector('latency_bucket', [
      { name: 'le', operator: '=', value: '4' },
    ]);
    expect(await collect(projectedSamplesCooperatively(sample, filtered)))
      .toEqual(projectedSamples(sample, filtered));
  }
  const buckets = await collect(projectedSamplesCooperatively(
    samples[1]!, selector('latency_bucket'),
  ));
  expect(buckets.map(({ value }) => value)).toEqual([2.5, 2.5, 2.5, 5.5, 7]);
  const float = createSample({ labels, timestamp: 200, value: 1 });
  expect(await collect(projectedSamplesCooperatively(
    float, selector('latency_bucket'),
  ))).toEqual([]);
});

test('large bucket projections yield and observe cancellation', async () => {
  const sample = createNativeHistogramSample({
    labels: normalizeLabels([{ name: '__name__', value: 'latency' }]),
    timestamp: 200,
    histogram: {
      representation: 'integer', schema: -53, count: 0n, sum: 0,
      zeroCount: 0n, zeroThreshold: 0, negativeSpans: [], positiveSpans: [],
      negativeDeltas: [], positiveDeltas: [],
      customValues: Array.from({ length: 1_025 }, (_, index) => index),
    },
  });
  const controller = new AbortController();
  const cancelled = new Error('projection cancelled');
  scheduleImmediate(() => controller.abort(cancelled));
  const context = {
    checkTimeout: () => {if (controller.signal.aborted) {throw cancelled;}},
  };
  await expect(collect(projectedSamplesCooperatively(
    sample, selector('latency_bucket'), context,
  ))).rejects.toBe(cancelled);
});
