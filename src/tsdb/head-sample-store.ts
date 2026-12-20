import { labelsFingerprint, type Label } from '../model/labels.js';
import type {
  FloatNativeHistogram,
  IntegerNativeHistogram,
  NativeHistogram,
} from '../model/histogram.js';
import {
  isNativeHistogramSample,
  type FloatSample,
  type Sample,
} from '../model/sample.js';
import {
  chunkSeriesIdAt,
  chunkTimestampAt,
  chunkValueAt,
  compactHeadChunk,
  type HeadSampleChunk,
} from './head-sample-chunk.js';

const staleFlag = 1;
const histogramFlag = 2;
const startTimestampFlag = 4;
const chunkSampleCount = 256;
const compactHistogramBucketThreshold = 8;
const querySampleCacheLimit = 65_536;

type CompactIntegerHistogram = Omit<
  IntegerNativeHistogram,
  'negativeDeltas' | 'positiveDeltas'
> &
  Readonly<{
    bucketDeltas: BigInt64Array<ArrayBuffer>;
    negativeBucketCount: number;
  }>;

type CompactFloatHistogram = Omit<
  FloatNativeHistogram,
  'negativeCounts' | 'positiveCounts'
> &
  Readonly<{
    bucketCounts: Float64Array<ArrayBuffer>;
    negativeBucketCount: number;
  }>;

type StoredHistogram =
  NativeHistogram | CompactIntegerHistogram | CompactFloatHistogram;

function storeHistogram(histogram: NativeHistogram): StoredHistogram {
  if (histogram.representation === 'integer') {
    if (
      histogram.negativeDeltas.length + histogram.positiveDeltas.length <
      compactHistogramBucketThreshold
    ) {
      return histogram;
    }
    const { negativeDeltas, positiveDeltas, ...metadata } = histogram;
    const bucketDeltas = new BigInt64Array(
      negativeDeltas.length + positiveDeltas.length,
    );
    bucketDeltas.set(negativeDeltas);
    bucketDeltas.set(positiveDeltas, negativeDeltas.length);
    return Object.freeze({
      ...metadata,
      bucketDeltas,
      negativeBucketCount: negativeDeltas.length,
    });
  }
  if (
    histogram.negativeCounts.length + histogram.positiveCounts.length <
    compactHistogramBucketThreshold
  ) {
    return histogram;
  }
  const { negativeCounts, positiveCounts, ...metadata } = histogram;
  const bucketCounts = new Float64Array(
    negativeCounts.length + positiveCounts.length,
  );
  bucketCounts.set(negativeCounts);
  bucketCounts.set(positiveCounts, negativeCounts.length);
  return Object.freeze({
    ...metadata,
    bucketCounts,
    negativeBucketCount: negativeCounts.length,
  });
}

function isCompactIntegerHistogram(
  histogram: StoredHistogram,
): histogram is CompactIntegerHistogram {
  return (
    'bucketDeltas' in histogram &&
    histogram.bucketDeltas instanceof BigInt64Array
  );
}

function isCompactFloatHistogram(
  histogram: StoredHistogram,
): histogram is CompactFloatHistogram {
  return (
    'bucketCounts' in histogram &&
    histogram.bucketCounts instanceof Float64Array
  );
}

function loadHistogram(histogram: StoredHistogram): NativeHistogram {
  if (isCompactIntegerHistogram(histogram)) {
    const negativeDeltas = Object.freeze(
      Array.from(
        histogram.bucketDeltas.subarray(0, histogram.negativeBucketCount),
      ),
    );
    const positiveDeltas = Object.freeze(
      Array.from(
        histogram.bucketDeltas.subarray(histogram.negativeBucketCount),
      ),
    );
    const {
      bucketDeltas: _bucketDeltas,
      negativeBucketCount: _negativeBucketCount,
      ...metadata
    } = histogram;
    return Object.freeze({
      ...metadata,
      negativeDeltas,
      positiveDeltas,
    });
  }
  if (!isCompactFloatHistogram(histogram)) {
    return histogram;
  }
  const negativeCounts = Object.freeze(
    Array.from(
      histogram.bucketCounts.subarray(0, histogram.negativeBucketCount),
    ),
  );
  const positiveCounts = Object.freeze(
    Array.from(histogram.bucketCounts.subarray(histogram.negativeBucketCount)),
  );
  const {
    bucketCounts: _bucketCounts,
    negativeBucketCount: _negativeBucketCount,
    ...metadata
  } = histogram;
  return Object.freeze({
    ...metadata,
    negativeCounts,
    positiveCounts,
  });
}

