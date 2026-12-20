import { expect, test, vi } from 'vitest';
import {
  encodeBytesField, encodeVarint, encodeVarintField,
} from '../src/remote/read-wire.js';
import {
  readExemplar, readExemplarAsync, readMetadata, readMetadataAsync,
  readSample, readSampleAsync,
  readRequest, readRequestAsync,
  readTimeSeries, readTimeSeriesAsync,
} from '../src/remote/write-v2-wire-series.js';
import { RemoteWritePayloadTooLargeError } from
  '../src/remote/write-v1-snappy.js';

const integer = encodeVarintField;
const bytes = encodeBytesField;
const unknown = integer(99, 1);

test('validates metadata references and yields on large metadata', async () => {
  for (const [body, message] of [
    [integer(1, 8), 'Unsupported metric metadata type'],
    [integer(3, 0x1_0000_0000), 'exceeds uint32'],
    [integer(4, 0x1_0000_0000), 'exceeds uint32'],
  ] as const) {
    expect(() => readMetadata(body)).toThrow(message);
    await expect(readMetadataAsync(body)).rejects.toThrow(message);
  }
  const body = Buffer.concat(Array(4_096).fill(unknown));
  const check = vi.fn();
  expect(await readMetadataAsync(body, check)).toEqual(readMetadata(body));
  expect(check).toHaveBeenCalled();
  const cancelled = new Error('cancelled');
  await expect(readMetadataAsync(body, () => {throw cancelled;}))
    .rejects.toBe(cancelled);
});

test('accepts packed and unpacked label references and unknown fields',
  async () => {
    const exemplar = Buffer.concat([
      integer(1, 3), integer(1, 4), integer(3, 12), unknown,
    ]);
    expect(await readExemplarAsync(exemplar)).toEqual(readExemplar(exemplar));
    expect(readExemplar(exemplar)).toMatchObject({
      labelRefs: [3, 4], timestamp: 12,
    });
    const series = Buffer.concat([
      integer(1, 1), bytes(1, Buffer.from([2, 3, 4])),
      bytes(4, exemplar), unknown,
    ]);
    const sync = readTimeSeries(series, 10, 10);
    expect(sync).toMatchObject({ labelRefs: [1, 2, 3, 4], labelCount: 3 });
    expect(await readTimeSeriesAsync(series, 10, 10)).toEqual(sync);
  });

test('enforces shared sample and label budgets in both wire forms',
  async () => {
    for (const field of [2, 3, 4]) {
      const series = bytes(field, Buffer.alloc(0));
      expect(() => readTimeSeries(series, 0, 10))
        .toThrow(RemoteWritePayloadTooLargeError);
      await expect(readTimeSeriesAsync(series, 0, 10))
        .rejects.toThrow(RemoteWritePayloadTooLargeError);
    }
    const labels = Buffer.concat([integer(1, 1), integer(1, 2)]);
    expect(() => readTimeSeries(labels, 10, 0))
      .toThrow(RemoteWritePayloadTooLargeError);
    await expect(readTimeSeriesAsync(labels, 10, 0))
      .rejects.toThrow(RemoteWritePayloadTooLargeError);
    const exemplar = Buffer.concat([bytes(4, labels), labels]);
    expect(() => readTimeSeries(exemplar, 10, 1))
      .toThrow(RemoteWritePayloadTooLargeError);
    await expect(readTimeSeriesAsync(exemplar, 10, 1))
      .rejects.toThrow(RemoteWritePayloadTooLargeError);
  });

test('validates symbol tables and yields on large valid requests', async () => {
  const symbol = (value: string) => bytes(4, Buffer.from(value));
  for (const [body, error] of [
    [Buffer.alloc(0), 'empty string'], [symbol('metric'), 'empty string'],
    [Buffer.concat([symbol(''), symbol('')]), 'unique'],
  ] as const) {
    expect(() => readRequest(body)).toThrow(error);
    await expect(readRequestAsync(body)).rejects.toThrow(error);
  }
  const body = Buffer.concat([
    symbol(''), ...Array.from({ length: 4_096 }, (_, index) =>
      symbol(`value_${index}`)), unknown,
  ]);
  const check = vi.fn();
  expect(await readRequestAsync(body, check)).toEqual(readRequest(body));
  expect(check).toHaveBeenCalled();
  const cancelled = new Error('cancelled');
  await expect(readRequestAsync(body, () => {throw cancelled;}))
    .rejects.toBe(cancelled);
});

test('yields while reading large sample and exemplar messages', async () => {
  const fields = Buffer.concat(Array.from({ length: 4_096 }, () =>
    integer(99, 1)));
  const packedRefs = Buffer.concat(Array.from({ length: 8_192 }, (_, index) =>
    encodeVarint(index + 1)));
  const exemplar = bytes(1, packedRefs);
  const check = vi.fn();
  expect(await readSampleAsync(fields, check)).toEqual(readSample(fields));
  expect(check).toHaveBeenCalled();
  check.mockClear();
  expect(await readExemplarAsync(fields, check)).toEqual(readExemplar(fields));
  expect(check).toHaveBeenCalled();
  check.mockClear();
  expect(await readExemplarAsync(exemplar, check))
    .toEqual(readExemplar(exemplar));
  expect(check).toHaveBeenCalled();
  const cancelled = new Error('cancelled');
  await expect(readExemplarAsync(exemplar, () => {throw cancelled;}))
    .rejects.toBe(cancelled);
});
