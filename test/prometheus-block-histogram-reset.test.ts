import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  createNativeHistogramSample,
  type HistogramCounterResetHint,
  type NativeHistogramSample,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  encodeNativeHistogramSamplesChunk,
  decodeNativeHistogramChunk,
} from '../src/tsdb/histogram-chunk.js';
import {
  decodePrometheusChunk,
  readPrometheusBlock,
  readPrometheusBlockIndex,
  readPrometheusBlockRanges,
  writePrometheusBlock,
} from '../src/tsdb/prometheus-block.js';
import {
  canAppendNativeHistogramChunk,
  countPrometheusChunks,
} from '../src/tsdb/prometheus-block/xor-encoding.js';

const labels = normalizeLabels([{ name: '__name__', value: 'latency' }]);
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

function sample(
  timestamp: number,
  counts: readonly [number, number],
  hint: HistogramCounterResetHint,
  representation: 'integer' | 'float',
  started = false,
): NativeHistogramSample {
  const common = {
    schema: 0, sum: counts[0] + counts[1], zeroThreshold: 0,
    negativeSpans: [], positiveSpans: [{ offset: 0, length: 2 }],
    customValues: [], counterResetHint: hint,
  };
  return createNativeHistogramSample({
    labels, timestamp,
    ...(started ? { startTimestamp: 1 } : {}),
    histogram: representation === 'integer' ? {
      ...common, representation, count: BigInt(common.sum), zeroCount: 0n,
      negativeDeltas: [],
      positiveDeltas: [BigInt(counts[0]), BigInt(counts[1] - counts[0])],
    } : {
      ...common, representation, count: common.sum, zeroCount: 0,
      negativeCounts: [], positiveCounts: counts,
    },
  });
}

test('reads counter hints according to their position in the chunk', () => {
  for (const representation of ['integer', 'float'] as const) {
    for (const started of [false, true]) {
      for (const hint of ['unknown', 'reset', 'no-reset', 'gauge'] as const) {
        const samples = [
          sample(10, [2, 3], hint, representation, started),
          sample(20, [3, 4], hint, representation, started),
        ];
        const chunk = encodeNativeHistogramSamplesChunk(samples);
        const raw = decodeNativeHistogramChunk(
          chunk.encoding, chunk.data, labels,
        );
        expect(raw.map((item) => item.histogram.counterResetHint))
          .toEqual([hint, hint]);
        const decoded = decodePrometheusChunk(
          chunk.encoding, chunk.data, labels,
        );
        const hints = hint === 'gauge'
          ? ['gauge', 'gauge'] : ['unknown', 'no-reset'];
        expect(decoded).toMatchObject(samples.map((item, index) => ({
          ...item,
          histogram: {
            ...item.histogram,
            counterResetHint: hints[index],
          },
        })));
      }
    }
  }
});

test('starts a new counter chunk when any bucket decreases', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'histogram-reset-'));
  directories.push(directory);
  for (const representation of ['integer', 'float'] as const) {
    const samples = [
      sample(10, [4, 1], 'unknown', representation),
      sample(20, [5, 2], 'unknown', representation),
      sample(30, [3, 6], 'unknown', representation),
      sample(40, [4, 7], 'unknown', representation),
    ];
    expect(canAppendNativeHistogramChunk(samples[0]!, samples[1]!, samples[2]!))
      .toBe(false);
    const series = [{ labels, samples }];
    expect(countPrometheusChunks(series)).toBe(2);
    const block = await writePrometheusBlock(directory, series);
    const index = await readPrometheusBlockIndex(block.directory);
    const selected = await readPrometheusBlockRanges(block.directory, index, [
      { minTime: 0, maxTime: 50 },
    ]);
    expect(selected[0]?.samples.map((item) => item.kind === 'histogram'
      ? item.histogram.counterResetHint : undefined))
      .toEqual(['unknown', 'no-reset', 'unknown', 'no-reset']);
  }
});

test('allows decreasing gauges and splits explicit counter resets', () => {
  for (const representation of ['integer', 'float'] as const) {
    const gauge = sample(10, [4, 3], 'gauge', representation);
    const lower = sample(20, [1, 2], 'gauge', representation);
    expect(canAppendNativeHistogramChunk(gauge, gauge, lower)).toBe(true);
    const reset = sample(10, [1, 2], 'reset', representation);
    const nextReset = sample(20, [3, 4], 'reset', representation);
    expect(canAppendNativeHistogramChunk(reset, reset, nextReset)).toBe(false);
    const counter = sample(10, [4, 3], 'unknown', representation);
    const decreased = sample(20, [1, 2], 'unknown', representation);
    expect(canAppendNativeHistogramChunk(counter, counter, decreased))
      .toBe(false);
  }
});

test('reads block statistics for float and histogram chunk formats', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'histogram-formats-'));
  directories.push(directory);
  const floatLabels = normalizeLabels([
    { name: '__name__', value: 'requests_total' },
  ]);
  const floats = [
    createSample({ labels: floatLabels, timestamp: 10, value: 1 }),
    createSample({
      labels: floatLabels, timestamp: 20, value: 2, startTimestamp: 1,
    }),
  ];
  const histograms = [
    sample(10, [1, 2], 'unknown', 'integer'),
    sample(20, [2, 3], 'unknown', 'float'),
    sample(30, [3, 4], 'unknown', 'integer', true),
    sample(40, [4, 5], 'unknown', 'float', true),
  ];
  const block = await writePrometheusBlock(directory, [
    { labels: floatLabels, samples: floats },
    { labels, samples: histograms },
  ]);
  const recovered = await readPrometheusBlock(block.directory);
  expect(recovered.meta.stats).toMatchObject({
    numSamples: 6, numFloatSamples: 2, numHistogramSamples: 4,
  });
  expect(recovered.series.find((series) => series.labels[0]?.value
    === 'requests_total')?.samples).toEqual(floats);
  expect(recovered.series.find((series) => series.labels[0]?.value
    === 'latency')?.samples).toMatchObject(histograms);
});
