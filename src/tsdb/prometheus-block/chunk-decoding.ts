import { readFileSync, readSync } from 'node:fs';
import { readFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type Label } from '../../model/labels.js';
import { createSample, type Sample } from '../../model/sample.js';
import { decodeNativeHistogramChunkSamples } from '../histogram-chunk.js';
import { BitReader, safeNumber, verifyChecksum, BinaryReader } from './binary-format.js';
import { staleNaNBits } from './index-cache.js';
import { type TombstoneInterval } from './index-reading.js';

const floatValueBitsView = new DataView(new ArrayBuffer(8));

export function readXorValue(reader: BitReader, current: bigint, window: { leading: number; trailing: number }): bigint {
  if (reader.readBit() === 0) {return current;}
  if (reader.readBit() === 0) {
    if (window.leading === 0xff) {throw new TypeError('XOR chunk reuses an uninitialized value window');}
    const width = 64 - window.leading - window.trailing;
    return current ^ (reader.readBits(width) << BigInt(window.trailing));
  }
  const leading = reader.readBitsAsNumber(5);
  let significantBits = reader.readBitsAsNumber(6);
  if (significantBits === 0) {significantBits = 64;}
  if (leading + significantBits > 64) {throw new TypeError('Invalid XOR value window');}
  window.leading = leading;
  window.trailing = 64 - leading - significantBits;
  return current ^ (reader.readBits(significantBits) << BigInt(window.trailing));
}

export function floatFromBits(bits: bigint): number {
  floatValueBitsView.setBigUint64(0, BigInt.asUintN(64, bits), false);
  return floatValueBitsView.getFloat64(0, false);
}

export function* decodeXorChunkSamples(data: Buffer, labels: readonly Label[]): Generator<Sample> {
  if (data.length < 2) {throw new TypeError('XOR chunk is shorter than its sample count');}
  const count = data.readUInt16BE(0);
  if (count === 0) {throw new TypeError('XOR chunk contains no samples');}
  const reader = new BitReader(data.subarray(2));
  let timestamp = 0n;
  let delta = 0n;
  let value = 0n;
  const window = { leading: 0xff, trailing: 0 };
  for (let index = 0; index < count; index += 1) {
    if (index === 0) {
      timestamp = reader.readVarintBigInt();
      value = reader.readBits(64);
    } else if (index === 1) {
      delta = reader.readUvarintBigInt();
      if (delta <= 0n) {
        throw new TypeError('XOR chunk timestamps are not increasing');
      }
      timestamp += delta;
      value = readXorValue(reader, value, window);
    } else {
      let prefix = 0;
      for (let bitCount = 0; bitCount < 4; bitCount += 1) {
        const bit = reader.readBit();
        prefix = (prefix << 1) | bit;
        if (bit === 0) {break;}
      }
      let deltaOfDelta = 0n;
      let encodedWidth = 0;
      if (prefix === 2) {
        encodedWidth = 14;
      } else if (prefix === 6) {
        encodedWidth = 17;
      } else if (prefix === 14) {
        encodedWidth = 20;
      } else if (prefix === 15) {
        encodedWidth = 64;
      }
      if (encodedWidth > 0) {
        if (encodedWidth === 64) {
          const encoded = reader.readBits(encodedWidth);
          const midpoint = 1n << 63n;
          deltaOfDelta = encoded >= midpoint ? encoded - (1n << 64n) : encoded;
        } else {
          const encoded = reader.readBitsAsNumber(encodedWidth);
          const midpoint = 2 ** (encodedWidth - 1);
          deltaOfDelta = BigInt(encoded > midpoint ? encoded - 2 ** encodedWidth : encoded);
        }
      }
      delta += deltaOfDelta;
      if (delta <= 0n) {throw new TypeError('XOR chunk timestamps are not increasing');}
      timestamp += delta;
      value = readXorValue(reader, value, window);
    }
    const timestampNumber = safeNumber(timestamp, 'XOR chunk timestamp');
    const stale = value === staleNaNBits;
    yield createSample({
      labels,
      timestamp: timestampNumber,
      value: stale ? Number.NaN : floatFromBits(value),
      ...(stale ? { stale: true as const } : {}),
    });
  }
}

