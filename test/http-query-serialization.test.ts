import { expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample, CUSTOM_BUCKET_SCHEMA,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  histogramPairAsync, parseStep, serializeTimeSeriesAsync, serializeVectorAsync,
} from '../src/server/http-query-utils.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const sample = (timestamp: number) =>
  createSample({ labels, timestamp, value: timestamp });

test('serializes large vectors and matrices cooperatively', async () => {
  const checkTimeout = vi.fn();
  const context = { checkTimeout };
  const samples = Array.from({ length: 4_096 }, (_, i) => sample(i));
  const vector = await serializeVectorAsync({
    kind: 'vector', samples: samples.slice(0, 2_048),
  }, 1_000, context);
  expect(vector).toHaveLength(2_048);
  expect(vector[0]).toEqual({ metric: { __name__: 'requests' },
    value: [1, '0'] });
  expect(checkTimeout.mock.calls.length).toBeGreaterThanOrEqual(5);
  checkTimeout.mockClear();
  const matrix = await serializeTimeSeriesAsync([
    { labels, samples },
    ...Array.from({ length: 511 }, () => ({ labels, samples: [] })),
  ], context);
  expect(matrix).toHaveLength(512);
  expect(matrix[0]).toMatchObject({ values: expect.any(Array) });
  expect(checkTimeout.mock.calls.length).toBeGreaterThanOrEqual(4);
  const cancelled = new Error('cancelled');
  await expect(serializeVectorAsync({ kind: 'vector', samples }, 0, {
    checkTimeout: () => {throw cancelled;},
  })).rejects.toBe(cancelled);
});

test('serializes large custom histogram buckets cooperatively', async () => {
  const size = 4_096;
  const histogram = createNativeHistogramSample({
    labels, timestamp: 1_000, histogram: {
      representation: 'float', schema: CUSTOM_BUCKET_SCHEMA,
      count: size, sum: size, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: size }],
      positiveCounts: Array.from({ length: size }, () => 1),
      customValues: Array.from({ length: size }, (_, i) => i + 1),
    },
  });
  const checkTimeout = vi.fn();
  const [timestamp, value] = await histogramPairAsync(
    histogram, 1_000, checkTimeout,
  );
  expect(timestamp).toBe(1);
  expect(value).toMatchObject({ count: '4096', buckets: expect.any(Array) });
  expect(checkTimeout).toHaveBeenCalled();
});

test('parses positive query steps at millisecond precision', () => {
  expect(parseStep('10ms')).toBe(10);
  expect(parseStep('1.25')).toBe(1_250);
  for (const step of ['0s', '0', '-1', '0.0001', 'NaN', 'Infinity']) {
    expect(() => parseStep(step)).toThrow();
  }
});
