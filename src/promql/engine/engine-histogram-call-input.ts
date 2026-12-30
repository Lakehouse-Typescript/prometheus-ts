import {
  formatPrometheusFloat, getLabel, labelsFingerprint,
} from '../../model/index.js';
import { isNativeHistogramSample } from '../../model/sample.js';
import type {
  CallExpression, PromQLValue, PromQLVectorSample,
} from '../ast.js';
import { argumentPosition } from '../expression-position.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { asScalar, asVector, parseHistogramBucketBound } from
  './engine-label-matching.js';
import { addQueryAnnotation, type PromQLQueryContext } from
  './engine-query-cost.js';

const inputPositions = new WeakMap<object, string>();

export function histogramInputPosition(input: object): string {
  return inputPositions.get(input) ?? 'unknown position';
}

export function annotateNativeHistogramInfo(
  context: PromQLQueryContext, labels: PromQLVectorSample['labels'],
  position: string, effect: 'skewed' | 'above' | 'fraction',
): void {
  const name = getLabel(labels, '__name__');
  const metric = name ? ` for metric name ${JSON.stringify(name)}` : '';
  const detail = effect === 'fraction'
    ? 'input to histogram_fraction has NaN observations, '
      + 'which are excluded from all fractions'
    : 'input to histogram_quantile has NaN observations, result is '
      + (effect === 'skewed' ? 'skewed higher' : 'NaN');
  addQueryAnnotation(context, 'info',
    `PromQL info: ${detail}${metric} (${position})`);
}

export function annotateClassicHistogramInfo(
  context: PromQLQueryContext, name: string | undefined, position: string,
): void {
  const metric = name ? ` for metric name ${JSON.stringify(name)}` : '';
  addQueryAnnotation(context, 'info',
    'PromQL info: input to histogram_quantile needed to be fixed for '
    + 'monotonicity (see https://prometheus.io/docs/prometheus/latest/'
    + `querying/functions/#histogram_quantile)${metric} (${position})`);
}

function metricSuffix(sample: PromQLVectorSample, delayed: boolean): string {
  const name = delayed ? getLabel(sample.labels, '__name__') : undefined;
  return name ? ` for metric name ${JSON.stringify(name)}` : '';
}

function* prepareHistogramCallSteps(
  expression: CallExpression, args: PromQLValue[],
  context: PromQLQueryContext, delayed: boolean,
): Generator<void, PromQLValue[]> {
  const { name } = expression;
  let inputIndex: number | undefined;
  if (name === 'histogram_quantile') {inputIndex = 1;}
  else if (name === 'histogram_quantiles') {inputIndex = 0;}
  else if (name === 'histogram_fraction') {inputIndex = 2;}
  if (inputIndex === undefined) {return args;}

  let quantileIndexes: number[] = [];
  if (name === 'histogram_quantile') {quantileIndexes = [0];}
  else if (name === 'histogram_quantiles') {
    quantileIndexes = args.slice(2).map((_, index) => index + 2);
  }
  for (const index of quantileIndexes) {
    const value = asScalar(args[index]!, name);
    if (Number.isNaN(value) || value < 0 || value > 1) {
      addQueryAnnotation(context, 'warning',
        'PromQL warning: quantile value should be between 0 and 1, '
        + `got ${formatPrometheusFloat(value)} `
        + `(${argumentPosition(expression, index)})`);
    }
  }

  const position = argumentPosition(expression, inputIndex);
  const samples = asVector(args[inputIndex]!, name).samples;
  const valid: PromQLVectorSample[] = [];
  let hasClassic = false;
  let hasNative = false;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    if (isNativeHistogramSample(sample)) {
      hasNative = true;
      valid.push(sample);
    } else {
      const bound = getLabel(sample.labels, 'le') ?? '';
      if (!bound || bound.trim() !== bound
        || Number.isNaN(parseHistogramBucketBound(bound))) {
        addQueryAnnotation(context, 'warning',
          'PromQL warning: bucket label "le" is missing or has a malformed '
          + `value of ${JSON.stringify(bound)}${metricSuffix(sample, delayed)} `
          + `(${position})`);
      } else {
        hasClassic = true;
        valid.push(sample);
      }
    }
    if ((index + 1) % 1_024 === 0) {yield;}
  }
  // Only mixed vectors need label fingerprints to detect conflicts.
  const filtered = hasNative && hasClassic
    ? yield* filterMixedHistograms(valid, context, delayed, position)
    : valid;
  const input = { kind: 'vector' as const, samples: filtered };
  inputPositions.set(input, position);
  args[inputIndex] = input;
  return args;
}

function* filterMixedHistograms(
  samples: readonly PromQLVectorSample[], context: PromQLQueryContext,
  delayed: boolean, position: string,
): Generator<void, PromQLVectorSample[]> {
  const classic = new Set<string>();
  const native = new Set<string>();
  const keys: string[] = [];
  for (const sample of samples) {
    const isNative = isNativeHistogramSample(sample);
    const key = labelsFingerprint(isNative
      ? sample.labels
      : sample.labels.filter(({ name }) => name !== 'le'));
    (isNative ? native : classic).add(key);
    keys.push(key);
    if (keys.length % 1_024 === 0) {yield;}
  }
  const filtered: PromQLVectorSample[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    const key = keys[index]!;
    if (classic.has(key) && native.has(key)) {
      addQueryAnnotation(context, 'warning',
        'PromQL warning: vector contains a mix of classic and native histograms'
        + `${metricSuffix(sample, delayed)} (${position})`);
    } else {
      filtered.push(sample);
    }
    if ((index + 1) % 1_024 === 0) {yield;}
  }
  return filtered;
}

export function prepareHistogramCall(
  expression: CallExpression, args: PromQLValue[],
  context: PromQLQueryContext, delayed: boolean,
): PromQLValue[] {
  const steps = prepareHistogramCallSteps(expression, args, context, delayed);
  let step = steps.next();
  while (!step.done) {
    context.checkTimeout();
    step = steps.next();
  }
  return step.value;
}

export async function prepareHistogramCallCooperatively(
  expression: CallExpression, args: PromQLValue[],
  context: PromQLQueryContext, delayed: boolean,
): Promise<PromQLValue[]> {
  const steps = prepareHistogramCallSteps(expression, args, context, delayed);
  let step = steps.next();
  while (!step.done) {
    context.checkTimeout();
    await yieldToEventLoop();
    context.checkTimeout();
    step = steps.next();
  }
  return step.value;
}
