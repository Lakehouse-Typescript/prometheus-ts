import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { HistogramSpan } from '../model/histogram.js';
import { RemoteWritePayloadTooLargeError } from './write-v1-snappy.js';
import {
  readField,
  readLengthDelimited,
  readVarint,
  requireWireType,
  skipField,
  type ProtobufCursor,
} from '../util/protobuf.js';
import { maxBucketsPerHistogramSide, uint32Max } from './write-v2-types.js';

type RemoteWriteCursor = ProtobufCursor;

export async function checkpointRemoteWriteDecode(checkTimeout?: () => void): Promise<void> {
  checkTimeout?.();
  await yieldToEventLoop();
  checkTimeout?.();
}

export function readDouble(bytes: Buffer, cursor: RemoteWriteCursor, context: string): number {
  if (cursor.offset + 8 > bytes.length) {throw new TypeError(`Truncated ${context} double`);}
  const value = bytes.readDoubleLE(cursor.offset);
  cursor.offset += 8;
  return value;
}

export function readDoubleField(bytes: Buffer, cursor: RemoteWriteCursor, field: Readonly<{ number: number; wireType: number }>, context: string): number {
  requireWireType(field, 1);
  return readDouble(bytes, cursor, context);
}

export function readPackedVarints(
  bytes: Buffer,
  context: string,
  decode: (value: bigint) => bigint,
  maximum = maxBucketsPerHistogramSide,
): readonly bigint[] {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const values: bigint[] = [];
  while (cursor.offset < bytes.length) {
    if (values.length >= maximum) {throw new RemoteWritePayloadTooLargeError(`${context} exceeds ${maximum} values`);}
    values.push(decode(readVarint(bytes, cursor, context)));
  }
  return Object.freeze(values);
}