export function readXor2WindowValue(
  reader: BitReader,
  previous: bigint,
  window: { leading: number; trailing: number },
): bigint {
  const leading = reader.readBitsAsNumber(5);
  let significantBits = reader.readBitsAsNumber(6);
  if (significantBits === 0) {significantBits = 64;}
  if (leading + significantBits > 64) {throw new TypeError('Invalid XOR2 value window');}
  const trailing = 64 - leading - significantBits;
  const delta = reader.readBits(significantBits);
  window.leading = leading;
  window.trailing = trailing;
  return previous ^ (delta << BigInt(trailing));
}

export function readXor2Value(
  reader: BitReader,
  previous: bigint,
  window: { leading: number; trailing: number },
): Readonly<{ value: bigint; stale: boolean }> {
  if (reader.readBit() === 0) {return { value: previous, stale: false };}
  if (reader.readBit() === 0) {
    if (window.leading === 0xff) {throw new TypeError('XOR2 chunk reuses an uninitialized value window');}
    const width = 64 - window.leading - window.trailing;
    const difference = reader.readBits(width) << BigInt(window.trailing);
    return { value: previous ^ difference, stale: false };
  }
  if (reader.readBit() === 0) {return { value: readXor2WindowValue(reader, previous, window), stale: false };}
  return { value: staleNaNBits, stale: true };
}

export function readXor2KnownValue(
  reader: BitReader,
  previous: bigint,
  window: { leading: number; trailing: number },
): bigint {
  if (reader.readBit() === 0) {
    if (window.leading === 0xff) {throw new TypeError('XOR2 chunk reuses an uninitialized value window');}
    const width = 64 - window.leading - window.trailing;
    return previous ^ (reader.readBits(width) << BigInt(window.trailing));
  }
  return readXor2WindowValue(reader, previous, window);
}

export function readVarbitInt(reader: BitReader): bigint {
  let leadingOnes = 0;
  while (leadingOnes < 8 && reader.readBit() === 1) {leadingOnes += 1;}
  if (leadingOnes === 0) {return 0n;}
  if (leadingOnes === 8) {return BigInt.asIntN(64, reader.readBits(64));}
  const widths = [0, 3, 6, 9, 12, 18, 25, 56];
  const width = widths[leadingOnes]!;
  return BigInt.asIntN(width, reader.readBits(width));
}

function readXor2DeltaSample(
  reader: BitReader,
  baselineValue: bigint,
  window: { leading: number; trailing: number },
  timestampDelta: bigint,
): Readonly<{ value: bigint; timestampDelta: bigint; timestampStep: bigint }> {
  if (reader.readBit() === 0) {
    return { value: baselineValue, timestampDelta, timestampStep: timestampDelta };
  }
  if (reader.readBit() === 0) {
    return { value: readXor2KnownValue(reader, baselineValue, window), timestampDelta, timestampStep: timestampDelta };
  }
  if (reader.readBit() === 0) {
    const nextDelta = timestampDelta + BigInt.asIntN(13, reader.readBits(13));
    return { value: readXor2Value(reader, baselineValue, window).value, timestampDelta: nextDelta, timestampStep: nextDelta };
  }
  if (reader.readBit() === 0) {
    const nextDelta = timestampDelta + BigInt.asIntN(20, reader.readBits(20));
    return { value: readXor2Value(reader, baselineValue, window).value, timestampDelta: nextDelta, timestampStep: nextDelta };
  }
  if (reader.readBit() === 0) {
    const nextDelta = timestampDelta + BigInt.asIntN(64, reader.readBits(64));
    return { value: readXor2Value(reader, baselineValue, window).value, timestampDelta: nextDelta, timestampStep: nextDelta };
  }
  return { value: staleNaNBits, timestampDelta, timestampStep: timestampDelta };
}

