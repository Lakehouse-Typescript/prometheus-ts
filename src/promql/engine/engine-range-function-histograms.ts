import type { NativeHistogram } from '../../model/histogram.js';
import type { RangeFunctionYield, RangeFunctionResume } from './engine-range-types.js';
import { addQueryAnnotation, queryMetricDescription } from './engine-query-cost.js';
import { extrapolationFactor } from './engine-histogram-interpolation.js';
import { histogramCountAsNumber } from './engine-statistics.js';
import type { RangeFunctionOptions, RangeFunctionSeriesData } from './engine-range-function-context.js';
import type { RangeFunctionResult } from './engine-range-function-basic.js';
import { histogramBucketKindsDiffer } from './engine-histogram-counter.js';
import {
  annotateMixedHistogramSchemas,
} from './engine-histogram-range-annotations.js';
import { customBoundsMatch } from './engine-histogram-custom-bounds.js';
import { CUSTOM_BUCKET_SCHEMA } from '../../model/histogram.js';
import {
  annotateHistogramResetCollision,
} from './engine-histogram-reset-hints.js';

export function* evaluateHistogramRangeFunctionSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  labels: RangeFunctionSeriesData['series']['labels'],
): Generator<RangeFunctionYield, RangeFunctionResult, RangeFunctionResume> {
  const aggregation = yield* evaluateHistogramAggregationSteps(options, data);
  if (aggregation !== undefined) {return aggregation;}
  return yield* evaluateHistogramCounterSteps(options, data, labels);
}

function* evaluateHistogramAggregationSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
): Generator<RangeFunctionYield, RangeFunctionResult, RangeFunctionResume> {
  if (options.name !== 'sum_over_time' && options.name !== 'avg_over_time') {return undefined;}
  if (data.histogramSamples.length === 0) {return undefined;}
  if (data.histogramSamples.length !== data.sampleCount) {return null;}
  const histogram = (yield {
    kind: 'histogram-combine',
    histograms: data.histogramValues,
    average: options.name === 'avg_over_time',
  }) as NativeHistogram | undefined;
  if (!histogram) {
    addQueryAnnotation(
      options.context,
      'warning',
      `PromQL ${options.name} omitted ${queryMetricDescription(data.series.labels)} because its native histograms have incompatible bucket layouts.`,
    );
    return null;
  }
  annotateHistogramResetCollision(
    data.histogramValues, options.context, options.rangePosition,
  );
  const first = data.histogramValues[0]!;
  const reconciled = first.schema === CUSTOM_BUCKET_SCHEMA
    && data.histogramValues.some((value) =>
      !customBoundsMatch(first.customValues, value.customValues));
  if (reconciled) {
    addQueryAnnotation(options.context, 'info',
      'PromQL info: mismatched custom buckets were reconciled '
      + 'during aggregation '
      + `(${options.rangePosition})`);
  }
  const compact = reconciled
    ? (yield { kind: 'histogram-compact', histogram }) as NativeHistogram
    : histogram;
  return { kind: 'histogram', labels: data.series.labels,
    timestamp: options.outputTimestamp, histogram: compact };
}

function* evaluateHistogramCounterSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  labels: RangeFunctionSeriesData['series']['labels'],
): Generator<RangeFunctionYield, RangeFunctionResult, RangeFunctionResume> {
  if (!isHistogramCounterFunction(options.name)) {return undefined;}
  if (data.histogramSamples.length === 0) {return undefined;}
  if (data.histogramSamples.length !== data.sampleCount) {return null;}
  const histograms = yield* relevantCounterHistograms(options, data);
  if (histograms.some((histogram) =>
    histogramBucketKindsDiffer(histogram, histograms[0]!))) {
    annotateMixedHistogramSchemas(options, data);
    return null;
  }
  const compatible = (yield {
    kind: 'histogram-reconcile',
    histograms,
  }) as NativeHistogram[] | undefined;
  if (!compatible) {
    addQueryAnnotation(
      options.context,
      'warning',
      `PromQL ${options.name} omitted ${queryMetricDescription(labels)} because its native histogram bucket layouts are incompatible.`,
    );
    return null;
  }
  const reconciled = yield* annotateCustomSubtraction(options, data);
  const result = yield* calculateHistogramCounterSteps(options, data);
  if (!result.histogram) {return null;}
  let histogram = result.histogram;
  if (reconciled) {
    histogram = (yield {
      kind: 'histogram-compact', histogram,
    }) as NativeHistogram;
  }
  return {
    kind: 'histogram',
    labels,
    timestamp: options.outputTimestamp,
    histogram,
  };
}

