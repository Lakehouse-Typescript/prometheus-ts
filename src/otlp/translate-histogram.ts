import {
  CUSTOM_BUCKET_SCHEMA,
  createNativeHistogramSample,
  type HistogramSpan,
  type NativeHistogramSample,
} from '../model/histogram.js';
import { createSample, formatPrometheusFloat, type Sample } from '../model/sample.js';
import type { Exemplar } from '../model/exemplar.js';
import type { Label } from '../model/labels.js';
import type { OtlpConfig } from '../config/index.js';
import {
  appendExemplars,
  isStale,
  pointLabels,
  startTimestampMilliseconds,
  timestampMilliseconds,
  toNumber,
  type OtlpResourceLabels,
} from './translate-common.js';
import type { OtlpExponentialHistogramPoint, OtlpHistogramPoint } from './types.js';

const noRecordedValueMask = 1;

function bucketSpans(indices: readonly number[]): Readonly<{ spans: readonly HistogramSpan[]; indices: readonly number[] }> {
  const sorted = [...new Set(indices)].sort((left, right) => left - right);
  const spans: HistogramSpan[] = [];
  let start = 0;
  let previous = 0;
  for (let index = 0; index < sorted.length; index += 1) {
    const current = sorted[index]!;
    if (index === 0 || current !== previous + 1) {
      spans.push(Object.freeze({ offset: index === 0 ? current : current - previous - 1, length: 1 }));
      start = spans.length - 1;
    } else {
      const prior = spans[start]!;
      spans[start] = Object.freeze({ offset: prior.offset, length: prior.length + 1 });
    }
    previous = current;
  }
  return Object.freeze({ spans: Object.freeze(spans), indices: Object.freeze(sorted) });
}

function bucketDeltas(counts: readonly bigint[]): readonly bigint[] {
  let previous = 0n;
  return Object.freeze(counts.map((count) => {
    const delta = count - previous;
    previous = count;
    return delta;
  }));
}

function normalizeExponentialBuckets(
  bucketInput: Readonly<{ offset: number; bucketCounts: readonly bigint[] }>,
  sourceScale: number,
  targetScale: number,
): ReadonlyMap<number, bigint> {
  const buckets = new Map<number, bigint>();
  const downscaleShift = sourceScale - targetScale;
  for (let index = 0; index < bucketInput.bucketCounts.length; index += 1) {
    const count = bucketInput.bucketCounts[index];
    if (count === undefined || count === 0n) {continue;}
    const originalIndex = bucketInput.offset + index;
    const prometheusIndex = originalIndex + 1;
    let targetIndex: number;
    if (downscaleShift >= 53) {
      targetIndex = prometheusIndex <= 0 ? 0 : 1;
    } else {
      targetIndex = Math.floor((prometheusIndex - 1) / (2 ** downscaleShift)) + 1;
    }
    buckets.set(targetIndex, (buckets.get(targetIndex) ?? 0n) + count);
  }
  return buckets;
}

