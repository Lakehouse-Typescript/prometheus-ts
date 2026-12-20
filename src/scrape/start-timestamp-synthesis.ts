import {
  CUSTOM_BUCKET_SCHEMA,
  createNativeHistogram,
  createNativeHistogramSample,
  nativeHistogramBuckets,
  reduceNativeHistogramResolution,
  type HistogramSpan,
  type NativeHistogram,
} from '../model/histogram.js';
import { getLabel } from '../model/labels.js';
import type { MetricMetadata } from '../model/metadata.js';
import { createSample, isNativeHistogramSample, type Sample } from '../model/sample.js';

type FloatSynthesisState = Readonly<{
  kind: 'float';
  previousTimestamp: number;
  startTimestamp: number;
  previousValue: number;
  baselineValue: number | undefined;
}>;

type HistogramSynthesisState = Readonly<{
  kind: 'histogram';
  previousTimestamp: number;
  startTimestamp: number;
  previousHistogram: NativeHistogram;
  baselineHistogram: NativeHistogram | undefined;
}>;

export type StartTimestampSynthesisState = FloatSynthesisState | HistogramSynthesisState;

export type StartTimestampSynthesisResult = Readonly<{
  sample: Sample | undefined;
  state: StartTimestampSynthesisState | undefined;
  outOfOrder: boolean;
}>;

type BucketCount = bigint | number;

function isCumulativeFamilySample(sample: Sample, metadata: readonly MetricMetadata[]): boolean {
  const name = getLabel(sample.labels, '__name__');
  if (!name) {return false;}
  if (isNativeHistogramSample(sample) && sample.histogram.counterResetHint === 'gauge') {return false;}

  return metadata.some(({ metricFamilyName, type }) => {
    if (type === 'counter') {return name === metricFamilyName || name === `${metricFamilyName}_total`;}
    if (type === 'summary') {
      if (isNativeHistogramSample(sample)) {return false;}
      return name === `${metricFamilyName}_count`;
    }
    if (type !== 'histogram') {return false;}
    if (isNativeHistogramSample(sample)) {return name === metricFamilyName;}
    return name === `${metricFamilyName}_bucket`
      || name === `${metricFamilyName}_count`
      || name === `${metricFamilyName}_sum`;
  });
}

function resetTimestamp(timestamp: number): number {
  return timestamp === Number.MIN_SAFE_INTEGER ? timestamp : timestamp - 1;
}

function isBeforePreviousSample(sample: Sample, state: StartTimestampSynthesisState): boolean {
  return sample.timestamp <= state.previousTimestamp;
}

function synthesizeFloat(
  sample: Extract<Sample, { value: number }>,
  prior: StartTimestampSynthesisState | undefined,
): StartTimestampSynthesisResult {
  if (prior?.kind !== 'float') {
    return {
      sample: undefined,
      state: Object.freeze({
        kind: 'float',
        previousTimestamp: sample.timestamp,
        startTimestamp: sample.timestamp,
        previousValue: sample.value,
        baselineValue: sample.value,
      }),
      outOfOrder: false,
    };
  }
  if (isBeforePreviousSample(sample, prior)) {
    return { sample: undefined, state: prior, outOfOrder: true };
  }

  const reset = sample.value < prior.previousValue;
  const startTimestamp = reset ? resetTimestamp(sample.timestamp) : prior.startTimestamp;
  const baselineValue = reset ? undefined : prior.baselineValue;
  const value = baselineValue === undefined ? sample.value : sample.value - baselineValue;
  const normalized = createSample({
    ...sample,
    value,
    startTimestamp,
  });
  return {
    sample: normalized,
    state: Object.freeze({
      kind: 'float',
      previousTimestamp: sample.timestamp,
      startTimestamp,
      previousValue: sample.value,
      baselineValue,
    }),
    outOfOrder: false,
  };
}

function spanIndices(spans: readonly HistogramSpan[]): number[] {
  const indices: number[] = [];
  let end = 0;
  for (const [spanIndex, span] of spans.entries()) {
    const start = spanIndex === 0 ? span.offset : end + span.offset;
    for (let index = 0; index < span.length; index += 1) {indices.push(start + index);}
    end = start + span.length;
  }
  return indices;
}

function bucketCounts(histogram: NativeHistogram, side: 'negative' | 'positive'): Map<number, BucketCount> {
  const spans = side === 'negative' ? histogram.negativeSpans : histogram.positiveSpans;
  const indices = spanIndices(spans);
  const counts = new Map<number, BucketCount>();
  if (histogram.representation === 'integer') {
    const deltas = side === 'negative' ? histogram.negativeDeltas : histogram.positiveDeltas;
    let count = 0n;
    for (const [index, bucketIndex] of indices.entries()) {
      count += deltas[index] ?? 0n;
      counts.set(bucketIndex, count);
    }
  } else {
    const values = side === 'negative' ? histogram.negativeCounts : histogram.positiveCounts;
    for (const [index, bucketIndex] of indices.entries()) {counts.set(bucketIndex, values[index] ?? 0);}
  }
  return counts;
}

