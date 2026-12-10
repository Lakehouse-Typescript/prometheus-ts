import type { NativeHistogram, NativeHistogramSample } from '../../model/histogram.js';
import type { EncodedNativeHistogramChunk, NativeHistogramChunkEncoding } from './types.js';
import {
  BitWriter,
  type XorWindow,
  counterResetBits,
  staleNaNBits,
  floatBits,
  writeVarbitInt,
  writeVarbitUint,
  writeXorFloat,
  bitWriterVarint,
  writeHistogramLayout,
  histogramForChunk,
  sameHistogramLayout,
  spanCount,
} from './bits.js';

type HistogramEncodingContext = Readonly<{
  firstSample: NativeHistogramSample;
  firstHistogram: NativeHistogram;
  normalizedHistograms: readonly NativeHistogram[];
  hasStartTimestamp: boolean;
}>;

type HistogramEncodingState = {
  writer: BitWriter;
  positiveBucketCount: number;
  negativeBucketCount: number;
  trackBucketState: boolean;
  integerEncoding: boolean;
  positiveIntegerBuckets: bigint[];
  negativeIntegerBuckets: bigint[];
  positiveIntegerBucketDeltas: bigint[];
  negativeIntegerBucketDeltas: bigint[];
  positiveFloatBits: bigint[];
  negativeFloatBits: bigint[];
  positiveFloatWindows: XorWindow[];
  negativeFloatWindows: XorWindow[];
  countWindow: XorWindow;
  zeroCountWindow: XorWindow;
  sumWindow: XorWindow;
  previousTimestamp: bigint;
  previousTimestampDelta: bigint;
  previousIntegerCount: bigint;
  previousIntegerCountDelta: bigint;
  previousIntegerZeroCount: bigint;
  previousIntegerZeroCountDelta: bigint;
  previousFloatCount: bigint;
  previousFloatZeroCount: bigint;
  previousSum: bigint;
  previousStartTimestampDifference: bigint;
};

export function encodeNativeHistogramSamplesChunk(samples: readonly NativeHistogramSample[]): EncodedNativeHistogramChunk {
  const context = validateHistogramChunkSamples(samples);
  const encoding = histogramChunkEncoding(context);
  const writer = new BitWriter();
  const firstStartTimestampChangedOn = writeHistogramChunkHeader(writer, samples, context);
  const state = createHistogramEncodingState(writer, samples.length, context.firstHistogram);
  for (let index = 0; index < samples.length; index += 1) {
    encodeHistogramSample(state, samples[index]!, context.normalizedHistograms[index]!, index, context.hasStartTimestamp, firstStartTimestampChangedOn);
  }
  return Object.freeze({ encoding, data: writer.toBuffer() });
}

export function encodeNativeHistogramChunk(sample: NativeHistogramSample): EncodedNativeHistogramChunk {
  return encodeNativeHistogramSamplesChunk([sample]);
}

function validateHistogramChunkSamples(samples: readonly NativeHistogramSample[]): HistogramEncodingContext {
  if (samples.length === 0) {throw new TypeError('Histogram chunk must contain at least one sample');}
  if (samples.length > 0x3fff) {throw new RangeError('Histogram chunk sample count exceeds the 14-bit limit');}
  const firstSample = samples[0]!;
  const firstHistogram = histogramForChunk(firstSample);
  const hasStartTimestamp = firstSample.startTimestamp !== undefined;
  const normalizedHistograms: NativeHistogram[] = [firstHistogram];
  let previousSample = firstSample;
  for (let index = 1; index < samples.length; index += 1) {
    const sample = samples[index]!;
    const histogram = histogramForChunk(sample);
    validateHistogramChunkSample(sample, histogram, firstSample, firstHistogram, previousSample, hasStartTimestamp);
    normalizedHistograms.push(histogram);
    previousSample = sample;
  }
  return { firstSample, firstHistogram, normalizedHistograms, hasStartTimestamp };
}