export function nativeHistogramSample(
  labels: readonly Label[],
  point: OtlpExponentialHistogramPoint,
  context: string,
): NativeHistogramSample {
  const stale = (point.flags & noRecordedValueMask) !== 0;
  const timestamp = timestampMilliseconds(point.timeUnixNano, `${context} timeUnixNano`);
  if (stale) {
    return createNativeHistogramSample({
      labels,
      timestamp,
      stale: true,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 0n,
        sum: Number.NaN,
        zeroCount: 0n,
        zeroThreshold: 0,
        positiveSpans: [],
        positiveDeltas: [],
        negativeSpans: [],
        negativeDeltas: [],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
  }
  if (point.scale < -4) {throw new RangeError(`${context} scale ${point.scale} is below the Prometheus minimum -4`);}
  if (!Number.isFinite(point.zeroThreshold) || point.zeroThreshold < 0) {
    throw new RangeError(`${context} zeroThreshold must be finite and non-negative`);
  }
  if (point.count === 0n && point.sum !== 0) {throw new RangeError(`${context} sum must be zero when count is zero`);}
  const bucketTotal = [point.zeroCount, ...point.positive.bucketCounts, ...point.negative.bucketCounts]
    .reduce((total, count) => total + count, 0n);
  if (bucketTotal !== point.count) {throw new RangeError(`${context} bucket counts must equal count`);}
  const schema = Math.min(point.scale, 8);
  const positive = normalizeExponentialBuckets(point.positive, point.scale, schema);
  const negative = normalizeExponentialBuckets(point.negative, point.scale, schema);
  const positiveStructure = bucketSpans([...positive.keys()]);
  const negativeStructure = bucketSpans([...negative.keys()]);
  const positiveCounts = positiveStructure.indices.map((index) => positive.get(index)!);
  const negativeCounts = negativeStructure.indices.map((index) => negative.get(index)!);
  const startTimestamp = startTimestampMilliseconds(point.startTimeUnixNano);
  return createNativeHistogramSample({
    labels,
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    histogram: {
      representation: 'integer',
      schema,
      count: point.count,
      sum: point.sum,
      zeroCount: point.zeroCount,
      zeroThreshold: point.zeroThreshold,
      positiveSpans: positiveStructure.spans,
      positiveDeltas: bucketDeltas(positiveCounts),
      negativeSpans: negativeStructure.spans,
      negativeDeltas: bucketDeltas(negativeCounts),
      customValues: [],
      counterResetHint: 'unknown',
    },
  });
}

function explicitHistogramSample(
  labels: readonly Label[],
  point: OtlpHistogramPoint,
  context: string,
): NativeHistogramSample {
  const stale = (point.flags & noRecordedValueMask) !== 0;
  const timestamp = timestampMilliseconds(point.timeUnixNano, `${context} timeUnixNano`);
  if (stale) {
    return createNativeHistogramSample({
      labels,
      timestamp,
      stale: true,
      histogram: {
        representation: 'integer',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 0n,
        sum: Number.NaN,
        zeroCount: 0n,
        zeroThreshold: 0,
        positiveSpans: [],
        positiveDeltas: [],
        negativeSpans: [],
        negativeDeltas: [],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
  }
  const structure = bucketSpans(point.bucketCounts.map((_, index) => index));
  const counts = point.bucketCounts;
  const startTimestamp = startTimestampMilliseconds(point.startTimeUnixNano);
  return createNativeHistogramSample({
    labels,
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    histogram: {
      representation: 'integer',
      schema: CUSTOM_BUCKET_SCHEMA,
      count: point.count,
      sum: point.sum ?? 0,
      zeroCount: 0n,
      zeroThreshold: 0,
      positiveSpans: structure.spans,
      positiveDeltas: bucketDeltas(counts),
      negativeSpans: [],
      negativeDeltas: [],
      customValues: point.explicitBounds,
      counterResetHint: 'unknown',
    },
  });
}

function validateHistogramPoint(point: OtlpHistogramPoint, stale: boolean): void {
  if (!stale && point.bucketCounts.length !== 0 && point.bucketCounts.length !== point.explicitBounds.length + 1) {
    throw new TypeError('OTLP HistogramDataPoint bucketCounts must have one more entry than explicitBounds');
  }
  if (!stale && point.bucketCounts.length === 0 && point.explicitBounds.length !== 0) {
    throw new TypeError('OTLP HistogramDataPoint explicitBounds require bucketCounts');
  }
  for (let index = 0; !stale && index < point.explicitBounds.length; index += 1) {
    const bound = point.explicitBounds[index];
    if (bound === undefined || Number.isNaN(bound) || (index > 0 && bound <= (point.explicitBounds[index - 1] ?? Number.NEGATIVE_INFINITY))) {
      throw new RangeError('OTLP HistogramDataPoint explicitBounds must be strictly increasing');
    }
  }
  if (!stale && point.explicitBounds.some((bound) => !Number.isFinite(bound))) {
    throw new RangeError('OTLP HistogramDataPoint explicitBounds must be finite');
  }
  const bucketTotal = point.bucketCounts.reduce((total, count) => total + count, 0n);
  if (!stale && point.bucketCounts.length > 0 && bucketTotal !== point.count) {
    throw new RangeError('OTLP HistogramDataPoint bucket counts must equal count');
  }
  if (!stale && point.count === 0n && (point.sum ?? 0) !== 0) {
    throw new RangeError('OTLP HistogramDataPoint sum must be zero when count is zero');
  }
}

function appendClassicHistogramSamples(
  output: Sample[],
  names: Readonly<{ familyName: string; metricName: string }>,
  point: OtlpHistogramPoint,
  resourceLabels: OtlpResourceLabels,
  scopeLabels: ReadonlyMap<string, string>,
  config: OtlpConfig,
): void {
  const stale = isStale(point.flags);
  const timestamp = timestampMilliseconds(point.timeUnixNano, 'OTLP HistogramDataPoint timeUnixNano');
  const startTimestamp = stale ? undefined : startTimestampMilliseconds(point.startTimeUnixNano);
  const countName = `${names.familyName}_count`;
  const countLabels = pointLabels(countName, resourceLabels, scopeLabels, point.attributes, config);
  if (point.sum !== undefined) {
    const sumLabels = pointLabels(
      `${names.familyName}_sum`, resourceLabels, scopeLabels,
      point.attributes, config,
    );
    output.push(createSample({
      labels: sumLabels, timestamp,
      ...(startTimestamp === undefined ? {} : { startTimestamp }),
      value: stale ? Number.NaN : point.sum,
      ...(stale ? { stale: true } : {}),
    }));
  }
  output.push(createSample({
    labels: countLabels, timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value: stale
      ? Number.NaN
      : toNumber(point.count, 'OTLP HistogramDataPoint count'),
    ...(stale ? { stale: true } : {}),
  }));
  appendClassicBuckets(output, names.familyName, point, timestamp, startTimestamp, resourceLabels, scopeLabels, config);
}

function appendClassicBuckets(
  output: Sample[],
  familyName: string,
  point: OtlpHistogramPoint,
  timestamp: number,
  startTimestamp: number | undefined,
  resourceLabels: OtlpResourceLabels,
  scopeLabels: ReadonlyMap<string, string>,
  config: OtlpConfig,
): void {
  const stale = isStale(point.flags);
  let cumulative = 0n;
  const bucketCount = Math.min(
    point.explicitBounds.length, point.bucketCounts.length,
  );
  for (let index = 0; index < bucketCount; index += 1) {
    cumulative += point.bucketCounts[index] ?? 0n;
    const bound = point.explicitBounds[index];
    if (bound === undefined) {continue;}
    const labels = pointLabels(`${familyName}_bucket`, resourceLabels, scopeLabels, point.attributes, config, [
      { name: 'le', value: formatPrometheusFloat(bound) },
    ]);
    output.push(createSample({
      labels, timestamp,
      ...(startTimestamp === undefined ? {} : { startTimestamp }),
      value: stale
        ? Number.NaN
        : toNumber(cumulative, 'OTLP HistogramDataPoint bucket count'),
      ...(stale ? { stale: true } : {}),
    }));
  }
  const labels = pointLabels(
    `${familyName}_bucket`, resourceLabels, scopeLabels, point.attributes,
    config, [{ name: 'le', value: '+Inf' }],
  );
  output.push(createSample({
    labels, timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value: stale
      ? Number.NaN
      : toNumber(point.count, 'OTLP HistogramDataPoint +Inf bucket count'),
    ...(stale ? { stale: true } : {}),
  }));
}

function appendClassicHistogramExemplars(
  exemplars: Exemplar[],
  familyName: string,
  point: OtlpHistogramPoint,
  resourceLabels: OtlpResourceLabels,
  scopeLabels: ReadonlyMap<string, string>,
  config: OtlpConfig,
): void {
  if (isStale(point.flags)) {return;}
  for (const exemplar of point.exemplars) {
    if (exemplar.value === undefined || exemplar.timeUnixNano === 0n) {continue;}
    const bound = point.explicitBounds.find((value) => exemplar.value! <= value);
    const le = bound === undefined ? '+Inf' : formatPrometheusFloat(bound);
    const labels = pointLabels(`${familyName}_bucket`, resourceLabels, scopeLabels, point.attributes, config, [{ name: 'le', value: le }]);
    appendExemplars(exemplars, [exemplar], labels);
  }
}

export function translateHistogramPoint(
  output: Sample[],
  exemplars: Exemplar[],
  names: Readonly<{ familyName: string; metricName: string }>,
  point: OtlpHistogramPoint,
  resourceLabels: OtlpResourceLabels,
  scopeLabels: ReadonlyMap<string, string>,
  config: OtlpConfig,
): void {
  const stale = isStale(point.flags);
  validateHistogramPoint(point, stale);
  if (config.convertHistogramsToNHCB && point.bucketCounts.length > 0) {
    const labels = pointLabels(names.familyName, resourceLabels, scopeLabels, point.attributes, config);
    output.push(explicitHistogramSample(labels, point, 'OTLP HistogramDataPoint'));
    if (!stale) {appendExemplars(exemplars, point.exemplars, labels);}
    return;
  }
  appendClassicHistogramSamples(output, names, point, resourceLabels, scopeLabels, config);
  appendClassicHistogramExemplars(exemplars, names.familyName, point, resourceLabels, scopeLabels, config);
}
