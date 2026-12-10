import { isNativeHistogramSample } from '../../model/sample.js';
import type { RangeFunctionYield, RangeFunctionResume } from './engine-range-types.js';
import { isFloatVectorSample } from './engine-function-helpers.js';
import { hasDropMetricNameMarker } from './engine-query-context.js';
import type { RangeFunctionOptions, RangeFunctionProgress, RangeFunctionSeries, RangeFunctionSeriesData } from './engine-range-function-context-18.js';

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
  const histogramSamples = [];
  const histogramValues = [];
  const floatSamples = [];
  const values: number[] = [];
  for (const sample of series.samples) {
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
        floatSamples.push(sample);
        values.push(sample.value);
      }
    }
    if ((options.name === 'first_over_time' || options.name === 'last_over_time')
      && hasDropMetricNameMarker(sample)) {hasSampleDropMetricNameMarker = true;}
  }
  return {
    series,
    samples: series.samples,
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