function validateHistogramChunkSample(
  sample: NativeHistogramSample,
  histogram: NativeHistogram,
  firstSample: NativeHistogramSample,
  firstHistogram: NativeHistogram,
  previousSample: NativeHistogramSample,
  hasStartTimestamp: boolean,
): void {
  validateHistogramLabels(sample, firstSample);
  if (histogram.representation !== firstHistogram.representation
    || histogram.counterResetHint !== firstHistogram.counterResetHint) {
    throw new TypeError('Histogram chunk samples must use the same representation and counter reset hint');
  }
  if ((sample.startTimestamp !== undefined) !== hasStartTimestamp) {
    throw new TypeError('Histogram chunk samples must consistently include start timestamps');
  }
  if (previousSample.stale && !sample.stale) {
    throw new TypeError('A non-stale histogram cannot follow a stale sample in the same chunk');
  }
  if (!sample.stale && (firstSample.stale || !sameHistogramLayout(firstHistogram, histogram))) {
    throw new TypeError('Histogram chunk samples must use a consistent bucket layout');
  }
  if (sample.timestamp <= previousSample.timestamp) {
    throw new TypeError('Histogram chunk timestamps must be strictly increasing');
  }
}

function validateHistogramLabels(sample: NativeHistogramSample, firstSample: NativeHistogramSample): void {
  if (sample.labels.length !== firstSample.labels.length) {
    throw new TypeError('Histogram chunk samples must have identical labels');
  }
  for (let index = 0; index < sample.labels.length; index += 1) {
    const label = sample.labels[index]!;
    const firstLabel = firstSample.labels[index]!;
    if (label.name !== firstLabel.name || label.value !== firstLabel.value) {
      throw new TypeError('Histogram chunk samples must have identical labels');
    }
  }
}

function histogramChunkEncoding(context: HistogramEncodingContext): NativeHistogramChunkEncoding {
  if (context.firstHistogram.representation === 'integer') {return context.hasStartTimestamp ? 5 : 2;}
  return context.hasStartTimestamp ? 6 : 3;
}

function writeHistogramChunkHeader(
  writer: BitWriter,
  samples: readonly NativeHistogramSample[],
  context: HistogramEncodingContext,
): number {
  const changedOn = firstChangedStartTimestamp(samples, context.hasStartTimestamp);
  const { firstSample, firstHistogram, hasStartTimestamp } = context;
  if (hasStartTimestamp) {
    const countAndReset = BigInt(counterResetBits[firstHistogram.counterResetHint] | ((samples.length >> 8) & 0x3f));
    writer.writeBits(countAndReset, 8);
    writer.writeBits(BigInt(samples.length & 0xff), 8);
    writer.writeBits(BigInt((firstSample.startTimestamp === undefined ? 0 : 0x80) | changedOn), 8);
  } else {
    writer.writeBits(BigInt(samples.length), 16);
    writer.writeBits(BigInt(counterResetBits[firstHistogram.counterResetHint]), 8);
  }
  writeHistogramLayout(writer, firstHistogram);
  return changedOn;
}

function firstChangedStartTimestamp(samples: readonly NativeHistogramSample[], enabled: boolean): number {
  if (!enabled) {return 0;}
  const timestamps = samples.map((sample) => BigInt(sample.startTimestamp!));
  for (let index = 1; index < timestamps.length; index += 1) {
    if (timestamps[index] !== timestamps[index - 1]) {return Math.min(index, 0x7f);}
  }
  return samples.length - 1 >= 0x7f ? 0x7f : 0;
}

