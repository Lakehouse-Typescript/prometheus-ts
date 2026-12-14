import { readFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareLabelSets, normalizeLabels, type Label, type LabelMatcher } from '../../model/labels.js';
import { createStoredSample, isNativeHistogramSample, type Sample, type TimeSeries } from '../../model/sample.js';
import { sortCooperatively } from '../../util/sort.js';
import { compareUtf8Strings as compareUtf8 } from '../../util/utf8.js';
import { type PrometheusBlockMeta } from './index-cache.js';
import { parseBlockMeta } from './meta-validation.js';

export type PrometheusBlockTimeRange = Readonly<{
  minTime: number;
  maxTime: number;
}>;

export type PrometheusBlockSelector = Readonly<{
  matchers: readonly LabelMatcher[];
  ranges: readonly PrometheusBlockTimeRange[];
  latestSampleOnly?: boolean;
  seriesRef?: number;
}>;

export async function readPrometheusBlockMeta(directory: string): Promise<PrometheusBlockMeta> {
  const metaBytes = await readFile(join(directory, 'meta.json'));
  return parseBlockMeta(JSON.parse(metaBytes.toString('utf8')) as unknown);
}

export type NormalizedSeries = Readonly<{
  labels: readonly Label[];
  indexLabels: readonly Label[];
  samples: readonly Sample[];
}>;

export function isImmutableStoredSample(sample: Sample): boolean {
  if (!Object.isFrozen(sample)
    || !Object.isFrozen(sample.labels)
    || sample.labels.some((label) => !Object.isFrozen(label))) {return false;}
  if (!isNativeHistogramSample(sample)) {return true;}
  const histogram = sample.histogram;
  const bucketArrays = histogram.representation === 'integer'
    ? [histogram.negativeDeltas, histogram.positiveDeltas]
    : [histogram.negativeCounts, histogram.positiveCounts];
  return Object.isFrozen(histogram)
    && Object.isFrozen(histogram.negativeSpans)
    && histogram.negativeSpans.every((span) => Object.isFrozen(span))
    && Object.isFrozen(histogram.positiveSpans)
    && histogram.positiveSpans.every((span) => Object.isFrozen(span))
    && Object.isFrozen(histogram.customValues)
    && bucketArrays.every((buckets) => Object.isFrozen(buckets));
}

export type ChunkMeta = Readonly<{
  minTime: number;
  maxTime: number;
  ref: bigint;
}>;

export type PostingEntry = {
  name: string;
  value: string;
  refs: number[];
};

export class BinaryWriter {
  private readonly parts: Buffer[] = [];
  private bufferedLength = 0;
  length = 0;

  write(bytes: Buffer): void {
    if (bytes.length === 0) {return;}
    this.parts.push(bytes);
    this.length += bytes.length;
    this.bufferedLength += bytes.length;
  }

  writeByte(value: number): void {
    this.write(Buffer.from([value & 0xff]));
  }

  writeBE32(value: number): void {
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeUInt32BE(value >>> 0);
    this.write(bytes);
  }

  writeBE64(value: bigint): void {
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeBigUInt64BE(BigInt.asUintN(64, value));
    this.write(bytes);
  }

  writeUvarint(value: number | bigint): void {
    let remaining = BigInt(value);
    const bytes: number[] = [];
    while (remaining >= 0x80n) {
      bytes.push(Number(remaining & 0x7fn) | 0x80);
      remaining >>= 7n;
    }
    bytes.push(Number(remaining));
    this.write(Buffer.from(bytes));
  }

  writeVarint(value: number | bigint): void {
    const signed = BigInt(value);
    const encoded = signed >= 0n ? signed << 1n : ((-signed) << 1n) - 1n;
    this.writeUvarint(encoded);
  }

  align(alignment: number): void {
    const remainder = this.length % alignment;
    if (remainder > 0) {this.write(Buffer.alloc(alignment - remainder));}
  }

  get bufferedBytes(): number {
    return this.bufferedLength;
  }

  toBuffer(): Buffer {
    if (this.parts.length === 1) {return this.parts[0]!;}
    return Buffer.concat(this.parts, this.bufferedLength);
  }

  takeBuffer(): Buffer {
    const buffer = this.toBuffer();
    this.parts.length = 0;
    this.bufferedLength = 0;
    return buffer;
  }

