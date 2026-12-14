import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import {
  canAppendNativeHistogramChunk,
  countPrometheusChunks,
  estimateNativeHistogramChunkLayoutBytes,
  estimateNativeHistogramSampleBytes,
  prometheusChunkEnd,
  prometheusSampleChunks,
  sameNativeHistogramLayout,
} from '../src/tsdb/prometheus-block/xor-encoding.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'xor_chunk_coverage' },
]);

function integerHistogram(
  timestamp: number,
  options: Readonly<{
    schema?: number;
    zeroThreshold?: number;
    resetHint?: 'unknown' | 'reset' | 'no-reset' | 'gauge';
    startTimestamp?: number;
    stale?: boolean;
    bucketCount?: number;
    customValues?: readonly number[];
    negativeSpans?: readonly Readonly<{ offset: number; length: number }>[];
  }> = {},
) {
  const bucketCount = options.bucketCount ?? 0;
  const negativeBucketCount = (options.negativeSpans ?? []).reduce(
    (total, span) => total + span.length,
    0,
  );
  const bucketPopulation =
    (bucketCount * (bucketCount + 1) +
      negativeBucketCount * (negativeBucketCount + 1)) /
    2;
  return createNativeHistogramSample({
    labels,
    timestamp,
    ...(options.startTimestamp === undefined
      ? {}
      : { startTimestamp: options.startTimestamp }),
    ...(options.stale ? { stale: true as const } : {}),
    histogram: {
      representation: 'integer',
      schema: options.schema ?? 0,
      count: BigInt(bucketPopulation),
      sum: options.stale ? Number.NaN : 0,
      zeroCount: 0n,
      zeroThreshold: options.zeroThreshold ?? 0,
      negativeSpans: options.negativeSpans ?? [],
      positiveSpans:
        bucketCount === 0 ? [] : [{ offset: 0, length: bucketCount }],
      negativeDeltas: (options.negativeSpans ?? []).flatMap(({ length }) =>
        Array.from({ length }, () => 1n),
      ),
      positiveDeltas: Array.from({ length: bucketCount }, () => 1n),
      customValues: options.customValues ?? [],
      counterResetHint: options.resetHint ?? 'gauge',
    },
  });
}

function floatHistogram(timestamp: number) {
  return createNativeHistogramSample({
    labels,
    timestamp,
    histogram: {
      representation: 'float',
      schema: 0,
      count: 0,
      sum: 0,
      zeroCount: 0,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [],
      negativeCounts: [],
      positiveCounts: [],
      customValues: [],
      counterResetHint: 'gauge',
    },
  });
}

function floatSample(timestamp: number): Sample {
  return createSample({ labels, timestamp, value: timestamp });
}

test('compares histogram layouts and evaluates append compatibility', () => {
  const first = integerHistogram(1);
  expect(
    sameNativeHistogramLayout(first.histogram, integerHistogram(2).histogram),
  ).toBe(true);
  expect(
    sameNativeHistogramLayout(first.histogram, floatHistogram(2).histogram),
  ).toBe(false);
  expect(
    sameNativeHistogramLayout(
      first.histogram,
      integerHistogram(2, { schema: 1 }).histogram,
    ),
  ).toBe(false);
  expect(
    sameNativeHistogramLayout(
      first.histogram,
      integerHistogram(2, { zeroThreshold: 1 }).histogram,
    ),
  ).toBe(false);
  expect(
    sameNativeHistogramLayout(
      first.histogram,
      integerHistogram(2, { negativeSpans: [{ offset: 0, length: 1 }] })
        .histogram,
    ),
  ).toBe(false);
  expect(sameNativeHistogramLayout(
    integerHistogram(1, { bucketCount: 2 }).histogram,
    integerHistogram(2, { bucketCount: 3 }).histogram,
  )).toBe(false);
  expect(sameNativeHistogramLayout(
    integerHistogram(1, { schema: -53, customValues: [1] }).histogram,
    integerHistogram(2, { schema: -53, customValues: [2] }).histogram,
  )).toBe(false);

  expect(canAppendNativeHistogramChunk(first, first, floatHistogram(2))).toBe(
    false,
  );
  expect(
    canAppendNativeHistogramChunk(
      first,
      first,
      integerHistogram(2, { resetHint: 'unknown' }),
    ),
  ).toBe(false);
  expect(
    canAppendNativeHistogramChunk(
      first,
      first,
      integerHistogram(2, { startTimestamp: 1 }),
    ),
  ).toBe(false);
  expect(
    canAppendNativeHistogramChunk(
      first,
      integerHistogram(2, { stale: true }),
      integerHistogram(3),
    ),
  ).toBe(false);
  expect(
    canAppendNativeHistogramChunk(
      first,
      first,
      integerHistogram(2, { stale: true }),
    ),
  ).toBe(true);
  expect(
    canAppendNativeHistogramChunk(
      integerHistogram(1, { stale: true }),
      first,
      integerHistogram(2),
    ),
  ).toBe(false);
});