function createHistogramEncodingState(
  writer: BitWriter,
  sampleCount: number,
  histogram: NativeHistogram,
): HistogramEncodingState {
  const positiveBucketCount = spanCount(histogram.positiveSpans);
  const negativeBucketCount = spanCount(histogram.negativeSpans);
  const trackBucketState = sampleCount > 1;
  const integerEncoding = histogram.representation === 'integer';
  return {
    writer,
    positiveBucketCount,
    negativeBucketCount,
    trackBucketState,
    integerEncoding,
    positiveIntegerBuckets: trackBucketState && integerEncoding ? new Array<bigint>(positiveBucketCount).fill(0n) : [],
    negativeIntegerBuckets: trackBucketState && integerEncoding ? new Array<bigint>(negativeBucketCount).fill(0n) : [],
    positiveIntegerBucketDeltas: trackBucketState && integerEncoding ? new Array<bigint>(positiveBucketCount).fill(0n) : [],
    negativeIntegerBucketDeltas: trackBucketState && integerEncoding ? new Array<bigint>(negativeBucketCount).fill(0n) : [],
    positiveFloatBits: trackBucketState && !integerEncoding ? new Array<bigint>(positiveBucketCount).fill(0n) : [],
    negativeFloatBits: trackBucketState && !integerEncoding ? new Array<bigint>(negativeBucketCount).fill(0n) : [],
    positiveFloatWindows: trackBucketState && !integerEncoding ? createXorWindows(positiveBucketCount) : [],
    negativeFloatWindows: trackBucketState && !integerEncoding ? createXorWindows(negativeBucketCount) : [],
    countWindow: createXorWindow(),
    zeroCountWindow: createXorWindow(),
    sumWindow: createXorWindow(),
    previousTimestamp: 0n,
    previousTimestampDelta: 0n,
    previousIntegerCount: 0n,
    previousIntegerCountDelta: 0n,
    previousIntegerZeroCount: 0n,
    previousIntegerZeroCountDelta: 0n,
    previousFloatCount: 0n,
    previousFloatZeroCount: 0n,
    previousSum: 0n,
    previousStartTimestampDifference: 0n,
  };
}

function createXorWindow(): XorWindow {
  return { leading: 0xff, trailing: 0 };
}

function createXorWindows(count: number): XorWindow[] {
  return Array.from({ length: count }, createXorWindow);
}

function encodeHistogramSample(
  state: HistogramEncodingState,
  sample: NativeHistogramSample,
  histogram: NativeHistogram,
  index: number,
  hasStartTimestamp: boolean,
  firstStartTimestampChangedOn: number,
): void {
  const timestamp = BigInt(sample.timestamp);
  const previousSampleTimestamp = state.previousTimestamp;
  encodeHistogramTimestamp(state, timestamp, index);
  const stale = sample.stale === true;
  encodeHistogramCountValues(state, histogram, stale, index);
  encodeHistogramSum(state, histogram, stale, index);
  if (!sample.stale) {encodeHistogramBuckets(state, histogram, index);}
  if (hasStartTimestamp) {
    encodeStartTimestamp(state, sample, timestamp, previousSampleTimestamp, index, firstStartTimestampChangedOn);
  }
}

function encodeHistogramTimestamp(state: HistogramEncodingState, timestamp: bigint, index: number): void {
  if (index === 0) {
    writeVarbitInt(state.writer, timestamp);
  } else {
    const timestampDelta = timestamp - state.previousTimestamp;
    writeVarbitInt(state.writer, index === 1 ? timestampDelta : timestampDelta - state.previousTimestampDelta);
    state.previousTimestampDelta = timestampDelta;
  }
  state.previousTimestamp = timestamp;
}

function encodeHistogramCountValues(
  state: HistogramEncodingState,
  histogram: NativeHistogram,
  stale: boolean,
  index: number,
): void {
  if (histogram.representation === 'integer') {
    encodeIntegerCountValues(state, histogram, stale, index);
    return;
  }
  encodeFloatCountValues(state, histogram, index);
}

function encodeIntegerCountValues(
  state: HistogramEncodingState,
  histogram: Extract<NativeHistogram, { representation: 'integer' }>,
  stale: boolean,
  index: number,
): void {
  if (index === 0) {
    writeVarbitUint(state.writer, histogram.count);
    writeVarbitUint(state.writer, histogram.zeroCount);
  } else {
    const countDelta = histogram.count - state.previousIntegerCount;
    const zeroCountDelta = histogram.zeroCount - state.previousIntegerZeroCount;
    writeVarbitInt(state.writer, stale ? 0n : countDelta - state.previousIntegerCountDelta);
    writeVarbitInt(state.writer, stale ? 0n : zeroCountDelta - state.previousIntegerZeroCountDelta);
    state.previousIntegerCountDelta = countDelta;
    state.previousIntegerZeroCountDelta = zeroCountDelta;
  }
  state.previousIntegerCount = histogram.count;
  state.previousIntegerZeroCount = histogram.zeroCount;
}

