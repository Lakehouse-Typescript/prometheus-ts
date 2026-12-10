import { type HistogramSpan, expandSpanIndices, type NativeHistogramInput, type NativeHistogram, createNativeHistogram, maxNativeHistogramSchema, CUSTOM_BUCKET_SCHEMA, createPromQLNativeHistogram, MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA } from './histogram-types.js';

export function integerBucketCounts(deltas: readonly bigint[]): readonly bigint[] {
  let count = 0n;
  return deltas.map((delta) => (count += delta));
}

export function reduceNativeHistogramBucketIndex(index: number, divisor: number): number {
  return Math.ceil(index / divisor);
}

export function bucketSpansFromIndices(indices: readonly number[]): readonly HistogramSpan[] {
  const spans: { offset: number; length: number }[] = [];
  let previousEnd: number | undefined;
  for (const index of indices) {
    if (previousEnd === undefined || index !== previousEnd) {
      spans.push({ offset: previousEnd === undefined ? index : index - previousEnd, length: 0 });
    }
    spans[spans.length - 1]!.length += 1;
    previousEnd = index + 1;
  }
  return Object.freeze(spans.map((span) => Object.freeze(span)));
}

export function remapIntegerBuckets(
  spans: readonly HistogramSpan[],
  deltas: readonly bigint[],
  divisor: number,
): Readonly<{ spans: readonly HistogramSpan[]; deltas: readonly bigint[] }> {
  const counts = integerBucketCounts(deltas);
  const indices = expandSpanIndices(spans);
  const mapped = new Map<number, bigint>();
  for (let index = 0; index < indices.length; index += 1) {
    const sourceIndex = indices[index]!;
    const bucketIndex = reduceNativeHistogramBucketIndex(sourceIndex, divisor);
    mapped.set(bucketIndex, (mapped.get(bucketIndex) ?? 0n) + counts[index]!);
  }
  const sorted = [...mapped].sort(([left], [right]) => left - right);
  let previous = 0n;
  const nextDeltas = sorted.map(([, count]) => {
    const delta = count - previous;
    previous = count;
    return delta;
  });
  return Object.freeze({
    spans: bucketSpansFromIndices(sorted.map(([index]) => index)),
    deltas: Object.freeze(nextDeltas),
  });
}

export function remapFloatBuckets(
  spans: readonly HistogramSpan[],
  counts: readonly number[],
  divisor: number,
): Readonly<{ spans: readonly HistogramSpan[]; counts: readonly number[] }> {
  const indices = expandSpanIndices(spans);
  const mapped = new Map<number, number>();
  for (let index = 0; index < indices.length; index += 1) {
    const sourceIndex = indices[index]!;
    const bucketIndex = reduceNativeHistogramBucketIndex(sourceIndex, divisor);
    mapped.set(bucketIndex, (mapped.get(bucketIndex) ?? 0) + counts[index]!);
  }
  const sorted = [...mapped].sort(([left], [right]) => left - right);
  return Object.freeze({
    spans: bucketSpansFromIndices(sorted.map(([index]) => index)),
    counts: Object.freeze(sorted.map(([, count]) => count)),
  });
}

export function nativeHistogramNumberOfBuckets(histogramInput: NativeHistogramInput | NativeHistogram): number {
  const histogram = createNativeHistogram(histogramInput);
  return [...histogram.negativeSpans, ...histogram.positiveSpans]
    .reduce((total, span) => total + span.length, 0);
}

