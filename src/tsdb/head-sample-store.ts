import { labelsFingerprint, type Label } from '../model/labels.js';
import type { FloatNativeHistogram, IntegerNativeHistogram, NativeHistogram } from '../model/histogram.js';
import { isNativeHistogramSample, type FloatSample, type Sample } from '../model/sample.js';

const staleFlag = 1;
const histogramFlag = 2;
const startTimestampFlag = 4;
const chunkSampleCount = 256;
const checkpointInterval = 16;
const compactHistogramBucketThreshold = 8;
const floatBitsBuffer = new ArrayBuffer(8);
const floatBitsView = new DataView(floatBitsBuffer);

type CompactIntegerHistogram = Omit<IntegerNativeHistogram, 'negativeDeltas' | 'positiveDeltas'> & Readonly<{
  bucketDeltas: BigInt64Array<ArrayBuffer>;
  negativeBucketCount: number;
}>;

type CompactFloatHistogram = Omit<FloatNativeHistogram, 'negativeCounts' | 'positiveCounts'> & Readonly<{
  bucketCounts: Float64Array<ArrayBuffer>;
  negativeBucketCount: number;
}>;

type StoredHistogram = NativeHistogram | CompactIntegerHistogram | CompactFloatHistogram;

function storeHistogram(histogram: NativeHistogram): StoredHistogram {
  if (histogram.representation === 'integer') {
    if (histogram.negativeDeltas.length + histogram.positiveDeltas.length < compactHistogramBucketThreshold) {
      return histogram;
    }
    const { negativeDeltas, positiveDeltas, ...metadata } = histogram;
    const bucketDeltas = new BigInt64Array(negativeDeltas.length + positiveDeltas.length);
    bucketDeltas.set(negativeDeltas);
    bucketDeltas.set(positiveDeltas, negativeDeltas.length);
    return Object.freeze({
      ...metadata,
      bucketDeltas,
      negativeBucketCount: negativeDeltas.length,
    });
  }
  if (histogram.negativeCounts.length + histogram.positiveCounts.length < compactHistogramBucketThreshold) {
    return histogram;
  }
  const { negativeCounts, positiveCounts, ...metadata } = histogram;
  const bucketCounts = new Float64Array(negativeCounts.length + positiveCounts.length);
  bucketCounts.set(negativeCounts);
  bucketCounts.set(positiveCounts, negativeCounts.length);
  return Object.freeze({
    ...metadata,
    bucketCounts,
    negativeBucketCount: negativeCounts.length,
  });
}

function isCompactIntegerHistogram(histogram: StoredHistogram): histogram is CompactIntegerHistogram {
  return 'bucketDeltas' in histogram && histogram.bucketDeltas instanceof BigInt64Array;
}

function isCompactFloatHistogram(histogram: StoredHistogram): histogram is CompactFloatHistogram {
  return 'bucketCounts' in histogram && histogram.bucketCounts instanceof Float64Array;
}

function loadHistogram(histogram: StoredHistogram): NativeHistogram {
  if (isCompactIntegerHistogram(histogram)) {
    const negativeDeltas = Object.freeze(Array.from(histogram.bucketDeltas.subarray(0, histogram.negativeBucketCount)));
    const positiveDeltas = Object.freeze(Array.from(histogram.bucketDeltas.subarray(histogram.negativeBucketCount)));
    const { bucketDeltas: _bucketDeltas, negativeBucketCount: _negativeBucketCount, ...metadata } = histogram;
    return Object.freeze({
      ...metadata,
      negativeDeltas,
      positiveDeltas,
    });
  }
  if (!isCompactFloatHistogram(histogram)) {return histogram;}
  const negativeCounts = Object.freeze(Array.from(histogram.bucketCounts.subarray(0, histogram.negativeBucketCount)));
  const positiveCounts = Object.freeze(Array.from(histogram.bucketCounts.subarray(histogram.negativeBucketCount)));
  const { bucketCounts: _bucketCounts, negativeBucketCount: _negativeBucketCount, ...metadata } = histogram;
  return Object.freeze({
    ...metadata,
    negativeCounts,
    positiveCounts,
  });
}

type EncodedChunk = Readonly<{
  data: Uint8Array<ArrayBuffer>;
  flags: Uint8Array<ArrayBuffer>;
  checkpointOffsets: Uint16Array<ArrayBuffer>;
  checkpointTimestamps: BigInt64Array<ArrayBuffer>;
  checkpointSeriesIds: Uint32Array<ArrayBuffer>;
  checkpointValues: BigUint64Array<ArrayBuffer>;
}>;

