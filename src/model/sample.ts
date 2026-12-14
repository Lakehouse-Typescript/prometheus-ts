import { normalizeLabels, type Label } from './labels.js';
import {
  createNativeHistogramSample,
  nativeHistogramNumberOfBuckets,
  type NativeHistogramSample,
} from './histogram.js';

export type FloatSample = Readonly<{
  labels: readonly Label[];
  timestamp: number;
  startTimestamp?: number;
  value: number;
  stale?: true;
}>;

export type Sample = FloatSample | NativeHistogramSample;

export type TimeSeries = Readonly<{
  labels: readonly Label[];
  samples: readonly Sample[];
}>;

export type FloatTimeSeries = Readonly<{
  labels: readonly Label[];
  samples: readonly FloatSample[];
}>;

export function createSample(input: FloatSample): FloatSample {
  if (!Number.isSafeInteger(input.timestamp)) {
    throw new TypeError(`Sample timestamp must be a safe integer in milliseconds: ${input.timestamp}`);
  }
  if (input.startTimestamp !== undefined && !Number.isSafeInteger(input.startTimestamp)) {
    throw new TypeError('Sample start timestamp must be a safe integer in milliseconds');
  }
  if (typeof input.value !== 'number') {throw new TypeError('Sample value must be a number');}
  if (input.stale && !Number.isNaN(input.value)) {throw new TypeError('A stale marker must use NaN as its value');}
  return Object.freeze({
    labels: normalizeLabels(input.labels),
    timestamp: input.timestamp,
    ...(input.startTimestamp === undefined || input.startTimestamp === 0 ? {} : { startTimestamp: input.startTimestamp }),
    value: input.value,
    ...(input.stale ? { stale: true as const } : {}),
  });
}

export function createStoredSample(input: Sample): Sample {
  return isNativeHistogramSample(input) ? createNativeHistogramSample(input) : createSample(input);
}

export function isNativeHistogramSample(input: Sample): input is NativeHistogramSample {
  return 'kind' in input && input.kind === 'histogram';
}

export function sampleReadUnits(sample: Sample): number {
  return isNativeHistogramSample(sample) ? nativeHistogramNumberOfBuckets(sample.histogram) + 1 : 1;
}

function equalItems<T>(left: readonly T[], right: readonly T[], equal: (a: T, b: T) => boolean): boolean {
  return left.length === right.length && left.every((item, index) => equal(item, right[index] as T));
}

export function samplesEqual(left: Sample, right: Sample): boolean {
  if (left.timestamp !== right.timestamp || left.stale !== right.stale
    || !equalItems(left.labels, right.labels, (a, b) => a.name === b.name && a.value === b.value)) {return false;}
  if (!isNativeHistogramSample(left)) {
    return !isNativeHistogramSample(right) && left.startTimestamp === right.startTimestamp && Object.is(left.value, right.value);
  }
  if (!isNativeHistogramSample(right)
    || left.startTimestamp !== right.startTimestamp
    || left.histogram.representation !== right.histogram.representation) {return false;}
  const a = left.histogram;
  const b = right.histogram;
  if (a.schema !== b.schema || !Object.is(a.zeroThreshold, b.zeroThreshold)
    || a.counterResetHint !== b.counterResetHint
    || !Object.is(a.count, b.count) || !Object.is(a.sum, b.sum) || !Object.is(a.zeroCount, b.zeroCount)
    || !equalItems(a.positiveSpans, b.positiveSpans, (x, y) => x.offset === y.offset && x.length === y.length)
    || !equalItems(a.negativeSpans, b.negativeSpans, (x, y) => x.offset === y.offset && x.length === y.length)
    || !equalItems(a.customValues, b.customValues, Object.is)) {return false;}
  return a.representation === 'integer'
    ? b.representation === 'integer'
      && equalItems(a.positiveDeltas, b.positiveDeltas, Object.is)
      && equalItems(a.negativeDeltas, b.negativeDeltas, Object.is)
    : b.representation === 'float'
      && equalItems(a.positiveCounts, b.positiveCounts, Object.is)
      && equalItems(a.negativeCounts, b.negativeCounts, Object.is);
}

export function formatPrometheusFloat(value: number): string {
  if (Number.isNaN(value)) {return 'NaN';}
  if (value === Infinity) {return '+Inf';}
  if (value === -Infinity) {return '-Inf';}
  if (Object.is(value, -0)) {return '-0';}
  return String(value);
}

export function formatJsonFloat(value: number): string {
  return formatPrometheusFloat(value);
}
