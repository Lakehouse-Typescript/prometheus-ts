import { randomBytes } from 'node:crypto';
import { isNativeHistogramSample, type FloatSample, type Sample, type TimeSeries } from '../../model/sample.js';
import type { NativeHistogram, NativeHistogramSample } from '../../model/histogram.js';
import { leadingZeros, trailingZeros } from '../xor-bits.js';
import { crockfordBase32, staleNaNBits, PROMETHEUS_MAX_CHUNK_SAMPLES, maxPrometheusHistogramChunkBytes } from './index-cache.js';
import { BitWriter, encodeVarint, encodeUvarint } from './binary-format.js';

const floatBitsBuffer = new ArrayBuffer(8);
const floatBitsView = new DataView(floatBitsBuffer);

export function makeUlid(timestamp: number): string {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp >= 2 ** 48) {
    throw new RangeError('Block creation time must fit the ULID timestamp range');
  }
  const random = BigInt(`0x${randomBytes(10).toString('hex')}`);
  let value = (BigInt(timestamp) << 80n) | random;
  const result = Array.from({ length: 26 }, () => '0');
  for (let index = result.length - 1; index >= 0; index -= 1) {
    const digit = Number(value & 0x1fn);
    result[index] = crockfordBase32[digit]!;
    value >>= 5n;
  }
  return result.join('');
}

export function floatBits(sample: FloatSample): bigint {
  if (sample.stale) {return staleNaNBits;}
  floatBitsView.setFloat64(0, sample.value, false);
  return floatBitsView.getBigUint64(0, false);
}

export function inXorDeltaRange(value: bigint, bits: number): boolean {
  const half = 1n << BigInt(bits - 1);
  return value >= -(half - 1n) && value <= half;
}

export function inSignedBitRange(value: bigint, bits: number): boolean {
  const half = 1n << BigInt(bits - 1);
  return value >= -half && value < half;
}

export function encodeXorChunk(samples: readonly FloatSample[]): Buffer {
  if (samples.length === 0 || samples.length > 0xffff) {throw new RangeError('XOR chunks require 1 to 65535 samples');}
  const stream = new BitWriter();
  let previousTimestamp = 0n;
  let previousDelta = 0n;
  let previousValue = 0n;
  let leading = 0xff;
  let trailing = 0;

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    if (!sample) {throw new TypeError('XOR chunk contains a missing sample');}
    const value = floatBits(sample);
    const timestamp = BigInt(sample.timestamp);
    if (index === 0) {
      stream.writeBytes(encodeVarint(timestamp));
      stream.writeBits(value, 64);
    } else {
      const delta = timestamp - previousTimestamp;
      if (index === 1) {
        stream.writeBytes(encodeUvarint(delta));
      } else {
        const deltaOfDelta = delta - previousDelta;
        if (deltaOfDelta === 0n) {
          stream.writeBit(0);
        } else if (inXorDeltaRange(deltaOfDelta, 14)) {
          stream.writeBits(0b10n, 2);
          stream.writeBits(BigInt.asUintN(14, deltaOfDelta), 14);
        } else if (inXorDeltaRange(deltaOfDelta, 17)) {
          stream.writeBits(0b110n, 3);
          stream.writeBits(BigInt.asUintN(17, deltaOfDelta), 17);
        } else if (inXorDeltaRange(deltaOfDelta, 20)) {
          stream.writeBits(0b1110n, 4);
          stream.writeBits(BigInt.asUintN(20, deltaOfDelta), 20);
        } else {
          stream.writeBits(0b1111n, 4);
          stream.writeBits(BigInt.asUintN(64, deltaOfDelta), 64);
        }
      }

      const difference = value ^ previousValue;
      if (difference === 0n) {
        stream.writeBit(0);
      } else {
        stream.writeBit(1);
        let nextLeading = leadingZeros(difference);
        const nextTrailing = trailingZeros(difference);
        if (nextLeading >= 32) {nextLeading = 31;}
        if (leading !== 0xff && nextLeading >= leading && nextTrailing >= trailing) {
          stream.writeBit(0);
          stream.writeBits(difference >> BigInt(trailing), 64 - leading - trailing);
        } else {
          leading = nextLeading;
          trailing = nextTrailing;
          const significantBits = 64 - leading - trailing;
          stream.writeBit(1);
          stream.writeBits(BigInt(leading), 5);
          stream.writeBits(BigInt(significantBits), 6);
          stream.writeBits(difference >> BigInt(trailing), significantBits);
        }
      }
      previousDelta = delta;
    }
    previousTimestamp = timestamp;
    previousValue = value;
  }

  const encodedStream = stream.toBuffer();
  const output = Buffer.allocUnsafe(2 + encodedStream.length);
  output.writeUInt16BE(samples.length, 0);
  encodedStream.copy(output, 2);
  return output;
}