type DecodedSample = Readonly<{
  timestamp: number;
  seriesId: number;
  flags: number;
  startTimestamp: number;
  valueBits: bigint;
}>;

type DecodeCursor = Readonly<{
  chunkIndex: number;
  rowIndex: number;
  offset: number;
  timestamp: bigint;
  seriesId: bigint;
  valueBits: bigint;
  decoded: DecodedSample;
}>;

function writeUnsignedVarint(target: number[], value: bigint): void {
  let remaining = value;
  while (remaining >= 0x80n) {
    target.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  target.push(Number(remaining));
}

function writeSignedVarint(target: number[], value: bigint): void {
  writeUnsignedVarint(target, value >= 0n ? value << 1n : ((-value) << 1n) - 1n);
}

function readUnsignedVarint(data: Uint8Array<ArrayBuffer>, state: { offset: number }): bigint {
  let value = 0n;
  let shift = 0n;
  for (let byteIndex = 0; byteIndex < 10; byteIndex += 1) {
    const byte = data[state.offset++];
    if (byte === undefined) {throw new Error('Truncated compressed TSDB head sample');}
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {return value;}
    shift += 7n;
  }
  throw new Error('Invalid compressed TSDB head varint');
}

function readSignedVarint(data: Uint8Array<ArrayBuffer>, state: { offset: number }): bigint {
  const value = readUnsignedVarint(data, state);
  return (value & 1n) === 0n ? value >> 1n : -((value >> 1n) + 1n);
}

function readSafeTimestamp(value: bigint): number {
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp)) {throw new Error('Invalid timestamp in compressed TSDB head sample');}
  return timestamp;
}

function numberToBits(value: number): bigint {
  floatBitsView.setFloat64(0, value, false);
  return floatBitsView.getBigUint64(0, false);
}

function bitsToNumber(value: bigint): number {
  floatBitsView.setBigUint64(0, value, false);
  return floatBitsView.getFloat64(0, false);
}

function packFlags(flags: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const packed = new Uint8Array(Math.ceil(flags.length * 3 / 8));
  for (let index = 0; index < flags.length; index += 1) {
    const bitOffset = index * 3;
    const byteIndex = Math.floor(bitOffset / 8);
    const shift = bitOffset % 8;
    const value = flags[index]! << shift;
    packed[byteIndex] = packed[byteIndex]! | (value & 0xff);
    if (shift > 5) {packed[byteIndex + 1] = packed[byteIndex + 1]! | (value >> 8);}
  }
  return packed;
}

function unpackFlags(flags: Uint8Array<ArrayBuffer>, index: number): number {
  const bitOffset = index * 3;
  const byteIndex = Math.floor(bitOffset / 8);
  const shift = bitOffset % 8;
  let value = flags[byteIndex]! >> shift;
  if (shift > 5) {value |= flags[byteIndex + 1]! << (8 - shift);}
  return value & 0x07;
}

function writeXor(target: number[], difference: bigint): void {
  if (difference === 0n) {
    target.push(0x80);
    return;
  }
  let lowZeroBytes = 0;
  let remaining = difference;
  while ((remaining & 0xffn) === 0n) {
    lowZeroBytes += 1;
    remaining >>= 8n;
  }
  let byteCount = 0;
  for (let value = remaining; value !== 0n; value >>= 8n) {byteCount += 1;}
  if (lowZeroBytes > 7 || byteCount < 1 || byteCount + lowZeroBytes > 8) {
    throw new Error('Invalid XOR value in compressed TSDB head sample');
  }
  target.push((lowZeroBytes << 4) | byteCount);
  for (let byteIndex = 0; byteIndex < byteCount; byteIndex += 1) {
    target.push(Number((remaining >> BigInt(byteIndex * 8)) & 0xffn));
  }
}

function readXor(data: Uint8Array<ArrayBuffer>, state: { offset: number }): bigint {
  const header = data[state.offset++];
  if (header === undefined) {throw new Error('Truncated compressed TSDB head value');}
  const lowZeroBytes = header >> 4;
  const byteCount = header & 0x0f;
  if (lowZeroBytes === 8 && byteCount === 0) {return 0n;}
  if (lowZeroBytes > 7 || byteCount < 1 || lowZeroBytes + byteCount > 8) {
    throw new Error('Invalid compressed TSDB head value');
  }
  let difference = 0n;
  for (let byteIndex = 0; byteIndex < byteCount; byteIndex += 1) {
    const byte = data[state.offset++];
    if (byte === undefined) {throw new Error('Truncated compressed TSDB head value');}
    difference |= BigInt(byte) << BigInt((lowZeroBytes + byteIndex) * 8);
  }
  return difference;
}

