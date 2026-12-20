import { expect, test, vi } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { encodeV1 } from '../src/remote/write-encode-protobuf.js';
import {
  decodeRemoteWriteV1Request, decodeRemoteWriteV1RequestAsync,
  decompressSnappyBlock, decompressSnappyBlockAsync,
} from '../src/remote/write-v1.js';

test.each([
  [Buffer.from([1, 252]), 'Invalid Snappy literal length'],
  [Buffer.from([1, 0]), 'literal exceeds'],
  [Buffer.from([5, 1]), 'Truncated Snappy copy-1'],
  [Buffer.from([5, 2]), 'Truncated Snappy copy-2'],
  [Buffer.from([5, 3]), 'Truncated Snappy copy-4'],
  [Buffer.from([1, 5, 0, 0]), 'copy exceeds'],
  [Buffer.from([1]), 'output length does not match'],
])('rejects malformed Snappy blocks consistently', async (body, message) => {
  expect(() => decompressSnappyBlock(body)).toThrow(message);
  await expect(decompressSnappyBlockAsync(body)).rejects.toThrow(message);
});

test('yields while decompressing large literals and propagates cancellation',
  async () => {
    const input = Buffer.alloc(1_100_000, 42);
    const length: number[] = [];
    let remaining = input.length;
    while (remaining >= 128) {
      length.push((remaining & 127) | 128);
      remaining = Math.floor(remaining / 128);
    }
    length.push(remaining);
    const literal = Buffer.alloc(4);
    literal[0] = 62 << 2;
    literal.writeUIntLE(input.length - 1, 1, 3);
    const compressed = Buffer.concat([Buffer.from(length), literal, input]);
    const check = vi.fn();
    expect(await decompressSnappyBlockAsync(compressed, check)).toEqual(input);
    expect(check.mock.calls.length).toBeGreaterThan(2);
    const cancelled = new Error('cancelled');
    await expect(decompressSnappyBlockAsync(compressed, () => {
      throw cancelled;
    })).rejects.toBe(cancelled);
  });

test('decodes large sample and series batches cooperatively', async () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const samples = Array.from({ length: 4_100 }, (_, timestamp) =>
    createSample({ labels, timestamp, value: timestamp }));
  const manySeries = Array.from({ length: 520 }, (_, timestamp) =>
    createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'requests' },
        { name: 'instance', value: String(timestamp) },
      ]),
      timestamp, value: 1,
    }));
  const encoded = encodeV1({
    samples: [...samples, ...manySeries], exemplars: [], metadata: [],
  });
  const check = vi.fn();
  expect(await decodeRemoteWriteV1RequestAsync(encoded.body, check))
    .toEqual(decodeRemoteWriteV1Request(encoded.body));
  expect(check.mock.calls.length).toBeGreaterThan(520);
});

test('decodes large histogram and exemplar batches cooperatively', async () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'latency' }]);
  const histogram = createNativeHistogramSample({
    labels, timestamp: 1,
    histogram: {
      representation: 'integer', schema: 0, count: 1n, sum: 2,
      zeroCount: 0n, zeroThreshold: 0, negativeSpans: [], negativeDeltas: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveDeltas: [1n],
      customValues: [], counterResetHint: 'unknown',
    },
  });
  const exemplar = createExemplar({
    seriesLabels: labels, labels: [{ name: 'trace_id', value: 'example' }],
    timestamp: 1, value: 2,
  });
  const encoded = encodeV1({
    samples: Array(4_096).fill(histogram),
    exemplars: Array(4_096).fill(exemplar), metadata: [],
  });
  const check = vi.fn();
  const decoded = await decodeRemoteWriteV1RequestAsync(encoded.body, check);
  expect(decoded).toEqual(decodeRemoteWriteV1Request(encoded.body));
  expect(decoded.histograms).toHaveLength(4_096);
  expect(decoded.exemplars).toHaveLength(4_096);
  expect(check.mock.calls.length).toBeGreaterThan(4);
});
