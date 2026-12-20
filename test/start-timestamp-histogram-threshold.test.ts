import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import {
  synthesizeStartTimestamp,
} from '../src/scrape/start-timestamp-synthesis.js';

const labels = normalizeLabels([{ name: '__name__', value: 'latency' }]);
const metadata = [createMetricMetadata({
  metricFamilyName: 'latency', type: 'histogram', help: '', unit: '',
})];

test('resets when a histogram delta would contain more buckets than samples',
  () => {
    for (const representation of ['integer', 'float'] as const) {
      const make = (timestamp: number, population: number) => {
        const common = {
          schema: 0, sum: NaN, zeroThreshold: 0,
          negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }],
          customValues: [],
        };
        return createNativeHistogramSample({
          labels, timestamp,
          histogram: representation === 'integer'
            ? { ...common, representation, count: 5n, zeroCount: 0n,
              negativeDeltas: [], positiveDeltas: [BigInt(population)] }
            : { ...common, representation, count: 5, zeroCount: 0,
              negativeCounts: [], positiveCounts: [population] },
        });
      };
      const first = synthesizeStartTimestamp(
        make(1_000, 3), metadata, undefined,
      );
      const next = synthesizeStartTimestamp(
        make(2_000, 5), metadata, first.state,
      );
      expect(next.sample).toMatchObject({
        startTimestamp: 1_999, histogram: { counterResetHint: 'reset' },
      });
    }
  });

test('treats signed zero custom boundaries as the same bucket', () => {
  const histogram = (timestamp: number, boundary: number, count: number) =>
    createNativeHistogramSample({
      labels, timestamp,
      histogram: {
        representation: 'float', schema: -53, count, sum: count,
        zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [count],
        customValues: [boundary],
      },
    });
  const first = synthesizeStartTimestamp(histogram(1_000, 0, 2), metadata,
    undefined);
  const next = synthesizeStartTimestamp(histogram(2_000, -0, 5), metadata,
    first.state);
  expect(next.sample).toMatchObject({
    startTimestamp: 1_000, histogram: { count: 3, positiveCounts: [3] },
  });
});

test('aligns integer histograms when the zero threshold grows', () => {
  const first = createNativeHistogramSample({
    labels, timestamp: 1_000,
    histogram: {
      representation: 'integer', schema: 0, count: 5n, sum: 5,
      zeroCount: 0n, zeroThreshold: 0.25,
      negativeSpans: [{ offset: 0, length: 1 }], negativeDeltas: [1n],
      positiveSpans: [{ offset: 0, length: 2 }], positiveDeltas: [2n, 0n],
      customValues: [],
    },
  });
  const next = createNativeHistogramSample({
    labels, timestamp: 2_000,
    histogram: {
      representation: 'integer', schema: 0, count: 8n, sum: 8,
      zeroCount: 3n, zeroThreshold: 1,
      negativeSpans: [], negativeDeltas: [],
      positiveSpans: [{ offset: 1, length: 1 }], positiveDeltas: [5n],
      customValues: [],
    },
  });
  const state = synthesizeStartTimestamp(first, metadata, undefined).state;
  expect(synthesizeStartTimestamp(next, metadata, state).sample).toMatchObject({
    startTimestamp: 1_000,
    histogram: {
      count: 3n, zeroCount: 0n, zeroThreshold: 1,
      positiveSpans: [{ offset: 1, length: 1 }], positiveDeltas: [3n],
    },
  });
});

test('aligns float histograms and resets when a populated bucket is split', () => {
  const histogram = (timestamp: number, threshold: number, zero: number,
    counts: readonly number[]) => createNativeHistogramSample({
    labels, timestamp,
    histogram: {
      representation: 'float', schema: 0,
      count: zero + counts.reduce((sum, count) => sum + count, 0), sum: 4,
      zeroCount: zero, zeroThreshold: threshold,
      negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: counts.length }],
      positiveCounts: counts, customValues: [],
    },
  });
  const first = histogram(1_000, 0.25, 0, [2, 1]);
  const state = synthesizeStartTimestamp(first, metadata, undefined).state;
  const split = histogram(2_000, 0.75, 0, [2, 2]);
  expect(synthesizeStartTimestamp(split, metadata, state).sample)
    .toMatchObject({ startTimestamp: 1_999, histogram: { count: 4 } });
  const widened = createNativeHistogramSample({
    labels, timestamp: 3_000,
    histogram: {
      representation: 'float', schema: 0, count: 6, sum: 6,
      zeroCount: 2, zeroThreshold: 1,
      negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 1, length: 1 }], positiveCounts: [4],
      customValues: [],
    },
  });
  expect(synthesizeStartTimestamp(widened, metadata, state).sample)
    .toMatchObject({
      startTimestamp: 1_000,
      histogram: { count: 3, zeroCount: 0, positiveCounts: [3] },
    });
});