/**
 * An append-only active-head table. Full pages are encoded with timestamp
 * deltas and XOR-compressed float values; only the current page stays mutable.
 */
export class HeadSampleStore implements Iterable<Sample> {
  private readonly chunks: EncodedChunk[] = [];
  private timestamps = new Float64Array(chunkSampleCount);
  private values = new Float64Array(chunkSampleCount);
  private startTimestamps = new Float64Array(chunkSampleCount);
  private seriesIds = new Uint32Array(chunkSampleCount);
  private flags = new Uint8Array(chunkSampleCount);
  private readonly labelsBySeriesId: (readonly Label[])[] = [];
  private readonly seriesIdsByFingerprint = new Map<string, number>();
  private readonly histogramsByIndex = new Map<number, StoredHistogram>();
  private decodeCursor: DecodeCursor | undefined;
  private sampleCount = 0;
  private tailLength = 0;
  private sealedBackingBytes = 0;
  private compactHistogramBucketBytes = 0;

  get length(): number {
    return this.sampleCount;
  }

  get backingBytes(): number {
    return this.sealedBackingBytes
      + this.timestamps.byteLength
      + this.values.byteLength
      + this.startTimestamps.byteLength
      + this.seriesIds.byteLength
      + this.flags.byteLength
      + this.compactHistogramBucketBytes;
  }

  append(sample: Sample, fingerprint = labelsFingerprint(sample.labels)): number {
    let seriesId = this.seriesIdsByFingerprint.get(fingerprint);
    if (seriesId === undefined) {
      seriesId = this.labelsBySeriesId.length;
      if (seriesId > 0xffff_ffff) {throw new RangeError('TSDB head has too many series');}
      this.seriesIdsByFingerprint.set(fingerprint, seriesId);
      this.labelsBySeriesId.push(sample.labels);
    }

    const index = this.sampleCount;
    this.timestamps[this.tailLength] = sample.timestamp;
    this.seriesIds[this.tailLength] = seriesId;
    if (isNativeHistogramSample(sample)) {
      this.startTimestamps[this.tailLength] = sample.startTimestamp ?? 0;
      this.flags[this.tailLength] = histogramFlag
        | (sample.stale ? staleFlag : 0)
        | (sample.startTimestamp === undefined ? 0 : startTimestampFlag);
      const storedHistogram = storeHistogram(sample.histogram);
      if (isCompactIntegerHistogram(storedHistogram)) {
        this.compactHistogramBucketBytes += storedHistogram.bucketDeltas.byteLength;
      } else if (isCompactFloatHistogram(storedHistogram)) {
        this.compactHistogramBucketBytes += storedHistogram.bucketCounts.byteLength;
      }
      this.histogramsByIndex.set(index, storedHistogram);
    } else {
      this.values[this.tailLength] = sample.value;
      this.startTimestamps[this.tailLength] = sample.startTimestamp ?? 0;
      this.flags[this.tailLength] = (sample.stale ? staleFlag : 0)
        | (sample.startTimestamp === undefined ? 0 : startTimestampFlag);
    }
    this.sampleCount += 1;
    this.tailLength += 1;
    if (this.tailLength === chunkSampleCount) {this.sealTail();}
    return index;
  }

  push(...samples: Sample[]): number {
    for (const sample of samples) {this.append(sample);}
    return this.sampleCount;
  }

