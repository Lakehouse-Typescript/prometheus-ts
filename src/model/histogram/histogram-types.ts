import { normalizeLabels, type Label } from '../labels.js';
import { integerBucketCounts } from './histogram-resolution.js';

export const CUSTOM_BUCKET_SCHEMA = -53;

export const uint64Max = (1n << 64n) - 1n;

export const int64Min = -(1n << 63n);

export const int64Max = (1n << 63n) - 1n;

export const int32Min = -(2 ** 31);

export const int32Max = (2 ** 31) - 1;

export const uint32Max = (2 ** 32) - 1;

export const maxNativeHistogramBuckets = 1_000_000;

export const maxNativeHistogramSchema = 52;

export const promQLHistogramResults = new WeakSet<object>();

export const MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA = 8;

export type HistogramSpan = Readonly<{
  offset: number;
  length: number;
}>;

export type HistogramCounterResetHint = 'unknown' | 'reset' | 'no-reset' | 'gauge';

export type HistogramStructure<Count, BucketCount> = Readonly<{
  schema: number;
  count: Count;
  sum: number;
  zeroCount: BucketCount;
  zeroThreshold: number;
  negativeSpans: readonly HistogramSpan[];
  positiveSpans: readonly HistogramSpan[];
  customValues: readonly number[];
  counterResetHint: HistogramCounterResetHint;
}>;

export type IntegerNativeHistogram = HistogramStructure<bigint, bigint> & Readonly<{
  representation: 'integer';
  negativeDeltas: readonly bigint[];
  positiveDeltas: readonly bigint[];
}>;

export type FloatNativeHistogram = HistogramStructure<number, number> & Readonly<{
  representation: 'float';
  negativeCounts: readonly number[];
  positiveCounts: readonly number[];
}>;

export type NativeHistogram = IntegerNativeHistogram | FloatNativeHistogram;

export type NativeHistogramInput =
  | (Omit<IntegerNativeHistogram, 'counterResetHint'> & { counterResetHint?: HistogramCounterResetHint })
  | (Omit<FloatNativeHistogram, 'counterResetHint'> & { counterResetHint?: HistogramCounterResetHint });

export type NativeHistogramSample = Readonly<{
  kind: 'histogram';
  labels: readonly Label[];
  timestamp: number;
  startTimestamp?: number;
  stale?: true;
  histogram: NativeHistogram;
}>;

export type NativeHistogramSampleInput = Readonly<{
  labels: readonly Label[];
  timestamp: number;
  startTimestamp?: number;
  stale?: true;
  histogram: NativeHistogramInput | NativeHistogram;
}>;

export type NativeHistogramBucket = Readonly<{
  side: 'negative' | 'zero' | 'positive' | 'custom';
  index: number;
  lower: number;
  upper: number;
  lowerInclusive: boolean;
  upperInclusive: boolean;
  count: bigint | number;
}>;

export function assertFiniteNonNegative(value: number, context: string): void {
  if (!Number.isFinite(value) || value < 0) {throw new RangeError(`${context} must be a finite non-negative number`);}
}

export function assertSchema(schema: number): void {
  if (!Number.isInteger(schema) || (schema !== CUSTOM_BUCKET_SCHEMA && (schema < -4 || schema > maxNativeHistogramSchema))) {
    throw new RangeError(`Unsupported native histogram schema ${schema}`);
  }
}

export function validateIntegerCount(value: bigint, context: string, signed = false): void {
  if (typeof value !== 'bigint') {throw new TypeError(`${context} must be a bigint`);}
  if (signed ? value < int64Min || value > int64Max : value < 0n || value > uint64Max) {
    throw new RangeError(`${context} is outside its 64-bit range`);
  }
}

export function validateFloatCount(value: number, context: string, allowQueryResult = false): void {
  if (typeof value !== 'number' || (!allowQueryResult && (!Number.isFinite(value) || value < 0))) {
    throw new TypeError(`${context} must be a finite non-negative number`);
  }
}

export function normalizeSpans(spans: readonly HistogramSpan[], context: string): readonly HistogramSpan[] {
  let end = 0;
  const normalized = spans.map((span, index) => {
    if (!Number.isInteger(span.offset) || span.offset < int32Min || span.offset > int32Max) {
      throw new RangeError(`${context}[${index}].offset must be an int32`);
    }
    if (!Number.isInteger(span.length) || span.length < 0 || span.length > uint32Max) {
      throw new RangeError(`${context}[${index}].length must be a uint32`);
    }
    if (index > 0 && span.offset < 0) {throw new RangeError(`${context}[${index}].offset cannot be negative`);}
    const start = index === 0 ? span.offset : end + span.offset;
    if (start < int32Min || start > int32Max) {throw new RangeError(`${context}[${index}] starts outside the int32 bucket index range`);}
    if (span.length > 0 && start + span.length - 1 > int32Max) {
      throw new RangeError(`${context}[${index}] ends outside the int32 bucket index range`);
    }
    end = start + span.length;
    return Object.freeze({ offset: span.offset, length: span.length });
  });
  return Object.freeze(normalized);
}

