import {
  createNativeHistogram,
  createNativeHistogramSample,
  type HistogramCounterResetHint,
  type HistogramSpan,
  type NativeHistogramSample,
} from '../../model/histogram.js';
import type { Label } from '../../model/labels.js';

import {
  BitReader,
  type XorWindow,
  numberFromBits,
  readCustomValues,
  readSpans,
  readVarbitInt,
  readVarbitUint,
  readXorFloat,
  readZeroThreshold,
  resetHintByBits,
  spanCount,
  staleNaNBits,
} from './bits.js';
import type { NativeHistogramChunkEncoding } from './types.js';

type HistogramLayout = Readonly<{
  schema: number;
  zeroThreshold: number;
  positiveSpans: readonly HistogramSpan[];
  negativeSpans: readonly HistogramSpan[];
  customValues: readonly number[];
}>;

type HistogramChunkHeader = Readonly<{
  count: number;
  flags: number;
  startHeader: number;
  dataOffset: number;
}>;

type HistogramBucketState = {
  positiveBucketDeltas: bigint[];
  negativeBucketDeltas: bigint[];
  positiveBucketDeltaDeltas: bigint[];
  negativeBucketDeltaDeltas: bigint[];
  positiveBucketBits: bigint[];
  negativeBucketBits: bigint[];
  positiveBucketWindows: XorWindow[];
  negativeBucketWindows: XorWindow[];
};

type HistogramDecodeState = HistogramBucketState & {
  reader: BitReader;
  labels: readonly Label[];
  sampleCount: number;
  usesFloatCounts: boolean;
  usesStartTimestamp: boolean;
  startTimestampKnown: boolean;
  startTimestampChangedOn: number;
  counterResetHint: HistogramCounterResetHint;
  layout: HistogramLayout;
  positiveBucketCount: number;
  negativeBucketCount: number;
  countWindow: XorWindow;
  zeroCountWindow: XorWindow;
  sumWindow: XorWindow;
  timestamp: bigint;
  timestampDelta: bigint;
  integerCount: bigint;
  integerCountDelta: bigint;
  integerZeroCount: bigint;
  integerZeroCountDelta: bigint;
  floatCountBits: bigint;
  floatZeroCountBits: bigint;
  sumBits: bigint;
  previousStartTimestamp: bigint | undefined;
  startTimestampDifference: bigint;
};

type HistogramBucketValues = Readonly<{
  positiveDeltas: bigint[];
  negativeDeltas: bigint[];
  positiveCounts: number[];
  negativeCounts: number[];
}>;

function readCounterResetHint(flags: number): HistogramCounterResetHint {
  return resetHintByBits[flags & 0b11000000]!;
}

function decodeHistogramLayout(
  reader: BitReader,
  legacy: boolean,
): HistogramLayout {
  const zeroThreshold = readZeroThreshold(reader);
  const schemaValue = readVarbitInt(reader);
  if (schemaValue < -128n || schemaValue > 127n) {
    throw new RangeError('Histogram schema is outside int8');
  }
  const schema = Number(schemaValue);
  const positiveSpans = readSpans(reader, 'Positive histogram');
  const negativeSpans = readSpans(reader, 'Negative histogram');
  const customValues = readCustomValues(reader, schema, legacy);
  if (legacy && schema !== -53 && readVarbitUint(reader) !== 0n) {
    throw new TypeError('Invalid legacy histogram layout');
  }
  return Object.freeze({
    schema,
    zeroThreshold,
    positiveSpans,
    negativeSpans,
    customValues,
  });
}

function decodeHistogramSampleCount(
  data: Buffer,
  isStartTimestampEncoding: boolean,
): HistogramChunkHeader {
  if (data.length < 3) {
    throw new TypeError('Histogram chunk is shorter than its header');
  }
  const first = data[0]!;
  const second = data[1]!;
  const third = data[2]!;
  if (isStartTimestampEncoding) {
    return Object.freeze({
      count: ((first & 0b00111111) << 8) | second,
      flags: first & 0b11000000,
      startHeader: third,
      dataOffset: 3,
    });
  }
  return Object.freeze({
    count: data.readUInt16BE(0),
    flags: third,
    startHeader: 0,
    dataOffset: 3,
  });
}

function createHistogramBucketState(
  positiveCount: number,
  negativeCount: number,
): HistogramBucketState {
  return {
    positiveBucketDeltas: new Array<bigint>(positiveCount).fill(0n),
    negativeBucketDeltas: new Array<bigint>(negativeCount).fill(0n),
    positiveBucketDeltaDeltas: new Array<bigint>(positiveCount).fill(0n),
    negativeBucketDeltaDeltas: new Array<bigint>(negativeCount).fill(0n),
    positiveBucketBits: new Array<bigint>(positiveCount).fill(0n),
    negativeBucketBits: new Array<bigint>(negativeCount).fill(0n),
    positiveBucketWindows: createXorWindows(positiveCount),
    negativeBucketWindows: createXorWindows(negativeCount),
  };
}