  timestampAt(index: number): number | undefined {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.sampleCount) {return undefined;}
    if (index >= this.sampleCount - this.tailLength) {return this.timestamps[index - this.chunkStart(index)];}
    return this.decode(index).timestamp;
  }

  seriesIdAt(index: number): number | undefined {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.sampleCount) {return undefined;}
    if (index >= this.sampleCount - this.tailLength) {return this.seriesIds[index - this.chunkStart(index)];}
    return this.decode(index).seriesId;
  }

  seriesIdForLabels(labels: readonly Label[]): number | undefined {
    return this.seriesIdsByFingerprint.get(labelsFingerprint(labels));
  }

  labelsForSeriesId(seriesId: number): readonly Label[] | undefined {
    return this.labelsBySeriesId[seriesId];
  }

  sampleAt(index: number): Sample | undefined {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.sampleCount) {return undefined;}
    if (index < this.sampleCount - this.tailLength) {
      const decoded = this.decode(index);
      if ((decoded.flags & histogramFlag) !== 0) {
        return this.histogramSampleAt(
          index,
          decoded.seriesId,
          decoded.timestamp,
          decoded.startTimestamp,
          decoded.flags,
        );
      }
      const labels = this.labelsBySeriesId[decoded.seriesId];
      if (!labels) {throw new Error(`Missing labels for TSDB head sample ${index}`);}
      const sample: FloatSample = Object.freeze({
        labels,
        timestamp: decoded.timestamp,
        ...(decoded.startTimestamp === 0 ? {} : { startTimestamp: decoded.startTimestamp }),
        value: bitsToNumber(decoded.valueBits),
        ...((decoded.flags & staleFlag) !== 0 ? { stale: true as const } : {}),
      });
      return sample;
    }

    const tailIndex = index - (this.sampleCount - this.tailLength);
    const flags = this.flags[tailIndex]!;
    if ((flags & histogramFlag) !== 0) {
      return this.histogramSampleAt(
        index,
        this.seriesIds[tailIndex]!,
        this.timestamps[tailIndex]!,
        this.startTimestamps[tailIndex]!,
        flags,
      );
    }
    const labels = this.labelsBySeriesId[this.seriesIds[tailIndex]!];
    if (!labels) {throw new Error(`Missing labels for TSDB head sample ${index}`);}
    const startTimestamp = this.startTimestamps[tailIndex]!;
    return Object.freeze({
      labels,
      timestamp: this.timestamps[tailIndex]!,
      ...(startTimestamp === 0 ? {} : { startTimestamp }),
      value: this.values[tailIndex]!,
      ...((flags & staleFlag) !== 0 ? { stale: true as const } : {}),
    });
  }

  toArray(): Sample[] {
    const samples = new Array<Sample>(this.sampleCount);
    for (let index = 0; index < this.sampleCount; index += 1) {samples[index] = this.sampleAt(index)!;}
    return samples;
  }

  *[Symbol.iterator](): IterableIterator<Sample> {
    for (let index = 0; index < this.sampleCount; index += 1) {yield this.sampleAt(index)!;}
  }

  private chunkStart(index: number): number {
    return Math.floor(index / chunkSampleCount) * chunkSampleCount;
  }

  private histogramSampleAt(
    index: number,
    seriesId: number,
    timestamp: number,
    startTimestamp: number,
    flags: number,
  ): Sample {
    const storedHistogram = this.histogramsByIndex.get(index);
    if (!storedHistogram) {throw new Error(`Missing native histogram for TSDB head sample ${index}`);}
    const histogram = loadHistogram(storedHistogram);
    const labels = this.labelsBySeriesId[seriesId];
    if (!labels) {throw new Error(`Missing labels for TSDB head sample ${index}`);}
    return Object.freeze({
      kind: 'histogram',
      labels,
      timestamp,
      ...((flags & startTimestampFlag) === 0 ? {} : { startTimestamp }),
      ...((flags & staleFlag) === 0 ? {} : { stale: true as const }),
      histogram,
    });
  }

  private sealTail(): void {
    const encoded: number[] = [];
    const checkpointCount = chunkSampleCount / checkpointInterval;
    const checkpointOffsets = new Uint16Array(checkpointCount);
    const checkpointTimestamps = new BigInt64Array(checkpointCount);
    const checkpointSeriesIds = new Uint32Array(checkpointCount);
    const checkpointValues = new BigUint64Array(checkpointCount);
    const packedFlags = packFlags(this.flags);
    let previousTimestamp = 0n;
    let previousSeriesId = 0;
    let previousValueBits = 0n;

    for (let index = 0; index < chunkSampleCount; index += 1) {
      if (index % checkpointInterval === 0) {
        const checkpoint = index / checkpointInterval;
        if (encoded.length > 0xffff) {throw new RangeError('Compressed TSDB head page is too large');}
        checkpointOffsets[checkpoint] = encoded.length;
        checkpointTimestamps[checkpoint] = previousTimestamp;
        checkpointSeriesIds[checkpoint] = previousSeriesId;
        checkpointValues[checkpoint] = previousValueBits;
      }

      const timestamp = BigInt(this.timestamps[index]!);
      writeSignedVarint(encoded, timestamp - previousTimestamp);
      const seriesId = this.seriesIds[index]!;
      writeSignedVarint(encoded, BigInt(seriesId) - BigInt(previousSeriesId));
      previousSeriesId = seriesId;
      const flags = this.flags[index]!;
      const startTimestamp = BigInt(this.startTimestamps[index]!);
      if ((flags & startTimestampFlag) !== 0) {writeSignedVarint(encoded, startTimestamp - timestamp);}
      if ((flags & histogramFlag) === 0) {
        const valueBits = numberToBits(this.values[index]!);
        writeXor(encoded, valueBits ^ previousValueBits);
        previousValueBits = valueBits;
      }
      previousTimestamp = timestamp;
    }

    const chunk = Object.freeze({
      data: Uint8Array.from(encoded),
      flags: packedFlags,
      checkpointOffsets,
      checkpointTimestamps,
      checkpointSeriesIds,
      checkpointValues,
    });
    this.sealedBackingBytes += chunk.data.byteLength
      + chunk.flags.byteLength
      + chunk.checkpointOffsets.byteLength
      + chunk.checkpointTimestamps.byteLength
      + chunk.checkpointSeriesIds.byteLength
      + chunk.checkpointValues.byteLength;
    this.chunks.push(chunk);
    this.timestamps = new Float64Array(chunkSampleCount);
    this.values = new Float64Array(chunkSampleCount);
    this.startTimestamps = new Float64Array(chunkSampleCount);
    this.seriesIds = new Uint32Array(chunkSampleCount);
    this.flags = new Uint8Array(chunkSampleCount);
    this.tailLength = 0;
  }

  private decode(index: number): DecodedSample {
    const chunkIndex = Math.floor(index / chunkSampleCount);
    const chunk = this.chunks[chunkIndex];
    if (!chunk) {throw new Error(`Missing compressed TSDB head page for sample ${index}`);}
    const rowIndex = index % chunkSampleCount;
    const previous = this.decodeCursor;
    if (previous?.chunkIndex === chunkIndex && previous.rowIndex === rowIndex) {return previous.decoded;}
    const checkpoint = Math.floor(rowIndex / checkpointInterval);
    const canContinue = previous?.chunkIndex === chunkIndex && previous.rowIndex < rowIndex;
    const state = {
      offset: canContinue ? previous.offset : chunk.checkpointOffsets[checkpoint]!,
    };
    let timestamp = canContinue ? previous.timestamp : chunk.checkpointTimestamps[checkpoint]!;
    let previousSeriesId = canContinue ? previous.seriesId : BigInt(chunk.checkpointSeriesIds[checkpoint]!);
    let valueBits = canContinue ? previous.valueBits : chunk.checkpointValues[checkpoint]!;
    const firstIndex = canContinue ? previous.rowIndex + 1 : checkpoint * checkpointInterval;

    for (let currentIndex = firstIndex; currentIndex <= rowIndex; currentIndex += 1) {
      timestamp += readSignedVarint(chunk.data, state);
      const seriesIdValue = previousSeriesId + readSignedVarint(chunk.data, state);
      if (seriesIdValue < 0n || seriesIdValue > 0xffff_ffffn) {
        throw new Error('Invalid series ID in compressed TSDB head sample');
      }
      const seriesId = Number(seriesIdValue);
      previousSeriesId = seriesIdValue;
      const flags = unpackFlags(chunk.flags, currentIndex);
      let startTimestamp = 0;
      if ((flags & startTimestampFlag) !== 0) {
        startTimestamp = readSafeTimestamp(timestamp + readSignedVarint(chunk.data, state));
      }
      if ((flags & histogramFlag) === 0) {valueBits ^= readXor(chunk.data, state);}
      if (currentIndex === rowIndex) {
        const decoded = Object.freeze({
          timestamp: readSafeTimestamp(timestamp),
          seriesId,
          flags,
          startTimestamp,
          valueBits,
        });
        this.decodeCursor = Object.freeze({
          chunkIndex,
          rowIndex,
          offset: state.offset,
          timestamp,
          seriesId: previousSeriesId,
          valueBits,
          decoded,
        });
        return decoded;
      }
    }
    throw new Error(`Unable to decode compressed TSDB head sample ${index}`);
  }
}