export function spanBucketCount(spans: readonly HistogramSpan[]): number {
  let total = 0;
  for (const span of spans) {
    total += span.length;
    if (total > maxNativeHistogramBuckets) {
      throw new RangeError(`A native histogram cannot contain more than ${maxNativeHistogramBuckets} buckets per side`);
    }
  }
  return total;
}

export function validateCustomValues(values: readonly number[]): readonly number[] {
  if (values.length > maxNativeHistogramBuckets) {
    throw new RangeError(`A native histogram cannot define more than ${maxNativeHistogramBuckets} custom boundaries`);
  }
  let previous = Number.NEGATIVE_INFINITY;
  const normalized = values.map((value, index) => {
    if (Number.isNaN(value) || value === Infinity || (index > 0 && value <= previous)) {
      throw new RangeError(`customValues[${index}] must be ordered, non-NaN, and different from +Inf`);
    }
    previous = value;
    return value;
  });
  return Object.freeze(normalized);
}

export function expandSpanIndices(spans: readonly HistogramSpan[]): readonly number[] {
  const indices: number[] = [];
  let end = 0;
  for (let spanIndex = 0; spanIndex < spans.length; spanIndex += 1) {
    const span = spans[spanIndex]!;
    const start = spanIndex === 0 ? span.offset : end + span.offset;
    for (let index = 0; index < span.length; index += 1) {indices.push(start + index);}
    end = start + span.length;
  }
  return indices;
}

export function validateIntegerBuckets(
  buckets: readonly bigint[],
  spans: readonly HistogramSpan[],
  context: string,
): readonly bigint[] {
  if (buckets.length !== spanBucketCount(spans)) {
    throw new RangeError(`${context} length must equal the total length of its spans`);
  }
  let count = 0n;
  const normalized = buckets.map((delta, index) => {
    validateIntegerCount(delta, `${context}[${index}]`, true);
    count += delta;
    validateIntegerCount(count, `${context}[${index}] population`);
    return delta;
  });
  return Object.freeze(normalized);
}

export function validateFloatBuckets(
  buckets: readonly number[],
  spans: readonly HistogramSpan[],
  context: string,
  allowQueryResult = false,
): readonly number[] {
  if (buckets.length !== spanBucketCount(spans)) {
    throw new RangeError(`${context} length must equal the total length of its spans`);
  }
  buckets.forEach((count, index) => validateFloatCount(count, `${context}[${index}]`, allowQueryResult));
  return Object.freeze([...buckets]);
}

export function validateHistogramStructure(input: NativeHistogramInput | NativeHistogram): {
  schema: number;
  zeroThreshold: number;
  negativeSpans: readonly HistogramSpan[];
  positiveSpans: readonly HistogramSpan[];
  customValues: readonly number[];
  counterResetHint: HistogramCounterResetHint;
} {
  assertSchema(input.schema);
  assertFiniteNonNegative(input.zeroThreshold, 'zeroThreshold');
  const negativeSpans = normalizeSpans(input.negativeSpans, 'negativeSpans');
  const positiveSpans = normalizeSpans(input.positiveSpans, 'positiveSpans');
  const negativeBucketCount = spanBucketCount(negativeSpans);
  const positiveBucketCount = spanBucketCount(positiveSpans);
  if (negativeBucketCount + positiveBucketCount > maxNativeHistogramBuckets) {
    throw new RangeError(`A native histogram cannot contain more than ${maxNativeHistogramBuckets} buckets`);
  }
  const customValues = validateCustomValues(input.customValues);
  const counterResetHint = input.counterResetHint ?? 'unknown';
  if (!['unknown', 'reset', 'no-reset', 'gauge'].includes(counterResetHint)) {
    throw new TypeError(`Invalid histogram counter reset hint ${JSON.stringify(counterResetHint)}`);
  }

  if (input.schema === CUSTOM_BUCKET_SCHEMA) {
    if (input.zeroThreshold !== 0 || input.zeroCount !== (input.representation === 'integer' ? 0n : 0)) {
      throw new RangeError('Custom-bucket histograms do not use a zero bucket');
    }
    const negativeBucketCount = input.representation === 'integer' ? input.negativeDeltas.length : input.negativeCounts.length;
    if (negativeSpans.length > 0 || negativeBucketCount > 0) {
      throw new RangeError('Custom-bucket histograms do not use negative buckets');
    }
    if (expandSpanIndices(positiveSpans).some((index) => index < 0 || index > customValues.length)) {
      throw new RangeError('Custom-bucket histogram spans must refer to a defined bucket');
    }
  } else if (customValues.length > 0) {
    throw new RangeError('customValues are only valid with the custom-bucket schema');
  }

  return { schema: input.schema, zeroThreshold: input.zeroThreshold, negativeSpans, positiveSpans, customValues, counterResetHint };
}

