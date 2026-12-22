import {
  createNativeHistogram,
  type HistogramCounterResetHint,
  type HistogramSpan,
  type NativeHistogram,
  type NativeHistogramSample,
} from '../../model/histogram.js';

export const staleNaNBits = 0x7ff0000000000002n;
export const counterResetBits = Object.freeze({
  unknown: 0b00000000,
  'no-reset': 0b01000000,
  reset: 0b10000000,
  gauge: 0b11000000,
});
export const resetHintByBits: Readonly<
  Record<number, HistogramCounterResetHint>
> = Object.freeze({
  0b00000000: 'unknown',
  0b01000000: 'no-reset',
  0b10000000: 'reset',
  0b11000000: 'gauge',
});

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
    for (let bit = count - 1; bit >= 0; bit -= 1) {
      this.writeBit(Number((value >> BigInt(bit)) & 1n));
    }
  }

  toBuffer(): Buffer {
    if (this.bitsInCurrentByte > 0) {
      this.bytes.push(this.currentByte << (8 - this.bitsInCurrentByte));
    }
    return Buffer.from(this.bytes);
  }
}

export class BitReader {
  private cursor = 0;

  constructor(private readonly bytes: Buffer) {}

  readBit(): number {
    if (this.cursor >= this.bytes.length * 8) {
      throw new TypeError('Unexpected end of histogram chunk');
    }
    const byte = this.bytes[Math.floor(this.cursor / 8)]!;
    const result = (byte >> (7 - (this.cursor % 8))) & 1;
    this.cursor += 1;
    return result;
  }

  readBits(count: number): bigint {
    let value = 0n;
    for (let index = 0; index < count; index += 1) {
      value = (value << 1n) | BigInt(this.readBit());
    }
    return value;
  }

  hasOnlyPadding(): boolean {
    const remaining = this.bytes.length * 8 - this.cursor;
    if (remaining > 7) {
      return false;
    }
    for (let bit = this.cursor; bit < this.bytes.length * 8; bit += 1) {
      if (((this.bytes[Math.floor(bit / 8)]! >> (7 - (bit % 8))) & 1) !== 0) {
        return false;
      }
    }
    return true;
  }

  readVarint(): bigint {
    let value = 0n;
    let shift = 0n;
    while (true) {
      const byte = this.readBits(8);
      if (shift === 63n && byte > 1n) {
        throw new TypeError('Histogram varint exceeds 64 bits');
      }
      value |= (byte & 0x7fn) << shift;
      if ((byte & 0x80n) === 0n) {
        return value;
      }
      shift += 7n;
    }
  }

  readSignedVarint(): bigint {
    const value = this.readVarint();
    return (value >> 1n) ^ -(value & 1n);
  }
}

export type XorWindow = { leading: number; trailing: number };

export function floatBits(value: number): bigint {
  const buffer = Buffer.allocUnsafe(8);
  buffer.writeDoubleBE(value);
  return buffer.readBigUInt64BE();
}

export function numberFromBits(value: bigint): number {
  const buffer = Buffer.allocUnsafe(8);
  buffer.writeBigUInt64BE(BigInt.asUintN(64, value));
  return buffer.readDoubleBE();
}

export function signedRange(value: bigint, bits: number): boolean {
  const half = 1n << BigInt(bits - 1);
  return value >= -(half - 1n) && value <= half;
}