  async flushTo(file: FileHandle): Promise<void> {
    if (this.parts.length === 0) {return;}
    await writeBufferFully(file, this.toBuffer());
    this.parts.length = 0;
    this.bufferedLength = 0;
  }

  async writeDirectlyTo(file: FileHandle, bytes: Buffer): Promise<void> {
    await this.flushTo(file);
    if (bytes.length === 0) {return;}
    await writeBufferFully(file, bytes);
    this.length += bytes.length;
  }
}

export async function writeBufferFully(file: FileHandle, buffer: Buffer): Promise<void> {
  if (buffer.length > 0) {await file.writeFile(buffer);}
}

export class BitWriter {
  private readonly bytes: number[] = [];
  private currentByte = 0;
  private bitsInCurrentByte = 0;

  writeBit(value: number): void {
    this.currentByte = (this.currentByte << 1) | (value & 1);
    this.bitsInCurrentByte += 1;
    if (this.bitsInCurrentByte === 8) {
      this.bytes.push(this.currentByte);
      this.currentByte = 0;
      this.bitsInCurrentByte = 0;
    }
  }

  writeBits(value: bigint, count: number): void {
    let remaining = count;
    while (remaining > 0) {
      const bitsToWrite = Math.min(remaining, 8 - this.bitsInCurrentByte);
      const shift = remaining - bitsToWrite;
      const mask = (1n << BigInt(bitsToWrite)) - 1n;
      const nextBits = Number((value >> BigInt(shift)) & mask);
      this.currentByte = (this.currentByte << bitsToWrite) | nextBits;
      this.bitsInCurrentByte += bitsToWrite;
      remaining -= bitsToWrite;
      if (this.bitsInCurrentByte === 8) {
        this.bytes.push(this.currentByte);
        this.currentByte = 0;
        this.bitsInCurrentByte = 0;
      }
    }
  }

  writeBytes(value: Buffer): void {
    if (this.bitsInCurrentByte === 0) {
      for (const byte of value) {this.bytes.push(byte);}
      return;
    }
    for (const byte of value) {this.writeBits(BigInt(byte), 8);}
  }

  toBuffer(): Buffer {
    if (this.bitsInCurrentByte > 0) {
      this.bytes.push(this.currentByte << (8 - this.bitsInCurrentByte));
    }
    return Buffer.from(this.bytes);
  }
}

export class BinaryReader {
  private cursor: number;

  constructor(
    private readonly bytes: Buffer,
    start = 0,
    private readonly end = bytes.length,
  ) {
    this.cursor = start;
  }

  get position(): number {
    return this.cursor;
  }

  get remaining(): number {
    return this.end - this.cursor;
  }

  readByte(): number {
    this.require(1);
    const value = this.bytes[this.cursor]!;
    this.cursor += 1;
    return value;
  }

  readBE32(): number {
    this.require(4);
    const value = this.bytes.readUInt32BE(this.cursor);
    this.cursor += 4;
    return value;
  }

  readBE64(): bigint {
    this.require(8);
    const value = this.bytes.readBigUInt64BE(this.cursor);
    this.cursor += 8;
    return value;
  }

  readBytes(length: number): Buffer {
    this.require(length);
    const value = this.bytes.subarray(this.cursor, this.cursor + length);
    this.cursor += length;
    return value;
  }

  readUvarintBigInt(): bigint {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = this.readByte();
      if (shift === 63n && byte > 1) {throw new TypeError('Unsigned varint exceeds 64 bits');}
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {return value;}
    }
  }

  skipUvarint(): void {
    for (let shift = 0n; ; shift += 7n) {
      const byte = this.readByte();
      if (shift === 63n && byte > 1) {throw new TypeError('Unsigned varint exceeds 64 bits');}
      if ((byte & 0x80) === 0) {return;}
    }
  }

  readUvarintNumber(): number {
    return safeNumber(this.readUvarintBigInt(), 'Unsigned varint');
  }

  readUvarintNumberOrBigInt(): number | bigint {
    let numberValue = 0;
    let bigValue: bigint | undefined;
    for (let shift = 0; shift < 70; shift += 7) {
      const byte = this.readByte();
      if (shift === 63 && byte > 1) {throw new TypeError('Unsigned varint exceeds 64 bits');}
      const digit = byte & 0x7f;
      if (bigValue === undefined) {
        const nextValue = numberValue + digit * (2 ** shift);
        if (Number.isSafeInteger(nextValue)) {numberValue = nextValue;}
        else {bigValue = BigInt(numberValue) + (BigInt(digit) << BigInt(shift));}
      } else {
        bigValue += BigInt(digit) << BigInt(shift);
      }
      if ((byte & 0x80) === 0) {return bigValue ?? numberValue;}
    }
    throw new TypeError('Unsigned varint exceeds 64 bits');
  }

  readVarintBigInt(): bigint {
    const value = this.readUvarintBigInt();
    return (value >> 1n) ^ (-(value & 1n));
  }

  private require(length: number): void {
    if (this.cursor + length > this.end) {throw new TypeError('Unexpected end of binary data');}
  }
}