function createXorWindows(count: number): XorWindow[] {
  return Array.from({ length: count }, (): XorWindow => ({
    leading: 0xff,
    trailing: 0,
  }));
}

function createHistogramDecodeState(
  encoding: NativeHistogramChunkEncoding,
  data: Buffer,
  labels: readonly Label[],
  legacy = false,
): HistogramDecodeState {
  const usesFloatCounts = encoding === 3 || encoding === 6;
  const usesStartTimestamp = encoding === 5 || encoding === 6;
  const header = decodeHistogramSampleCount(data, usesStartTimestamp);
  if (header.count === 0 || header.count > 0x3fff) {
    throw new TypeError('Histogram chunk has an invalid sample count');
  }
  const reader = new BitReader(data.subarray(header.dataOffset));
  const layout = decodeHistogramLayout(reader, legacy);
  const positiveBucketCount = spanCount(layout.positiveSpans);
  const negativeBucketCount = spanCount(layout.negativeSpans);
  if (positiveBucketCount + negativeBucketCount > 1_000_000) {
    throw new RangeError('Histogram chunk exceeds the bucket limit');
  }
  const bucketState = createHistogramBucketState(
    positiveBucketCount,
    negativeBucketCount,
  );
  return {
    ...bucketState,
    reader,
    labels,
    sampleCount: header.count,
    usesFloatCounts,
    usesStartTimestamp,
    startTimestampKnown:
      usesStartTimestamp && (header.startHeader & 0x80) !== 0,
    startTimestampChangedOn: header.startHeader & 0x7f,
    counterResetHint: readCounterResetHint(header.flags),
    layout,
    positiveBucketCount,
    negativeBucketCount,
    countWindow: { leading: 0xff, trailing: 0 },
    zeroCountWindow: { leading: 0xff, trailing: 0 },
    sumWindow: { leading: 0xff, trailing: 0 },
    timestamp: 0n,
    timestampDelta: 0n,
    integerCount: 0n,
    integerCountDelta: 0n,
    integerZeroCount: 0n,
    integerZeroCountDelta: 0n,
    floatCountBits: 0n,
    floatZeroCountBits: 0n,
    sumBits: 0n,
    previousStartTimestamp: undefined,
    startTimestampDifference: 0n,
  };
}

export function* decodeNativeHistogramChunkSamples(
  encoding: NativeHistogramChunkEncoding,
  data: Buffer,
  labels: readonly Label[],
  normalizeCounterResetHints = false,
): Generator<NativeHistogramSample> {
  const validate = (legacy: boolean): void => {
    const state = createHistogramDecodeState(encoding, data, labels, legacy);
    for (let index = 0; index < state.sampleCount; index += 1) {
      decodeHistogramSample(state, index);
    }
    if (!state.reader.hasOnlyPadding()) {
      throw new TypeError('Unexpected data after histogram chunk');
    }
  };
  let legacy = false;
  try {
    validate(false);
  } catch (error) {
    try {
      validate(true);
      legacy = true;
    } catch {
      throw error;
    }
  }
  const state = createHistogramDecodeState(encoding, data, labels, legacy);
  const headerHint = state.counterResetHint;
  for (let index = 0; index < state.sampleCount; index += 1) {
    // A query cannot assume the preceding chunk is still adjacent.
    if (normalizeCounterResetHints && headerHint !== 'gauge') {
      state.counterResetHint = index === 0 ? 'unknown' : 'no-reset';
    }
    yield decodeHistogramSample(state, index);
  }
}

function decodeHistogramSample(
  state: HistogramDecodeState,
  index: number,
): NativeHistogramSample {
  const previousTimestamp = state.timestamp;
  decodeHistogramTimestamp(state, index);
  decodeHistogramCounts(state, index);
  state.sumBits =
    index === 0
      ? state.reader.readBits(64)
      : readXorFloat(state.reader, state.sumBits, state.sumWindow);
  const stale = state.sumBits === staleNaNBits;
  const buckets = decodeHistogramBuckets(state, index, stale);
  const startTimestamp = decodeHistogramStartTimestamp(
    state,
    index,
    previousTimestamp,
  );
  return createDecodedHistogramSample(state, buckets, stale, startTimestamp);
}

