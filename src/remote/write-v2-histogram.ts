import {
  CUSTOM_BUCKET_SCHEMA,
  createNativeHistogramSample,
  createNativeHistogramSampleAsync,
  type HistogramCounterResetHint,
  type HistogramSpan,
  type NativeHistogramInput,
  type NativeHistogramSample,
} from '../model/histogram.js';
import type { Label } from '../model/labels.js';
import {
  readField,
  readLengthDelimited,
  readSafeInt64,
  readVarint,
  requireWireType,
  skipField,
  type ProtobufCursor,
} from '../util/protobuf.js';
import { RemoteWritePayloadTooLargeError } from './write-v1-snappy.js';
import type { RawHistogram } from './write-v2-types.js';
import {
  appendPackedRepeated,
  appendPackedRepeatedAsync,
  appendRepeatedDoubles,
  appendRepeatedDoublesAsync,
  checkpointRemoteWriteDecode,
  decodeZigZag,
  readBucketSpan,
  readBucketSpanAsync,
  readDouble,
  readDoubleField,
  readPackedDoubles,
} from './write-v2-wire-utils.js';
import { maxBucketsPerHistogramSide, staleNaNBits, uint32Max } from './write-v2-types.js';

type RemoteWriteCursor = ProtobufCursor;

type HistogramDecodeState = {
  bytes: Buffer;
  cursor: RemoteWriteCursor;
  countInt: bigint | undefined;
  countFloat: number | undefined;
  zeroCountInt: bigint | undefined;
  zeroCountFloat: number | undefined;
  sum: number;
  sumIsStale: boolean;
  schema: number;
  zeroThreshold: number;
  negativeSpans: HistogramSpan[];
  positiveSpans: HistogramSpan[];
  negativeDeltas: bigint[];
  positiveDeltas: bigint[];
  negativeCounts: number[];
  positiveCounts: number[];
  customValues: number[];
  resetHintNumber: number;
  timestamp: number;
  startTimestamp: number;
};

function createHistogramDecodeState(bytes: Buffer): HistogramDecodeState {
  return {
    bytes,
    cursor: { offset: 0 },
    countInt: undefined,
    countFloat: undefined,
    zeroCountInt: undefined,
    zeroCountFloat: undefined,
    sum: 0,
    sumIsStale: false,
    schema: 0,
    zeroThreshold: 0,
    negativeSpans: [],
    positiveSpans: [],
    negativeDeltas: [],
    positiveDeltas: [],
    negativeCounts: [],
    positiveCounts: [],
    customValues: [],
    resetHintNumber: 0,
    timestamp: 0,
    startTimestamp: 0,
  };
}

function readHistogramValueField(
  state: HistogramDecodeState,
  field: Readonly<{ number: number; wireType: number }>,
): boolean {
  const { bytes, cursor } = state;
  switch (field.number) {
    case 1:
      requireWireType(field, 0);
      state.countInt = readVarint(bytes, cursor, 'Histogram integer count');
      state.countFloat = undefined;
      return true;
    case 2:
      state.countFloat = readDoubleField(bytes, cursor, field, 'Histogram float count');
      state.countInt = undefined;
      return true;
    case 3:
      state.sumIsStale = field.wireType === 1
        && cursor.offset + 8 <= bytes.length
        && bytes.readBigUInt64LE(cursor.offset) === staleNaNBits;
      state.sum = readDoubleField(bytes, cursor, field, 'Histogram sum');
      return true;
    case 4: {
      requireWireType(field, 0);
      const encoded = readVarint(bytes, cursor, 'Histogram schema');
      if (encoded > uint32Max) {throw new RangeError('Histogram schema exceeds sint32');}
      state.schema = Number(decodeZigZag(encoded));
      return true;
    }
    case 5:
      state.zeroThreshold = readDoubleField(bytes, cursor, field, 'Histogram zero threshold');
      return true;
    case 6:
      requireWireType(field, 0);
      state.zeroCountInt = readVarint(bytes, cursor, 'Histogram integer zero count');
      state.zeroCountFloat = undefined;
      return true;
    case 7:
      state.zeroCountFloat = readDoubleField(bytes, cursor, field, 'Histogram float zero count');
      state.zeroCountInt = undefined;
      return true;
    default:
      return false;
  }
}