function packFlags(flags: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const packed = new Uint8Array(Math.ceil((flags.length * 3) / 8));
  for (let index = 0; index < flags.length; index += 1) {
    const bitOffset = index * 3;
    const byteIndex = Math.floor(bitOffset / 8);
    const shift = bitOffset % 8;
    const value = flags[index]! << shift;
    packed[byteIndex] = packed[byteIndex]! | (value & 0xff);
    if (shift > 5) {
      packed[byteIndex + 1] = packed[byteIndex + 1]! | (value >> 8);
    }
  }
  return packed;
}

function unpackFlags(flags: Uint8Array<ArrayBuffer>, index: number): number {
  const bitOffset = index * 3;
  const byteIndex = Math.floor(bitOffset / 8);
  const shift = bitOffset % 8;
  let value = flags[byteIndex]! >> shift;
  if (shift > 5) {
    value |= flags[byteIndex + 1]! << (8 - shift);
  }
  return value & 0x07;
}

function createStoredFloatSample(
  labels: readonly Label[],
  timestamp: number,
  startTimestamp: number,
  value: number,
  flags: number,
): FloatSample {
  const stale = (flags & staleFlag) !== 0;
  if (startTimestamp === 0) {
    if (stale) {
      return { labels, timestamp, value, stale: true };
    }
    return { labels, timestamp, value };
  }
  if (stale) {
    return { labels, timestamp, startTimestamp, value, stale: true };
  }
  return { labels, timestamp, startTimestamp, value };
}

/**
 * An append-only active-head table with fixed-size typed-array sample chunks.
 */
export class HeadSampleStore implements Iterable<Sample> {
  private readonly chunks: HeadSampleChunk[] = [];
  private timestamps = new Float64Array(chunkSampleCount);
  private values = new Float64Array(chunkSampleCount);
  private startTimestamps: Float64Array<ArrayBuffer> | undefined;
  private seriesIds = new Uint32Array(chunkSampleCount);
  private flags = new Uint8Array(chunkSampleCount);
  private readonly labelsBySeriesId: (readonly Label[])[] = [];
  private readonly seriesIdsByFingerprint = new Map<string, number>();
  private readonly histogramsByIndex = new Map<number, StoredHistogram>();
  private readonly querySampleCache = new Map<number, FloatSample>();
  private readonly querySampleCacheIndexes: number[] = [];
  private querySampleCacheCursor = 0;
  private sampleCount = 0;
  private tailLength = 0;
  private sealedBackingBytes = 0;
  private compactHistogramBucketBytes = 0;

  get length(): number {
    return this.sampleCount;
  }

  get backingBytes(): number {
    return (
      this.sealedBackingBytes +
      this.timestamps.byteLength +
      this.values.byteLength +
      (this.startTimestamps?.byteLength ?? 0) +
      this.seriesIds.byteLength +
      this.flags.byteLength +
      this.compactHistogramBucketBytes
    );
  }

