import { type HistogramSpan } from '../../model/histogram.js';
import { type Label } from '../../model/labels.js';
import { readField, readLengthDelimited, readString, readVarint, requireWireType, skipField, type ProtobufCursor } from '../../util/protobuf.js';
import { maxBucketsPerSide, type RawTimestamp, type RawExemplar, type RawCounter, type RawQuantile, type RawSummary, type RawClassicBucket } from './types.js';

export function readDouble(bytes: Buffer, cursor: ProtobufCursor, context: string): number {
  if (cursor.offset + 8 > bytes.length) {throw new TypeError(`Truncated ${context} double`);}
  const value = bytes.readDoubleLE(cursor.offset);
  cursor.offset += 8;
  return value;
}

export function readDoubleField(
  bytes: Buffer,
  cursor: ProtobufCursor,
  field: Readonly<{ number: number; wireType: number }>,
  context: string,
): number {
  requireWireType(field, 1);
  return readDouble(bytes, cursor, context);
}

export function decodeZigZag(value: bigint): bigint {
  return (value >> 1n) ^ (-(value & 1n));
}

export function readSignedInt32(bytes: Buffer, cursor: ProtobufCursor, context: string): number {
  return Number(BigInt.asIntN(32, readVarint(bytes, cursor, context)));
}

export function readSInt32(bytes: Buffer, cursor: ProtobufCursor, context: string): number {
  const value = decodeZigZag(readVarint(bytes, cursor, context));
  if (value < -0x8000_0000n || value > 0x7fff_ffffn) {throw new RangeError(`${context} exceeds sint32`);}
  return Number(value);
}

export function appendVarints(
  bytes: Buffer,
  cursor: ProtobufCursor,
  field: Readonly<{ number: number; wireType: number }>,
  values: bigint[],
  context: string,
  decode: (value: bigint) => bigint,
): void {
  if (field.wireType === 0) {
    values.push(decode(readVarint(bytes, cursor, context)));
  } else if (field.wireType === 2) {
    const packed = readLengthDelimited(bytes, cursor, context);
    const packedCursor: ProtobufCursor = { offset: 0 };
    while (packedCursor.offset < packed.length) {
      values.push(decode(readVarint(packed, packedCursor, context)));
      if (values.length > maxBucketsPerSide) {throw new RangeError(`${context} exceeds the bucket limit`);}
    }
  } else {
    requireWireType(field, 2);
  }
  if (values.length > maxBucketsPerSide) {throw new RangeError(`${context} exceeds the bucket limit`);}
}

export function appendDoubles(
  bytes: Buffer,
  cursor: ProtobufCursor,
  field: Readonly<{ number: number; wireType: number }>,
  values: number[],
  context: string,
): void {
  if (field.wireType === 1) {
    values.push(readDouble(bytes, cursor, context));
  } else if (field.wireType === 2) {
    const packed = readLengthDelimited(bytes, cursor, context);
    if (packed.length % 8 !== 0) {throw new TypeError(`${context} length is not a multiple of eight bytes`);}
    for (let offset = 0; offset < packed.length; offset += 8) {
      values.push(packed.readDoubleLE(offset));
      if (values.length > maxBucketsPerSide) {throw new RangeError(`${context} exceeds the bucket limit`);}
    }
  } else {
    requireWireType(field, 2);
  }
  if (values.length > maxBucketsPerSide) {throw new RangeError(`${context} exceeds the bucket limit`);}
}

export function readTimestamp(bytes: Buffer, cursor: ProtobufCursor, context: string): RawTimestamp {
  const message = readLengthDelimited(bytes, cursor, context);
  const messageCursor: ProtobufCursor = { offset: 0 };
  let seconds = 0n;
  let nanos = 0;
  while (messageCursor.offset < message.length) {
    const field = readField(message, messageCursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      seconds = BigInt.asIntN(64, readVarint(message, messageCursor, `${context} seconds`));
    } else if (field.number === 2) {
      requireWireType(field, 0);
      nanos = readSignedInt32(message, messageCursor, `${context} nanos`);
    } else {
      skipField(message, messageCursor, field.wireType);
    }
  }
  if (nanos < 0 || nanos >= 1_000_000_000) {throw new RangeError(`${context} nanos must be between 0 and 999999999`);}
  return Object.freeze({ seconds, nanos });
}

export function timestampMilliseconds(timestamp: RawTimestamp, context: string): number {
  const value = Number(timestamp.seconds) * 1_000 + Math.trunc(timestamp.nanos / 1_000_000);
  if (!Number.isSafeInteger(value)) {throw new RangeError(`${context} exceeds safe integer millisecond precision`);}
  return value;
}

export function readLabelPair(bytes: Buffer): Label {
  const cursor: ProtobufCursor = { offset: 0 };
  let name: string | undefined;
  let value = '';
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      name = readString(bytes, cursor, 'Prometheus protobuf label name');
    } else if (field.number === 2) {
      requireWireType(field, 2);
      value = readString(bytes, cursor, 'Prometheus protobuf label value');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  if (name === undefined) {throw new TypeError('Prometheus protobuf label is missing its name');}
  return Object.freeze({ name, value });
}

