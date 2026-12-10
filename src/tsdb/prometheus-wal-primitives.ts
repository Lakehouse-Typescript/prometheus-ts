import { normalizeLabels, type Label } from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import type { StoredMetricMetadata } from '../model/metadata.js';
import type { Sample } from '../model/sample.js';
import { zstdDecompressSync } from 'node:zlib';

export const pageSize = 32 * 1024;
export const fragmentHeaderSize = 7;
export const defaultSegmentSize = 128 * 1024 * 1024;
export const metadataSourcesFilename = 'metadata-sources.json';
export const walGenerationFilename = '.prometheus-ts-generation';
export const staleNaNBits = 0x7ff0000000000002n;
export const uint64Max = (1n << 64n) - 1n;
export const int64Min = -(1n << 63n);
export const int64Max = (1n << 63n) - 1n;

export function segmentName(index: number): string {
  return String(index).padStart(8, '0');
}

export type NativeWalReplay = Readonly<{
  replay: readonly Sample[];
  replayExemplars: readonly Exemplar[];
  replayMetadata: readonly StoredMetricMetadata[];
}>;

export type RefSample = Readonly<{
  ref: bigint;
  sample: Sample;
}>;

export type RefExemplar = Readonly<{
  ref: bigint;
  exemplar: Exemplar;
}>;

export type DeletionInterval = Readonly<{
  start: number;
  end: number;
}>;

export type NativeReadResult = NativeWalReplay & Readonly<{
  seriesRefs: ReadonlyMap<string, bigint>;
  seriesLabels: ReadonlyMap<bigint, readonly Label[]>;
  nextSeriesRef: bigint;
  lastSegmentIndex: number;
  repair?: Readonly<{ path: string; size: number; segmentIndex?: number; reason?: string }>;
}>;

export type ExtractedWalRecords = Readonly<{
  records: readonly Buffer[];
  recordStarts: readonly number[];
  recordEnds: readonly number[];
  validSize: number;
  corruption?: string;
}>;