  append(
    sample: Sample,
    fingerprint = labelsFingerprint(sample.labels),
  ): number {
    let seriesId = this.seriesIdsByFingerprint.get(fingerprint);
    if (seriesId === undefined) {
      seriesId = this.labelsBySeriesId.length;
      if (seriesId > 0xffff_ffff) {
        throw new RangeError('TSDB head has too many series');
      }
      this.seriesIdsByFingerprint.set(fingerprint, seriesId);
      this.labelsBySeriesId.push(sample.labels);
    }

    const index = this.sampleCount;
    this.timestamps[this.tailLength] = sample.timestamp;
    this.seriesIds[this.tailLength] = seriesId;
    if (isNativeHistogramSample(sample)) {
      if (sample.startTimestamp !== undefined) {
        this.startTimestamps ??= new Float64Array(chunkSampleCount);
        this.startTimestamps[this.tailLength] = sample.startTimestamp;
      }
      this.flags[this.tailLength] =
        histogramFlag |
        (sample.stale ? staleFlag : 0) |
        (sample.startTimestamp === undefined ? 0 : startTimestampFlag);
      const storedHistogram = storeHistogram(sample.histogram);
      if (isCompactIntegerHistogram(storedHistogram)) {
        this.compactHistogramBucketBytes +=
          storedHistogram.bucketDeltas.byteLength;
      } else if (isCompactFloatHistogram(storedHistogram)) {
        this.compactHistogramBucketBytes +=
          storedHistogram.bucketCounts.byteLength;
      }
      this.histogramsByIndex.set(index, storedHistogram);
    } else {
      this.values[this.tailLength] = sample.value;
      if (sample.startTimestamp !== undefined) {
        this.startTimestamps ??= new Float64Array(chunkSampleCount);
        this.startTimestamps[this.tailLength] = sample.startTimestamp;
      }
      this.flags[this.tailLength] =
        (sample.stale ? staleFlag : 0) |
        (sample.startTimestamp === undefined ? 0 : startTimestampFlag);
    }
    this.sampleCount += 1;
    this.tailLength += 1;
    if (this.tailLength === chunkSampleCount) {
      this.sealTail();
    }
    return index;
  }

  push(...samples: Sample[]): number {
    for (const sample of samples) {
      this.append(sample);
    }
    return this.sampleCount;
  }