function encodeFloatCountValues(
  state: HistogramEncodingState,
  histogram: Extract<NativeHistogram, { representation: 'float' }>,
  index: number,
): void {
  const countBits = floatBits(histogram.count);
  const zeroCountBits = floatBits(histogram.zeroCount);
  if (index === 0) {
    state.writer.writeBits(countBits, 64);
    state.writer.writeBits(zeroCountBits, 64);
  } else {
    writeXorFloat(state.writer, countBits, state.previousFloatCount, state.countWindow);
    writeXorFloat(state.writer, zeroCountBits, state.previousFloatZeroCount, state.zeroCountWindow);
  }
  state.previousFloatCount = countBits;
  state.previousFloatZeroCount = zeroCountBits;
}

function encodeHistogramSum(
  state: HistogramEncodingState,
  histogram: NativeHistogram,
  stale: boolean,
  index: number,
): void {
  const sumBits = stale ? staleNaNBits : floatBits(histogram.sum);
  if (index === 0) {state.writer.writeBits(sumBits, 64);}
  else {writeXorFloat(state.writer, sumBits, state.previousSum, state.sumWindow);}
  state.previousSum = sumBits;
}

function encodeHistogramBuckets(state: HistogramEncodingState, histogram: NativeHistogram, index: number): void {
  if (histogram.representation === 'integer') {
    encodeIntegerBucketSeries(state, histogram.positiveDeltas, state.positiveIntegerBuckets, state.positiveIntegerBucketDeltas, index);
    encodeIntegerBucketSeries(state, histogram.negativeDeltas, state.negativeIntegerBuckets, state.negativeIntegerBucketDeltas, index);
    return;
  }
  encodeFloatBucketSeries(state, histogram.positiveCounts, state.positiveFloatBits, state.positiveFloatWindows, index);
  encodeFloatBucketSeries(state, histogram.negativeCounts, state.negativeFloatBits, state.negativeFloatWindows, index);
}

function encodeIntegerBucketSeries(
  state: HistogramEncodingState,
  values: readonly bigint[],
  previousValues: bigint[],
  previousDeltas: bigint[],
  sampleIndex: number,
): void {
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (sampleIndex === 0) {
      writeVarbitInt(state.writer, value);
      if (state.trackBucketState) {previousValues[index] = value;}
    } else {
      const delta = value - previousValues[index]!;
      writeVarbitInt(state.writer, delta - previousDeltas[index]!);
      previousDeltas[index] = delta;
    }
    if (sampleIndex > 0) {previousValues[index] = value;}
  }
}

function encodeFloatBucketSeries(
  state: HistogramEncodingState,
  values: readonly number[],
  previousBits: bigint[],
  windows: XorWindow[],
  sampleIndex: number,
): void {
  for (let index = 0; index < values.length; index += 1) {
    const bits = floatBits(values[index]!);
    if (sampleIndex === 0) {
      state.writer.writeBits(bits, 64);
      if (state.trackBucketState) {previousBits[index] = bits;}
    } else {
      writeXorFloat(state.writer, bits, previousBits[index]!, windows[index]!);
    }
    if (sampleIndex > 0) {previousBits[index] = bits;}
  }
}

function encodeStartTimestamp(
  state: HistogramEncodingState,
  sample: NativeHistogramSample,
  timestamp: bigint,
  previousTimestamp: bigint,
  index: number,
  firstChangedOn: number,
): void {
  const startTimestamp = BigInt(sample.startTimestamp!);
  if (index === 0) {
    bitWriterVarint(state.writer, timestamp - startTimestamp);
    return;
  }
  if (firstChangedOn === 0 || index < firstChangedOn) {return;}
  const difference = previousTimestamp - startTimestamp;
  writeVarbitInt(state.writer, index === firstChangedOn
    ? difference
    : difference - state.previousStartTimestampDifference);
  state.previousStartTimestampDifference = difference;
}