function decodeHistogramTimestamp(
  state: HistogramDecodeState,
  index: number,
): void {
  const encodedTimestamp = readVarbitInt(state.reader);
  if (index === 0) {
    state.timestamp = encodedTimestamp;
    return;
  }
  state.timestampDelta =
    index > 1 ? state.timestampDelta + encodedTimestamp : encodedTimestamp;
  if (state.timestampDelta <= 0n) {
    throw new TypeError('Histogram chunk timestamps are not increasing');
  }
  state.timestamp += state.timestampDelta;
}

function decodeHistogramCounts(
  state: HistogramDecodeState,
  index: number,
): void {
  if (state.usesFloatCounts) {
    decodeFloatHistogramCounts(state, index);
    return;
  }
  decodeIntegerHistogramCounts(state, index);
}

function decodeFloatHistogramCounts(
  state: HistogramDecodeState,
  index: number,
): void {
  state.floatCountBits =
    index === 0
      ? state.reader.readBits(64)
      : readXorFloat(state.reader, state.floatCountBits, state.countWindow);
  state.floatZeroCountBits =
    index === 0
      ? state.reader.readBits(64)
      : readXorFloat(
          state.reader,
          state.floatZeroCountBits,
          state.zeroCountWindow,
        );
}

function decodeIntegerHistogramCounts(
  state: HistogramDecodeState,
  index: number,
): void {
  const encodedCount =
    index === 0 ? readVarbitUint(state.reader) : readVarbitInt(state.reader);
  state.integerCount = decodeIntegerCountValue(
    encodedCount,
    state.integerCount,
    state,
    index,
    false,
  );
  const encodedZeroCount =
    index === 0 ? readVarbitUint(state.reader) : readVarbitInt(state.reader);
  state.integerZeroCount = decodeIntegerCountValue(
    encodedZeroCount,
    state.integerZeroCount,
    state,
    index,
    true,
  );
}

function decodeIntegerCountValue(
  encoded: bigint,
  previousValue: bigint,
  state: HistogramDecodeState,
  index: number,
  isZeroCount: boolean,
): bigint {
  if (index === 0) {
    return encoded;
  }
  const previousDelta = isZeroCount
    ? state.integerZeroCountDelta
    : state.integerCountDelta;
  const delta = index > 1 ? previousDelta + encoded : encoded;
  if (isZeroCount) {
    state.integerZeroCountDelta = delta;
  } else {
    state.integerCountDelta = delta;
  }
  return BigInt.asUintN(64, previousValue + delta);
}

function decodeHistogramBuckets(
  state: HistogramDecodeState,
  index: number,
  stale: boolean,
): HistogramBucketValues {
  if (stale) {
    return createStaleHistogramBuckets(state);
  }
  if (state.usesFloatCounts) {
    return decodeFloatHistogramBuckets(state, index);
  }
  return decodeIntegerHistogramBuckets(state, index);
}

function createStaleHistogramBuckets(
  state: HistogramDecodeState,
): HistogramBucketValues {
  return {
    positiveDeltas: new Array<bigint>(state.positiveBucketCount).fill(0n),
    negativeDeltas: new Array<bigint>(state.negativeBucketCount).fill(0n),
    positiveCounts: new Array<number>(state.positiveBucketCount).fill(0),
    negativeCounts: new Array<number>(state.negativeBucketCount).fill(0),
  };
}

function decodeFloatHistogramBuckets(
  state: HistogramDecodeState,
  index: number,
): HistogramBucketValues {
  return {
    positiveDeltas: [],
    negativeDeltas: [],
    positiveCounts: decodeFloatBucketSeries(
      state.reader,
      index,
      state.positiveBucketBits,
      state.positiveBucketWindows,
    ),
    negativeCounts: decodeFloatBucketSeries(
      state.reader,
      index,
      state.negativeBucketBits,
      state.negativeBucketWindows,
    ),
  };
}

function decodeFloatBucketSeries(
  reader: BitReader,
  sampleIndex: number,
  previousBits: bigint[],
  windows: XorWindow[],
): number[] {
  const values: number[] = [];
  for (let index = 0; index < previousBits.length; index += 1) {
    const bits =
      sampleIndex === 0
        ? reader.readBits(64)
        : readXorFloat(reader, previousBits[index]!, windows[index]!);
    previousBits[index] = bits;
    values.push(numberFromBits(bits));
  }
  return values;
}

