import { expect, test } from 'vitest';
import {
  createPromQLNativeHistogram, createNativeHistogramSample,
} from '../src/model/histogram.js';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import {
  reconcileNativeHistograms,
} from '../src/promql/engine/engine-histogram-operations.js';
import {
  reconcileNativeHistogramsCooperatively,
} from '../src/promql/engine/engine-histogram-cooperative.js';
import {
  nativeHistogramCounterIncrease,
  nativeHistogramCounterIncreaseCooperatively,
} from '../src/promql/engine/engine-histogram-counter.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = normalizeLabels([{ name: '__name__', value: 'latency' }]);

function histogram(bounds: readonly number[], counts: readonly number[]) {
  const count = counts.reduce((sum, value) => sum + value, 0);
  return createPromQLNativeHistogram({
    representation: 'float', schema: -53, count, sum: count,
    zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
    positiveSpans: [{ offset: 0, length: counts.length }],
    positiveCounts: counts, customValues: bounds, counterResetHint: 'gauge',
  });
}

const first = histogram([1, 2, 5], [1, 2, 3, 4]);
const second = histogram([1, 3, 5, 8], [2, 3, 4, 5, 6]);

test('reconciles custom buckets to their shared boundaries', async () => {
  const expected = [
    { customValues: [1, 5], positiveCounts: [1, 5, 4] },
    { customValues: [1, 5], positiveCounts: [2, 7, 11] },
  ];
  expect(reconcileNativeHistograms([first, second])).toMatchObject(expected);
  const context = { checkTimeout: () => undefined } as never;
  expect(await reconcileNativeHistogramsCooperatively([first, second], context))
    .toMatchObject(expected);
  expect(first.customValues).toEqual([1, 2, 5]);
  expect(second.customValues).toEqual([1, 3, 5, 8]);
});

test('folds all buckets when there are no shared boundaries', async () => {
  const other = histogram([3, 4], [5, 6, 7]);
  const expected = [
    { customValues: [], positiveCounts: [10] },
    { customValues: [], positiveCounts: [18] },
  ];
  expect(reconcileNativeHistograms([first, other])).toMatchObject(expected);
  expect(await reconcileNativeHistogramsCooperatively(
    [first, other], { checkTimeout: () => undefined } as never,
  )).toMatchObject(expected);
});

test('keeps the new layout after a reset in the first interval', async () => {
  const samples = [
    histogram([1, 2], [3, 3, 4]),
    histogram([1, 3], [0, 1, 0]),
    histogram([1, 3], [0, 2, 0]),
  ].map((value, index) => createNativeHistogramSample({
    labels, timestamp: 1_000 + index * 1_000, histogram: value,
  }));
  const expected = { count: 2, customValues: [1, 3] };
  expect(nativeHistogramCounterIncrease(samples, false))
    .toMatchObject(expected);
  expect(await nativeHistogramCounterIncreaseCooperatively(
    samples, false, undefined, { checkTimeout: () => undefined } as never,
  )).toMatchObject(expected);
});

test('reports reconciliation when subtracting custom histograms', async () => {
  const samples = [first, second].map((value, index) =>
    createNativeHistogramSample({ labels, timestamp: 1_000 + index * 1_000,
      histogram: value }));
  const storage: Queryable = {
    selectInstant: () => [], selectRange: () => [{ labels, samples }],
    selectSeries: () => [], labelNames: () => [], labelValues: () => [],
  };
  const engine = new PromQLQueryEngine(storage);
  const messages: string[] = [];
  const options = { onAnnotation: ({ message }: { message: string }) =>
    messages.push(message) };
  const result = engine.evaluate('idelta(latency[3s])', 2_000, options);
  expect(result).toMatchObject({
    kind: 'vector', samples: [{ kind: 'histogram', histogram: {
      count: 10, customValues: [1, 5], positiveCounts: [1, 2, 7],
    } }],
  });
  const info = 'PromQL info: mismatched custom buckets were reconciled '
    + 'during subtraction (1:8)';
  expect(messages).toEqual([info]);
  messages.length = 0;
  expect(await engine.evaluateAsync('idelta(latency[3s])', 2_000, options))
    .toEqual(result);
  expect(messages).toEqual([info]);
});

test('reports binary histogram reconciliation and reset collisions', async () => {
  const samples = [
    createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'a' }]),
      timestamp: 1_000, histogram: { ...first, counterResetHint: 'no-reset' },
    }),
    createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'b' }]),
      timestamp: 1_000, histogram: { ...second, counterResetHint: 'reset' },
    }),
  ];
  const storage: Queryable = {
    selectInstant: (matchers) => samples.filter((sample) =>
      matchesLabels(sample.labels, matchers)),
    selectRange: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  };
  const engine = new PromQLQueryEngine(storage);
  for (const [query, operation, position] of [
    ['a + b', 'addition', '1:1'],
    ['histogram_count(\n  a - b\n)', 'subtraction', '2:3'],
  ]) {
    const messages: string[] = [];
    const options = { onAnnotation: ({ message }: { message: string }) =>
      messages.push(message) };
    const expected = [
      'PromQL warning: conflicting counter resets during histogram ' +
        `${operation} (${position})`,
      'PromQL info: mismatched custom buckets were reconciled during ' +
        `${operation} (${position})`,
    ];
    const result = engine.evaluate(query!, 1_000, options);
    expect(messages).toEqual(expected);
    messages.length = 0;
    expect(await engine.evaluateAsync(query!, 1_000, options)).toEqual(result);
    expect(messages).toEqual(expected);
  }
});
