import { expect, test } from 'vitest';
import { compressSnappyBlock } from '../src/remote/snappy-compress.js';
import {
  assertRemoteWriteRequestSize, decompressSnappyBlock,
  decompressSnappyBlockAsync, MAX_REMOTE_WRITE_REQUEST_BYTES,
  RemoteWritePayloadTooLargeError, snappyBlockDecompressedLength,
} from '../src/remote/write-v1-snappy.js';
import { readExemplar } from '../src/remote/write-v1-values.js';
import { encodeBytesField } from '../src/remote/read-wire.js';
import { encodeLabel } from '../src/remote/read-encode.js';

test('round trips literal and repeated blocks across length encodings', async () => {
  const random = Buffer.alloc(80_000);
  let state = 0x12345678;
  for (let index = 0; index < random.length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    random[index] = state & 255;
  }
  for (const input of [
    Buffer.alloc(0), random.subarray(0, 59), random.subarray(0, 61),
    random.subarray(0, 256), random.subarray(0, 65_537), random,
    Buffer.alloc(80_000, 42),
  ]) {
    const compressed = compressSnappyBlock(input);
    expect(snappyBlockDecompressedLength(compressed)).toBe(input.length);
    expect(decompressSnappyBlock(compressed)).toEqual(input);
    expect(await decompressSnappyBlockAsync(compressed)).toEqual(input);
  }
});

test('enforces configured Snappy and exemplar limits', async () => {
  const compressed = compressSnappyBlock(Buffer.from('hello'));
  for (const limit of [-1, NaN, Infinity, 0.5]) {
    expect(() => decompressSnappyBlock(compressed, limit))
      .toThrow('output limit');
    await expect(decompressSnappyBlockAsync(compressed, undefined, limit))
      .rejects.toThrow('output limit');
  }
  expect(() => decompressSnappyBlock(compressed, 4))
    .toThrow(RemoteWritePayloadTooLargeError);
  expect(() => assertRemoteWriteRequestSize(
    Buffer.allocUnsafe(MAX_REMOTE_WRITE_REQUEST_BYTES + 1),
  )).toThrow(RemoteWritePayloadTooLargeError);
  const label = encodeBytesField(
    1, encodeLabel({ name: 'trace', value: 'id' }),
  );
  expect(() => readExemplar(label, 0)).toThrow('labels');
  expect(readExemplar(label, 1).labels).toEqual([
    { name: 'trace', value: 'id' },
  ]);
});