function readHistogramBucketField(
  state: HistogramDecodeState,
  field: Readonly<{ number: number; wireType: number }>,
): boolean {
  const { bytes, cursor } = state;
  switch (field.number) {
    case 8:
      requireWireType(field, 2);
      if (state.negativeSpans.length >= maxBucketsPerHistogramSide) {throw new RemoteWritePayloadTooLargeError('Negative histogram spans exceed the bucket limit');}
      state.negativeSpans.push(readBucketSpan(readLengthDelimited(bytes, cursor, 'Negative histogram span')));
      return true;
    case 9:
      appendPackedRepeated(bytes, cursor, field, state.negativeDeltas, 'Negative histogram delta', (value) => BigInt.asIntN(64, decodeZigZag(value)));
      return true;
    case 10:
      appendRepeatedDoubles(bytes, cursor, field, state.negativeCounts, 'Negative histogram count');
      return true;
    case 11:
      requireWireType(field, 2);
      if (state.positiveSpans.length >= maxBucketsPerHistogramSide) {throw new RemoteWritePayloadTooLargeError('Positive histogram spans exceed the bucket limit');}
      state.positiveSpans.push(readBucketSpan(readLengthDelimited(bytes, cursor, 'Positive histogram span')));
      return true;
    case 12:
      appendPackedRepeated(bytes, cursor, field, state.positiveDeltas, 'Positive histogram delta', (value) => BigInt.asIntN(64, decodeZigZag(value)));
      return true;
    case 13:
      appendRepeatedDoubles(bytes, cursor, field, state.positiveCounts, 'Positive histogram count');
      return true;
    default:
      return false;
  }
}

function appendCustomBounds(state: HistogramDecodeState, field: Readonly<{ number: number; wireType: number }>): void {
  const { bytes, cursor, customValues } = state;
  if (field.wireType === 1) {
    customValues.push(readDouble(bytes, cursor, 'Custom histogram boundary'));
  } else {
    requireWireType(field, 2);
    const packed = readPackedDoubles(
      readLengthDelimited(bytes, cursor, 'Custom histogram boundaries'),
      'Custom histogram boundaries',
      maxBucketsPerHistogramSide - customValues.length,
    );
    for (const value of packed) {customValues.push(value);}
  }
  if (customValues.length > maxBucketsPerHistogramSide) {
    throw new RemoteWritePayloadTooLargeError('Custom histogram boundaries exceed the bucket limit');
  }
}