export function readExemplar(bytes: Buffer): RawExemplar {
  const cursor: ProtobufCursor = { offset: 0 };
  const labels: Label[] = [];
  let value = 0;
  let timestamp: number | undefined;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      labels.push(readLabelPair(readLengthDelimited(bytes, cursor, 'Prometheus protobuf exemplar label')));
      if (labels.length > 128) {throw new RangeError('Prometheus protobuf exemplar exceeds 128 labels');}
    } else if (field.number === 2) {
      value = readDoubleField(bytes, cursor, field, 'Prometheus protobuf exemplar value');
    } else if (field.number === 3) {
      requireWireType(field, 2);
      timestamp = timestampMilliseconds(readTimestamp(bytes, cursor, 'Prometheus protobuf exemplar timestamp'), 'Prometheus protobuf exemplar timestamp');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ labels: Object.freeze(labels), value, ...(timestamp === undefined ? {} : { timestamp }) });
}

export function readScalar(bytes: Buffer, context: string): number {
  const cursor: ProtobufCursor = { offset: 0 };
  let value = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {value = readDoubleField(bytes, cursor, field, context);}
    else {skipField(bytes, cursor, field.wireType);}
  }
  return value;
}

export function readCounter(bytes: Buffer): RawCounter {
  const cursor: ProtobufCursor = { offset: 0 };
  let value = 0;
  let createdTimestamp: RawTimestamp | undefined;
  const exemplars: RawExemplar[] = [];
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {value = readDoubleField(bytes, cursor, field, 'Prometheus protobuf counter value');}
    else if (field.number === 2) {
      requireWireType(field, 2);
      exemplars.push(readExemplar(readLengthDelimited(bytes, cursor, 'Prometheus protobuf counter exemplar')));
    } else if (field.number === 3) {
      requireWireType(field, 2);
      createdTimestamp = readTimestamp(bytes, cursor, 'Prometheus protobuf counter created timestamp');
    } else {skipField(bytes, cursor, field.wireType);}
  }
  return Object.freeze({ value, exemplars: Object.freeze(exemplars), ...(createdTimestamp === undefined ? {} : { createdTimestamp }) });
}

export function readQuantile(bytes: Buffer): RawQuantile {
  const cursor: ProtobufCursor = { offset: 0 };
  let quantile = 0;
  let value = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {quantile = readDoubleField(bytes, cursor, field, 'Prometheus protobuf quantile');}
    else if (field.number === 2) {value = readDoubleField(bytes, cursor, field, 'Prometheus protobuf quantile value');}
    else {skipField(bytes, cursor, field.wireType);}
  }
  return Object.freeze({ quantile, value });
}

export function readSummary(bytes: Buffer): RawSummary {
  const cursor: ProtobufCursor = { offset: 0 };
  let count = 0n;
  let sum = 0;
  let createdTimestamp: RawTimestamp | undefined;
  const quantiles: RawQuantile[] = [];
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      count = readVarint(bytes, cursor, 'Prometheus protobuf summary count');
    } else if (field.number === 2) {sum = readDoubleField(bytes, cursor, field, 'Prometheus protobuf summary sum');}
    else if (field.number === 3) {
      requireWireType(field, 2);
      quantiles.push(readQuantile(readLengthDelimited(bytes, cursor, 'Prometheus protobuf quantile')));
      if (quantiles.length > maxBucketsPerSide) {throw new RangeError('Prometheus protobuf summary has too many quantiles');}
    } else if (field.number === 4) {
      requireWireType(field, 2);
      createdTimestamp = readTimestamp(bytes, cursor, 'Prometheus protobuf summary created timestamp');
    } else {skipField(bytes, cursor, field.wireType);}
  }
  return Object.freeze({ count, sum, quantiles: Object.freeze(quantiles), ...(createdTimestamp === undefined ? {} : { createdTimestamp }) });
}

export function readBucketSpan(bytes: Buffer): HistogramSpan {
  const cursor: ProtobufCursor = { offset: 0 };
  let offset = 0;
  let length = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      offset = readSInt32(bytes, cursor, 'Prometheus protobuf histogram span offset');
    } else if (field.number === 2) {
      requireWireType(field, 0);
      const value = readVarint(bytes, cursor, 'Prometheus protobuf histogram span length');
      if (value > 0xffff_ffffn) {throw new RangeError('Prometheus protobuf histogram span length exceeds uint32');}
      length = Number(value);
    } else {skipField(bytes, cursor, field.wireType);}
  }
  if (length > maxBucketsPerSide) {throw new RangeError('Prometheus protobuf histogram span exceeds the bucket limit');}
  return Object.freeze({ offset, length });
}

export function readClassicBucket(bytes: Buffer): RawClassicBucket {
  const cursor: ProtobufCursor = { offset: 0 };
  let count = 0n;
  let countFloat = 0;
  let upperBound = 0;
  let exemplar: RawExemplar | undefined;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      count = readVarint(bytes, cursor, 'Prometheus protobuf histogram bucket count');
    } else if (field.number === 2) {upperBound = readDoubleField(bytes, cursor, field, 'Prometheus protobuf histogram upper bound');}
    else if (field.number === 3) {
      requireWireType(field, 2);
      exemplar = readExemplar(readLengthDelimited(bytes, cursor, 'Prometheus protobuf histogram bucket exemplar'));
    } else if (field.number === 4) {countFloat = readDoubleField(bytes, cursor, field, 'Prometheus protobuf histogram bucket float count');}
    else {skipField(bytes, cursor, field.wireType);}
  }
  if (!Number.isFinite(countFloat) || countFloat < 0) {
    throw new RangeError('Prometheus protobuf histogram bucket float count must be finite and non-negative');
  }
  return Object.freeze({ count, countFloat, upperBound, ...(exemplar === undefined ? {} : { exemplar }) });
}