test('aligns a threshold that splits empty buckets on both sides', () => {
  const histogram = (timestamp: number, widened: boolean) =>
    createNativeHistogramSample({
      labels, timestamp,
      histogram: {
        representation: 'integer', schema: 0,
        count: widened ? 8n : 5n, sum: widened ? 8 : 5,
        zeroCount: 0n, zeroThreshold: widened ? 0.75 : 0.25,
        negativeSpans: [{ offset: widened ? 1 : 0, length: widened ? 1 : 2 }],
        negativeDeltas: widened ? [3n] : [0n, 2n],
        positiveSpans: [{ offset: widened ? 1 : 0, length: widened ? 1 : 2 }],
        positiveDeltas: widened ? [5n] : [0n, 3n], customValues: [],
      },
    });
  const first = synthesizeStartTimestamp(histogram(1_000, false), metadata,
    undefined);
  const next = synthesizeStartTimestamp(histogram(2_000, true), metadata,
    first.state);
  expect(next.sample).toMatchObject({
    startTimestamp: 1_000,
    histogram: { count: 3n, zeroThreshold: 0.75,
      negativeDeltas: [1n], positiveDeltas: [2n] },
  });
});

test('aligns several positive and negative floating point buckets', () => {
  const histogram = (
    timestamp: number, zeroThreshold: number, counts: readonly number[],
  ) => createNativeHistogramSample({
    labels, timestamp,
    histogram: {
      representation: 'float', schema: 0,
      count: counts.reduce((sum, count) => sum + count * 2, 0), sum: 0,
      zeroCount: 0, zeroThreshold,
      negativeSpans: [{ offset: 1, length: counts.length }],
      negativeCounts: counts,
      positiveSpans: [{ offset: 1, length: counts.length }],
      positiveCounts: counts, customValues: [],
    },
  });
  const first = synthesizeStartTimestamp(
    histogram(1_000, 0.25, [1, 2, 3]), metadata, undefined,
  );
  const next = synthesizeStartTimestamp(
    histogram(2_000, 0.75, [2, 3, 4]), metadata, first.state,
  );
  expect(next.sample).toMatchObject({
    startTimestamp: 1_000,
    histogram: { count: 6, zeroThreshold: 0.75,
      negativeCounts: [1, 1, 1], positiveCounts: [1, 1, 1] },
  });
});

test('resets when widening would overflow an integer bucket delta', () => {
  const maximumDelta = (1n << 63n) - 1n;
  const first = createNativeHistogramSample({
    labels, timestamp: 1_000,
    histogram: {
      representation: 'integer', schema: 0, count: (1n << 64n) - 1n,
      sum: 1, zeroCount: 0n, zeroThreshold: 0.25,
      negativeSpans: [], negativeDeltas: [],
      positiveSpans: [{ offset: 0, length: 2 }],
      positiveDeltas: [maximumDelta, 1n], customValues: [],
    },
  });
  const next = createNativeHistogramSample({
    labels, timestamp: 2_000,
    histogram: {
      representation: 'integer', schema: 0, count: (1n << 64n) - 1n,
      sum: 1, zeroCount: maximumDelta, zeroThreshold: 1,
      negativeSpans: [], negativeDeltas: [],
      positiveSpans: [{ offset: 1, length: 1 }],
      positiveDeltas: [maximumDelta], customValues: [],
      counterResetHint: 'no-reset',
    },
  });
  const state = synthesizeStartTimestamp(first, metadata, undefined).state;
  expect(synthesizeStartTimestamp(next, metadata, state).sample)
    .toMatchObject({
      startTimestamp: 1_999,
      histogram: { counterResetHint: 'reset', count: (1n << 64n) - 1n },
    });
});

test('resets when a no-reset hint accompanies a shrinking zero threshold', () => {
  const histogram = (timestamp: number, threshold: number, count: number) =>
    createNativeHistogramSample({
      labels, timestamp,
      histogram: {
        representation: 'float', schema: 0, count, sum: count,
        zeroCount: count, zeroThreshold: threshold,
        negativeSpans: [], negativeCounts: [], positiveSpans: [],
        positiveCounts: [], customValues: [], counterResetHint: 'no-reset',
      },
    });
  const first = synthesizeStartTimestamp(histogram(1_000, 1, 3), metadata,
    undefined);
  const next = synthesizeStartTimestamp(histogram(2_000, 0.5, 4), metadata,
    first.state);
  expect(next.sample).toMatchObject({ startTimestamp: 1_999,
    histogram: { count: 4, counterResetHint: 'reset' } });
});

test('resets when a no-reset hint accompanies a finer schema', () => {
  const histogram = (timestamp: number, schema: number, count: number) =>
    createNativeHistogramSample({
      labels, timestamp,
      histogram: {
        representation: 'float', schema, count, sum: count,
        zeroCount: count, zeroThreshold: 1,
        negativeSpans: [], negativeCounts: [], positiveSpans: [],
        positiveCounts: [], customValues: [], counterResetHint: 'no-reset',
      },
    });
  const first = synthesizeStartTimestamp(histogram(1_000, 0, 3), metadata,
    undefined);
  const next = synthesizeStartTimestamp(histogram(2_000, 1, 4), metadata,
    first.state);
  expect(next.sample).toMatchObject({ startTimestamp: 1_999,
    histogram: { count: 4, schema: 1, counterResetHint: 'reset' } });
});