export function writeVarbitInt(writer: BitWriter, value: bigint): void {
  if (value === 0n) {
    writer.writeBit(0);
  } else if (signedRange(value, 3)) {
    writer.writeBits(0b10n, 2);
    writer.writeBits(BigInt.asUintN(3, value), 3);
  } else if (signedRange(value, 6)) {
    writer.writeBits(0b110n, 3);
    writer.writeBits(BigInt.asUintN(6, value), 6);
  } else if (signedRange(value, 9)) {
    writer.writeBits(0b1110n, 4);
    writer.writeBits(BigInt.asUintN(9, value), 9);
  } else if (signedRange(value, 12)) {
    writer.writeBits(0b11110n, 5);
    writer.writeBits(BigInt.asUintN(12, value), 12);
  } else if (signedRange(value, 18)) {
    writer.writeBits(0b111110n, 6);
    writer.writeBits(BigInt.asUintN(18, value), 18);
  } else if (signedRange(value, 25)) {
    writer.writeBits(0b1111110n, 7);
    writer.writeBits(BigInt.asUintN(25, value), 25);
  } else if (signedRange(value, 56)) {
    writer.writeBits(0b11111110n, 8);
    writer.writeBits(BigInt.asUintN(56, value), 56);
  } else {
    writer.writeBits(0xffn, 8);
    writer.writeBits(BigInt.asUintN(64, value), 64);
  }
}

export function writeVarbitUint(writer: BitWriter, value: bigint): void {
  if (value === 0n) {
    writer.writeBit(0);
  } else if (value <= 0x7n) {
    writer.writeBits(0b10n, 2);
    writer.writeBits(value, 3);
  } else if (value <= 0x3fn) {
    writer.writeBits(0b110n, 3);
    writer.writeBits(value, 6);
  } else if (value <= 0x1ffn) {
    writer.writeBits(0b1110n, 4);
    writer.writeBits(value, 9);
  } else if (value <= 0xfffn) {
    writer.writeBits(0b11110n, 5);
    writer.writeBits(value, 12);
  } else if (value <= 0x3ffffn) {
    writer.writeBits(0b111110n, 6);
    writer.writeBits(value, 18);
  } else if (value <= 0x1ff_ffffn) {
    writer.writeBits(0b1111110n, 7);
    writer.writeBits(value, 25);
  } else if (value <= 0xff_ffff_ffff_ffffn) {
    writer.writeBits(0b11111110n, 8);
    writer.writeBits(value, 56);
  } else {
    writer.writeBits(0xffn, 8);
    writer.writeBits(value, 64);
  }
}

export function readVarbitPrefix(
  reader: BitReader,
): Readonly<{ width: number; zero: boolean }> {
  let leadingOnes = 0;
  while (leadingOnes < 8) {
    if (reader.readBit() === 0) {
      break;
    }
    leadingOnes += 1;
  }
  if (leadingOnes === 0) {
    return { width: 0, zero: true };
  }
  const widths = [0, 3, 6, 9, 12, 18, 25, 56, 64];
  const width = widths[leadingOnes]!;
  return { width, zero: false };
}

export function readVarbitUint(reader: BitReader): bigint {
  const prefix = readVarbitPrefix(reader);
  return prefix.zero ? 0n : reader.readBits(prefix.width);
}

export function readVarbitInt(reader: BitReader): bigint {
  const prefix = readVarbitPrefix(reader);
  if (prefix.zero) {
    return 0n;
  }
  const value = reader.readBits(prefix.width);
  if (prefix.width === 64) {
    return BigInt.asIntN(64, value);
  }
  const midpoint = 1n << BigInt(prefix.width - 1);
  return value > midpoint ? value - (1n << BigInt(prefix.width)) : value;
}

export function readXorFloat(
  reader: BitReader,
  previous: bigint,
  window: XorWindow,
): bigint {
  if (reader.readBit() === 0) {
    return previous;
  }
  let leading: number;
  let significantBits: number;
  let trailing: number;
  if (reader.readBit() === 0) {
    leading = window.leading;
    trailing = window.trailing;
    significantBits = 64 - leading - trailing;
  } else {
    leading = Number(reader.readBits(5));
    significantBits = Number(reader.readBits(6));
    if (significantBits === 0) {
      significantBits = 64;
    }
    if (leading + significantBits > 64) {
      throw new TypeError('Invalid histogram float XOR window');
    }
    trailing = 64 - leading - significantBits;
    window.leading = leading;
    window.trailing = trailing;
  }
  if (significantBits < 1 || leading + significantBits + trailing > 64) {
    throw new TypeError('Invalid histogram float XOR width');
  }
  return previous ^ (reader.readBits(significantBits) << BigInt(trailing));
}

