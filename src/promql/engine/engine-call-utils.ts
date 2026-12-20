import type { CallExpression, PromQLVectorSample } from '../ast.js';
import type { FloatSample } from '../../model/sample.js';
import { formatPrometheusFloat, getLabel, labelsFingerprint, normalizeLabels, type Label } from '../../model/index.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import { compareNaturalStrings, compareLabels, removeMetricName, parseHistogramBucketBound } from './engine-label-matching.js';
import type { PromQLQueryContext } from './engine-query-cost.js';

export type ClassicFractionGroup = { labels: readonly Label[]; buckets: { upperBound: number; count: number }[] };

export function formatHistogramQuantileLabel(value: number): string {
  const formatted = formatPrometheusFloat(value);
  return Number.isFinite(value) && !/[.eE]/u.test(formatted)
    ? `${formatted}.0` : formatted;
}

export function isTemporalFunction(name: string): name is 'end' | 'range' | 'start' | 'step' {
  return name === 'end' || name === 'range' || name === 'start' || name === 'step';
}

export function isHistogramSummaryFunction(name: string): boolean {
  return name === 'histogram_count' || name === 'histogram_sum' || name === 'histogram_avg'
    || name === 'histogram_stdvar' || name === 'histogram_stddev';
}

export function isRangeCountFunction(name: string): boolean {
  return name === 'count_over_time' || name === 'present_over_time';
}

export function isCachedSimpleRangeFunction(expression: CallExpression): boolean {
  return expression.name === 'sum_over_time' || expression.name === 'avg_over_time'
    || expression.name === 'min_over_time' || expression.name === 'max_over_time'
    || expression.name === 'ts_of_min_over_time' || expression.name === 'ts_of_max_over_time';
}

export function hasSamplesInRange(
  series: readonly Readonly<{ samples: readonly Readonly<{ timestamp: number }>[] }>[],
  rangeStart: number,
  rangeEnd: number,
  context: PromQLQueryContext,
): boolean {
  for (const item of series) {
    context.checkTimeout();
    for (const sample of item.samples) {
      context.checkTimeout();
      if (sample.timestamp > rangeStart && sample.timestamp <= rangeEnd) {return true;}
    }
  }
  return false;
}

export function countSamplesInRange(
  samples: readonly Readonly<{ timestamp: number }>[],
  rangeStart: number,
  rangeEnd: number,
  context: PromQLQueryContext,
): number {
  let count = 0;
  for (const sample of samples) {
    context.checkTimeout();
    if (sample.timestamp > rangeStart && sample.timestamp <= rangeEnd) {count += 1;}
  }
  return count;
}

export function compareSamplesByLabel(
  left: PromQLVectorSample,
  right: PromQLVectorSample,
  labelNames: readonly string[],
  direction: number,
): number {
  for (const labelName of labelNames) {
    const comparison = compareNaturalStrings(getLabel(left.labels, labelName) ?? '', getLabel(right.labels, labelName) ?? '');
    if (comparison !== 0) {return comparison * direction;}
  }
  return compareLabels(left.labels, right.labels) * direction;
}

export function appendHistogramQuantileLabels(
  results: PromQLVectorSample[],
  samples: readonly FloatSample[],
  labelName: string,
  quantile: number,
  timestamp: number,
  delayedNameRemoval: boolean,
): void {
  for (const sample of samples) {
    const labels = new Map(sample.labels.map(({ name, value }) => [name, value]));
    labels.set(labelName, formatHistogramQuantileLabel(quantile));
    results.push(withDropMetricNameMarker({
      labels: normalizeLabels([...labels].map(([name, value]) => ({ name, value }))),
      timestamp,
      value: sample.value,
    }, delayedNameRemoval || hasDropMetricNameMarker(sample)));
  }
}

export function addClassicHistogramFractionBucket(
  groups: Map<string, ClassicFractionGroup>,
  sample: FloatSample,
  delayedNameRemoval: boolean,
  dropTypeAndUnitLabels: boolean,
): void {
  const boundText = getLabel(sample.labels, 'le');
  if (boundText === undefined) {return;}
  const upperBound = parseHistogramBucketBound(boundText);
  if (Number.isNaN(upperBound)) {return;}
  const bucketLabels = normalizeLabels(sample.labels.filter(({ name }) => name !== 'le'));
  const key = labelsFingerprint(bucketLabels);
  const labels = normalizeLabels(delayedNameRemoval
    ? bucketLabels
    : removeMetricName(bucketLabels, dropTypeAndUnitLabels));
  const group = groups.get(key) ?? { labels, buckets: [] };
  group.buckets.push({ upperBound, count: sample.value });
  groups.set(key, group);
}

export function validateRangeModifier(name: string, modifier: 'anchored' | 'smoothed' | undefined): void {
  if (modifier === undefined) {return;}
  const supported = modifier === 'anchored'
    ? ['changes', 'delta', 'increase', 'rate', 'resets']
    : ['delta', 'increase', 'rate'];
  if (!supported.includes(name)) {
    throw new TypeError(`${modifier} modifier can only be used with: `
      + `${supported.join(', ')} - not with ${name}`);
  }
}

export function isClampFunction(name: string): boolean {
  return name === 'clamp_min' || name === 'clamp_max' || name === 'clamp';
}
