import { expect, test, vi } from 'vitest';
import { RemoteWritePayloadTooLargeError } from
  '../src/remote/write-v1-snappy.js';
import {
  appendPackedRepeated, appendPackedRepeatedAsync, appendRepeatedDoubles,
  appendRepeatedDoublesAsync, decodeZigZag, readBucketSpan,
  readBucketSpanAsync, readDouble, readPackedDoubles, readPackedVarints,
  readPackedVarintsAsync,
} from '../src/remote/write-v2-wire-utils.js';
import { maxBucketsPerHistogramSide } from '../src/remote/write-v2-types.js';

function varint(value: number): Buffer {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function delimited(bytes: Buffer): Buffer {
  return Buffer.concat([varint(bytes.length), bytes]);
}

const packed = { number: 1, wireType: 2 };
const singleVarint = { number: 1, wireType: 0 };
const singleDouble = { number: 1, wireType: 1 };

test('decodes packed and unpacked histogram counts in both modes', async () => {
  const encoded = Buffer.alloc(4_100, 1);
  const check = vi.fn();
  expect(readPackedVarints(encoded, 'counts', decodeZigZag))
    .toHaveLength(4_100);
  expect(await readPackedVarintsAsync(encoded, 'counts', decodeZigZag,
    5_000, check)).toEqual(Array(4_100).fill(-1n));
  expect(check).toHaveBeenCalledTimes(2);
  const bytes = delimited(encoded);
  const sync: bigint[] = [];
  const asyncValues: bigint[] = [];
  appendPackedRepeated(bytes, { offset: 0 }, packed, sync, 'counts',
    decodeZigZag);
  await appendPackedRepeatedAsync(bytes, { offset: 0 }, packed, asyncValues,
    'counts', decodeZigZag, check);
  appendPackedRepeated(Buffer.from([4]), { offset: 0 }, singleVarint, sync,
    'counts', decodeZigZag);
  await appendPackedRepeatedAsync(Buffer.from([4]), { offset: 0 }, singleVarint,
    asyncValues, 'counts', decodeZigZag);
  expect(asyncValues).toEqual(sync);
  expect(sync.at(-1)).toBe(2n);
  const failure = new Error('cancelled');
  await expect(readPackedVarintsAsync(encoded, 'counts', decodeZigZag,
    5_000, () => { throw failure; })).rejects.toBe(failure);
});

test('decodes packed and unpacked floating histogram buckets', async () => {
  const raw = Buffer.alloc(4_100 * 8);
  for (let index = 0; index < 4_100; index += 1) {
    raw.writeDoubleLE(index + 0.5, index * 8);
  }
  const bytes = delimited(raw);
  const sync: number[] = [];
  const asyncValues: number[] = [];
  const check = vi.fn();
  appendRepeatedDoubles(bytes, { offset: 0 }, packed, sync, 'buckets');
  await appendRepeatedDoublesAsync(bytes, { offset: 0 }, packed, asyncValues,
    'buckets', check);
  appendRepeatedDoubles(raw, { offset: 0 }, singleDouble, sync, 'buckets');
  await appendRepeatedDoublesAsync(raw, { offset: 0 }, singleDouble,
    asyncValues, 'buckets');
  expect(readPackedDoubles(raw, 'buckets')).toHaveLength(4_100);
  expect(asyncValues).toEqual(sync);
  expect(sync.at(-1)).toBe(0.5);
  expect(check).toHaveBeenCalledTimes(2);
  expect(() => readDouble(Buffer.alloc(7), { offset: 0 }, 'bucket'))
    .toThrow('Truncated bucket double');
});

test('rejects malformed and oversized repeated fields', async () => {
  const bad = delimited(Buffer.from([1, 2, 3]));
  expect(() => readPackedVarints(Buffer.from([1, 2]), 'counts',
    (value) => value, 1)).toThrow(RemoteWritePayloadTooLargeError);
  await expect(readPackedVarintsAsync(Buffer.from([1, 2]), 'counts',
    (value) => value, 1)).rejects.toThrow(RemoteWritePayloadTooLargeError);
  expect(() => appendRepeatedDoubles(bad, { offset: 0 }, packed, [], 'b'))
    .toThrow('multiple of eight');
  await expect(appendRepeatedDoublesAsync(bad, { offset: 0 }, packed, [], 'b'))
    .rejects.toThrow('multiple of eight');
  const counts = Array<bigint>(maxBucketsPerHistogramSide).fill(0n);
  expect(() => appendPackedRepeated(Buffer.from([1]), { offset: 0 },
    singleVarint, counts, 'counts', (value) => value))
    .toThrow(RemoteWritePayloadTooLargeError);
  await expect(appendPackedRepeatedAsync(delimited(Buffer.from([1])),
    { offset: 0 }, packed, counts, 'counts', (value) => value))
    .rejects.toThrow(RemoteWritePayloadTooLargeError);
  const doubles = Array<number>(maxBucketsPerHistogramSide).fill(0);
  await expect(appendRepeatedDoublesAsync(Buffer.alloc(8), { offset: 0 },
    singleDouble, doubles, 'buckets'))
    .rejects.toThrow(RemoteWritePayloadTooLargeError);
});

test('reads spans, skips unknown fields, and validates uint32 limits', async () => {
  const fields = Buffer.from([8, 3, 16, 4, 24, 1]);
  expect(readBucketSpan(fields)).toEqual({ offset: -2, length: 4 });
  expect(await readBucketSpanAsync(fields)).toEqual(readBucketSpan(fields));
  const many = Buffer.concat(Array<Buffer>(4_100).fill(Buffer.from([24, 0])));
  const check = vi.fn();
  expect(await readBucketSpanAsync(many, check))
    .toEqual({ offset: 0, length: 0 });
  expect(check).toHaveBeenCalledTimes(2);
  for (const tag of [8, 16]) {
    const overflow = Buffer.concat([Buffer.from([tag]), varint(2 ** 32)]);
    expect(() => readBucketSpan(overflow)).toThrow(RangeError);
    await expect(readBucketSpanAsync(overflow)).rejects.toThrow(RangeError);
  }
});
