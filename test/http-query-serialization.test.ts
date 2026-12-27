import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample, CUSTOM_BUCKET_SCHEMA,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  histogramPairAsync, parseStep, serializeInstant, streamTimeSeries,
} from '../src/server/http-query-utils.js';

import { sendJsonAsync } from '../src/server/http-response.js';
import { requestQueryContext } from '../src/server/http-query-context.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const sample = (timestamp: number) =>
  createSample({ labels, timestamp, value: timestamp });

async function render(value: unknown, signal = new AbortController().signal) {
  const chunks: Buffer[] = [];
  const output = {
    writeHead() {},
    write(chunk: Buffer) {chunks.push(chunk); return true;},
    end() {},
  };
  await sendJsonAsync(output as unknown as ServerResponse, 200, value, signal);
  return { data: JSON.parse(Buffer.concat(chunks).toString()), chunks };
}

test('streams large vectors and matrices cooperatively', async () => {
  const controller = new AbortController();
  const context = requestQueryContext(controller.signal);
  const samples = Array.from({ length: 16_384 }, (_, i) => sample(i));
  const vector = serializeInstant({
    kind: 'vector', samples,
  }, 1_000, 0, context);
  const result = await render(vector.data);
  expect(result.chunks.length).toBeGreaterThan(1);
  expect(result.data.result).toHaveLength(samples.length);
  expect(result.data.result[0]).toEqual({
    metric: { __name__: 'requests' }, value: [1, '0'],
  });
  const matrix = await render(streamTimeSeries([
    { labels, samples },
    ...Array.from({ length: 511 }, () => ({ labels, samples: [] })),
  ], context));
  expect(matrix.chunks.length).toBeGreaterThan(1);
  expect(matrix.data).toHaveLength(512);
  expect(matrix.data[0].values).toEqual(
    samples.map(({ timestamp, value }) => [timestamp / 1_000, String(value)]),
  );
  expect(matrix.data[511]).toEqual({ metric: { __name__: 'requests' } });
  const cancelled = new Error('cancelled');
  const pending = render(serializeInstant({
    kind: 'vector', samples,
  }, 0, 0, context).data, controller.signal);
  setImmediate(() => controller.abort(cancelled));
  await expect(pending).rejects.toBe(cancelled);
});

test('stops converting a long series when a blocked client disconnects',
  async () => {
    const controller = new AbortController();
    let reads = 0;
    const value = { labels, timestamp: 1_000, get value() {
      reads += 1;
      return 2;
    } };
    const samples = Array(100_000).fill(value);
    const body = streamTimeSeries([{ labels, samples }],
      requestQueryContext(controller.signal));
    const sink = Object.assign(new EventEmitter(), {
      writeHead() {},
      write: vi.fn(() => {
        setImmediate(() => controller.abort());
        return false;
      }),
      end: vi.fn(),
    });
    expect(reads).toBe(0);
    await sendJsonAsync(
      sink as unknown as ServerResponse, 200, body, controller.signal,
    );
    expect(sink.write).toHaveBeenCalledTimes(1);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThan(samples.length / 2);
    expect(sink.end).not.toHaveBeenCalled();
    expect(sink.listenerCount('drain')).toBe(0);
  });

test('preserves mixed samples, unicode, special floats and escaped labels',
  async () => {
    const context = requestQueryContext(new AbortController().signal);
    const text = 'a'.repeat(32_743) + '🌡️'.repeat(80_000) + '\n"\\';
    const metric = normalizeLabels([{ name: '__proto__', value: text }]);
    const histogram = createNativeHistogramSample({
      labels: metric, timestamp: 1_000,
      histogram: {
        representation: 'integer', schema: 0, count: 1n, sum: -0,
        zeroCount: 1n, zeroThreshold: 1, negativeSpans: [], negativeDeltas: [],
        positiveSpans: [], positiveDeltas: [], customValues: [],
      },
    });
    const floats = [-0, NaN, Infinity, -Infinity, 1e-8].map((value, index) =>
      createSample({ labels: metric, timestamp: 1_001 + index, value }));
    const samples = [histogram, ...floats, { ...histogram, timestamp: 2_000 }];
    const { data, chunks } = await render(serializeInstant({
      kind: 'matrix', series: [{ labels: metric, samples }],
    }, 3_000, 0, context).data);
    expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThan(
      262_144,
    );
    expect(data.result[0].metric.__proto__).toBe(text);
    expect(data.result[0].values).toEqual([
      [1.001, '-0'], [1.002, 'NaN'], [1.003, '+Inf'], [1.004, '-Inf'],
      [1.005, '1e-8'],
    ]);
    const expected = { count: '1', sum: '-0', buckets: [[3, '-1', '1', '1']] };
    expect(data.result[0].histograms).toEqual([[1, expected], [2, expected]]);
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
