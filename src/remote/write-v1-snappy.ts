import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { readVarint, type ProtobufCursor } from '../util/protobuf.js';

type Cursor = ProtobufCursor;
export const MAX_REMOTE_WRITE_REQUEST_BYTES = 32 * 1024 * 1024;
export const MAX_REMOTE_WRITE_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const defaultMaxDecompressedBytes = MAX_REMOTE_WRITE_DECOMPRESSED_BYTES;

export class RemoteWritePayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteWritePayloadTooLargeError';
  }
}

export function assertRemoteWriteRequestSize(compressed: Buffer): void {
  if (compressed.length > MAX_REMOTE_WRITE_REQUEST_BYTES) {
    throw new RemoteWritePayloadTooLargeError(
      `Remote write request exceeds ${MAX_REMOTE_WRITE_REQUEST_BYTES} bytes`,
    );
  }
}

function readSnappyOutputLength(
  compressed: Buffer,
  cursor: Cursor,
  maxOutputBytes: number,
): number {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new RangeError(
      'Snappy output limit must be a non-negative safe integer',
    );
  }
  const decodedLength = readVarint(compressed, cursor, 'Snappy length');
  if (decodedLength > BigInt(maxOutputBytes)) {
    throw new RemoteWritePayloadTooLargeError(
      `Snappy payload exceeds ${maxOutputBytes} decompressed bytes`,
    );
  }
  return Number(decodedLength);
}

export function snappyBlockDecompressedLength(
  compressed: Buffer,
  maxOutputBytes = defaultMaxDecompressedBytes,
): number {
  const cursor: Cursor = { offset: 0 };
  return readSnappyOutputLength(compressed, cursor, maxOutputBytes);
}

export function decompressSnappyBlock(
  compressed: Buffer,
  maxOutputBytes = defaultMaxDecompressedBytes,
): Buffer {
  const cursor: Cursor = { offset: 0 };
  const outputLength = readSnappyOutputLength(
    compressed, cursor, maxOutputBytes,
  );
  const output = Buffer.allocUnsafe(outputLength);
  let outputOffset = 0;

  while (cursor.offset < compressed.length) {
    const tag = compressed[cursor.offset]!;
    cursor.offset += 1;
    const kind = tag & 3;
    if (kind === 0) {
      const encodedLength = tag >>> 2;
      let literalLength: number;
      if (encodedLength < 60) {
        literalLength = encodedLength + 1;
      } else {
        const byteCount = encodedLength - 59;
        if (byteCount > 4 || cursor.offset + byteCount > compressed.length) {
          throw new TypeError('Invalid Snappy literal length');
        }
        let lengthMinusOne = 0;
        for (let index = 0; index < byteCount; index += 1) {
          lengthMinusOne += compressed[cursor.offset + index]! * (2 ** (index * 8));
        }
        cursor.offset += byteCount;
        literalLength = lengthMinusOne + 1;
      }
      if (cursor.offset + literalLength > compressed.length || outputOffset + literalLength > output.length) {
        throw new TypeError('Snappy literal exceeds its input or output buffer');
      }
      compressed.copy(output, outputOffset, cursor.offset, cursor.offset + literalLength);
      cursor.offset += literalLength;
      outputOffset += literalLength;
      continue;
    }

    let copyLength: number;
    let copyOffset: number;
    if (kind === 1) {
      if (cursor.offset >= compressed.length) {throw new TypeError('Truncated Snappy copy-1 tag');}
      copyLength = 4 + ((tag >>> 2) & 7);
      copyOffset = ((tag & 0xe0) << 3) | compressed[cursor.offset]!;
      cursor.offset += 1;
    } else if (kind === 2) {
      if (cursor.offset + 2 > compressed.length) {throw new TypeError('Truncated Snappy copy-2 tag');}
      copyLength = 1 + (tag >>> 2);
      copyOffset = compressed.readUInt16LE(cursor.offset);
      cursor.offset += 2;
    } else {
      if (cursor.offset + 4 > compressed.length) {throw new TypeError('Truncated Snappy copy-4 tag');}
      copyLength = 1 + (tag >>> 2);
      copyOffset = compressed.readUInt32LE(cursor.offset);
      cursor.offset += 4;
    }
    if (copyOffset === 0 || copyOffset > outputOffset || outputOffset + copyLength > output.length) {
      throw new TypeError('Snappy copy exceeds its output buffer');
    }
    let sourceOffset = outputOffset - copyOffset;
    for (let index = 0; index < copyLength; index += 1) {
      output[outputOffset] = output[sourceOffset]!;
      outputOffset += 1;
      sourceOffset += 1;
    }
  }

  if (outputOffset !== output.length) {throw new TypeError('Snappy output length does not match its header');}
  return output;
}