export function createNativeHistogramInternal(input: NativeHistogramInput | NativeHistogram, allowQueryResult: boolean): NativeHistogram {
  const structure = validateHistogramStructure(input);
  if (typeof input.sum !== 'number') {throw new TypeError('sum must be a number');}
  if (input.representation === 'integer') {
    validateIntegerCount(input.count, 'count');
    validateIntegerCount(input.zeroCount, 'zeroCount');
    const negativeDeltas = validateIntegerBuckets(input.negativeDeltas, structure.negativeSpans, 'negativeDeltas');
    const positiveDeltas = validateIntegerBuckets(input.positiveDeltas, structure.positiveSpans, 'positiveDeltas');
    const bucketPopulation = [...integerBucketCounts(negativeDeltas), ...integerBucketCounts(positiveDeltas)]
      .reduce((total, count) => total + count, input.zeroCount);
    if (bucketPopulation > input.count) {throw new RangeError('Histogram bucket populations cannot exceed the total count');}
    return Object.freeze({
      representation: 'integer',
      ...structure,
      count: input.count,
      sum: input.sum,
      zeroCount: input.zeroCount,
      negativeDeltas,
      positiveDeltas,
    });
  }

  validateFloatCount(input.count, 'count', allowQueryResult);
  validateFloatCount(input.zeroCount, 'zeroCount', allowQueryResult);
  const negativeCounts = validateFloatBuckets(input.negativeCounts, structure.negativeSpans, 'negativeCounts', allowQueryResult);
  const positiveCounts = validateFloatBuckets(input.positiveCounts, structure.positiveSpans, 'positiveCounts', allowQueryResult);
  const bucketPopulation = [...negativeCounts, ...positiveCounts]
    .reduce((total, count) => total + count, input.zeroCount);
  const populationTolerance = Math.max(1, input.count, bucketPopulation)
    * Number.EPSILON * (negativeCounts.length + positiveCounts.length + 1);
  if (!allowQueryResult && (!Number.isFinite(bucketPopulation) || bucketPopulation > input.count + populationTolerance)) {
    throw new RangeError('Histogram bucket populations cannot exceed the total count');
  }
  const histogram = Object.freeze({
    representation: 'float',
    ...structure,
    count: input.count,
    sum: input.sum,
    zeroCount: input.zeroCount,
    negativeCounts,
    positiveCounts,
  });
  if (allowQueryResult) {promQLHistogramResults.add(histogram);}
  return histogram;
}

export function requiresQueryHistogramValidation(input: NativeHistogramInput | NativeHistogram): boolean {
  if (input.representation !== 'float'
    || !Array.isArray(input.negativeCounts)
    || !Array.isArray(input.positiveCounts)
    || typeof input.count !== 'number'
    || typeof input.zeroCount !== 'number') {return false;}
  if (!Number.isFinite(input.count) || input.count < 0 || !Number.isFinite(input.zeroCount) || input.zeroCount < 0) {return true;}
  let bucketPopulation = input.zeroCount;
  for (const buckets of [input.negativeCounts, input.positiveCounts]) {
    for (const count of buckets) {
      if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {return true;}
      bucketPopulation += count;
    }
  }
  const populationTolerance = Math.max(1, input.count, bucketPopulation)
    * Number.EPSILON * (input.negativeCounts.length + input.positiveCounts.length + 1);
  return !Number.isFinite(bucketPopulation) || bucketPopulation > input.count + populationTolerance;
}

export function createNativeHistogram(input: NativeHistogramInput | NativeHistogram): NativeHistogram {
  return createNativeHistogramInternal(input, promQLHistogramResults.has(input as object));
}

export function createPromQLNativeHistogram(input: NativeHistogramInput | NativeHistogram): NativeHistogram {
  return createNativeHistogramInternal(input, requiresQueryHistogramValidation(input));
}

export function createNativeHistogramSample(input: NativeHistogramSampleInput): NativeHistogramSample {
  if (!Number.isSafeInteger(input.timestamp)) {throw new TypeError('Histogram timestamp must be safe integer milliseconds');}
  if (input.startTimestamp !== undefined && !Number.isSafeInteger(input.startTimestamp)) {
    throw new TypeError('Histogram start timestamp must be safe integer milliseconds');
  }
  if (promQLHistogramResults.has(input.histogram as object)) {
    throw new TypeError('A signed PromQL histogram result cannot be stored');
  }
  const histogram = createNativeHistogram(input.histogram);
  if (input.stale && !Number.isNaN(histogram.sum)) {throw new TypeError('A stale histogram marker must use NaN as its sum');}
  return Object.freeze({
    kind: 'histogram',
    labels: normalizeLabels(input.labels),
    timestamp: input.timestamp,
    ...(input.startTimestamp === undefined ? {} : { startTimestamp: input.startTimestamp }),
    ...(input.stale ? { stale: true as const } : {}),
    histogram,
  });
}
