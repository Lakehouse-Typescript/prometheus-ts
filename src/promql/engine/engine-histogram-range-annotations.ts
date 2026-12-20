import { getLabel } from '../../model/labels.js';
import { CUSTOM_BUCKET_SCHEMA } from '../../model/histogram.js';
import { isNativeHistogramSample } from '../../model/sample.js';
import { addQueryAnnotation } from './engine-query-cost.js';
import {
  sampleIndexAtOrAfter, sampleIndexAtOrBefore,
} from './engine-histogram-interpolation.js';
import type {
  RangeFunctionResume, RangeFunctionYield,
} from './engine-range-types.js';
import type {
  RangeFunctionOptions, RangeFunctionSeriesData,
} from './engine-range-function-context.js';

function metricName(data: RangeFunctionSeriesData): string {
  return JSON.stringify(getLabel(data.series.labels, '__name__') ?? '');
}

export function annotateMixedHistogramSchemas(
  options: RangeFunctionOptions, data: RangeFunctionSeriesData,
): void {
  addQueryAnnotation(options.context, 'warning',
    'PromQL warning: vector contains a mix of histograms '
    + 'with exponential and custom buckets schemas '
    + `for metric name ${metricName(data)} (${options.rangePosition})`);
}

export function annotateHistogramRange(
  options: RangeFunctionOptions, data: RangeFunctionSeriesData,
): boolean {
  const { name, context, rangePosition } = options;
  if (!['delta', 'idelta', 'rate', 'irate', 'increase'].includes(name)) {
    return false;
  }
  const position = `(${rangePosition})`;
  if (data.hasFloats && data.hasHistograms) {
    addQueryAnnotation(context, 'warning',
      'PromQL warning: encountered a mix of histograms and floats '
      + `for metric name ${metricName(data)} ${position}`);
    return true;
  }
  const samples = data.histogramSamples;
  if (samples.length < 2) {return true;}
  const firstCustom = samples[0]!.histogram.schema === CUSTOM_BUCKET_SCHEMA;
  const lastCustom = samples.at(-1)!.histogram.schema === CUSTOM_BUCKET_SCHEMA;
  if (name === 'delta' && firstCustom !== lastCustom) {return true;}
  const gaugeWarning = name === 'delta' || name === 'idelta';
  const invalidHint = gaugeWarning
    ? samples[0]!.histogram.counterResetHint !== 'gauge'
      || samples.at(-1)!.histogram.counterResetHint !== 'gauge'
    : samples.some(({ histogram }) => histogram.counterResetHint === 'gauge');
  if (invalidHint) {
    const expected = gaugeWarning ? 'gauge' : 'counter';
    addQueryAnnotation(context, 'warning',
      `PromQL warning: this native histogram metric is not a ${expected}: `
      + `${metricName(data)} ${position}`);
  }
  return true;
}

export function* validateExtendedHistogramRange(
  options: RangeFunctionOptions, data: RangeFunctionSeriesData,
): Generator<RangeFunctionYield, boolean, RangeFunctionResume> {
  const { name, rangeModifier, rangeStart, rangeEnd } = options;
  const { context, rangePosition } = options;
  if (!rangeModifier || !['delta', 'rate', 'increase'].includes(name)
    || !data.hasHistograms || data.hasFloats) {
    return true;
  }
  const first = Math.max(0, sampleIndexAtOrBefore(data.samples, rangeStart));
  const last = rangeModifier === 'smoothed'
    ? Math.min(sampleIndexAtOrAfter(data.samples, rangeEnd),
      data.samples.length - 1)
    : sampleIndexAtOrBefore(data.samples, rangeEnd);
  if (last < first || data.samples[last]!.timestamp <= rangeStart) {
    return true;
  }
  const initial = data.samples[first];
  const final = data.samples[last];
  if (!initial || !final || !isNativeHistogramSample(initial)
    || !isNativeHistogramSample(final)) {return true;}
  const custom = initial.histogram.schema === CUSTOM_BUCKET_SCHEMA;
  const isCounter = name !== 'delta';
  let notCounter = false;
  for (let index = first; index <= last; index += 1) {
    if (index > first && (index - first) % 1_024 === 0) {
      options.checkTimeout();
      yield { kind: 'checkpoint' };
    }
    const sample = data.samples[index];
    if (!sample || !isNativeHistogramSample(sample)) {return true;}
    if ((sample.histogram.schema === CUSTOM_BUCKET_SCHEMA) !== custom) {
      annotateMixedHistogramSchemas(options, data);
      return false;
    }
    notCounter ||= sample.histogram.counterResetHint === 'gauge';
  }
  const notGauge = initial.histogram.counterResetHint !== 'gauge'
    || final.histogram.counterResetHint !== 'gauge';
  if (isCounter ? notCounter : notGauge) {
    addQueryAnnotation(context, 'warning',
      'PromQL warning: this native histogram metric is not a '
      + `${isCounter ? 'counter' : 'gauge'}: `
      + `${metricName(data)} (${rangePosition})`);
  }
  return true;
}