export function* decodeXor2ChunkSamples(data: Buffer, labels: readonly Label[]): Generator<Sample> {
  if (data.length < 4) {throw new TypeError('XOR2 chunk is shorter than its header');}
  const count = data.readUInt16BE(0);
  if (count === 0) {throw new TypeError('XOR2 chunk contains no samples');}
  const startHeader = data.readUInt8(2);
  const firstStartKnown = (startHeader & 0x80) !== 0;
  const firstStartChangeOn = startHeader & 0x7f;
  if (firstStartChangeOn >= count && firstStartChangeOn !== 0) {
    throw new TypeError('XOR2 start timestamp change index exceeds the sample count');
  }

  const reader = new BitReader(data.subarray(3));
  const window = { leading: 0xff, trailing: 0 };
  let timestamp = reader.readVarintBigInt();
  let value = reader.readBits(64);
  let baselineValue = value === staleNaNBits ? 0n : value;
  let currentStartTimestamp = 0n;
  let previousStartDifference = 0n;
  let timestampDelta = 0n;
  if (firstStartKnown) {
    previousStartDifference = reader.readVarintBigInt();
    currentStartTimestamp = timestamp - previousStartDifference;
  }

  const createDecodedSample = (sampleTimestamp: bigint, sampleValue: bigint, stale: boolean, startTimestamp: bigint): Sample => {
    const timestampNumber = safeNumber(sampleTimestamp, 'XOR2 timestamp');
    const startTimestampNumber = safeNumber(startTimestamp, 'XOR2 start timestamp');
    return createSample({
      labels,
      timestamp: timestampNumber,
      ...(startTimestampNumber === 0 ? {} : { startTimestamp: startTimestampNumber }),
      value: stale ? Number.NaN : floatFromBits(sampleValue),
      ...(stale ? { stale: true as const } : {}),
    });
  };

  const firstStale = value === staleNaNBits;
  yield createDecodedSample(timestamp, value, firstStale, currentStartTimestamp);
  for (let index = 1; index < count; index += 1) {
    const previousTimestamp = timestamp;
    let stale = false;
    if (index === 1) {
      timestampDelta = reader.readUvarintBigInt();
      if (timestampDelta <= 0n) {throw new TypeError('XOR2 timestamps are not increasing');}
      timestamp += timestampDelta;
      const decoded = readXor2Value(reader, baselineValue, window);
      value = decoded.value;
      stale = decoded.stale;
      if (firstStartChangeOn === 1) {
        previousStartDifference = readVarbitInt(reader);
        currentStartTimestamp = previousTimestamp - previousStartDifference;
      }
    } else {
      const decoded = readXor2DeltaSample(reader, baselineValue, window, timestampDelta);
      timestampDelta = decoded.timestampDelta;
      timestamp += decoded.timestampStep;
      value = decoded.value;
      stale = value === staleNaNBits;
      if (timestamp <= previousTimestamp) {
        throw new TypeError('XOR2 timestamps are not increasing');
      }

      if (firstStartChangeOn > 0 && index >= firstStartChangeOn) {
        const startDifferenceDelta = readVarbitInt(reader);
        previousStartDifference = index === firstStartChangeOn
          ? startDifferenceDelta
          : previousStartDifference + startDifferenceDelta;
        currentStartTimestamp = previousTimestamp - previousStartDifference;
      }
    }
    if (value === staleNaNBits) {stale = true;}
    if (!stale) {baselineValue = value;}
    yield createDecodedSample(timestamp, value, stale, currentStartTimestamp);
  }
}

export function* decodePrometheusChunkSamples(encoding: number, data: Buffer, labels: readonly Label[]): Generator<Sample> {
  if (encoding === 1) {
    yield* decodeXorChunkSamples(data, labels);
    return;
  }
  if (encoding === 4) {
    yield* decodeXor2ChunkSamples(data, labels);
    return;
  }
  if (encoding === 2 || encoding === 3 || encoding === 5 || encoding === 6) {
    yield* decodeNativeHistogramChunkSamples(encoding, data, labels, true);
    return;
  }
  throw new TypeError(`Unsupported Prometheus chunk encoding ${encoding}`);
}