export async function readPackedVarintsAsync(
  bytes: Buffer,
  context: string,
  decode: (value: bigint) => bigint,
  maximum = maxBucketsPerHistogramSide,
  checkTimeout?: () => void,
): Promise<readonly bigint[]> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const values: bigint[] = [];
  while (cursor.offset < bytes.length) {
    if (values.length >= maximum) {throw new RemoteWritePayloadTooLargeError(`${context} exceeds ${maximum} values`);}
    values.push(decode(readVarint(bytes, cursor, context)));
    if (values.length % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return Object.freeze(values);
}

export function decodeZigZag(value: bigint): bigint {
  return (value >> 1n) ^ (-(value & 1n));
}

export function readPackedDoubles(bytes: Buffer, context: string, maximum = maxBucketsPerHistogramSide): readonly number[] {
  if (bytes.length % 8 !== 0) {throw new TypeError(`${context} length is not a multiple of eight bytes`);}
  const count = bytes.length / 8;
  if (count > maximum) {throw new RemoteWritePayloadTooLargeError(`${context} exceeds ${maximum} values`);}
  const values: number[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8) {values.push(bytes.readDoubleLE(offset));}
  return Object.freeze(values);
}

export function appendPackedRepeated<T>(
  bytes: Buffer,
  cursor: RemoteWriteCursor,
  field: Readonly<{ number: number; wireType: number }>,
  values: T[],
  label: string,
  decode: (value: bigint) => T,
): void {
  if (field.wireType === 0) {
    values.push(decode(readVarint(bytes, cursor, label)));
    if (values.length > maxBucketsPerHistogramSide) {throw new RemoteWritePayloadTooLargeError(`${label} exceeds ${maxBucketsPerHistogramSide} values`);}
    return;
  }
  requireWireType(field, 2);
  const packed = readPackedVarints(readLengthDelimited(bytes, cursor, label), label, (value) => value, maxBucketsPerHistogramSide - values.length);
  for (const value of packed) {values.push(decode(value));}
}

export async function appendPackedRepeatedAsync<T>(
  bytes: Buffer,
  cursor: RemoteWriteCursor,
  field: Readonly<{ number: number; wireType: number }>,
  values: T[],
  label: string,
  decode: (value: bigint) => T,
  checkTimeout?: () => void,
): Promise<void> {
  if (field.wireType === 0) {
    values.push(decode(readVarint(bytes, cursor, label)));
    if (values.length > maxBucketsPerHistogramSide) {throw new RemoteWritePayloadTooLargeError(`${label} exceeds ${maxBucketsPerHistogramSide} values`);}
    return;
  }
  requireWireType(field, 2);
  const packedBytes = readLengthDelimited(bytes, cursor, label);
  const packedCursor: RemoteWriteCursor = { offset: 0 };
  const maximum = maxBucketsPerHistogramSide - values.length;
  let appended = 0;
  while (packedCursor.offset < packedBytes.length) {
    if (appended >= maximum) {throw new RemoteWritePayloadTooLargeError(`${label} exceeds ${maximum} values`);}
    values.push(decode(readVarint(packedBytes, packedCursor, label)));
    appended += 1;
    if (appended % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
}

export function appendRepeatedDoubles(
  bytes: Buffer,
  cursor: RemoteWriteCursor,
  field: Readonly<{ number: number; wireType: number }>,
  values: number[],
  label: string,
): void {
  if (field.wireType === 1) {
    values.push(readDouble(bytes, cursor, label));
    if (values.length > maxBucketsPerHistogramSide) {throw new RemoteWritePayloadTooLargeError(`${label} exceeds ${maxBucketsPerHistogramSide} values`);}
    return;
  }
  requireWireType(field, 2);
  const packed = readPackedDoubles(readLengthDelimited(bytes, cursor, label), label, maxBucketsPerHistogramSide - values.length);
  for (const value of packed) {values.push(value);}
}

export async function appendRepeatedDoublesAsync(
  bytes: Buffer,
  cursor: RemoteWriteCursor,
  field: Readonly<{ number: number; wireType: number }>,
  values: number[],
  label: string,
  checkTimeout?: () => void,
  limitMessage = `${label} exceeds ${maxBucketsPerHistogramSide} values`,
): Promise<void> {
  if (field.wireType === 1) {
    values.push(readDouble(bytes, cursor, label));
    if (values.length > maxBucketsPerHistogramSide) {throw new RemoteWritePayloadTooLargeError(limitMessage);}
    return;
  }
  requireWireType(field, 2);
  const packedBytes = readLengthDelimited(bytes, cursor, label);
  if (packedBytes.length % 8 !== 0) {throw new TypeError(`${label} length is not a multiple of eight bytes`);}
  const count = packedBytes.length / 8;
  if (count > maxBucketsPerHistogramSide - values.length) {throw new RemoteWritePayloadTooLargeError(limitMessage);}
  for (let offset = 0; offset < packedBytes.length; offset += 8) {
    values.push(packedBytes.readDoubleLE(offset));
    if ((offset / 8 + 1) % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
}

export function readBucketSpan(bytes: Buffer): HistogramSpan {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let offset = 0;
  let length = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      const encoded = readVarint(bytes, cursor, 'Histogram span offset');
      if (encoded > uint32Max) {throw new RangeError('Histogram span offset exceeds sint32');}
      const value = decodeZigZag(encoded);
      offset = Number(value);
    } else if (field.number === 2) {
      requireWireType(field, 0);
      const value = readVarint(bytes, cursor, 'Histogram span length');
      if (value > uint32Max) {throw new RangeError('Histogram span length exceeds uint32');}
      length = Number(value);
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ offset, length });
}

export async function readBucketSpanAsync(bytes: Buffer, checkTimeout?: () => void): Promise<HistogramSpan> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let offset = 0;
  let length = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      const encoded = readVarint(bytes, cursor, 'Histogram span offset');
      if (encoded > uint32Max) {throw new RangeError('Histogram span offset exceeds sint32');}
      offset = Number(decodeZigZag(encoded));
    } else if (field.number === 2) {
      requireWireType(field, 0);
      const value = readVarint(bytes, cursor, 'Histogram span length');
      if (value > uint32Max) {throw new RangeError('Histogram span length exceeds uint32');}
      length = Number(value);
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return Object.freeze({ offset, length });
}
