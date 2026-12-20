import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { encodeLabel, encodeSample } from '../src/remote/read-encode.js';
import {
  encodeBytesField, encodeVarintField,
} from '../src/remote/read-wire.js';
import {
  decodeRemoteWriteV1Request, decodeRemoteWriteV1RequestAsync,
  RemoteWritePayloadTooLargeError,
} from '../src/remote/write-v1.js';

function literal(bytes: Buffer): Buffer {
  let size = bytes.length;
  const length: number[] = [];
  while (size >= 128) {
    length.push((size & 127) | 128);
    size = Math.floor(size / 128);
  }
  length.push(size);
  let adjusted = bytes.length - 1;
  if (adjusted < 60) {
    return Buffer.concat([Buffer.from([...length, adjusted << 2]), bytes]);
  }
  const encoded: number[] = [];
  do {
    encoded.push(adjusted & 255);
    adjusted = Math.floor(adjusted / 256);
  } while (adjusted > 0);
  return Buffer.concat([
    Buffer.from([...length, (59 + encoded.length) << 2, ...encoded]), bytes,
  ]);
}

async function rejectsInBothModes(body: Buffer, message: string) {
  const compressed = literal(body);
  expect(() => decodeRemoteWriteV1Request(compressed))
    .toThrow(RemoteWritePayloadTooLargeError);
  await expect(decodeRemoteWriteV1RequestAsync(compressed))
    .rejects.toThrow(message);
}

test('ignores unknown fields while decoding a valid v1 series', async () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const sample = createSample({ labels, timestamp: 10, value: 2 });
  const series = Buffer.concat([
    encodeBytesField(1, encodeLabel(labels[0]!)),
    encodeBytesField(2, Buffer.concat([
      encodeSample(sample), encodeVarintField(99, 1),
    ])),
    encodeVarintField(99, 1),
  ]);
  const body = literal(Buffer.concat([
    encodeBytesField(1, series), encodeVarintField(99, 1),
  ]));
  const decoded = decodeRemoteWriteV1Request(body);
  expect(decoded.samples).toEqual([sample]);
  expect(await decodeRemoteWriteV1RequestAsync(body)).toEqual(decoded);
});

test('requires a metric name in both v1 decoders', async () => {
  const label = encodeBytesField(1, encodeLabel({ name: 'job', value: 'api' }));
  const body = literal(encodeBytesField(1, label));
  expect(() => decodeRemoteWriteV1Request(body)).toThrow('non-empty __name__');
  await expect(decodeRemoteWriteV1RequestAsync(body))
    .rejects.toThrow('non-empty __name__');
});

test('enforces per-series label limits and yields while reading fields',
  async () => {
    const label = encodeBytesField(
      1, encodeLabel({ name: 'job', value: 'api' }),
    );
    const series = Buffer.concat(Array<Buffer>(10_001).fill(label));
    const body = encodeBytesField(1, series);
    await rejectsInBothModes(body, 'more than 10000 labels');
    const cancelled = new Error('cancelled');
    const check = vi.fn(() => {throw cancelled;});
    await expect(decodeRemoteWriteV1RequestAsync(literal(body), check))
      .rejects.toBe(cancelled);
  });

test('enforces the request metadata limit in both modes', async () => {
  const metadata = encodeBytesField(3, encodeBytesField(2, Buffer.from('m')));
  await rejectsInBothModes(
    Buffer.concat(Array<Buffer>(100_001).fill(metadata)), '100000 metadata',
  );
});