function requireSampleLimit(maximumSamples: number): void {
  if (!Number.isSafeInteger(maximumSamples) || maximumSamples < 0) {
    throw new RangeError('Prometheus chunk sample limit is invalid');
  }
}

export function decodePrometheusChunk(
  encoding: number,
  data: Buffer,
  labels: readonly Label[],
  maximumSamples = Number.MAX_SAFE_INTEGER,
): readonly Sample[] {
  requireSampleLimit(maximumSamples);
  const samples: Sample[] = [];
  for (const sample of decodePrometheusChunkSamples(encoding, data, labels)) {
    if (samples.length >= maximumSamples) {
      throw new RangeError('Prometheus chunk exceeds its sample limit');
    }
    samples.push(sample);
  }
  return Object.freeze(samples);
}

export async function decodePrometheusChunkAsync(
  encoding: number,
  data: Buffer,
  labels: readonly Label[],
  onSampleDecoded?: (sample: Sample) => void,
  checkTimeout?: () => void,
  maximumSamples = Number.MAX_SAFE_INTEGER,
): Promise<readonly Sample[]> {
  requireSampleLimit(maximumSamples);
  checkTimeout?.();
  const samples: Sample[] = [];
  let processedSamples = 0;
  for (const sample of decodePrometheusChunkSamples(encoding, data, labels)) {
    if (samples.length >= maximumSamples) {
      throw new RangeError('Prometheus chunk exceeds its sample limit');
    }
    onSampleDecoded?.(sample);
    samples.push(sample);
    processedSamples += 1;
    if (processedSamples % 4_096 === 0) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
  checkTimeout?.();
  return Object.freeze(samples);
}

export async function readTombstones(directory: string): Promise<ReadonlyMap<number, readonly TombstoneInterval[]>> {
  let bytes: Buffer;
  try {
    bytes = await readFile(join(directory, 'tombstones'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return new Map();}
    throw error;
  }
  return decodeTombstones(bytes);
}

export function readTombstonesSync(directory: string): ReadonlyMap<number, readonly TombstoneInterval[]> {
  try {
    return decodeTombstones(readFileSync(join(directory, 'tombstones')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return new Map();}
    throw error;
  }
}

export function decodeTombstones(bytes: Buffer): ReadonlyMap<number, readonly TombstoneInterval[]> {
  if (bytes.length < 9 || bytes.readUInt32BE(0) !== 0x0130ba30) {throw new TypeError('Invalid Prometheus tombstones file');}
  const encoded = bytes.subarray(4, bytes.length - 4);
  if (encoded[0] !== 1) {throw new TypeError('Unsupported Prometheus tombstones format');}
  verifyChecksum(encoded.subarray(1), bytes.readUInt32BE(bytes.length - 4), 'Tombstones');
  const reader = new BinaryReader(encoded, 1);
  const intervals = new Map<number, TombstoneInterval[]>();
  while (reader.remaining > 0) {
    const ref = reader.readUvarintNumber();
    const minTime = reader.readVarintBigInt();
    const maxTime = reader.readVarintBigInt();
    if (maxTime < minTime) {throw new TypeError('Tombstone interval has maxTime before minTime');}
    const group = intervals.get(ref) ?? [];
    group.push(Object.freeze({ minTime, maxTime }));
    intervals.set(ref, group);
  }
  return new Map([...intervals].map(([ref, ranges]) => [ref, Object.freeze(ranges)]));
}

export function readAtSync(fd: number, target: Buffer, length: number, position: number, context = 'Prometheus chunk segment'): void {
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, target, offset, length - offset, position + offset);
    if (count === 0) {throw new TypeError(`Unexpected end of ${context}`);}
    offset += count;
  }
}

export async function readAt(
  file: FileHandle,
  target: Buffer,
  length: number,
  position: number,
  context = 'Prometheus chunk segment',
): Promise<void> {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(target, offset, length - offset, position + offset);
    if (bytesRead === 0) {throw new TypeError(`Unexpected end of ${context}`);}
    offset += bytesRead;
  }
}
