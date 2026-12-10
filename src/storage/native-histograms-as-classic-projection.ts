import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { CUSTOM_BUCKET_SCHEMA, nativeHistogramBuckets } from '../model/histogram.js';
import { matchesLabelValue, matchesLabels, normalizeLabels, type Label, type LabelMatcher } from '../model/labels.js';
import { createSample, isNativeHistogramSample, type FloatSample, type Sample } from '../model/sample.js';
import type { QueryExecutionContext } from './interfaces.js';

const metricNameLabel = '__name__';
const bucketLabel = 'le';
const classicSuffixes = ['_bucket', '_count', '_sum'] as const;
const cooperativeBatchSize = 512;
type ClassicSuffix = typeof classicSuffixes[number];
type NativeHistogramValue = Extract<Sample, { kind: 'histogram' }>['histogram'];

export type ClassicHistogramSelector = Readonly<{
  baseName: string;
  suffix: ClassicSuffix;
  matchers: readonly LabelMatcher[];
  sourceMatchers: readonly LabelMatcher[];
  canConvert: boolean;
}>;

export function classicHistogramSelector(matchers: readonly LabelMatcher[]): ClassicHistogramSelector | undefined {
  const nameMatchers = matchers.filter((matcher) => matcher.name === metricNameLabel);
  if (nameMatchers.length !== 1 || nameMatchers[0]?.operator !== '=') {return undefined;}

  const metricName = nameMatchers[0].value;
  const suffix = classicSuffixes.find((candidate) => metricName.endsWith(candidate));
  if (!suffix || metricName === suffix) {return undefined;}

  const leMatchers = matchers.filter((matcher) => matcher.name === bucketLabel);
  const canConvert = suffix === '_bucket' || leMatchers.every((matcher) => matchesLabelValue('', matcher));
  const baseName = metricName.slice(0, -suffix.length);
  const sourceMatchers = [
    ...matchers.filter((matcher) => matcher.name !== metricNameLabel && matcher.name !== bucketLabel),
    { name: metricNameLabel, operator: '=', value: baseName } as const,
    { name: bucketLabel, operator: '=', value: '' } as const,
  ];

  return Object.freeze({ baseName, suffix, matchers, sourceMatchers: Object.freeze(sourceMatchers), canConvert });
}

export function classicLabels(
  sourceLabels: readonly Label[],
  selector: ClassicHistogramSelector,
  le?: string,
): readonly Label[] {
  const labels = sourceLabels.filter((label) => label.name !== metricNameLabel && label.name !== bucketLabel);
  return normalizeLabels([
    ...labels,
    { name: metricNameLabel, value: selector.baseName + selector.suffix },
    ...(le === undefined ? [] : [{ name: bucketLabel, value: le }]),
  ]);
}

function formatClassicBucketBoundary(value: number): string {
  // Custom boundaries are validated: -Inf is allowed, while NaN and +Inf are not.
  if (value === Number.NEGATIVE_INFINITY) {return '-Inf';}
  if (Object.is(value, -0)) {return '-0';}

  const representation = String(value);
  const exponentIndex = representation.search(/[eE]/u);
  if (exponentIndex < 0) {return representation;}

  const sign = representation.startsWith('-') ? '-' : '';
  const unsigned = sign ? representation.slice(1) : representation;
  const [coefficient = '', exponentText = '0'] = unsigned.split(/[eE]/u);
  const exponent = Number(exponentText);
  const [integer = '', fraction = ''] = coefficient.split('.');
  const digits = `${integer}${fraction}`;
  const decimalPosition = integer.length + exponent;
  if (decimalPosition <= 0) {return `${sign}0.${'0'.repeat(-decimalPosition)}${digits}`;}
  // Number stringification uses positive exponents only beyond the significant digits.
  return `${sign}${digits}${'0'.repeat(decimalPosition - digits.length)}`;
}

function classicBucketValues(sample: Extract<Sample, { kind: 'histogram' }>, checkTimeout?: () => void): readonly number[] {
  const histogram = sample.histogram;
  const bucketCounts = new Map<number, bigint | number>();
  for (const bucket of nativeHistogramBuckets(histogram)) {
    checkTimeout?.();
    bucketCounts.set(bucket.index, bucket.count);
  }

  const values = new Array<number>(histogram.customValues.length + 1);
  if (histogram.representation === 'integer') {
    let cumulative = 0n;
    for (let index = 0; index < values.length; index += 1) {
      checkTimeout?.();
      const count = bucketCounts.get(index);
      if (typeof count === 'bigint') {cumulative += count;}
      values[index] = Number(cumulative);
    }
  } else {
    let cumulative = 0;
    for (let index = 0; index < values.length; index += 1) {
      checkTimeout?.();
      const count = bucketCounts.get(index);
      if (typeof count === 'number') {cumulative += count;}
      values[index] = cumulative;
    }
  }
  return Object.freeze(values);
}