async function appendCustomBoundsAsync(
  state: HistogramDecodeState,
  field: Readonly<{ number: number; wireType: number }>,
  checkTimeout?: () => void,
): Promise<void> {
  const { bytes, cursor, customValues } = state;
  if (field.wireType === 1) {
    customValues.push(readDouble(bytes, cursor, 'Custom histogram boundary'));
    if (customValues.length > maxBucketsPerHistogramSide) {
      throw new RemoteWritePayloadTooLargeError('Custom histogram boundaries exceed the bucket limit');
    }
    return;
  }
  requireWireType(field, 2);
  const packedBytes = readLengthDelimited(bytes, cursor, 'Custom histogram boundaries');
  if (packedBytes.length % 8 !== 0) {throw new TypeError('Custom histogram boundaries length is not a multiple of eight bytes');}
  const count = packedBytes.length / 8;
  const maximum = maxBucketsPerHistogramSide - customValues.length;
  if (count > maximum) {throw new RemoteWritePayloadTooLargeError(`Custom histogram boundaries exceeds ${maximum} values`);}
  for (let offset = 0; offset < packedBytes.length; offset += 8) {
    customValues.push(packedBytes.readDoubleLE(offset));
    if ((offset / 8 + 1) % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
}

function readHistogramFooterField(
  state: HistogramDecodeState,
  field: Readonly<{ number: number; wireType: number }>,
  includeStartTimestamp: boolean,
): void {
  const { bytes, cursor } = state;
  switch (field.number) {
    case 14:
      requireWireType(field, 0);
      state.resetHintNumber = Number(readVarint(bytes, cursor, 'Histogram reset hint'));
      return;
    case 15:
      requireWireType(field, 0);
      state.timestamp = readSafeInt64(bytes, cursor, 'Histogram timestamp');
      return;
    case 16:
      appendCustomBounds(state, field);
      return;
    case 17:
      if (!includeStartTimestamp) {
        skipField(bytes, cursor, field.wireType);
        return;
      }
      requireWireType(field, 0);
      state.startTimestamp = readSafeInt64(bytes, cursor, 'Histogram start timestamp');
      return;
    default:
      skipField(bytes, cursor, field.wireType);
  }
}

async function readHistogramBucketFieldAsync(
  state: HistogramDecodeState,
  field: Readonly<{ number: number; wireType: number }>,
  checkTimeout?: () => void,
): Promise<boolean> {
  const { bytes, cursor } = state;
  switch (field.number) {
    case 8:
      requireWireType(field, 2);
      if (state.negativeSpans.length >= maxBucketsPerHistogramSide) {throw new RemoteWritePayloadTooLargeError('Negative histogram spans exceed the bucket limit');}
      state.negativeSpans.push(await readBucketSpanAsync(readLengthDelimited(bytes, cursor, 'Negative histogram span'), checkTimeout));
      return true;
    case 9:
      await appendPackedRepeatedAsync(bytes, cursor, field, state.negativeDeltas, 'Negative histogram delta', (value) => BigInt.asIntN(64, decodeZigZag(value)), checkTimeout);
      return true;
    case 10:
      await appendRepeatedDoublesAsync(bytes, cursor, field, state.negativeCounts, 'Negative histogram count', checkTimeout);
      return true;
    case 11:
      requireWireType(field, 2);
      if (state.positiveSpans.length >= maxBucketsPerHistogramSide) {throw new RemoteWritePayloadTooLargeError('Positive histogram spans exceed the bucket limit');}
      state.positiveSpans.push(await readBucketSpanAsync(readLengthDelimited(bytes, cursor, 'Positive histogram span'), checkTimeout));
      return true;
    case 12:
      await appendPackedRepeatedAsync(bytes, cursor, field, state.positiveDeltas, 'Positive histogram delta', (value) => BigInt.asIntN(64, decodeZigZag(value)), checkTimeout);
      return true;
    case 13:
      await appendRepeatedDoublesAsync(bytes, cursor, field, state.positiveCounts, 'Positive histogram count', checkTimeout);
      return true;
    default:
      return false;
  }
}

function staleHistogram(state: HistogramDecodeState): RawHistogram {
  return Object.freeze({
    timestamp: state.timestamp,
    startTimestamp: state.startTimestamp,
    stale: true,
    input: Object.freeze({
      representation: 'integer',
      schema: 0,
      count: 0n,
      sum: Number.NaN,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: Object.freeze([]),
      negativeDeltas: Object.freeze([]),
      positiveSpans: Object.freeze([]),
      positiveDeltas: Object.freeze([]),
      customValues: Object.freeze([]),
      counterResetHint: 'unknown',
    }),
  });
}

function createHistogramInput(state: HistogramDecodeState, counterResetHint: HistogramCounterResetHint): NativeHistogramInput {
  const inferredFloat = state.countFloat !== undefined || state.zeroCountFloat !== undefined
    || state.negativeCounts.length > 0 || state.positiveCounts.length > 0;
  if (inferredFloat && (state.countInt !== undefined || state.zeroCountInt !== undefined
    || state.negativeDeltas.length > 0 || state.positiveDeltas.length > 0)) {
    throw new TypeError('A native histogram cannot mix integer and floating point counts');
  }
  if (state.schema === CUSTOM_BUCKET_SCHEMA && state.customValues.length === 0
    && state.positiveSpans.some((span) => span.length > 0)) {
    throw new TypeError('Custom histogram buckets require custom boundaries');
  }
  if (inferredFloat) {
    return {
      representation: 'float',
      schema: state.schema,
      count: state.countFloat ?? 0,
      sum: state.sum,
      zeroCount: state.zeroCountFloat ?? 0,
      zeroThreshold: state.zeroThreshold,
      negativeSpans: state.negativeSpans,
      negativeCounts: state.negativeCounts,
      positiveSpans: state.positiveSpans,
      positiveCounts: state.positiveCounts,
      customValues: state.customValues,
      counterResetHint,
    };
  }
  return {
    representation: 'integer',
    schema: state.schema,
    count: state.countInt ?? 0n,
    sum: state.sum,
    zeroCount: state.zeroCountInt ?? 0n,
    zeroThreshold: state.zeroThreshold,
    negativeSpans: state.negativeSpans,
    negativeDeltas: state.negativeDeltas,
    positiveSpans: state.positiveSpans,
    positiveDeltas: state.positiveDeltas,
    customValues: state.customValues,
    counterResetHint,
  };
}

function finishHistogram(state: HistogramDecodeState): RawHistogram {
  const resetHints: readonly HistogramCounterResetHint[] = ['unknown', 'reset', 'no-reset', 'gauge'];
  const counterResetHint = resetHints[state.resetHintNumber];
  if (!counterResetHint) {throw new TypeError(`Invalid histogram reset hint ${state.resetHintNumber}`);}
  if (state.sumIsStale) {return staleHistogram(state);}
  const input = createHistogramInput(state, counterResetHint);
  return Object.freeze({ timestamp: state.timestamp, startTimestamp: state.startTimestamp, input, stale: false });
}

export function readHistogram(
  bytes: Buffer,
  includeStartTimestamp = true,
): RawHistogram {
  const state = createHistogramDecodeState(bytes);
  while (state.cursor.offset < bytes.length) {
    const field = readField(bytes, state.cursor);
    if (readHistogramValueField(state, field)) {continue;}
    if (readHistogramBucketField(state, field)) {continue;}
    readHistogramFooterField(state, field, includeStartTimestamp);
  }
  return finishHistogram(state);
}

export async function readHistogramAsync(
  bytes: Buffer,
  checkTimeout?: () => void,
  includeStartTimestamp = true,
): Promise<RawHistogram> {
  const state = createHistogramDecodeState(bytes);
  let processedFields = 0;
  while (state.cursor.offset < bytes.length) {
    const field = readField(bytes, state.cursor);
    if (!readHistogramValueField(state, field)) {
      const handledBucket = await readHistogramBucketFieldAsync(state, field, checkTimeout);
      if (!handledBucket) {
        if (field.number === 16) {await appendCustomBoundsAsync(state, field, checkTimeout);}
        else {readHistogramFooterField(state, field, includeStartTimestamp);}
      }
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return finishHistogram(state);
}

function decodedHistogramSampleInput(
  histogram: RawHistogram,
  labels: readonly Label[],
) {
  return {
    labels,
    timestamp: histogram.timestamp,
    ...(histogram.startTimestamp === 0
      ? {}
      : { startTimestamp: histogram.startTimestamp }),
    ...(histogram.stale ? { stale: true as const } : {}),
    histogram: histogram.input,
  };
}

export function decodeRemoteHistogramSample(
  bytes: Buffer,
  labels: readonly Label[],
  includeStartTimestamp = true,
): NativeHistogramSample {
  return createNativeHistogramSample(
    decodedHistogramSampleInput(
      readHistogram(bytes, includeStartTimestamp),
      labels,
    ),
  );
}

export async function decodeRemoteHistogramSampleAsync(
  bytes: Buffer,
  labels: readonly Label[],
  checkTimeout?: () => void,
  includeStartTimestamp = true,
): Promise<NativeHistogramSample> {
  const histogram = await readHistogramAsync(
    bytes,
    checkTimeout,
    includeStartTimestamp,
  );
  return createNativeHistogramSampleAsync(
    decodedHistogramSampleInput(histogram, labels),
    checkTimeout,
  );
}

export function decodeRemoteHistogramSampleV1(
  bytes: Buffer,
  labels: readonly Label[],
): NativeHistogramSample {
  return decodeRemoteHistogramSample(bytes, labels, false);
}

export function decodeRemoteHistogramSampleV1Async(
  bytes: Buffer,
  labels: readonly Label[],
  checkTimeout?: () => void,
): Promise<NativeHistogramSample> {
  return decodeRemoteHistogramSampleAsync(bytes, labels, checkTimeout, false);
}