test('starts a new series when a no-reset hint contradicts its counts', () => {
  const histogram = (timestamp: number, count: bigint) =>
    createNativeHistogramSample({
      labels, timestamp,
      histogram: {
        representation: 'integer', schema: 0, count, sum: Number(count),
        zeroCount: count, zeroThreshold: 0.5,
        negativeSpans: [], negativeDeltas: [],
        positiveSpans: [], positiveDeltas: [], customValues: [],
        counterResetHint: 'no-reset',
      },
    });
  const first = synthesizeStartTimestamp(
    histogram(1_000, 5n), metadata, undefined,
  );
  const next = synthesizeStartTimestamp(
    histogram(2_000, 3n), metadata, first.state,
  );
  expect(next.sample).toMatchObject({
    startTimestamp: 1_999,
    histogram: { count: 3n, zeroCount: 3n, counterResetHint: 'reset' },
  });
  expect(next.state)
    .toMatchObject({ startTimestamp: 1_999, baselineHistogram: undefined });
  const anotherReset = synthesizeStartTimestamp(
    histogram(3_000, 1n), metadata, next.state,
  );
  expect(anotherReset.sample).toMatchObject({
    startTimestamp: 2_999,
    histogram: { count: 1n, counterResetHint: 'reset' },
  });
});

test('recovers when a no-reset hint contradicts a float bucket', () => {
  const histogram = (timestamp: number, counts: readonly number[]) =>
    createNativeHistogramSample({
      labels, timestamp,
      histogram: {
        representation: 'float', schema: 0,
        count: counts.reduce((sum, count) => sum + count, 0), sum: 1,
        zeroCount: 0, zeroThreshold: 0,
        negativeSpans: [], negativeCounts: [],
        positiveSpans: [{ offset: 0, length: counts.length }],
        positiveCounts: counts, customValues: [], counterResetHint: 'no-reset',
      },
    });
  const first = synthesizeStartTimestamp(
    histogram(1_000, [3, 1]), metadata, undefined,
  );
  const next = synthesizeStartTimestamp(
    histogram(2_000, [2, 4]), metadata, first.state,
  );
  expect(next.sample).toMatchObject({
    startTimestamp: 1_999,
    histogram: { count: 6, positiveCounts: [2, 4], counterResetHint: 'reset' },
  });
});

test('starts a new sequence when integer bucket deltas overflow', () => {
  const maximum = (1n << 63n) - 1n;
  const histogram = (timestamp: number, count: bigint, deltas: bigint[]) =>
    createNativeHistogramSample({
      labels, timestamp,
      histogram: {
        representation: 'integer', schema: 0, count, sum: 1,
        zeroCount: 0n, zeroThreshold: 0,
        negativeSpans: [], negativeDeltas: [], customValues: [],
        positiveSpans: [{ offset: 0, length: 2 }], positiveDeltas: deltas,
      },
    });
  const first = synthesizeStartTimestamp(
    histogram(1_000, maximum, [maximum, -maximum]), metadata, undefined,
  );
  const count = 2n * maximum + 1n;
  const next = synthesizeStartTimestamp(
    histogram(2_000, count, [maximum, 1n]), metadata, first.state,
  );
  expect(next.sample).toMatchObject({
    startTimestamp: 1_999,
    histogram: {
      count, positiveDeltas: [maximum, 1n], counterResetHint: 'reset',
    },
  });
  const following = synthesizeStartTimestamp(
    histogram(3_000, count, [maximum, 1n]), metadata, next.state,
  );
  expect(following.sample).toMatchObject({ startTimestamp: 1_999 });
});

test('classifies only the summary count as a cumulative float', () => {
  const summary = [createMetricMetadata({
    metricFamilyName: 'latency', type: 'summary', help: '', unit: '',
  })];
  const sample = (name: string, timestamp: number, value: number) =>
    createSample({
      labels: normalizeLabels([{ name: '__name__', value: name }]),
      timestamp, value,
    });
  const first = synthesizeStartTimestamp(
    sample('latency_count', 1_000, 3), summary, undefined,
  );
  const next = synthesizeStartTimestamp(
    sample('latency_count', 2_000, 5), summary, first.state,
  );
  expect(next.sample).toMatchObject({ startTimestamp: 1_000, value: 2 });
  const sum = sample('latency_sum', 2_000, 5);
  expect(synthesizeStartTimestamp(sum, summary, undefined))
    .toMatchObject({ sample: sum, state: undefined });
  const native = createNativeHistogramSample({
    labels, timestamp: 2_000,
    histogram: {
      representation: 'integer', schema: 0, count: 1n, sum: 1,
      zeroCount: 1n, zeroThreshold: 0.5, negativeSpans: [], negativeDeltas: [],
      positiveSpans: [], positiveDeltas: [], customValues: [],
    },
  });
  expect(synthesizeStartTimestamp(native, summary, undefined))
    .toMatchObject({ sample: native, state: undefined });
});