export class PrometheusWalCorruptionError extends Error {
  constructor(readonly path: string, readonly offset: number, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Prometheus WAL corruption in ${path} at byte ${offset}: ${detail}`, { cause });
    this.name = 'PrometheusWalCorruptionError';
  }
}

export class BufferEncoder {
  private readonly chunks: Buffer[] = [];
  private length = 0;

  byte(value: number): void {
    const buffer = Buffer.from([value & 0xff]);
    this.chunks.push(buffer);
    this.length += 1;
  }

  bytes(value: Buffer): void {
    this.chunks.push(value);
    this.length += value.length;
  }

  uvarint(value: number | bigint): void {
    let remaining = typeof value === 'bigint' ? value : BigInt(value);
    if (remaining < 0n || remaining > uint64Max) {throw new RangeError('WAL unsigned varint is outside uint64 range');}
    const buffer = Buffer.allocUnsafe(10);
    let offset = 0;
    while (remaining >= 0x80n) {
      buffer[offset] = Number((remaining & 0x7fn) | 0x80n);
      remaining >>= 7n;
      offset += 1;
    }
    buffer[offset] = Number(remaining);
    this.bytes(buffer.subarray(0, offset + 1));
  }

  varint(value: number | bigint): void {
    const signed = typeof value === 'bigint' ? value : BigInt(value);
    if (signed < int64Min || signed > int64Max) {throw new RangeError('WAL signed varint is outside int64 range');}
    this.uvarint(BigInt.asUintN(64, (signed << 1n) ^ (signed >> 63n)));
  }

  be64(integer: bigint): void {
    if (integer < 0n || integer > uint64Max) {throw new RangeError('WAL reference is outside uint64 range');}
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeBigUInt64BE(integer);
    this.bytes(buffer);
  }

  be64Signed(integer: bigint): void {
    if (integer < int64Min || integer > int64Max) {throw new RangeError('WAL timestamp is outside int64 range');}
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeBigInt64BE(integer);
    this.bytes(buffer);
  }

  float(value: number): void {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeDoubleBE(value);
    this.bytes(buffer);
  }

  floatBits(value: number, bits?: bigint): void {
    const buffer = Buffer.allocUnsafe(8);
    if (bits === undefined) {buffer.writeDoubleBE(value);}
    else {buffer.writeBigUInt64BE(bits);}
    this.bytes(buffer);
  }

  string(value: string): void {
    const bytes = Buffer.from(value, 'utf8');
    this.uvarint(bytes.length);
    this.bytes(bytes);
  }

  labelSet(labels: readonly Label[]): void {
    this.uvarint(labels.length);
    for (const label of labels) {
      this.string(label.name);
      this.string(label.value);
    }
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks, this.length);
  }
}

export class BufferDecoder {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  get remaining(): number {
    return this.buffer.length - this.offset;
  }

  byte(): number {
    this.ensure(1);
    const value = this.buffer[this.offset];
    this.offset += 1;
    return value!;
  }

  be64(): bigint {
    this.ensure(8);
    const value = this.buffer.readBigUInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  be64Signed(): bigint {
    this.ensure(8);
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  float(): number {
    this.ensure(8);
    const value = this.buffer.readDoubleBE(this.offset);
    this.offset += 8;
    return value;
  }

  floatBits(): bigint {
    this.ensure(8);
    const value = this.buffer.readBigUInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  uvarint(): bigint {
    let value = 0n;
    for (let shift = 0n; shift < 63n; shift += 7n) {
      const next = this.byte();
      value |= BigInt(next & 0x7f) << shift;
      if ((next & 0x80) === 0) {return value;}
    }
    const last = this.byte();
    if (last > 1) {throw new TypeError('WAL unsigned varint exceeds 64 bits');}
    return value | (BigInt(last) << 63n);
  }

  varint(): bigint {
    const value = this.uvarint();
    return (value >> 1n) ^ (-(value & 1n));
  }

  safeUvarint(context: string): number {
    const value = this.uvarint();
    const result = Number(value);
    if (!Number.isSafeInteger(result)) {throw new RangeError(context + ' exceeds JavaScript safe integer precision');}
    return result;
  }

  safeVarint(context: string): number {
    const value = this.varint();
    const result = Number(value);
    if (!Number.isSafeInteger(result)) {throw new RangeError(context + ' exceeds JavaScript safe integer precision');}
    return result;
  }

  string(): string {
    const length = this.safeUvarint('WAL string length');
    this.ensure(length);
    const value = this.buffer.subarray(this.offset, this.offset + length).toString('utf8');
    this.offset += length;
    return value;
  }

  labelSet(): readonly Label[] {
    const count = this.safeUvarint('WAL label count');
    if (count > 1_000_000) {throw new RangeError('WAL label count is too large');}
    const labels: Label[] = [];
    for (let index = 0; index < count; index += 1) {labels.push({ name: this.string(), value: this.string() });}
    return normalizeLabels(labels);
  }

  private ensure(length: number): void {
    if (length > this.remaining) {throw new RangeError('WAL record ended before all fields were read');}
  }
}

const crc32cTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (value >>> 1) ^ 0x82f63b78 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32c(bytes: Buffer): number {
  let value = 0xffffffff;
  for (const byte of bytes) {value = crc32cTable[(value ^ byte) & 0xff]! ^ (value >>> 8);}
  return (value ^ 0xffffffff) >>> 0;
}

export function toSafeTimestamp(value: bigint, context: string): number {
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp)) {throw new RangeError(context + ' is outside JavaScript safe integer precision');}
  return timestamp;
}

export function floatFromBits(bits: bigint): number {
  const buffer = Buffer.allocUnsafe(8);
  buffer.writeBigUInt64BE(bits);
  return buffer.readDoubleBE();
}

export function decodeSnappy(input: Buffer): Buffer {
  const decoder = new BufferDecoder(input);
  const expectedLength = decoder.safeUvarint('Snappy output length');
  if (expectedLength > 1024 * 1024 * 1024) {throw new RangeError('Snappy output exceeds the WAL record size limit');}
  const output = Buffer.allocUnsafe(expectedLength);
  let inputOffset = input.length - decoder.remaining;
  let outputOffset = 0;
  const readLittleEndian = (length: number): number => {
    if (inputOffset + length > input.length) {throw new RangeError('Truncated Snappy copy offset');}
    let value = 0;
    for (let index = 0; index < length; index += 1) {value += input[inputOffset + index]! * (2 ** (8 * index));}
    inputOffset += length;
    return value;
  };
  while (inputOffset < input.length && outputOffset < expectedLength) {
    const tag = input[inputOffset]!;
    inputOffset += 1;
    const kind = tag & 0x03;
    if (kind === 0) {
      let length = tag >>> 2;
      if (length < 60) {length += 1;}
      else {
        const byteCount = length - 59;
        length = readLittleEndian(byteCount) + 1;
      }
      if (inputOffset + length > input.length || outputOffset + length > expectedLength) {
        throw new RangeError('Snappy literal exceeds its declared length');
      }
      input.copy(output, outputOffset, inputOffset, inputOffset + length);
      inputOffset += length;
      outputOffset += length;
      continue;
    }

    let length: number;
    let copyOffset: number;
    if (kind === 1) {
      if (inputOffset >= input.length) {throw new RangeError('Truncated Snappy copy offset');}
      length = 4 + ((tag >>> 2) & 0x07);
      copyOffset = ((tag & 0xe0) << 3) | input[inputOffset]!;
      inputOffset += 1;
    } else if (kind === 2) {
      length = 1 + (tag >>> 2);
      copyOffset = readLittleEndian(2);
    } else {
      length = 1 + (tag >>> 2);
      copyOffset = readLittleEndian(4);
    }
    if (copyOffset <= 0 || copyOffset > outputOffset || outputOffset + length > expectedLength) {
      throw new RangeError('Invalid Snappy back-reference');
    }
    for (let index = 0; index < length; index += 1) {
      output[outputOffset + index] = output[outputOffset + index - copyOffset]!;
    }
    outputOffset += length;
  }
  if (outputOffset !== expectedLength || inputOffset !== input.length) {throw new TypeError('Invalid Snappy record length');}
  return output;
}

export function decompressRecord(input: Buffer, compression: number): Buffer {
  if (compression === 0) {return input;}
  if (compression === 0x08) {return decodeSnappy(input);}
  if (compression === 0x10) {return zstdDecompressSync(input);}
  throw new TypeError('WAL record uses conflicting compression flags');
}