function* annotateCustomSubtraction(
  options: RangeFunctionOptions, data: RangeFunctionSeriesData,
): Generator<RangeFunctionYield, boolean, RangeFunctionResume> {
  const samples = data.histogramSamples;
  if (samples.length < 2
    || samples[0]!.histogram.schema !== CUSTOM_BUCKET_SCHEMA) {
    return false;
  }
  let baseline = samples[0]!;
  if (options.name === 'rate' || options.name === 'increase'
    || options.name === 'irate') {
    const reset = (yield {
      kind: 'histogram-reset', previous: baseline, current: samples[1]!,
      useStartTimestamps: options.useStartTimestamps,
    }) as boolean;
    if (reset && options.name === 'irate') {return false;}
    if (reset) {baseline = samples[1]!;}
  }
  const last = samples.at(-1)!;
  if (!customBoundsMatch(
    baseline.histogram.customValues, last.histogram.customValues,
  )) {
    addQueryAnnotation(options.context, 'info',
      'PromQL info: mismatched custom buckets were reconciled '
      + 'during subtraction '
      + `(${options.rangePosition})`);
    return true;
  }
  return false;
}

function* relevantCounterHistograms(
  options: RangeFunctionOptions, data: RangeFunctionSeriesData,
): Generator<RangeFunctionYield, readonly NativeHistogram[],
  RangeFunctionResume> {
  const samples = data.histogramSamples;
  if (options.name === 'delta' && samples.length > 1) {
    return [samples[0]!.histogram, samples.at(-1)!.histogram];
  }
  if (options.name === 'idelta' || samples.length < 2
    || !histogramBucketKindsDiffer(
      samples[0]!.histogram, samples[1]!.histogram,
    )) {
    return data.histogramValues;
  }
  const reset = (yield {
    kind: 'histogram-reset', previous: samples[0]!, current: samples[1]!,
    useStartTimestamps: options.useStartTimestamps,
  }) as boolean;
  return reset ? data.histogramValues.slice(1) : data.histogramValues;
}

function isHistogramCounterFunction(name: string): boolean {
  return name === 'delta' || name === 'idelta' || name === 'rate' || name === 'increase' || name === 'irate';
}

function* calculateHistogramCounterSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
): Generator<RangeFunctionYield, Readonly<{ histogram: NativeHistogram | undefined }>, RangeFunctionResume> {
  const { name, rangeStart, rangeEnd, rangeMs, useStartTimestamps } = options;
  const first = data.histogramSamples[0]!;
  const last = data.histogramSamples.at(-1)!;
  const previous = data.histogramSamples.at(-2)!;
  const hasFirstStartTimestamp = useStartTimestamps
    && first.startTimestamp !== undefined
    && first.startTimestamp !== 0
    && first.startTimestamp > rangeStart
    && first.startTimestamp < first.timestamp;
  if (data.histogramSamples.length < 2 && !(hasFirstStartTimestamp && (name === 'rate' || name === 'increase'))) {
    return { histogram: undefined };
  }
  if (name === 'idelta') {
    const histogram = (yield {
      kind: 'histogram-difference',
      previous: previous.histogram,
      current: last.histogram,
    }) as NativeHistogram | undefined;
    return { histogram };
  }
  if (name === 'irate') {
    const reset = (yield {
      kind: 'histogram-reset', previous, current: last,
      useStartTimestamps,
    }) as boolean;
    const histogram = reset
      ? { ...last.histogram, counterResetHint: 'gauge' as const }
      : (yield {
        kind: 'histogram-difference', previous: previous.histogram,
        current: last.histogram,
      }) as NativeHistogram | undefined;
    return { histogram: yield* scaleHistogramSteps(histogram, 1 / ((last.timestamp - previous.timestamp) / 1_000)) };
  }
  if (name === 'delta') {
    const histogram = (yield {
      kind: 'histogram-difference',
      previous: first.histogram,
      current: last.histogram,
    }) as NativeHistogram | undefined;
    const factor = extrapolationFactor(first.timestamp, last.timestamp, data.histogramSamples.length, rangeStart, rangeEnd);
    return { histogram: yield* scaleHistogramSteps(histogram, factor) };
  }

  const histogram = (yield {
    kind: 'histogram-counter-increase',
    samples: data.histogramSamples,
    useStartTimestamps,
    ...(useStartTimestamps ? { rangeStart } : {}),
  }) as NativeHistogram | undefined;
  if (!histogram) {return { histogram: undefined };}
  const factor = extrapolationFactor(
    first.timestamp,
    last.timestamp,
    data.histogramSamples.length,
    rangeStart,
    rangeEnd,
    {
      firstValue: histogramCountAsNumber(first.histogram.count),
      delta: histogramCountAsNumber(histogram.count),
    },
    useStartTimestamps ? first.startTimestamp : undefined,
  );
  const rateFactor = name === 'rate' ? factor / (rangeMs / 1_000) : factor;
  const scaled = yield* scaleHistogramSteps(histogram, rateFactor);
  return { histogram: scaled };
}

function* scaleHistogramSteps(
  histogram: NativeHistogram | undefined,
  factor: number,
): Generator<RangeFunctionYield, NativeHistogram | undefined, RangeFunctionResume> {
  if (!histogram) {return undefined;}
  return (yield { kind: 'histogram-scale', histogram, factor }) as NativeHistogram | undefined;
}