  timestampAt(index: number): number | undefined {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= this.sampleCount
    ) {
      return undefined;
    }
    if (index >= this.sampleCount - this.tailLength) {
      return this.timestamps[index - this.chunkStart(index)];
    }
    const chunk = this.chunks[Math.floor(index / chunkSampleCount)];
    if (!chunk) {
      throw new Error(`Missing TSDB head chunk for sample ${index}`);
    }
    return chunkTimestampAt(chunk, index % chunkSampleCount);
  }

  seriesIdAt(index: number): number | undefined {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= this.sampleCount
    ) {
      return undefined;
    }
    if (index >= this.sampleCount - this.tailLength) {
      return this.seriesIds[index - this.chunkStart(index)];
    }
    const chunk = this.chunks[Math.floor(index / chunkSampleCount)];
    if (!chunk) {
      throw new Error(`Missing TSDB head chunk for sample ${index}`);
    }
    return chunkSeriesIdAt(chunk, index % chunkSampleCount);
  }

  seriesIdForLabels(labels: readonly Label[]): number | undefined {
    return this.seriesIdsByFingerprint.get(labelsFingerprint(labels));
  }

  labelsForSeriesId(seriesId: number): readonly Label[] | undefined {
    return this.labelsBySeriesId[seriesId];
  }

  sampleAt(index: number): Sample | undefined {
    return this.readSampleAt(index, true);
  }

  /** @internal */
  sampleAtForQuery(index: number): Sample | undefined {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= this.sampleCount
    ) {
      return undefined;
    }
    const cached = this.querySampleCache.get(index);
    if (cached) {
      return cached;
    }
    const sample = this.readSampleAt(index, false);
    if (!sample) {
      return undefined;
    }
    if (isNativeHistogramSample(sample)) {
      return Object.freeze(sample);
    }
    const immutableSample = Object.freeze(sample);
    if (this.querySampleCacheIndexes.length < querySampleCacheLimit) {
      this.querySampleCacheIndexes.push(index);
    } else {
      // A ring avoids scanning deleted Map entries during sequential queries.
      const oldestIndex =
        this.querySampleCacheIndexes[this.querySampleCacheCursor]!;
      this.querySampleCache.delete(oldestIndex);
      this.querySampleCacheIndexes[this.querySampleCacheCursor] = index;
      this.querySampleCacheCursor =
        (this.querySampleCacheCursor + 1) % querySampleCacheLimit;
    }
    this.querySampleCache.set(index, immutableSample);
    return immutableSample;
  }

  private readSampleAt(
    index: number,
    freezeSample: boolean,
  ): Sample | undefined {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= this.sampleCount
    ) {
      return undefined;
    }
    if (index < this.sampleCount - this.tailLength) {
      const chunk = this.chunks[Math.floor(index / chunkSampleCount)];
      if (!chunk) {
        throw new Error(`Missing TSDB head chunk for sample ${index}`);
      }
      const rowIndex = index % chunkSampleCount;
      const flags = unpackFlags(chunk.flags, rowIndex);
      const seriesId = chunkSeriesIdAt(chunk, rowIndex);
      const timestamp = chunkTimestampAt(chunk, rowIndex);
      const startTimestamp = chunk.startTimestamps?.[rowIndex] ?? 0;
      if ((flags & histogramFlag) !== 0) {
        return this.histogramSampleAt(
          index,
          seriesId,
          timestamp,
          startTimestamp,
          flags,
          freezeSample,
        );
      }
      const labels = this.labelsBySeriesId[seriesId];
      if (!labels) {
        throw new Error(`Missing labels for TSDB head sample ${index}`);
      }
      const sample = createStoredFloatSample(
        labels,
        timestamp,
        startTimestamp,
        chunkValueAt(chunk, rowIndex),
        flags,
      );
      return freezeSample ? Object.freeze(sample) : sample;
    }

    const tailIndex = index - (this.sampleCount - this.tailLength);
    const flags = this.flags[tailIndex]!;
    if ((flags & histogramFlag) !== 0) {
      return this.histogramSampleAt(
        index,
        this.seriesIds[tailIndex]!,
        this.timestamps[tailIndex]!,
        this.startTimestamps?.[tailIndex] ?? 0,
        flags,
        freezeSample,
      );
    }
    const labels = this.labelsBySeriesId[this.seriesIds[tailIndex]!];
    if (!labels) {
      throw new Error(`Missing labels for TSDB head sample ${index}`);
    }
    const startTimestamp = this.startTimestamps?.[tailIndex] ?? 0;
    const timestamp = this.timestamps[tailIndex]!;
    const value = this.values[tailIndex]!;
    const sample = createStoredFloatSample(
      labels,
      timestamp,
      startTimestamp,
      value,
      flags,
    );
    return freezeSample ? Object.freeze(sample) : sample;
  }

  toArray(): Sample[] {
    const samples = new Array<Sample>(this.sampleCount);
    for (let index = 0; index < this.sampleCount; index += 1) {
      samples[index] = this.sampleAt(index)!;
    }
    return samples;
  }

  *[Symbol.iterator](): IterableIterator<Sample> {
    for (let index = 0; index < this.sampleCount; index += 1) {
      yield this.sampleAt(index)!;
    }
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
    freezeSample = true,
  ): Sample {
    const storedHistogram = this.histogramsByIndex.get(index);
    if (!storedHistogram) {
      throw new Error(`Missing native histogram for TSDB head sample ${index}`);
    }
    const histogram = loadHistogram(storedHistogram);
    const labels = this.labelsBySeriesId[seriesId];
    if (!labels) {
      throw new Error(`Missing labels for TSDB head sample ${index}`);
    }
    const sample = {
      kind: 'histogram',
      labels,
      timestamp,
      ...((flags & startTimestampFlag) === 0 ? {} : { startTimestamp }),
      ...((flags & staleFlag) === 0 ? {} : { stale: true as const }),
      histogram,
    } as const;
    return freezeSample ? Object.freeze(sample) : sample;
  }

  private sealTail(): void {
    const chunk = compactHeadChunk(
      packFlags(this.flags),
      this.timestamps,
      this.values,
      this.seriesIds,
      this.startTimestamps,
    );
    this.sealedBackingBytes +=
      chunk.flags.byteLength +
      chunk.timestamps.byteLength +
      chunk.values.byteLength +
      (chunk.startTimestamps?.byteLength ?? 0) +
      chunk.seriesIds.byteLength;
    this.chunks.push(chunk);
    this.timestamps = new Float64Array(chunkSampleCount);
    this.values = new Float64Array(chunkSampleCount);
    this.startTimestamps = undefined;
    this.seriesIds = new Uint32Array(chunkSampleCount);
    this.flags = new Uint8Array(chunkSampleCount);
    this.tailLength = 0;
  }
}