export class BitReader {
  private cursor = 0;

  constructor(private readonly bytes: Buffer) {}

  readBit(): number {
    if (this.cursor >= this.bytes.length * 8) {throw new TypeError('Unexpected end of XOR chunk');}
    const byte = this.bytes[Math.floor(this.cursor / 8)]!;
    const bit = (byte >> (7 - (this.cursor % 8))) & 1;
    this.cursor += 1;
    return bit;
  }

  readBits(count: number): bigint {
    if (!Number.isSafeInteger(count) || count < 0) {throw new RangeError('Bit count must be a non-negative safe integer');}
    if (this.cursor + count > this.bytes.length * 8) {throw new TypeError('Unexpected end of XOR chunk');}
    let remaining = count;
    let value = 0n;
    while (remaining > 0) {
      const width = Math.min(remaining, 32);
      value = (value << BigInt(width)) | BigInt(this.readNumberBits(width));
      remaining -= width;
    }
    return value;
  }

  readBitsAsNumber(count: number): number {
    if (!Number.isSafeInteger(count) || count < 0 || count > 53) {
      throw new RangeError('Numeric bit count must be between 0 and 53');
    }
    if (this.cursor + count > this.bytes.length * 8) {throw new TypeError('Unexpected end of XOR chunk');}
    return this.readNumberBits(count);
  }

  private readNumberBits(count: number): number {
    let cursor = this.cursor;
    let remaining = count;
    let value = 0;
    while (remaining > 0) {
      const bitOffset = cursor & 7;
      const width = Math.min(remaining, 8 - bitOffset);
      const shift = 8 - bitOffset - width;
      const mask = 0xff >>> (8 - width);
      value = value * (2 ** width) + ((this.bytes[cursor >>> 3]! >>> shift) & mask);
      cursor += width;
      remaining -= width;
    }
    this.cursor = cursor;
    return value;
  }

  readUvarintBigInt(): bigint {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = this.readBitsAsNumber(8);
      if (shift === 63n && byte > 1) {throw new TypeError('Unsigned varint exceeds 64 bits');}
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {return value;}
    }
  }

  readVarintBigInt(): bigint {
    const value = this.readUvarintBigInt();
    return (value >> 1n) ^ (-(value & 1n));
  }
}