test('estimates histogram layout and sample sizes across stale and bucket forms', () => {
  const empty = integerHistogram(1);
  const started = integerHistogram(2, {
    startTimestamp: 1,
    bucketCount: 2,
    negativeSpans: [{ offset: 0, length: 1 }],
  });
  const custom = integerHistogram(4, {
    schema: -53,
    bucketCount: 2,
    customValues: [0.5],
  });
  const stale = integerHistogram(3, { stale: true, startTimestamp: 1 });
  const floating = floatHistogram(4);
  expect(estimateNativeHistogramChunkLayoutBytes(empty)).toBe(32);
  expect(estimateNativeHistogramChunkLayoutBytes(started)).toBe(68);
  expect(estimateNativeHistogramChunkLayoutBytes(custom)).toBe(60);
  expect(estimateNativeHistogramChunkLayoutBytes(stale)).toBe(32);
  expect(estimateNativeHistogramSampleBytes(empty)).toBe(64);
  expect(estimateNativeHistogramSampleBytes(started)).toBe(64 + 10 + 3 * 9);
  expect(estimateNativeHistogramSampleBytes(floating)).toBe(64);
  expect(estimateNativeHistogramSampleBytes(stale)).toBe(74);
});

test('splits histogram and float chunks at incompatibility, holes, byte limits, and sample limits', () => {
  const first = integerHistogram(1);
  expect(prometheusChunkEnd([first, floatSample(2)], 0)).toBe(1);
  expect(
    prometheusChunkEnd([first, integerHistogram(2, { schema: 1 })], 0),
  ).toBe(1);
  expect(
    prometheusChunkEnd(
      [first, integerHistogram(2, { stale: true }), integerHistogram(3)],
      0,
    ),
  ).toBe(2);
  expect(prometheusChunkEnd(new Array<Sample>(2), 0)).toBe(1);

  const sparse = [first] as Sample[];
  sparse.length = 2;
  expect(prometheusChunkEnd(sparse, 0)).toBe(1);
  expect([...prometheusSampleChunks(sparse)]).toEqual([[first], [undefined]]);
  expect(countPrometheusChunks([{ labels, samples: sparse }])).toBe(1);

  const largeFirst = integerHistogram(1, { bucketCount: 60_000 });
  const largeNext = integerHistogram(2, { bucketCount: 60_000 });
  expect(prometheusChunkEnd([largeFirst, largeNext], 0)).toBe(1);

  const floats = Array.from({ length: 121 }, (_, index) => floatSample(index));
  expect(prometheusChunkEnd(floats, 0)).toBe(120);
  expect([...prometheusSampleChunks(floats)]).toHaveLength(2);
  const histograms = Array.from({ length: 121 }, (_, index) =>
    integerHistogram(index),
  );
  expect(prometheusChunkEnd(histograms, 0)).toBe(120);
  expect(countPrometheusChunks([
    { labels, samples: [] },
    { labels, samples: [floatSample(1), integerHistogram(2), floatSample(3)] },
  ])).toBe(3);
});