export function writeFloat64(writer: BitWriter, value: number): void {
  writer.writeBits(floatBits(value), 64);
}

export function readFloat64(reader: BitReader): number {
  return numberFromBits(reader.readBits(64));
}

export function writeZeroThreshold(writer: BitWriter, threshold: number): void {
  if (threshold === 0) {
    writer.writeBits(0n, 8);
    return;
  }
  const exponent = Math.log2(threshold);
  if (Number.isInteger(exponent) && exponent >= -243 && exponent <= 10) {
    writer.writeBits(BigInt(exponent + 244), 8);
    return;
  }
  writer.writeBits(255n, 8);
  writeFloat64(writer, threshold);
}

export function readZeroThreshold(reader: BitReader): number {
  const tag = Number(reader.readBits(8));
  if (tag === 0) {
    return 0;
  }
  if (tag === 255) {
    return readFloat64(reader);
  }
  return 2 ** (tag - 244);
}

export function writeSpans(
  writer: BitWriter,
  spans: readonly HistogramSpan[],
): void {
  writeVarbitUint(writer, BigInt(spans.length));
  for (const span of spans) {
    writeVarbitUint(writer, BigInt(span.length));
    writeVarbitInt(writer, BigInt(span.offset));
  }
}

export function readSpans(
  reader: BitReader,
  context: string,
): readonly HistogramSpan[] {
  const count = readVarbitUint(reader);
  if (count > 100_000n) {
    throw new RangeError(`${context} span count exceeds the chunk limit`);
  }
  const spans: HistogramSpan[] = [];
  for (let index = 0; index < Number(count); index += 1) {
    const length = readVarbitUint(reader);
    const offset = readVarbitInt(reader);
    if (
      length > 0xffff_ffffn ||
      offset < -(1n << 31n) ||
      offset > (1n << 31n) - 1n
    ) {
      throw new RangeError(`${context} span value is outside its wire range`);
    }
    spans.push(
      Object.freeze({ offset: Number(offset), length: Number(length) }),
    );
  }
  return Object.freeze(spans);
}

export function writeCustomValues(
  writer: BitWriter,
  values: readonly number[],
): void {
  writeVarbitUint(writer, BigInt(values.length));
  for (const value of values) {
    const scaled = value * 1_000;
    if (scaled >= 0 && scaled <= 33_554_430 && Number.isInteger(scaled)) {
      writeVarbitUint(writer, BigInt(scaled) + 1n);
    } else {
      writer.writeBit(0);
      writeFloat64(writer, value);
    }
  }
}

export function readCustomValues(
  reader: BitReader,
  schema: number,
  legacy = false,
): readonly number[] {
  if (schema !== -53) {
    return Object.freeze([]);
  }
  const count = readVarbitUint(reader);
  if (count > 1_000_000n) {
    throw new RangeError(
      'Histogram chunk custom boundary count exceeds the limit',
    );
  }
  const values: number[] = [];
  for (let index = 0; index < Number(count); index += 1) {
    if (legacy) {
      if (reader.readBit() === 0) {values.push(readFloat64(reader)); continue;}
      const value = readVarbitUint(reader);
      if (value === 0n) {
        throw new TypeError('Invalid compact custom boundary');
      }
      values.push(Number(value - 1n) / 1_000);
    } else {
      const value = readVarbitUint(reader);
      values.push(value === 0n
        ? readFloat64(reader) : Number(value - 1n) / 1_000);
    }
  }
  return Object.freeze(values);
}

export function bitWriterVarint(writer: BitWriter, value: bigint): void {
  let encoded = (value << 1n) ^ (value >> 63n);
  for (let index = 0; index < 10; index += 1) {
    if (encoded < 0x80n) {
      writer.writeBits(encoded, 8);
      return;
    }
    writer.writeBits((encoded & 0x7fn) | 0x80n, 8);
    encoded >>= 7n;
  }
  throw new RangeError('Histogram timestamp varint exceeds 64 bits');
}

