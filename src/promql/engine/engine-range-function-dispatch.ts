import type { PromQLVector, PromQLVectorSample } from '../ast.js';
import {
  formatPrometheusFloat, isNativeHistogramSample,
} from '../../model/sample.js';
import type { RangeFunctionArguments, RangeFunctionResume, RangeFunctionYield } from './engine-range-types.js';
import {
  addQueryAnnotation, annotateInvalidQuantile, annotateMixedRangeSamples,
  annotateCounterRangeMetricName,
} from './engine-query-cost.js';
import { removeMetricName, vector } from './engine-label-matching.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import { collectRangeFunctionSeriesSteps } from './engine-range-function-collect.js';
import { annotateStartTimeOverlap } from './engine-start-time-annotations.js';
import { rangeFunctionOptionsFromArguments, type RangeFunctionOptions, type RangeFunctionProgress, type RangeFunctionSeriesData } from './engine-range-function-context.js';
import { evaluateBasicRangeFunctionSteps, type RangeFunctionResult } from './engine-range-function-basic.js';
import { evaluateHistogramRangeFunctionSteps } from './engine-range-function-histograms.js';
import { evaluateSpecialFloatRangeFunctionSteps, evaluateStandardFloatRangeFunctionSteps } from './engine-range-function-floats.js';
import {
  annotateHistogramRange, validateExtendedHistogramRange,
} from './engine-histogram-range-annotations.js';

export function* evaluateRangeFunctionSteps(
  args: RangeFunctionArguments,
  enableTypeAndUnitLabels: boolean,
): Generator<RangeFunctionYield, PromQLVector, RangeFunctionResume> {
  const [, input] = args;
  const options = rangeFunctionOptionsFromArguments(args, enableTypeAndUnitLabels);
  const progress: RangeFunctionProgress = { processedSamples: 0 };
  const result: PromQLVectorSample[] = [];
  let processedSeries = 0;
  for (const series of input.series) {
    options.checkTimeout();
    processedSeries += 1;
    if (processedSeries % 128 === 0) {yield { kind: 'checkpoint' };}
    if (series.samples.length === 0) {continue;}
    const data = yield* collectRangeFunctionSeriesSteps(series, options, progress);
    if (data.sampleCount === 0) {continue;}
    const sample = yield* evaluateRangeFunctionSeriesSteps(options, data, progress);
    if (sample) {result.push(sample);}
  }
  return vector(result);
}

function* evaluateRangeFunctionSeriesSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, RangeFunctionResult, RangeFunctionResume> {
  annotateRangeFunctionInputs(options, data);
  if (!(yield* validateExtendedHistogramRange(options, data))) {return null;}
  const dropsName = rangeFunctionDropsMetricName(options, data);
  const labels = dropsName && !options.delayedNameRemoval
    ? removeMetricName(data.series.labels, options.dropTypeAndUnitLabels)
    : data.series.labels;
  const basic = yield* evaluateBasicRangeFunctionSteps(options, data, progress);
  if (basic !== undefined) {return finalizeRangeFunctionSample(options, data, basic, dropsName);}
  const histogram = yield* evaluateHistogramRangeFunctionSteps(options, data, labels);
  if (histogram !== undefined) {return finalizeRangeFunctionSample(options, data, histogram, dropsName);}
  const specialized = yield* evaluateSpecialFloatRangeFunctionSteps(options, data, progress);
  if (specialized !== undefined) {return finalizeRangeFunctionSample(options, data, specialized, dropsName);}
  if (!data.hasFloats) {return null;}
  const standard = yield* evaluateStandardFloatRangeFunctionSteps(options, data, progress);
  return finalizeRangeFunctionSample(options, data, standard, dropsName);
}

function annotateRangeFunctionInputs(options: RangeFunctionOptions, data: RangeFunctionSeriesData): void {
  if (data.hasStartTimeOverlap && !(data.hasFloats && data.hasHistograms)) {
    annotateStartTimeOverlap(
      options.context, data.series.labels, options.rangePosition,
    );
  }
  if (options.rangeModifier === undefined
    && annotateHistogramRange(options, data)) {return;}
  if (options.name === 'quantile_over_time' && data.hasFloats) {
    annotateInvalidQuantile(options.context, options.functionParameters[0] ?? Number.NaN);
  }
  if (options.name === 'integral' && data.hasFloats) {
    const strategy = options.functionParameters[0] ?? 2;
    if (!Number.isInteger(strategy) || strategy < 0 || strategy > 2) {
      addQueryAnnotation(options.context, 'warning',
        'PromQL warning: strategy should be 0, 1, or 2 (default), using 2, '
        + `got ${formatPrometheusFloat(strategy)} (${options.rangePosition})`);
    }
  }
  if (!data.hasHistograms || !data.hasFloats) {return;}
  if (dropsMixedRangeTypes(options.name)) {
    annotateMixedRangeSamples(options.context, 'warning', options.name, data.series.labels, 'omitted');
  } else if (!handlesMixedRangeTypes(options.name)) {
    annotateMixedRangeSamples(options.context, 'info', options.name, data.series.labels, 'ignored');
  }
}

function dropsMixedRangeTypes(name: string): boolean {
  return ['avg_over_time', 'delta', 'idelta', 'increase', 'irate', 'rate', 'sum_over_time'].includes(name);
}

function handlesMixedRangeTypes(name: string): boolean {
  return [
    'changes', 'count_over_time', 'first_over_time', 'last_over_time', 'present_over_time', 'resets',
    'ts_of_first_over_time', 'ts_of_last_over_time',
  ].includes(name);
}

function rangeFunctionDropsMetricName(options: RangeFunctionOptions, data: RangeFunctionSeriesData): boolean {
  const preservesName = options.name === 'first_over_time' || options.name === 'last_over_time';
  if (!preservesName) {return true;}
  return hasDropMetricNameMarker(data.series) || data.hasSampleDropMetricNameMarker;
}

function finalizeRangeFunctionSample(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  sample: PromQLVectorSample | null | undefined,
  dropsName: boolean,
): RangeFunctionResult {
  if (!sample) {return null;}
  const finalizedSample = dropsName && !options.delayedNameRemoval
    ? Object.freeze({
      ...sample,
      labels: removeMetricName(sample.labels, options.dropTypeAndUnitLabels),
    })
    : sample;
  if ((options.name === 'rate' || options.name === 'increase') && !isNativeHistogramSample(sample)) {
    annotateCounterRangeMetricName(options.context, options.name, data.series.labels, options.enableTypeAndUnitLabels);
  }
  return withDropMetricNameMarker(
    finalizedSample,
    options.delayedNameRemoval && dropsName,
  );
}

