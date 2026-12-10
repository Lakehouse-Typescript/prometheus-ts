import type { NativeHistogram } from '../../model/histogram.js';
import type { RangeFunctionYield, RangeFunctionResume } from './engine-range-types.js';
import { addQueryAnnotation, queryMetricDescription } from './engine-query-cost.js';
import { extrapolationFactor } from './engine-histogram-interpolation.js';
import { histogramCountAsNumber } from './engine-statistics.js';
import type { RangeFunctionOptions, RangeFunctionSeriesData } from './engine-range-function-context-18.js';
import type { RangeFunctionResult } from './engine-range-function-basic-18.js';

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
  return { kind: 'histogram', labels: data.series.labels, timestamp: options.outputTimestamp, histogram };
}

function* evaluateHistogramCounterSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  labels: RangeFunctionSeriesData['series']['labels'],
): Generator<RangeFunctionYield, RangeFunctionResult, RangeFunctionResume> {
  if (!isHistogramCounterFunction(options.name)) {return undefined;}
  if (data.histogramSamples.length === 0) {return undefined;}
  if (data.histogramSamples.length !== data.sampleCount) {return null;}
  const compatible = (yield {
    kind: 'histogram-reconcile',
    histograms: data.histogramValues,
  }) as NativeHistogram[] | undefined;
  if (!compatible) {
    addQueryAnnotation(
      options.context,
      'warning',
      `PromQL ${options.name} omitted ${queryMetricDescription(labels)} because its native histogram bucket layouts are incompatible.`,
    );
    return null;
  }
  const result = yield* calculateHistogramCounterSteps(options, data);
  if (!result.histogram) {return null;}
  return {
    kind: 'histogram',
    labels,
    timestamp: options.outputTimestamp,
    histogram: result.histogram,
  };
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
    const histogram = (yield {
      kind: 'histogram-counter-increase',
      samples: data.histogramSamples.slice(-2),
      useStartTimestamps,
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