export function writeVarbitInt(writer: BitWriter, value: bigint): void {
  if (value === 0n) {
    writer.writeBit(0);
  } else {
    const widths = [3, 6, 9, 12, 18, 25, 56];
    const selectedIndex = widths.findIndex((candidate) => inSignedBitRange(value, candidate));
    const width = widths[selectedIndex]!;
    const prefixLength = Math.min(selectedIndex + 2, 8);
    const prefix = ((1n << BigInt(prefixLength - 1)) - 1n) << 1n;
    writer.writeBits(prefix, prefixLength);
    writer.writeBits(BigInt.asUintN(width, value), width);
  }
}

export function writeXor2Window(
  writer: BitWriter,
  difference: bigint,
  window: { leading: number; trailing: number },
): void {
  let leading = leadingZeros(difference);
  if (leading >= 32) {leading = 31;}
  const trailing = trailingZeros(difference);
  window.leading = leading;
  window.trailing = trailing;
  const significantBits = 64 - leading - trailing;
  writer.writeBits(BigInt(leading), 5);
  writer.writeBits(BigInt(significantBits === 64 ? 0 : significantBits), 6);
  writer.writeBits(difference >> BigInt(trailing), significantBits);
}

export function writeXor2Value(
  writer: BitWriter,
  value: bigint,
  previous: bigint,
  window: { leading: number; trailing: number },
): void {
  if (value === staleNaNBits) {
    writer.writeBits(0b111n, 3);
    return;
  }
  const difference = value ^ previous;
  if (difference === 0n) {
    writer.writeBit(0);
    return;
  }
  const leading = leadingZeros(difference);
  const trailing = trailingZeros(difference);
  if (window.leading !== 0xff && leading >= window.leading && trailing >= window.trailing) {
    writer.writeBits(0b10n, 2);
    writer.writeBits(difference >> BigInt(window.trailing), 64 - window.leading - window.trailing);
    return;
  }
  writer.writeBits(0b110n, 3);
  writeXor2Window(writer, difference, window);
}

function encodeXor2DeltaOfDelta(
  stream: BitWriter,
  deltaOfDelta: bigint,
  value: bigint,
  previousValue: bigint,
  window: { leading: number; trailing: number },
): void {
  if (deltaOfDelta === 0n) {
    if (value === staleNaNBits) {
      stream.writeBits(0b11111n, 5);
    } else {
      const difference = value ^ previousValue;
      if (difference === 0n) {
        stream.writeBit(0);
      } else {
        stream.writeBits(0b10n, 2);
        const leading = leadingZeros(difference);
        const trailing = trailingZeros(difference);
        if (window.leading !== 0xff && leading >= window.leading && trailing >= window.trailing) {
          stream.writeBit(0);
          stream.writeBits(difference >> BigInt(window.trailing), 64 - window.leading - window.trailing);
        } else {
          stream.writeBit(1);
          writeXor2Window(stream, difference, window);
        }
      }
    }
    return;
  }

  let width = 0;
  let prefix = 0n;
  if (inSignedBitRange(deltaOfDelta, 13)) {
    width = 13;
    prefix = 0b110n;
  } else if (inSignedBitRange(deltaOfDelta, 20)) {
    width = 20;
    prefix = 0b1110n;
  }
  if (width > 0) {
    stream.writeBits(prefix, width === 13 ? 3 : 4);
    stream.writeBits(BigInt.asUintN(width, deltaOfDelta), width);
  } else {
    stream.writeBits(0b11110n, 5);
    stream.writeBits(BigInt.asUintN(64, deltaOfDelta), 64);
  }
  writeXor2Value(stream, value, previousValue, window);
}