export const crc32cTable = (() => {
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
  return (crc32cUpdate(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

export function crc32cUpdate(initial: number, bytes: Buffer, start = 0, end = bytes.length): number {
  let value = initial;
  for (let index = start; index < end; index += 1) {
    value = crc32cTable[(value ^ bytes[index]!) & 0xff]! ^ (value >>> 8);
  }
  return value;
}

export async function crc32cCooperatively(bytes: Buffer): Promise<number> {
  let value = 0xffffffff;
  const checkpointBytes = 1024 * 1024;
  for (let start = 0; start < bytes.length; start += checkpointBytes) {
    const end = Math.min(bytes.length, start + checkpointBytes);
    for (let index = start; index < end; index += 1) {
      value = crc32cTable[(value ^ bytes[index]!) & 0xff]! ^ (value >>> 8);
    }
    if (end < bytes.length) {await yieldToEventLoop();}
  }
  return (value ^ 0xffffffff) >>> 0;
}

export function safeNumber(value: bigint, context: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) {throw new RangeError(`${context} exceeds JavaScript safe integer precision`);}
  return result;
}

export function addSafeNumber(left: number, right: number, context: string): number {
  const result = left + right;
  if (!Number.isSafeInteger(result)) {throw new RangeError(`${context} exceeds JavaScript safe integer precision`);}
  return result;
}

export function addTimestampDelta(previous: number, delta: number | bigint, context: string): number {
  return typeof delta === 'number'
    ? addSafeNumber(previous, delta, context)
    : safeNumber(BigInt(previous) + delta, context);
}

export function verifyChecksum(bytes: Buffer, expected: number, context: string): void {
  const actual = crc32c(bytes);
  verifyChecksumValue(actual, expected, context);
}

export function verifyChecksumValue(actual: number, expected: number, context: string): void {
  if (actual !== expected) {throw new Error(`${context} checksum mismatch: expected ${expected.toString(16)}, got ${actual.toString(16)}`);}
}

export async function verifyChecksumCooperatively(
  bytes: Buffer,
  expected: number,
  context: string,
  checkTimeout?: () => void,
): Promise<void> {
  let value = 0xffffffff;
  const checkpointBytes = 1024 * 1024;
  for (let start = 0; start < bytes.length; start += checkpointBytes) {
    checkTimeout?.();
    const end = Math.min(bytes.length, start + checkpointBytes);
    for (let index = start; index < end; index += 1) {
      value = crc32cTable[(value ^ bytes[index]!) & 0xff]! ^ (value >>> 8);
    }
    if (end < bytes.length) {await yieldToEventLoop();}
    checkTimeout?.();
  }
  const actual = (value ^ 0xffffffff) >>> 0;
  if (actual !== expected) {throw new Error(`${context} checksum mismatch: expected ${expected.toString(16)}, got ${actual.toString(16)}`);}
}

export function encodeUvarint(value: number | bigint): Buffer {
  const writer = new BinaryWriter();
  writer.writeUvarint(value);
  return writer.toBuffer();
}

export function encodeVarint(value: number | bigint): Buffer {
  const writer = new BinaryWriter();
  writer.writeVarint(value);
  return writer.toBuffer();
}

export function sameOrderedLabels(left: readonly Label[], right: readonly Label[]): boolean {
  if (left.length !== right.length) {return false;}
  for (let index = 0; index < left.length; index += 1) {
    const leftLabel = left[index]!;
    const rightLabel = right[index]!;
    if (leftLabel.name !== rightLabel.name || leftLabel.value !== rightLabel.value) {return false;}
  }
  return true;
}

export async function normalizeSeries(
  series: readonly TimeSeries[],
  copySamples = true,
): Promise<readonly NormalizedSeries[]> {
  const normalized: NormalizedSeries[] = [];
  let processedSamples = 0;
  for (const input of series) {
    const labels = normalizeLabels(input.labels);
    const reuseInputSamples = !copySamples && Object.isFrozen(input.samples);
    const copiedSamples: Sample[] = [];
    for (const sample of input.samples) {
      if (!copySamples && !isImmutableStoredSample(sample)) {
        throw new TypeError('Stored block samples and labels must be immutable');
      }
      if (!reuseInputSamples) {copiedSamples.push(copySamples ? createStoredSample(sample) : sample);}
      processedSamples += 1;
      if (processedSamples % 4_096 === 0) {await yieldToEventLoop();}
    }
    const samples = reuseInputSamples ? input.samples : Object.freeze(copiedSamples);
    if (samples.length === 0) {continue;}
    let previousTimestamp: number | undefined;
    let verifiedSamples = 0;
    for (const sample of samples) {
      if (!sameOrderedLabels(sample.labels, labels)) {
        throw new TypeError('Every sample in a block series must use the series label set');
      }
      if (previousTimestamp !== undefined && sample.timestamp <= previousTimestamp) {
        throw new RangeError('Block samples must have strictly increasing timestamps');
      }
      previousTimestamp = sample.timestamp;
      verifiedSamples += 1;
      if (verifiedSamples % 4_096 === 0) {await yieldToEventLoop();}
    }
    const indexLabels = Object.freeze([...labels].sort((left, right) => compareUtf8(left.name, right.name)));
    normalized.push({ labels, indexLabels, samples });
    if (normalized.length % 512 === 0) {await yieldToEventLoop();}
  }
  await sortCooperatively(normalized, (left, right) => compareLabelSets(left.indexLabels, right.indexLabels));

  for (let index = 1; index < normalized.length; index += 1) {
    const previous = normalized[index - 1];
    const current = normalized[index];
    if (previous && current && compareLabelSets(previous.indexLabels, current.indexLabels) === 0) {
      throw new TypeError('A block cannot contain duplicate series label sets');
    }
    if (index % 4_096 === 0) {await yieldToEventLoop();}
  }
  return Object.freeze(normalized);
}
