import { type RemoteWriteCursor } from './write-v1.js';
import {
  readField,
  readVarint,
  requireWireType,
  skipField,
} from './write-v1.js';
import type { RawMetadata } from './write-v2-types.js';
import { checkpointRemoteWriteDecode } from './write-v2-wire-utils.js';
import { uint32Max } from './write-v2-types.js';

export function readMetadata(bytes: Buffer): RawMetadata {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let type: number | undefined;
  let helpRef = 0;
  let unitRef = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      type = Number(readVarint(bytes, cursor, 'Metric metadata type'));
      if (!Number.isInteger(type) || type < 0 || type > 7) {
        throw new TypeError(`Unsupported metric metadata type ${type}`);
      }
    } else if (field.number === 3 || field.number === 4) {
      requireWireType(field, 0);
      const reference = readVarint(
        bytes, cursor, 'Metric metadata symbol reference',
      );
      if (reference > uint32Max) {
        throw new RangeError('Metric metadata symbol reference exceeds uint32');
      }
      if (field.number === 3) {helpRef = Number(reference);}
      else {unitRef = Number(reference);}
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({
    ...(type === undefined ? {} : { type }),
    helpRef,
    unitRef,
  });
}

export async function readMetadataAsync(
  bytes: Buffer,
  checkTimeout?: () => void,
): Promise<RawMetadata> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let type: number | undefined;
  let helpRef = 0;
  let unitRef = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      type = Number(readVarint(bytes, cursor, 'Metric metadata type'));
      if (!Number.isInteger(type) || type < 0 || type > 7) {
        throw new TypeError(`Unsupported metric metadata type ${type}`);
      }
    } else if (field.number === 3 || field.number === 4) {
      requireWireType(field, 0);
      const reference = readVarint(
        bytes, cursor, 'Metric metadata symbol reference',
      );
      if (reference > uint32Max) {
        throw new RangeError('Metric metadata symbol reference exceeds uint32');
      }
      if (field.number === 3) {helpRef = Number(reference);}
      else {unitRef = Number(reference);}
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {
      await checkpointRemoteWriteDecode(checkTimeout);
    }
  }
  return Object.freeze({
    ...(type === undefined ? {} : { type }),
    helpRef,
    unitRef,
  });
}
