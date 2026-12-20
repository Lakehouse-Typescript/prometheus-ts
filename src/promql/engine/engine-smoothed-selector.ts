import {
  CUSTOM_BUCKET_SCHEMA, type NativeHistogramSample,
} from '../../model/histogram.js';
import { getLabel } from '../../model/labels.js';
import {
  isNativeHistogramSample, type FloatSample, type Sample, type TimeSeries,
} from '../../model/sample.js';
import type { PromQLVectorSample, SelectorExpression } from '../ast.js';
import { selectorPosition } from '../expression-position.js';
import {
  addQueryAnnotation, type PromQLQueryContext,
} from './engine-query-cost.js';

type SmoothedSamples =
  | { kind: 'single'; sample: Sample; carried: boolean }
  | { kind: 'float'; previous: FloatSample; next: FloatSample }
  | { kind: 'histogram'; previous: NativeHistogramSample;
      next: NativeHistogramSample };

export function* findSmoothedSamples(
  item: TimeSeries, selector: SelectorExpression, timestamp: number,
  context: PromQLQueryContext,
): Generator<void, SmoothedSamples | undefined> {
  const start = timestamp - context.lookbackDeltaMs;
  const end = timestamp + context.lookbackDeltaMs;
  const metric = JSON.stringify(getLabel(item.labels, '__name__') ?? '');
  const position = selectorPosition(selector);
  let previous: Sample | undefined;
  let next: Sample | undefined;
  let hasFloats = false;
  let hasHistograms = false;
  for (let index = 0; index < item.samples.length; index += 1) {
    if (index > 0 && index % 1_024 === 0) {
      context.checkTimeout();
      yield;
    }
    const sample = item.samples[index]!;
    if (sample.stale || sample.timestamp <= start || sample.timestamp > end) {
      continue;
    }
    hasHistograms ||= isNativeHistogramSample(sample);
    hasFloats ||= !isNativeHistogramSample(sample);
    if (hasFloats && hasHistograms) {
      addQueryAnnotation(context, 'warning',
        'PromQL warning: encountered a mix of histograms and floats '
        + `for metric name ${metric} (${position})`);
      return undefined;
    }
    if (sample.timestamp <= timestamp) {previous = sample;}
    else if (next === undefined) {next = sample;}
  }
  if (!previous) {return undefined;}
  if (previous.timestamp === timestamp || !next) {
    return {
      kind: 'single', sample: previous,
      carried: previous.timestamp !== timestamp,
    };
  }
  if (isNativeHistogramSample(previous) && isNativeHistogramSample(next)) {
    if ((previous.histogram.schema === CUSTOM_BUCKET_SCHEMA)
      !== (next.histogram.schema === CUSTOM_BUCKET_SCHEMA)) {
      addQueryAnnotation(context, 'warning',
        'PromQL warning: vector contains a mix of histograms with exponential '
        + `and custom buckets schemas for metric name ${metric} (${position})`);
      return undefined;
    }
    return { kind: 'histogram', previous, next };
  }
  if (!isNativeHistogramSample(previous) && !isNativeHistogramSample(next)) {
    return { kind: 'float', previous, next };
  }
  return undefined;
}

export function singleSmoothedSample(
  sample: Sample, timestamp: number, carried: boolean,
): PromQLVectorSample {
  if (isNativeHistogramSample(sample)) {
    return carried
      ? { ...sample, timestamp,
          histogram: { ...sample.histogram, counterResetHint: 'unknown' } }
      : { ...sample, timestamp };
  }
  return { labels: sample.labels, timestamp, value: sample.value };
}

export function smoothedHistogramIsCounter(
  previous: NativeHistogramSample, next: NativeHistogramSample,
): boolean {
  return previous.histogram.counterResetHint !== 'gauge'
    || next.histogram.counterResetHint !== 'gauge';
}