export async function decompressSnappyBlockAsync(
  compressed: Buffer,
  checkTimeout?: () => void,
  maxOutputBytes = defaultMaxDecompressedBytes,
): Promise<Buffer> {
  const cursor: Cursor = { offset: 0 };
  const outputLength = readSnappyOutputLength(
    compressed, cursor, maxOutputBytes,
  );
  const output = Buffer.allocUnsafe(outputLength);
  let outputOffset = 0;
  let workSinceYield = 0;
  const yieldIfNeeded = async (): Promise<void> => {
    if (workSinceYield < 1_048_576) {return;}
    checkTimeout?.();
    await yieldToEventLoop();
    checkTimeout?.();
    workSinceYield = 0;
  };

  while (cursor.offset < compressed.length) {
    checkTimeout?.();
    const tag = compressed[cursor.offset]!;
    cursor.offset += 1;
    const kind = tag & 3;
    if (kind === 0) {
      const encodedLength = tag >>> 2;
      let literalLength: number;
      if (encodedLength < 60) {
        literalLength = encodedLength + 1;
      } else {
        const byteCount = encodedLength - 59;
        if (byteCount > 4 || cursor.offset + byteCount > compressed.length) {
          throw new TypeError('Invalid Snappy literal length');
        }
        let lengthMinusOne = 0;
        for (let index = 0; index < byteCount; index += 1) {
          lengthMinusOne += compressed[cursor.offset + index]! * (2 ** (index * 8));
        }
        cursor.offset += byteCount;
        literalLength = lengthMinusOne + 1;
      }
      if (cursor.offset + literalLength > compressed.length || outputOffset + literalLength > output.length) {
        throw new TypeError('Snappy literal exceeds its input or output buffer');
      }
      let remaining = literalLength;
      while (remaining > 0) {
        const length = Math.min(remaining, 1_048_576 - workSinceYield);
        compressed.copy(output, outputOffset, cursor.offset, cursor.offset + length);
        cursor.offset += length;
        outputOffset += length;
        remaining -= length;
        workSinceYield += length;
        if (workSinceYield >= 1_048_576) {await yieldIfNeeded();}
      }
      continue;
    }

    let copyLength: number;
    let copyOffset: number;
    if (kind === 1) {
      if (cursor.offset >= compressed.length) {throw new TypeError('Truncated Snappy copy-1 tag');}
      copyLength = 4 + ((tag >>> 2) & 7);
      copyOffset = ((tag & 0xe0) << 3) | compressed[cursor.offset]!;
      cursor.offset += 1;
    } else if (kind === 2) {
      if (cursor.offset + 2 > compressed.length) {throw new TypeError('Truncated Snappy copy-2 tag');}
      copyLength = 1 + (tag >>> 2);
      copyOffset = compressed.readUInt16LE(cursor.offset);
      cursor.offset += 2;
    } else {
      if (cursor.offset + 4 > compressed.length) {throw new TypeError('Truncated Snappy copy-4 tag');}
      copyLength = 1 + (tag >>> 2);
      copyOffset = compressed.readUInt32LE(cursor.offset);
      cursor.offset += 4;
    }
    if (copyOffset === 0 || copyOffset > outputOffset || outputOffset + copyLength > output.length) {
      throw new TypeError('Snappy copy exceeds its output buffer');
    }
    let sourceOffset = outputOffset - copyOffset;
    for (let index = 0; index < copyLength; index += 1) {
      output[outputOffset] = output[sourceOffset]!;
      outputOffset += 1;
      sourceOffset += 1;
      workSinceYield += 1;
      if (workSinceYield >= 1_048_576) {await yieldIfNeeded();}
    }
  }

  if (outputOffset !== output.length) {throw new TypeError('Snappy output length does not match its header');}
  checkTimeout?.();
  return output;
}
