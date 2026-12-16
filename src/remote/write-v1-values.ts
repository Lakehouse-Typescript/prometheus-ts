import { normalizeLabels, type Label } from '../model/labels.js';
import {
  readField,
  readLengthDelimited,
  readSafeInt64,
  readString,
  requireWireType,
  skipField,
  type ProtobufCursor,
} from '../util/protobuf.js';
import { RemoteWritePayloadTooLargeError } from './write-v1-snappy.js';
import { maxLabelsPerRequest } from './write-limits.js';

export type RemoteExemplar = Readonly<{
  labels: readonly Label[];
  timestamp: number;
  value: number;
}>;
type Cursor = ProtobufCursor;

export function readExemplar(
  bytes: Buffer,
  remainingLabelLimit: number,
): RemoteExemplar {
  const cursor: Cursor = { offset: 0 };
  const labels: Label[] = [];
  let timestamp = 0;
  let value = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      if (labels.length >= 128) {
        throw new RemoteWritePayloadTooLargeError(
          'Remote write exemplar exceeds 128 labels',
        );
      }
      if (labels.length >= remainingLabelLimit) {
        throw new RemoteWritePayloadTooLargeError(
          `Remote write request exceeds ${maxLabelsPerRequest} labels`,
        );
      }
      labels.push(
        readLabel(
          readLengthDelimited(bytes, cursor, 'Remote write exemplar label'),
        ),
      );
    } else if (field.number === 2) {
      requireWireType(field, 1);
      if (cursor.offset + 8 > bytes.length) {
        throw new TypeError('Truncated remote write exemplar value');
      }
      value = bytes.readDoubleLE(cursor.offset);
      cursor.offset += 8;
    } else if (field.number === 3) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(
        bytes,
        cursor,
        'Remote write exemplar timestamp',
      );
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ labels: normalizeLabels(labels), timestamp, value });
}

export function readLabel(bytes: Buffer): Label {
  const cursor: Cursor = { offset: 0 };
  let name = '';
  let value = '';
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      name = readString(bytes, cursor, 'Remote write label name');
    } else if (field.number === 2) {
      requireWireType(field, 2);
      value = readString(bytes, cursor, 'Remote write label value');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ name, value });
}