function* customHistogramBucketCounts(
  histogram: NativeHistogramValue,
): Generator<readonly [number, bigint | number]> {
  const buckets = histogram.representation === 'integer' ? histogram.positiveDeltas : histogram.positiveCounts;
  let previousCount: bigint | number = histogram.representation === 'integer' ? 0n : 0;
  let bucketIndex = 0;
  let previousEnd = 0;
  for (let spanIndex = 0; spanIndex < histogram.positiveSpans.length; spanIndex += 1) {
    const span = histogram.positiveSpans[spanIndex]!;
    const start = spanIndex === 0 ? span.offset : previousEnd + span.offset;
    for (let offset = 0; offset < span.length; offset += 1) {
      const bucket = buckets[bucketIndex++]!;
      if (histogram.representation === 'integer') {previousCount = (previousCount as bigint) + (bucket as bigint);}
      else {previousCount = bucket as number;}
      yield [start + offset, previousCount];
    }
    previousEnd = start + span.length;
  }
}

export async function checkpointCooperatively(context: QueryExecutionContext | undefined, processed: number): Promise<void> {
  if (processed % cooperativeBatchSize !== 0) {return;}
  context?.checkTimeout();
  await yieldToEventLoop();
  context?.checkTimeout();
}

export async function* projectedSamplesCooperatively(
  sample: Sample,
  selector: ClassicHistogramSelector,
  context?: QueryExecutionContext,
): AsyncGenerator<FloatSample> {
  if (!isNativeHistogramSample(sample) || sample.histogram.schema !== CUSTOM_BUCKET_SCHEMA) {return;}

  const histogram = sample.histogram;
  const stale = sample.stale === true;
  const common = {
    timestamp: sample.timestamp,
    ...(sample.startTimestamp === undefined ? {} : { startTimestamp: sample.startTimestamp }),
    ...(stale ? { stale: true as const } : {}),
  };
  if (selector.suffix === '_sum' || selector.suffix === '_count') {
    let value: number;
    if (stale) {
      value = Number.NaN;
    } else if (selector.suffix === '_sum') {
      value = histogram.sum;
    } else {
      value = Number(histogram.count);
    }
    const converted = createSample({
      labels: classicLabels(sample.labels, selector),
      ...common,
      value,
    });
    if (matchesLabels(converted.labels, selector.matchers)) {yield converted;}
    return;
  }

  const bucketCounts = new Map<number, bigint | number>();
  let processed = 0;
  if (!stale) {
    for (const [index, count] of customHistogramBucketCounts(histogram)) {
      context?.checkTimeout();
      bucketCounts.set(index, count);
      processed += 1;
      await checkpointCooperatively(context, processed);
    }
  }

  let cumulativeInteger = 0n;
  let cumulativeFloat = 0;
  for (let index = 0; index <= histogram.customValues.length; index += 1) {
    context?.checkTimeout();
    const count = bucketCounts.get(index);
    if (typeof count === 'bigint') {cumulativeInteger += count;}
    else if (typeof count === 'number') {cumulativeFloat += count;}
    const boundary = index === histogram.customValues.length
      ? '+Inf'
      : formatClassicBucketBoundary(histogram.customValues[index]!);
    let value: number;
    if (stale) {
      value = Number.NaN;
    } else if (histogram.representation === 'integer') {
      value = Number(cumulativeInteger);
    } else {
      value = cumulativeFloat;
    }
    const converted = createSample({
      labels: classicLabels(sample.labels, selector, boundary),
      ...common,
      value,
    });
    if (matchesLabels(converted.labels, selector.matchers)) {yield converted;}
    processed += 1;
    await checkpointCooperatively(context, processed);
  }
}

export function projectedSamples(
  sample: Sample,
  selector: ClassicHistogramSelector,
  checkTimeout?: () => void,
): readonly FloatSample[] {
  if (!isNativeHistogramSample(sample) || sample.histogram.schema !== CUSTOM_BUCKET_SCHEMA) {return [];}

  const histogram = sample.histogram;
  const stale = sample.stale === true;
  const common = {
    timestamp: sample.timestamp,
    ...(sample.startTimestamp === undefined ? {} : { startTimestamp: sample.startTimestamp }),
    ...(stale ? { stale: true as const } : {}),
  };
  if (selector.suffix === '_sum') {
    return [createSample({
      labels: classicLabels(sample.labels, selector),
      ...common,
      value: stale ? Number.NaN : histogram.sum,
    })];
  }
  if (selector.suffix === '_count') {
    return [createSample({
      labels: classicLabels(sample.labels, selector),
      ...common,
      value: stale ? Number.NaN : Number(histogram.count),
    })];
  }

  const values = classicBucketValues(sample, checkTimeout);
  const buckets = histogram.customValues.map((boundary, index) => ({
    le: formatClassicBucketBoundary(boundary),
    value: values[index]!,
  }));
  buckets.push({ le: '+Inf', value: values.at(-1)! });
  return Object.freeze(buckets.flatMap(({ le, value }) => {
    checkTimeout?.();
    const converted = createSample({
      labels: classicLabels(sample.labels, selector, le),
      ...common,
      value: stale ? Number.NaN : value,
    });
    return matchesLabels(converted.labels, selector.matchers) ? [converted] : [];
  }));
}