function decodeIntegerHistogramBuckets(
  state: HistogramDecodeState,
  index: number,
): HistogramBucketValues {
  return {
    positiveDeltas: decodeIntegerBucketSeries(
      state.reader,
      index,
      state.positiveBucketDeltas,
      state.positiveBucketDeltaDeltas,
    ),
    negativeDeltas: decodeIntegerBucketSeries(
      state.reader,
      index,
      state.negativeBucketDeltas,
      state.negativeBucketDeltaDeltas,
    ),
    positiveCounts: [],
    negativeCounts: [],
  };
}

function decodeIntegerBucketSeries(
  reader: BitReader,
  sampleIndex: number,
  previousValues: bigint[],
  previousDeltas: bigint[],
): bigint[] {
  const values: bigint[] = [];
  for (let index = 0; index < previousValues.length; index += 1) {
    const encoded = readVarbitInt(reader);
    if (sampleIndex === 0) {
      previousValues[index] = encoded;
    } else {
      previousDeltas[index] =
        sampleIndex > 1 ? previousDeltas[index]! + encoded : encoded;
      previousValues[index] = previousValues[index]! + previousDeltas[index]!;
    }
    values.push(previousValues[index]!);
  }
  return values;
}

function decodeHistogramStartTimestamp(
  state: HistogramDecodeState,
  index: number,
  previousTimestamp: bigint,
): bigint | undefined {
  if (!state.usesStartTimestamp) {
    return undefined;
  }
  if (index === 0 && state.startTimestampKnown) {
    state.startTimestampDifference = state.reader.readSignedVarint();
    state.previousStartTimestamp =
      state.timestamp - state.startTimestampDifference;
    return state.previousStartTimestamp;
  }
  if (
    index > 0 &&
    state.startTimestampChangedOn > 0 &&
    index >= state.startTimestampChangedOn
  ) {
    const encodedDifference = readVarbitInt(state.reader);
    state.startTimestampDifference =
      index === state.startTimestampChangedOn
        ? encodedDifference
        : state.startTimestampDifference + encodedDifference;
    state.previousStartTimestamp =
      previousTimestamp - state.startTimestampDifference;
  }
  return state.previousStartTimestamp;
}

function createDecodedHistogramSample(
  state: HistogramDecodeState,
  buckets: HistogramBucketValues,
  stale: boolean,
  startTimestamp: bigint | undefined,
): NativeHistogramSample {
  const timestamp = Number(state.timestamp);
  if (!Number.isSafeInteger(timestamp)) {
    throw new RangeError(
      'Histogram timestamp exceeds safe integer millisecond precision',
    );
  }
  const parsedStartTimestamp =
    startTimestamp === undefined ? undefined : Number(startTimestamp);
  if (
    parsedStartTimestamp !== undefined &&
    !Number.isSafeInteger(parsedStartTimestamp)
  ) {
    throw new RangeError(
      'Histogram start timestamp exceeds safe integer millisecond precision',
    );
  }
  const histogram = state.usesFloatCounts
    ? createFloatHistogram(state, buckets, stale)
    : createIntegerHistogram(state, buckets, stale);
  return createNativeHistogramSample({
    labels: state.labels,
    timestamp,
    ...(parsedStartTimestamp === undefined
      ? {}
      : { startTimestamp: parsedStartTimestamp }),
    ...(stale ? { stale: true as const } : {}),
    histogram,
  });
}

function createFloatHistogram(
  state: HistogramDecodeState,
  buckets: HistogramBucketValues,
  stale: boolean,
): ReturnType<typeof createNativeHistogram> {
  return createNativeHistogram({
    representation: 'float',
    ...state.layout,
    count: stale ? 0 : numberFromBits(state.floatCountBits),
    zeroCount: stale ? 0 : numberFromBits(state.floatZeroCountBits),
    sum: numberFromBits(state.sumBits),
    negativeCounts: buckets.negativeCounts,
    positiveCounts: buckets.positiveCounts,
    counterResetHint: state.counterResetHint,
  });
}

function createIntegerHistogram(
  state: HistogramDecodeState,
  buckets: HistogramBucketValues,
  stale: boolean,
): ReturnType<typeof createNativeHistogram> {
  return createNativeHistogram({
    representation: 'integer',
    ...state.layout,
    count: stale ? 0n : state.integerCount,
    zeroCount: stale ? 0n : state.integerZeroCount,
    sum: numberFromBits(state.sumBits),
    negativeDeltas: buckets.negativeDeltas,
    positiveDeltas: buckets.positiveDeltas,
    counterResetHint: state.counterResetHint,
  });
}

export function decodeNativeHistogramChunk(
  encoding: NativeHistogramChunkEncoding,
  data: Buffer,
  labels: readonly Label[],
): readonly NativeHistogramSample[] {
  return Object.freeze([
    ...decodeNativeHistogramChunkSamples(encoding, data, labels),
  ]);
}
