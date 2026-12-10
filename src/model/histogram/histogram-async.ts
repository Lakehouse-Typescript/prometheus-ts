import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { normalizeLabels } from '../labels.js';
import { type HistogramSpan, int32Min, int32Max, uint32Max, maxNativeHistogramBuckets, type NativeHistogramInput, type NativeHistogram, type HistogramCounterResetHint, assertSchema, assertFiniteNonNegative, CUSTOM_BUCKET_SCHEMA, validateIntegerCount, validateFloatCount, promQLHistogramResults, requiresQueryHistogramValidation, type NativeHistogramSampleInput, type NativeHistogramSample } from './histogram-types.js';

export async function histogramCheckpoint(checkTimeout?: () => void): Promise<void> {
  checkTimeout?.();
  await yieldToEventLoop();
  checkTimeout?.();
}

export async function normalizeSpansAsync(
  spans: readonly HistogramSpan[],
  context: string,
  checkTimeout?: () => void,
): Promise<readonly HistogramSpan[]> {
  let end = 0;
  const normalized: HistogramSpan[] = [];
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index]!;
    if (!Number.isInteger(span.offset) || span.offset < int32Min || span.offset > int32Max) {
      throw new RangeError(`${context}[${index}].offset must be an int32`);
    }
    if (!Number.isInteger(span.length) || span.length < 0 || span.length > uint32Max) {
      throw new RangeError(`${context}[${index}].length must be a uint32`);
    }
    if (index > 0 && span.offset < 0) {throw new RangeError(`${context}[${index}].offset cannot be negative`);}
    const start = index === 0 ? span.offset : end + span.offset;
    if (start < int32Min || start > int32Max) {
      throw new RangeError(`${context}[${index}] starts outside the int32 bucket index range`);
    }
    if (span.length > 0 && start + span.length - 1 > int32Max) {
      throw new RangeError(`${context}[${index}] ends outside the int32 bucket index range`);
    }
    end = start + span.length;
    normalized.push(Object.freeze({ offset: span.offset, length: span.length }));
    if ((index + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  return Object.freeze(normalized);
}

export async function spanBucketCountAsync(
  spans: readonly HistogramSpan[],
  checkTimeout?: () => void,
): Promise<number> {
  let total = 0;
  for (let index = 0; index < spans.length; index += 1) {
    total += spans[index]!.length;
    if (total > maxNativeHistogramBuckets) {
      throw new RangeError(`A native histogram cannot contain more than ${maxNativeHistogramBuckets} buckets per side`);
    }
    if ((index + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  return total;
}

export async function validateCustomValuesAsync(
  values: readonly number[],
  checkTimeout?: () => void,
): Promise<readonly number[]> {
  if (values.length > maxNativeHistogramBuckets) {
    throw new RangeError(`A native histogram cannot define more than ${maxNativeHistogramBuckets} custom boundaries`);
  }
  let previous = Number.NEGATIVE_INFINITY;
  const normalized: number[] = [];
  for (let index = 0; index < values.length; index += 1) {
    if (!Object.hasOwn(values, index)) {
      normalized.length = index + 1;
      if ((index + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
      continue;
    }
    const value = values[index]!;
    if (Number.isNaN(value) || value === Infinity || (index > 0 && value <= previous)) {
      throw new RangeError(`customValues[${index}] must be ordered, non-NaN, and different from +Inf`);
    }
    previous = value;
    normalized.push(value);
    if ((index + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  return Object.freeze(normalized);
}

export async function validateCustomBucketSpansAsync(
  spans: readonly HistogramSpan[],
  boundaryCount: number,
  checkTimeout?: () => void,
): Promise<void> {
  let end = 0;
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index]!;
    const start = index === 0 ? span.offset : end + span.offset;
    if (span.length > 0 && (start < 0 || start + span.length - 1 > boundaryCount)) {
      throw new RangeError('Custom-bucket histogram spans must refer to a defined bucket');
    }
    end = start + span.length;
    if ((index + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
  }
}

export async function validateHistogramStructureAsync(
  input: NativeHistogramInput | NativeHistogram,
  checkTimeout?: () => void,
): Promise<Readonly<{
  schema: number;
  zeroThreshold: number;
  negativeSpans: readonly HistogramSpan[];
  positiveSpans: readonly HistogramSpan[];
  customValues: readonly number[];
  counterResetHint: HistogramCounterResetHint;
}>> {
  assertSchema(input.schema);
  assertFiniteNonNegative(input.zeroThreshold, 'zeroThreshold');
  const negativeSpans = await normalizeSpansAsync(input.negativeSpans, 'negativeSpans', checkTimeout);
  const positiveSpans = await normalizeSpansAsync(input.positiveSpans, 'positiveSpans', checkTimeout);
  const negativeBucketCount = await spanBucketCountAsync(negativeSpans, checkTimeout);
  const positiveBucketCount = await spanBucketCountAsync(positiveSpans, checkTimeout);
  if (negativeBucketCount + positiveBucketCount > maxNativeHistogramBuckets) {
    throw new RangeError(`A native histogram cannot contain more than ${maxNativeHistogramBuckets} buckets`);
  }
  const customValues = await validateCustomValuesAsync(input.customValues, checkTimeout);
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
    await validateCustomBucketSpansAsync(positiveSpans, customValues.length, checkTimeout);
  } else if (customValues.length > 0) {
    throw new RangeError('customValues are only valid with the custom-bucket schema');
  }

  return Object.freeze({ schema: input.schema, zeroThreshold: input.zeroThreshold, negativeSpans, positiveSpans, customValues, counterResetHint });
}

export async function validateIntegerBucketsAsync(
  buckets: readonly bigint[],
  spans: readonly HistogramSpan[],
  context: string,
  population: bigint,
  checkTimeout?: () => void,
): Promise<Readonly<{ buckets: readonly bigint[]; population: bigint }>> {
  if (buckets.length !== await spanBucketCountAsync(spans, checkTimeout)) {
    throw new RangeError(`${context} length must equal the total length of its spans`);
  }
  let count = 0n;
  const normalized: bigint[] = [];
  for (let index = 0; index < buckets.length; index += 1) {
    const delta = buckets[index]!;
    validateIntegerCount(delta, `${context}[${index}]`, true);
    count += delta;
    validateIntegerCount(count, `${context}[${index}] population`);
    population += count;
    normalized.push(delta);
    if ((index + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  return Object.freeze({ buckets: Object.freeze(normalized), population });
}

export async function validateFloatBucketsAsync(
  buckets: readonly number[],
  spans: readonly HistogramSpan[],
  context: string,
  population: number,
  allowQueryResult = false,
  checkTimeout?: () => void,
): Promise<Readonly<{ buckets: readonly number[]; population: number }>> {
  if (buckets.length !== await spanBucketCountAsync(spans, checkTimeout)) {
    throw new RangeError(`${context} length must equal the total length of its spans`);
  }
  const normalized: number[] = [];
  for (let index = 0; index < buckets.length; index += 1) {
    const count = buckets[index]!;
    validateFloatCount(count, `${context}[${index}]`, allowQueryResult);
    population += count;
    normalized.push(count);
    if ((index + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  return Object.freeze({ buckets: Object.freeze(normalized), population });
}

export async function createNativeHistogramAsyncInternal(
  input: NativeHistogramInput | NativeHistogram,
  allowQueryResult: boolean,
  checkTimeout?: () => void,
): Promise<NativeHistogram> {
  checkTimeout?.();
  const structure = await validateHistogramStructureAsync(input, checkTimeout);
  if (typeof input.sum !== 'number') {throw new TypeError('sum must be a number');}
  if (input.representation === 'integer') {
    validateIntegerCount(input.count, 'count');
    validateIntegerCount(input.zeroCount, 'zeroCount');
    const negative = await validateIntegerBucketsAsync(input.negativeDeltas, structure.negativeSpans, 'negativeDeltas', input.zeroCount, checkTimeout);
    const positive = await validateIntegerBucketsAsync(input.positiveDeltas, structure.positiveSpans, 'positiveDeltas', negative.population, checkTimeout);
    if (positive.population > input.count) {throw new RangeError('Histogram bucket populations cannot exceed the total count');}
    return Object.freeze({
      representation: 'integer',
      ...structure,
      count: input.count,
      sum: input.sum,
      zeroCount: input.zeroCount,
      negativeDeltas: negative.buckets,
      positiveDeltas: positive.buckets,
    });
  }

  validateFloatCount(input.count, 'count', allowQueryResult);
  validateFloatCount(input.zeroCount, 'zeroCount', allowQueryResult);
  const negative = await validateFloatBucketsAsync(
    input.negativeCounts,
    structure.negativeSpans,
    'negativeCounts',
    input.zeroCount,
    allowQueryResult,
    checkTimeout,
  );
  const positive = await validateFloatBucketsAsync(
    input.positiveCounts,
    structure.positiveSpans,
    'positiveCounts',
    negative.population,
    allowQueryResult,
    checkTimeout,
  );
  const populationTolerance = Math.max(1, input.count, positive.population)
    * Number.EPSILON * (negative.buckets.length + positive.buckets.length + 1);
  if (!allowQueryResult && (!Number.isFinite(positive.population) || positive.population > input.count + populationTolerance)) {
    throw new RangeError('Histogram bucket populations cannot exceed the total count');
  }
  const histogram = Object.freeze({
    representation: 'float',
    ...structure,
    count: input.count,
    sum: input.sum,
    zeroCount: input.zeroCount,
    negativeCounts: negative.buckets,
    positiveCounts: positive.buckets,
  });
  if (allowQueryResult) {promQLHistogramResults.add(histogram);}
  return histogram;
}

export async function createNativeHistogramAsync(
  input: NativeHistogramInput | NativeHistogram,
  checkTimeout?: () => void,
): Promise<NativeHistogram> {
  return createNativeHistogramAsyncInternal(input, promQLHistogramResults.has(input as object), checkTimeout);
}

export async function createPromQLNativeHistogramAsync(
  input: NativeHistogramInput | NativeHistogram,
  checkTimeout?: () => void,
): Promise<NativeHistogram> {
  return createNativeHistogramAsyncInternal(input, requiresQueryHistogramValidation(input), checkTimeout);
}

export async function createNativeHistogramSampleAsync(
  input: NativeHistogramSampleInput,
  checkTimeout?: () => void,
): Promise<NativeHistogramSample> {
  checkTimeout?.();
  if (!Number.isSafeInteger(input.timestamp)) {throw new TypeError('Histogram timestamp must be safe integer milliseconds');}
  if (input.startTimestamp !== undefined && !Number.isSafeInteger(input.startTimestamp)) {
    throw new TypeError('Histogram start timestamp must be safe integer milliseconds');
  }
  if (promQLHistogramResults.has(input.histogram as object)) {
    throw new TypeError('A signed PromQL histogram result cannot be stored');
  }
  const histogram = await createNativeHistogramAsync(input.histogram, checkTimeout);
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