function sameCustomValues(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function widenHistogramZeroThreshold(
  histogram: NativeHistogram,
  threshold: number,
): NativeHistogram | undefined {
  if (threshold <= histogram.zeroThreshold) {return histogram;}
  const buckets = {
    negative: new Map<number, Readonly<{ lower: number; upper: number }>>(),
    positive: new Map<number, Readonly<{ lower: number; upper: number }>>(),
  };
  for (const bucket of nativeHistogramBuckets(histogram)) {
    if (bucket.side === 'negative' || bucket.side === 'positive') {
      buckets[bucket.side].set(bucket.index, {
        lower: bucket.lower,
        upper: bucket.upper,
      });
    }
  }
  const remaining = {
    negative: [] as (readonly [number, BucketCount])[],
    positive: [] as (readonly [number, BucketCount])[],
  };
  let zeroCount: BucketCount = histogram.zeroCount;
  for (const side of ['negative', 'positive'] as const) {
    for (const [index, count] of bucketCounts(histogram, side)) {
      const bucket = buckets[side].get(index);
      if (!bucket) {return undefined;}
      const minimumMagnitude =
        side === 'positive' ? bucket.lower : -bucket.upper;
      const maximumMagnitude =
        side === 'positive' ? bucket.upper : -bucket.lower;
      if (maximumMagnitude <= threshold) {
        zeroCount = typeof zeroCount === 'bigint'
          ? zeroCount + (count as bigint)
          : zeroCount + (count as number);
      } else if (minimumMagnitude < threshold && threshold < maximumMagnitude) {
        if (count !== 0n && count !== 0) {return undefined;}
      } else {
        remaining[side].push([index, count]);
      }
    }
  }

  const negativeEntries = remaining.negative.sort(
    ([left], [right]) => left - right,
  );
  const positiveEntries = remaining.positive.sort(
    ([left], [right]) => left - right,
  );
  const negativeSpans = bucketSpans(negativeEntries.map(([index]) => index));
  const positiveSpans = bucketSpans(positiveEntries.map(([index]) => index));
  const common = {
    schema: histogram.schema,
    sum: histogram.sum,
    zeroThreshold: threshold,
    negativeSpans,
    positiveSpans,
    customValues: histogram.customValues,
    counterResetHint: histogram.counterResetHint,
  };
  if (histogram.representation === 'integer') {
    const encodeDeltas = (
      entries: readonly (readonly [number, BucketCount])[],
    ): bigint[] | undefined => {
      let previous = 0n;
      const deltas: bigint[] = [];
      for (const [, value] of entries) {
        const count = value as bigint;
        const delta = count - previous;
        if (delta < -(1n << 63n) || delta > (1n << 63n) - 1n) {
          return undefined;
        }
        previous = count;
        deltas.push(delta);
      }
      return deltas;
    };
    const negativeDeltas = encodeDeltas(negativeEntries);
    const positiveDeltas = encodeDeltas(positiveEntries);
    if (!negativeDeltas || !positiveDeltas) {return undefined;}
    try {
      return createNativeHistogram({
        representation: 'integer',
        ...common,
        count: histogram.count as bigint,
        zeroCount: zeroCount as bigint,
        negativeDeltas,
        positiveDeltas,
      });
    } catch (error) {
      if (error instanceof RangeError) {return undefined;}
      throw error;
    }
  }
  try {
    return createNativeHistogram({
      representation: 'float',
      ...common,
      count: histogram.count as number,
      zeroCount: zeroCount as number,
      negativeCounts: negativeEntries.map(([, count]) => count as number),
      positiveCounts: positiveEntries.map(([, count]) => count as number),
    });
  } catch (error) {
    if (error instanceof RangeError) {return undefined;}
    throw error;
  }
}

function alignHistograms(
  currentInput: NativeHistogram,
  baselineInput: NativeHistogram,
): Readonly<{ current: NativeHistogram; baseline: NativeHistogram }> | undefined {
  if (currentInput.representation !== baselineInput.representation) {
    return undefined;
  }
  if (currentInput.schema === CUSTOM_BUCKET_SCHEMA || baselineInput.schema === CUSTOM_BUCKET_SCHEMA) {
    if (currentInput.schema !== baselineInput.schema
      || !sameCustomValues(currentInput.customValues, baselineInput.customValues)) {return undefined;}
    return { current: currentInput, baseline: baselineInput };
  }
  const schema = Math.min(currentInput.schema, baselineInput.schema);
  let current: NativeHistogram;
  let baseline: NativeHistogram;
  try {
    current = reduceNativeHistogramResolution(currentInput, schema);
    baseline = reduceNativeHistogramResolution(baselineInput, schema);
  } catch (error) {
    if (error instanceof RangeError) {return undefined;}
    throw error;
  }
  const zeroThreshold = Math.max(current.zeroThreshold, baseline.zeroThreshold);
  const widenedCurrent = widenHistogramZeroThreshold(current, zeroThreshold);
  const widenedBaseline = widenHistogramZeroThreshold(baseline, zeroThreshold);
  if (!widenedCurrent || !widenedBaseline) {return undefined;}
  return {
    current: widenedCurrent,
    baseline: widenedBaseline,
  };
}

function lowerBucketExists(current: NativeHistogram, baseline: NativeHistogram, side: 'negative' | 'positive'): boolean {
  const currentCounts = bucketCounts(current, side);
  const baselineCounts = bucketCounts(baseline, side);
  for (const index of new Set([...currentCounts.keys(), ...baselineCounts.keys()])) {
    const currentCount = currentCounts.get(index) ?? (current.representation === 'integer' ? 0n : 0);
    const baselineCount = baselineCounts.get(index) ?? (baseline.representation === 'integer' ? 0n : 0);
    if (current.representation === 'integer') {
      if ((currentCount as bigint) < (baselineCount as bigint)) {return true;}
    } else if ((currentCount as number) < (baselineCount as number)) {return true;}
  }
  return false;
}

function histogramReset(
  currentInput: NativeHistogram,
  baselineInput: NativeHistogram,
): boolean {
  if (currentInput.counterResetHint === 'reset') {return true;}
  if (currentInput.schema !== CUSTOM_BUCKET_SCHEMA
    && baselineInput.schema !== CUSTOM_BUCKET_SCHEMA
    && currentInput.schema > baselineInput.schema) {return true;}
  if (currentInput.zeroThreshold < baselineInput.zeroThreshold) {return true;}
  const aligned = alignHistograms(currentInput, baselineInput);
  if (!aligned) {return true;}
  const { current, baseline } = aligned;
  if (current.representation === 'integer') {
    if ((current.count as bigint) < (baseline.count as bigint)
      || (current.zeroCount as bigint) < (baseline.zeroCount as bigint)) {return true;}
  } else if ((current.count as number) < (baseline.count as number)
    || (current.zeroCount as number) < (baseline.zeroCount as number)) {return true;}
  return lowerBucketExists(current, baseline, 'negative') || lowerBucketExists(current, baseline, 'positive');
}

function bucketSpans(indices: readonly number[]): readonly HistogramSpan[] {
  const spans: HistogramSpan[] = [];
  let previousEnd: number | undefined;
  for (const index of indices) {
    const last = spans.at(-1);
    if (last && index === previousEnd) {
      spans[spans.length - 1] = Object.freeze({ offset: last.offset, length: last.length + 1 });
    } else {
      spans.push(Object.freeze({ offset: previousEnd === undefined ? index : index - previousEnd, length: 1 }));
    }
    previousEnd = index + 1;
  }
  return Object.freeze(spans);
}

function subtractIntegerBuckets(
  current: NativeHistogram,
  baseline: NativeHistogram,
  side: 'negative' | 'positive',
): Readonly<{ spans: readonly HistogramSpan[]; deltas: readonly bigint[] }> {
  const currentCounts = bucketCounts(current, side) as Map<number, bigint>;
  const baselineCounts = bucketCounts(baseline, side) as Map<number, bigint>;
  const entries = [...new Set([...currentCounts.keys(), ...baselineCounts.keys()])]
    .map((index) => [index, (currentCounts.get(index) ?? 0n) - (baselineCounts.get(index) ?? 0n)] as const)
    .filter(([, count]) => count !== 0n)
    .sort(([left], [right]) => left - right);
  let previous = 0n;
  const deltas = entries.map(([, count]) => {
    const delta = count - previous;
    previous = count;
    return delta;
  });
  return { spans: bucketSpans(entries.map(([index]) => index)), deltas };
}

function subtractFloatBuckets(
  current: NativeHistogram,
  baseline: NativeHistogram,
  side: 'negative' | 'positive',
): Readonly<{ spans: readonly HistogramSpan[]; counts: readonly number[] }> {
  const currentCounts = bucketCounts(current, side) as Map<number, number>;
  const baselineCounts = bucketCounts(baseline, side) as Map<number, number>;
  const entries = [...new Set([...currentCounts.keys(), ...baselineCounts.keys()])]
    .map((index) => [index, (currentCounts.get(index) ?? 0) - (baselineCounts.get(index) ?? 0)] as const)
    .filter(([, count]) => count !== 0)
    .sort(([left], [right]) => left - right);
  return { spans: bucketSpans(entries.map(([index]) => index)), counts: entries.map(([, count]) => count) };
}

function subtractHistogram(currentInput: NativeHistogram, baselineInput: NativeHistogram): NativeHistogram | undefined {
  // Check the original layouts before alignment can hide a reset.
  if (histogramReset(currentInput, baselineInput)) {return undefined;}
  const aligned = alignHistograms(currentInput, baselineInput);
  if (!aligned) {return undefined;}
  const { current, baseline } = aligned;
  const negative = current.representation === 'integer'
    ? subtractIntegerBuckets(current, baseline, 'negative')
    : subtractFloatBuckets(current, baseline, 'negative');
  const positive = current.representation === 'integer'
    ? subtractIntegerBuckets(current, baseline, 'positive')
    : subtractFloatBuckets(current, baseline, 'positive');
  const common = {
    schema: current.schema,
    sum: current.sum - baseline.sum,
    zeroThreshold: current.zeroThreshold,
    negativeSpans: negative.spans,
    positiveSpans: positive.spans,
    customValues: current.customValues,
    counterResetHint: current.counterResetHint,
  };
  try {
    return current.representation === 'integer'
      ? createNativeHistogram({
        representation: 'integer',
        ...common,
        count: (current.count as bigint) - (baseline.count as bigint),
        zeroCount:
          (current.zeroCount as bigint) - (baseline.zeroCount as bigint),
        negativeDeltas: (negative as { deltas: readonly bigint[] }).deltas,
        positiveDeltas: (positive as { deltas: readonly bigint[] }).deltas,
      })
      : createNativeHistogram({
        representation: 'float',
        ...common,
        count: (current.count as number) - (baseline.count as number),
        zeroCount:
          (current.zeroCount as number) - (baseline.zeroCount as number),
        negativeCounts: (negative as { counts: readonly number[] }).counts,
        positiveCounts: (positive as { counts: readonly number[] }).counts,
      });
  } catch (error) {
    if (error instanceof RangeError) {return undefined;}
    throw error;
  }
}

function synthesizeHistogram(
  sample: Extract<Sample, { kind: 'histogram' }>,
  prior: StartTimestampSynthesisState | undefined,
): StartTimestampSynthesisResult {
  const histogram = createNativeHistogram(sample.histogram);
  if (histogram.counterResetHint === 'gauge') {return { sample, state: undefined, outOfOrder: false };}
  if (prior?.kind !== 'histogram') {
    return {
      sample: undefined,
      state: Object.freeze({
        kind: 'histogram',
        previousTimestamp: sample.timestamp,
        startTimestamp: sample.timestamp,
        previousHistogram: histogram,
        baselineHistogram: histogram,
      }),
      outOfOrder: false,
    };
  }
  if (isBeforePreviousSample(sample, prior)) {
    return { sample: undefined, state: prior, outOfOrder: true };
  }

  const reset = histogramReset(histogram, prior.previousHistogram);
  let startTimestamp = reset ? resetTimestamp(sample.timestamp) : prior.startTimestamp;
  let baselineHistogram = reset ? undefined : prior.baselineHistogram;
  let adjustedHistogram = baselineHistogram === undefined
    ? histogram
    : subtractHistogram(histogram, baselineHistogram);
  if (reset && histogram.counterResetHint === 'no-reset') {
    adjustedHistogram = createNativeHistogram({
      ...histogram, counterResetHint: 'reset',
    });
  }
  if (adjustedHistogram === undefined) {
    startTimestamp = resetTimestamp(sample.timestamp);
    baselineHistogram = undefined;
    adjustedHistogram = createNativeHistogram({
      ...histogram, counterResetHint: 'reset',
    });
  }
  const normalized = createNativeHistogramSample({
    ...sample,
    startTimestamp,
    histogram: adjustedHistogram,
  });
  return {
    sample: normalized,
    state: Object.freeze({
      kind: 'histogram',
      previousTimestamp: sample.timestamp,
      startTimestamp,
      previousHistogram: histogram,
      baselineHistogram,
    }),
    outOfOrder: false,
  };
}

export function synthesizeStartTimestamp(
  sample: Sample,
  metadata: readonly MetricMetadata[],
  prior: StartTimestampSynthesisState | undefined,
  classificationSample: Sample = sample,
): StartTimestampSynthesisResult {
  if (sample.stale) {return { sample, state: undefined, outOfOrder: false };}
  if (!isCumulativeFamilySample(classificationSample, metadata)) {return { sample, state: undefined, outOfOrder: false };}
  if (sample.startTimestamp !== undefined) {return { sample, state: undefined, outOfOrder: false };}
  return isNativeHistogramSample(sample) ? synthesizeHistogram(sample, prior) : synthesizeFloat(sample, prior);
}