export function encodeXor2Chunk(samples: readonly FloatSample[]): Buffer {
  if (samples.length === 0 || samples.length > 0xffff) {throw new RangeError('XOR2 chunks require 1 to 65535 samples');}
  const stream = new BitWriter();
  let previousTimestamp = 0n;
  let previousDelta = 0n;
  let previousValue = 0n;
  const window = { leading: 0xff, trailing: 0 };
  let currentStartTimestamp = 0n;
  let previousStartDifference = 0n;
  let firstStartKnown = false;
  let firstStartChangeOn = 0;

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    if (!sample) {throw new TypeError('XOR2 chunk contains a missing sample');}
    const timestamp = BigInt(sample.timestamp);
    const value = floatBits(sample);
    const startTimestamp = BigInt(sample.startTimestamp ?? 0);
    if (index === 0) {
      stream.writeBytes(encodeVarint(timestamp));
      stream.writeBits(value, 64);
      if (startTimestamp !== 0n) {
        stream.writeBytes(encodeVarint(timestamp - startTimestamp));
        firstStartKnown = true;
      }
      currentStartTimestamp = startTimestamp;
    } else if (index === 1) {
      const delta = timestamp - previousTimestamp;
      if (delta <= 0n) {throw new RangeError('XOR2 timestamps must be strictly increasing');}
      stream.writeBytes(encodeUvarint(delta));
      writeXor2Value(stream, value, previousValue, window);
      if (startTimestamp !== currentStartTimestamp) {
        firstStartChangeOn = index;
        previousStartDifference = previousTimestamp - startTimestamp;
        writeVarbitInt(stream, previousStartDifference);
      }
      previousDelta = delta;
      currentStartTimestamp = startTimestamp;
    } else {
      const delta = timestamp - previousTimestamp;
      if (delta <= 0n) {throw new RangeError('XOR2 timestamps must be strictly increasing');}
      const deltaOfDelta = delta - previousDelta;
      encodeXor2DeltaOfDelta(stream, deltaOfDelta, value, previousValue, window);
      previousDelta = delta;
      const startDifference = previousTimestamp - startTimestamp;
      if (firstStartChangeOn === 0) {
        if (startTimestamp !== currentStartTimestamp) {
          firstStartChangeOn = index;
          writeVarbitInt(stream, startDifference);
          previousStartDifference = startDifference;
        }
      } else {
        writeVarbitInt(stream, startDifference - previousStartDifference);
        previousStartDifference = startDifference;
      }
      currentStartTimestamp = startTimestamp;
    }
    previousTimestamp = timestamp;
    if (value !== staleNaNBits) {previousValue = value;}
  }

  const encodedStream = stream.toBuffer();
  const output = Buffer.allocUnsafe(3 + encodedStream.length);
  output.writeUInt16BE(samples.length, 0);
  output[2] = (firstStartKnown ? 0x80 : 0) | firstStartChangeOn;
  encodedStream.copy(output, 3);
  return output;
}

export function encodePrometheusXorChunk(samples: readonly FloatSample[]): Buffer {
  return encodeXorChunk(samples);
}

export function encodePrometheusXor2Chunk(samples: readonly FloatSample[]): Buffer {
  return encodeXor2Chunk(samples);
}

export function sameNativeHistogramLayout(left: NativeHistogram, right: NativeHistogram): boolean {
  const spansEqual = (first: NativeHistogram['positiveSpans'], second: NativeHistogram['positiveSpans']): boolean =>
    first.length === second.length && first.every((span, index) => {
      const candidate = second[index]!;
      return span.offset === candidate.offset && span.length === candidate.length;
    });
  return left.representation === right.representation
    && left.schema === right.schema
    && Object.is(left.zeroThreshold, right.zeroThreshold)
    && spansEqual(left.positiveSpans, right.positiveSpans)
    && spansEqual(left.negativeSpans, right.negativeSpans)
    && left.customValues.length === right.customValues.length
    && left.customValues.every((value, index) => Object.is(value, right.customValues[index]));
}

export function canAppendNativeHistogramChunk(
  first: NativeHistogramSample,
  previous: NativeHistogramSample,
  next: NativeHistogramSample,
): boolean {
  if (first.histogram.representation !== next.histogram.representation
    || first.histogram.counterResetHint !== next.histogram.counterResetHint
    || (first.startTimestamp !== undefined) !== (next.startTimestamp !== undefined)
    || (previous.stale && !next.stale)) {return false;}
  if (next.stale) {return true;}
  if (first.stale
    || !sameNativeHistogramLayout(first.histogram, next.histogram)) {
    return false;
  }
  if (next.histogram.counterResetHint === 'gauge') {return true;}
  return next.histogram.counterResetHint !== 'reset'
    && !histogramCountsDecreased(previous.histogram, next.histogram);
}

