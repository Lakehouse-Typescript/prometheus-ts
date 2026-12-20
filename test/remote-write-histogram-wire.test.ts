import { expect, test, vi } from 'vitest';
import {
  encodeBytesField, encodeTag, encodeVarintField,
} from '../src/remote/read-wire.js';
import {
  readHistogram, readHistogramAsync,
} from '../src/remote/write-v2-histogram.js';
import { maxBucketsPerHistogramSide } from '../src/remote/write-v2-types.js';
import { RemoteWritePayloadTooLargeError } from
  '../src/remote/write-v1-snappy.js';

function double(field: number, value: number): Buffer {
  const data = Buffer.alloc(8);
  data.writeDoubleLE(value);
  return Buffer.concat([encodeTag(field, 1), data]);
}

function span(field: number): Buffer {
  return encodeBytesField(field, Buffer.concat([
    encodeVarintField(1, 0), encodeVarintField(2, 1),
  ]));
}

test('decodes integer and float histogram buckets in both wire forms',
  async () => {
    const integer = Buffer.concat([
      encodeVarintField(1, 2), double(3, 1), span(8),
      encodeVarintField(9, 2), span(11),
      encodeBytesField(12, Buffer.from([2])), encodeVarintField(15, 10),
    ]);
    const floating = Buffer.concat([
      double(2, 3), double(7, 1), span(8), double(10, 1),
      span(11), encodeBytesField(13, Buffer.from(double(13, 1).subarray(1))),
      encodeVarintField(15, 20),
    ]);
    for (const body of [integer, floating]) {
      expect(await readHistogramAsync(body)).toEqual(readHistogram(body));
    }
    expect(readHistogram(integer).input).toMatchObject({
      representation: 'integer', negativeDeltas: [1n], positiveDeltas: [1n],
    });
    expect(readHistogram(floating).input).toMatchObject({
      representation: 'float', negativeCounts: [1], positiveCounts: [1],
    });
  });

test('validates packed custom boundaries and checks cancellation', async () => {
  const boundaries = Buffer.alloc(4_096 * 8);
  for (let index = 0; index < 4_096; index += 1) {
    boundaries.writeDoubleLE(index + 1, index * 8);
  }
  const body = Buffer.concat([double(16, 0), encodeBytesField(16, boundaries)]);
  const check = vi.fn();
  expect(await readHistogramAsync(body, check)).toEqual(readHistogram(body));
  expect(check).toHaveBeenCalled();
  const cancelled = new Error('cancelled');
  await expect(readHistogramAsync(body, () => {throw cancelled;}))
    .rejects.toBe(cancelled);
  const malformed = encodeBytesField(16, Buffer.alloc(7));
  expect(() => readHistogram(malformed)).toThrow();
  await expect(readHistogramAsync(malformed)).rejects.toThrow();
  const oversized = encodeBytesField(
    16, Buffer.alloc((maxBucketsPerHistogramSide + 1) * 8),
  );
  expect(() => readHistogram(oversized))
    .toThrow(RemoteWritePayloadTooLargeError);
  await expect(readHistogramAsync(oversized))
    .rejects.toThrow(RemoteWritePayloadTooLargeError);
});