export function reduceNativeHistogramResolution(
  histogramInput: NativeHistogramInput | NativeHistogram,
  targetSchema: number,
): NativeHistogram {
  const histogram = createNativeHistogram(histogramInput);
  if (!Number.isInteger(targetSchema) || targetSchema < -4 || targetSchema > maxNativeHistogramSchema) {
    throw new RangeError(`Unsupported target native histogram schema ${targetSchema}`);
  }
  if (histogram.schema === CUSTOM_BUCKET_SCHEMA || targetSchema >= histogram.schema) {return histogram;}
  const divisor = 2 ** (histogram.schema - targetSchema);
  const negative = histogram.representation === 'integer'
    ? remapIntegerBuckets(histogram.negativeSpans, histogram.negativeDeltas, divisor)
    : remapFloatBuckets(histogram.negativeSpans, histogram.negativeCounts, divisor);
  const positive = histogram.representation === 'integer'
    ? remapIntegerBuckets(histogram.positiveSpans, histogram.positiveDeltas, divisor)
    : remapFloatBuckets(histogram.positiveSpans, histogram.positiveCounts, divisor);
  const common = {
    schema: targetSchema,
    sum: histogram.sum,
    zeroThreshold: histogram.zeroThreshold,
    negativeSpans: negative.spans,
    positiveSpans: positive.spans,
    customValues: histogram.customValues,
    counterResetHint: histogram.counterResetHint,
  };
  return histogram.representation === 'integer'
    ? createNativeHistogram({
      representation: 'integer',
      ...common,
      count: histogram.count,
      zeroCount: histogram.zeroCount,
      negativeDeltas: (negative as Readonly<{ spans: readonly HistogramSpan[]; deltas: readonly bigint[] }>).deltas,
      positiveDeltas: (positive as Readonly<{ spans: readonly HistogramSpan[]; deltas: readonly bigint[] }>).deltas,
    })
    : createPromQLNativeHistogram({
      representation: 'float',
      ...common,
      count: histogram.count,
      zeroCount: histogram.zeroCount,
      negativeCounts: (negative as Readonly<{ spans: readonly HistogramSpan[]; counts: readonly number[] }>).counts,
      positiveCounts: (positive as Readonly<{ spans: readonly HistogramSpan[]; counts: readonly number[] }>).counts,
    });
}

export class NativeHistogramBucketLimitError extends RangeError {
  constructor() {
    super('native histogram bucket limit cannot be satisfied');
    this.name = 'NativeHistogramBucketLimitError';
  }
}

export function maxSchemaForBucketFactor(minBucketFactor: number): number {
  let maximumSchema = -4;
  for (let schema = -4; schema <= MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA; schema += 1) {
    const growthFactor = 2 ** (2 ** -schema);
    if (growthFactor >= minBucketFactor) {maximumSchema = schema;}
  }
  return maximumSchema;
}

export function applyNativeHistogramScrapeLimits(
  histogramInput: NativeHistogramInput | NativeHistogram,
  limits: Readonly<{
    bucketLimit?: number;
    minBucketFactor?: number;
    maxSchema?: number;
  }> = {},
): NativeHistogram {
  const histogram = createNativeHistogram(histogramInput);
  const bucketLimit = limits.bucketLimit ?? 0;
  const minBucketFactor = limits.minBucketFactor ?? 0;
  const maxSchema = limits.maxSchema ?? maxNativeHistogramSchema;
  if (!Number.isSafeInteger(bucketLimit) || bucketLimit < 0) {throw new RangeError('Histogram bucket limit must be a non-negative safe integer');}
  if (!Number.isFinite(minBucketFactor) || minBucketFactor < 0) {throw new RangeError('Minimum histogram bucket factor must be finite and non-negative');}
  if (!Number.isInteger(maxSchema) || maxSchema < -4 || maxSchema > maxNativeHistogramSchema) {
    throw new RangeError(`Unsupported maximum native histogram schema ${maxSchema}`);
  }
  if (histogram.schema === CUSTOM_BUCKET_SCHEMA) {
    if (bucketLimit > 0 && nativeHistogramNumberOfBuckets(histogram) > bucketLimit) {
      throw new NativeHistogramBucketLimitError();
    }
    return histogram;
  }

  let maximumSchema = Math.min(histogram.schema, maxSchema);
  if (minBucketFactor > 0) {maximumSchema = Math.min(maximumSchema, maxSchemaForBucketFactor(minBucketFactor));}
  let reduced = reduceNativeHistogramResolution(histogram, maximumSchema);
  if (bucketLimit === 0 || nativeHistogramNumberOfBuckets(reduced) <= bucketLimit) {return reduced;}
  if (nativeHistogramNumberOfBuckets(reduceNativeHistogramResolution(histogram, -4)) > bucketLimit) {
    throw new NativeHistogramBucketLimitError();
  }

  let lowerSchema = -4;
  let upperSchema = maximumSchema;
  while (lowerSchema < upperSchema) {
    const candidateSchema = Math.ceil((lowerSchema + upperSchema) / 2);
    const candidate = reduceNativeHistogramResolution(histogram, candidateSchema);
    if (nativeHistogramNumberOfBuckets(candidate) <= bucketLimit) {lowerSchema = candidateSchema;}
    else {upperSchema = candidateSchema - 1;}
  }
  reduced = reduceNativeHistogramResolution(histogram, lowerSchema);
  return reduced;
}
