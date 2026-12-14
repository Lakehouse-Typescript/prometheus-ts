import { isNativeHistogramSample } from '../../model/sample.js';
import type {
  RangeFunctionYield,
  RangeFunctionResume,
} from './engine-range-types.js';
import { isFloatVectorSample } from './engine-function-helpers.js';
import { hasDropMetricNameMarker } from './engine-query-context.js';
import type {
  RangeFunctionOptions,
  RangeFunctionProgress,
  RangeFunctionSeries,
  RangeFunctionSeriesData,
} from './engine-range-function-context.js';
import {
  rangeSelectorWindowBounds,
} from './engine-cached-range-selector-window.js';

const rangeFunctionsNeedingFloatSamples = new Set([
  'ts_of_min_over_time',
  'ts_of_max_over_time',
  'double_exponential_smoothing',
  'integral',
  'deriv',
  'predict_linear',
  'delta',
  'idelta',
  'rate',
  'increase',
  'irate',
]);

export function* collectRangeFunctionSeriesSteps(
  series: RangeFunctionSeries,
  options: RangeFunctionOptions,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, RangeFunctionSeriesData, RangeFunctionResume> {
  let sampleCount = 0;
  let hasHistograms = false;
  let hasFloats = false;
  let hasSampleDropMetricNameMarker = false;
  const needsDetailedSamples = options.rangeModifier === undefined
    && options.name !== 'changes'
    && options.name !== 'count_over_time'
    && options.name !== 'first_over_time'
    && options.name !== 'last_over_time'
    && options.name !== 'present_over_time'
    && options.name !== 'resets'
    && options.name !== 'ts_of_first_over_time'
    && options.name !== 'ts_of_last_over_time';
  const needsFloatSamples = rangeFunctionsNeedingFloatSamples.has(options.name);
  const sampleBounds = rangeSelectorWindowBounds(series);
  const sampleStart = sampleBounds?.start ?? 0;
  const sampleEnd = sampleBounds?.end ?? series.samples.length;
  const histogramSamples = [];
  const histogramValues = [];
  const floatSamples = [];
  const values: number[] = [];
  for (
    let sampleIndex = sampleStart;
    sampleIndex < sampleEnd;
    sampleIndex += 1
  ) {
    const sample = series.samples[sampleIndex]!;
    progress.processedSamples += 1;
    if (progress.processedSamples % 1_024 === 0) {
      options.checkTimeout();
      yield { kind: 'checkpoint' };
    }
    if (!sample) {continue;}
    sampleCount += 1;
    if (isNativeHistogramSample(sample)) {
      hasHistograms = true;
      if (needsDetailedSamples) {
        histogramSamples.push(sample);
        histogramValues.push(sample.histogram);
      }
    } else if (isFloatVectorSample(sample)) {
      hasFloats = true;
      if (needsDetailedSamples) {
        if (needsFloatSamples) {floatSamples.push(sample);}
        values.push(sample.value);
      }
    }
    if ((options.name === 'first_over_time' || options.name === 'last_over_time')
      && hasDropMetricNameMarker(sample)) {hasSampleDropMetricNameMarker = true;}
  }
  return {
    series,
    samples: series.samples,
    sampleStart,
    sampleEnd,
    sampleCount,
    hasHistograms,
    hasFloats,
    hasSampleDropMetricNameMarker,
    histogramSamples,
    histogramValues,
    floatSamples,
    values,
  };
}