export function writeHistogramLayout(
  writer: BitWriter,
  histogram: NativeHistogram,
): void {
  writeZeroThreshold(writer, histogram.zeroThreshold);
  writeVarbitInt(writer, BigInt(histogram.schema));
  writeSpans(writer, histogram.positiveSpans);
  writeSpans(writer, histogram.negativeSpans);
  if (histogram.schema === -53) {
    writeCustomValues(writer, histogram.customValues);
  }
}

export function histogramForChunk(
  sample: NativeHistogramSample,
): NativeHistogram {
  const sourceHistogram = createNativeHistogram(sample.histogram);
  return sample.stale
    ? createNativeHistogram(
        sourceHistogram.representation === 'integer'
          ? {
              representation: 'integer',
              schema: 0,
              count: 0n,
              sum: Number.NaN,
              zeroCount: 0n,
              zeroThreshold: 0,
              positiveSpans: [],
              negativeSpans: [],
              customValues: [],
              positiveDeltas: [],
              negativeDeltas: [],
              counterResetHint: sourceHistogram.counterResetHint,
            }
          : {
              representation: 'float',
              schema: 0,
              count: 0,
              sum: Number.NaN,
              zeroCount: 0,
              zeroThreshold: 0,
              positiveSpans: [],
              negativeSpans: [],
              customValues: [],
              positiveCounts: [],
              negativeCounts: [],
              counterResetHint: sourceHistogram.counterResetHint,
            },
      )
    : sourceHistogram;
}

export function sameHistogramLayout(
  left: NativeHistogram,
  right: NativeHistogram,
): boolean {
  const spansEqual = (
    first: readonly HistogramSpan[],
    second: readonly HistogramSpan[],
  ): boolean =>
    first.length === second.length &&
    first.every((span, index) => {
      const candidate = second[index]!;
      return (
        span.offset === candidate.offset && span.length === candidate.length
      );
    });
  return (
    left.representation === right.representation &&
    left.schema === right.schema &&
    Object.is(left.zeroThreshold, right.zeroThreshold) &&
    spansEqual(left.positiveSpans, right.positiveSpans) &&
    spansEqual(left.negativeSpans, right.negativeSpans) &&
    left.customValues.length === right.customValues.length &&
    left.customValues.every((value, index) =>
      Object.is(value, right.customValues[index]),
    )
  );
}

export function writeXorFloat(
  writer: BitWriter,
  value: bigint,
  previous: bigint,
  window: XorWindow,
): void {
  const difference = value ^ previous;
  if (difference === 0n) {
    writer.writeBit(0);
    return;
  }
  let leading = 0;
  for (
    let bit = 63n;
    bit >= 0n && ((difference >> bit) & 1n) === 0n;
    bit -= 1n
  ) {
    leading += 1;
  }
  let trailing = 0;
  for (
    let bit = 0n;
    bit < 64n && ((difference >> bit) & 1n) === 0n;
    bit += 1n
  ) {
    trailing += 1;
  }
  if (leading >= 32) {
    leading = 31;
  }
  if (
    window.leading !== 0xff &&
    leading >= window.leading &&
    trailing >= window.trailing
  ) {
    writer.writeBits(0b10n, 2);
    writer.writeBits(
      difference >> BigInt(window.trailing),
      64 - window.leading - window.trailing,
    );
    return;
  }
  const significantBits = 64 - leading - trailing;
  window.leading = leading;
  window.trailing = trailing;
  writer.writeBits(0b11n, 2);
  writer.writeBits(BigInt(leading), 5);
  writer.writeBits(BigInt(significantBits === 64 ? 0 : significantBits), 6);
  writer.writeBits(difference >> BigInt(trailing), significantBits);
}

export function spanCount(spans: readonly HistogramSpan[]): number {
  return spans.reduce((total, span) => total + span.length, 0);
}
