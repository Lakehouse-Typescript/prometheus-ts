import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { QueryExecutionContext } from "../storage/interfaces.js";

export function encodeVarint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  if (remaining < 0n) {remaining = BigInt.asUintN(64, remaining);}
  const output: number[] = [];
  while (remaining >= 0x80n) {
    output.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  output.push(Number(remaining));
  return Buffer.from(output);
}

export function encodeTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint(BigInt((fieldNumber << 3) | wireType));
}

export function encodeVarintField(fieldNumber: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeTag(fieldNumber, 0), encodeVarint(value)]);
}

export function encodeBytesField(fieldNumber: number, value: Buffer): Buffer {
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(value.length), value]);
}

export function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, 'utf8'));
}

export async function concatBuffersCooperatively(
  buffers: readonly Buffer[],
  context?: QueryExecutionContext,
): Promise<Buffer> {
  const length = buffers.reduce((total, buffer) => total + buffer.length, 0);
  const result = Buffer.allocUnsafe(length);
  let targetOffset = 0;
  let copiedSinceYield = 0;
  for (const buffer of buffers) {
    let sourceOffset = 0;
    while (sourceOffset < buffer.length) {
      context?.checkTimeout();
      const size = Math.min(buffer.length - sourceOffset, 1_048_576 - copiedSinceYield);
      buffer.copy(result, targetOffset, sourceOffset, sourceOffset + size);
      sourceOffset += size;
      targetOffset += size;
      copiedSinceYield += size;
      if (copiedSinceYield === 1_048_576) {
        await yieldToEventLoop();
        context?.checkTimeout();
        copiedSinceYield = 0;
      }
    }
  }
  context?.checkTimeout();
  return result;
}

export async function encodeBytesFieldAsync(
  fieldNumber: number,
  value: Buffer,
  context: QueryExecutionContext,
): Promise<Buffer> {
  return concatBuffersCooperatively([
    encodeTag(fieldNumber, 2),
    encodeVarint(value.length),
    value,
  ], context);
}

export const crc32cTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) {crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;}
  return crc >>> 0;
});

export function crc32c(bytes: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {crc = crc32cTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);}
  return (crc ^ 0xffff_ffff) >>> 0;
}

export async function crc32cAsync(
  bytes: Buffer,
  context?: QueryExecutionContext,
): Promise<number> {
  let crc = 0xffff_ffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = crc32cTable[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
    if ((index + 1) % 1_048_576 === 0) {
      context?.checkTimeout();
      await yieldToEventLoop();
      context?.checkTimeout();
    }
  }
  context?.checkTimeout();
  return (crc ^ 0xffff_ffff) >>> 0;
}

export function snappyLiteralHeaders(length: number): readonly [Buffer, Buffer] {
  const lengthPrefix = encodeVarint(length);
  if (length === 0) {return [lengthPrefix, Buffer.alloc(0)];}
  const lengthMinusOne = length - 1;
  let literalHeader: Buffer;
  if (lengthMinusOne < 60) {
    literalHeader = Buffer.from([lengthMinusOne << 2]);
  } else {
    let encodedLength = lengthMinusOne;
    const lengthBytes: number[] = [];
    while (encodedLength > 0) {
      lengthBytes.push(encodedLength & 0xff);
      encodedLength = Math.floor(encodedLength / 256);
    }
    literalHeader = Buffer.from([((59 + lengthBytes.length) << 2), ...lengthBytes]);
  }
  return [lengthPrefix, literalHeader];
}

export function encodeSnappyLiteralBlock(bytes: Buffer): Buffer {
  const [lengthPrefix, literalHeader] = snappyLiteralHeaders(bytes.length);
  return Buffer.concat([lengthPrefix, literalHeader, bytes]);
}

export async function encodeSnappyLiteralBlockAsync(
  bytes: Buffer,
  context: QueryExecutionContext,
): Promise<Buffer> {
  const [lengthPrefix, literalHeader] = snappyLiteralHeaders(bytes.length);
  return concatBuffersCooperatively([lengthPrefix, literalHeader, bytes], context);
}