function integerBucketsDecreased(
  previous: readonly bigint[], next: readonly bigint[],
): boolean {
  if (previous.length !== next.length) {return true;}
  let previousCount = 0n;
  let nextCount = 0n;
  for (let index = 0; index < previous.length; index += 1) {
    previousCount += previous[index]!;
    nextCount += next[index]!;
    if (nextCount < previousCount) {return true;}
  }
  return false;
}

function histogramCountsDecreased(
  previous: NativeHistogram, next: NativeHistogram,
): boolean {
  if (next.count < previous.count || next.zeroCount < previous.zeroCount) {
    return true;
  }
  if (previous.representation === 'integer'
    && next.representation === 'integer') {
    return integerBucketsDecreased(previous.negativeDeltas, next.negativeDeltas)
      || integerBucketsDecreased(previous.positiveDeltas, next.positiveDeltas);
  }
  if (previous.representation === 'float' && next.representation === 'float') {
    const decreased = (before: readonly number[], after: readonly number[]) =>
      before.length !== after.length
      || after.some((count, index) => count < before[index]!);
    return decreased(previous.negativeCounts, next.negativeCounts)
      || decreased(previous.positiveCounts, next.positiveCounts);
  }
  return true;
}

export function estimateNativeHistogramChunkLayoutBytes(sample: NativeHistogramSample): number {
  if (sample.stale) {return 32;}
  return 32
    + (sample.histogram.positiveSpans.length + sample.histogram.negativeSpans.length) * 18
    + sample.histogram.customValues.length * 10;
}

export function estimateNativeHistogramSampleBytes(sample: NativeHistogramSample): number {
  const startTimestampBytes = sample.startTimestamp === undefined ? 0 : 10;
  if (sample.stale) {return 64 + startTimestampBytes;}
  const bucketCount = sample.histogram.positiveSpans.reduce((total, span) => total + span.length, 0)
    + sample.histogram.negativeSpans.reduce((total, span) => total + span.length, 0);
  const bucketBytes = sample.histogram.representation === 'integer' ? 9 : 10;
  return 64 + startTimestampBytes + bucketCount * bucketBytes;
}

export function prometheusChunkEnd(samples: readonly Sample[], start: number): number {
  const sample = samples[start];
  if (!sample) {return start + 1;}
  let end = start + 1;
  if (isNativeHistogramSample(sample)) {
    let previous = sample;
    let estimatedBytes = estimateNativeHistogramChunkLayoutBytes(sample) + estimateNativeHistogramSampleBytes(sample);
    while (end < samples.length && end - start < PROMETHEUS_MAX_CHUNK_SAMPLES) {
      const next = samples[end];
      if (!next || !isNativeHistogramSample(next) || !canAppendNativeHistogramChunk(sample, previous, next)) {break;}
      const nextSampleBytes = estimateNativeHistogramSampleBytes(next);
      if (estimatedBytes + nextSampleBytes > maxPrometheusHistogramChunkBytes) {break;}
      estimatedBytes += nextSampleBytes;
      previous = next;
      end += 1;
    }
    return end;
  }
  while (end < samples.length && end - start < PROMETHEUS_MAX_CHUNK_SAMPLES) {
    const next = samples[end];
    if (!next || isNativeHistogramSample(next)) {break;}
    end += 1;
  }
  return end;
}

export function* prometheusSampleChunks(samples: readonly Sample[]): IterableIterator<readonly Sample[]> {
  for (let start = 0; start < samples.length;) {
    const end = prometheusChunkEnd(samples, start);
    yield samples.slice(start, end);
    start = end;
  }
}

export function countPrometheusChunks(series: Iterable<TimeSeries>): number {
  let chunkCount = 0;
  for (const item of series) {
    for (let start = 0; start < item.samples.length;) {
      if (!item.samples[start]) {
        start += 1;
        continue;
      }
      chunkCount += 1;
      start = prometheusChunkEnd(item.samples, start);
    }
  }
  return chunkCount;
}
