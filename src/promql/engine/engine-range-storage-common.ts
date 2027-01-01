import type { PromQLVectorSample, SelectorExpression } from '../ast.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import { isNativeHistogramSample, type Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { finalizedVectorSample } from './engine-query-context.js';
import type { PromQLQueryContext } from './engine-query-cost.js';
import { compareQuantileValues } from './engine-quantile-statistics.js';

export type RangeOutputTarget = {
  labels: readonly Label[];
  samples: Sample[];
  lastTimestamp: number;
};
export type RangeSeriesMap = Map<string, RangeOutputTarget>;
export type PreparedSelectorSeries = Readonly<{
  labels: readonly Label[];
  samples: readonly Sample[];
  key: string;
}>;
export type PreparedRangeSampleSummary = Readonly<{
  containsHistograms: boolean;
  allNonnegativeFiniteFloats: boolean;
  minimumPositiveValue: number;
  maximumPositiveValue: number;
  uniformTimestampStepMs: number | undefined;
}>;
export type PreparedBinarySeriesPair = Readonly<{
  key: string;
  labels: readonly Label[];
  leftIndex: number;
  rightIndex: number;
}>;

const preparedRangeSampleSummaries = new WeakMap<
  readonly Sample[],
  PreparedRangeSampleSummary
>();

export async function summarizePreparedRangeSamples(
  samples: readonly Sample[],
  context: PromQLQueryContext,
): Promise<PreparedRangeSampleSummary> {
  const cached = preparedRangeSampleSummaries.get(samples);
  if (cached) {return cached;}
  let immutable = Object.isFrozen(samples);
  let containsHistograms = false;
  let allNonnegativeFiniteFloats = true;
  let minimumPositiveValue = Infinity;
  let maximumPositiveValue = 0;
  let uniformTimestampStepMs: number | undefined;
  let hasUniformTimestampStep = true;
  for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex += 1) {
    if (sampleIndex > 0 && sampleIndex % 8_192 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const sample = samples[sampleIndex]!;
    if (sampleIndex > 0) {
      const timestampStep =
        sample.timestamp - samples[sampleIndex - 1]!.timestamp;
      if (!Number.isSafeInteger(timestampStep) || timestampStep <= 0) {
        hasUniformTimestampStep = false;
      } else if (uniformTimestampStepMs === undefined) {
        uniformTimestampStepMs = timestampStep;
      } else if (timestampStep !== uniformTimestampStepMs) {
        hasUniformTimestampStep = false;
      }
    }
    if (!Object.isFrozen(sample)) {immutable = false;}
    if (isNativeHistogramSample(sample)) {
      containsHistograms = true;
      allNonnegativeFiniteFloats = false;
      continue;
    }
    if (!Number.isFinite(sample.value)) {
      allNonnegativeFiniteFloats = false;
    } else if (sample.value < 0) {
      allNonnegativeFiniteFloats = false;
    } else if (sample.value > 0) {
      minimumPositiveValue = Math.min(minimumPositiveValue, sample.value);
      maximumPositiveValue = Math.max(maximumPositiveValue, sample.value);
    }
  }
  const summary = {
    containsHistograms,
    allNonnegativeFiniteFloats,
    minimumPositiveValue,
    maximumPositiveValue,
    uniformTimestampStepMs: hasUniformTimestampStep
      ? uniformTimestampStepMs
      : undefined,
  };
  if (immutable) {preparedRangeSampleSummaries.set(samples, summary);}
  return summary;
}

// Windows advance in time order. Insert after ties and expire the oldest
// equal value first, retaining the order of signed zeros without an index.
function quantilePosition(
  values: readonly number[], value: number, afterEqual: boolean,
): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const order = compareQuantileValues(values[middle]!, value);
    if (order < 0 || (order === 0 && afterEqual)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

export function insertQuantileSample(values: number[], value: number): void {
  const index = quantilePosition(values, value, true);
  values.splice(index, 0, value);
}

function expiredPosition(values: readonly number[], value: number): number {
  const index = quantilePosition(values, value, false);
  if (!Object.is(values[index], value)) {
    throw new Error('Missing quantile sample in rolling window');
  }
  return index;
}

export function removeQuantileSample(values: number[], value: number): void {
  values.splice(expiredPosition(values, value), 1);
}

// The insertion point is measured before expiry. Move just the values between
// the two positions, keeping new ties after existing ones (including +/-0).
export function replaceQuantileSample(
  values: number[], expired: number, incoming: number,
): void {
  const from = expiredPosition(values, expired);
  const end = quantilePosition(values, incoming, true);
  if (from < end) {
    for (let i = from; i < end - 1; i += 1) {values[i] = values[i + 1]!;}
    values[end - 1] = incoming;
  } else {
    for (let i = from; i > end; i -= 1) {values[i] = values[i - 1]!;}
    values[end] = incoming;
  }
}

export function appendRangeSample(
  sample: PromQLVectorSample,
  timestamp: number,
  forceDrop: boolean,
  series: RangeSeriesMap,
): Sample {
  const finalized = finalizedVectorSample(
    sample,
    forceDrop,
  );
  const key = labelsFingerprint(finalized.labels);
  let target = series.get(key);
  if (target?.lastTimestamp === timestamp) {
    throw new TypeError('vector cannot contain metrics with the same labelset');
  }
  if (!target) {
    target = {
      labels: finalized.labels,
      samples: [],
      lastTimestamp: timestamp,
    };
    series.set(key, target);
  }
  const outputSample = isNativeHistogramSample(finalized)
    ? { ...finalized, timestamp }
    : { labels: finalized.labels, timestamp, value: finalized.value };
  target.samples.push(outputSample);
  target.lastTimestamp = timestamp;
  return outputSample;
}

export function appendScalarSample(
  series: RangeSeriesMap,
  timestamp: number,
  value: number,
): void {
  const labels: readonly Label[] = [];
  let target = series.get('[]');
  if (!target) {
    target = { labels, samples: [], lastTimestamp: timestamp };
    series.set('[]', target);
  }
  target.samples.push({ labels, timestamp, value });
  target.lastTimestamp = timestamp;
}

export function getOrCreateRangeOutputTarget(
  series: RangeSeriesMap,
  outputTargets: (RangeOutputTarget | undefined)[],
  seriesIndex: number,
  key: string,
  labels: readonly Label[],
  timestamp: number,
): RangeOutputTarget {
  let target = outputTargets[seriesIndex];
  if (!target) {
    target = series.get(key);
    if (target?.lastTimestamp === timestamp) {
      throw new TypeError(
        'vector cannot contain metrics with the same labelset',
      );
    }
    if (!target) {
      target = { labels, samples: [], lastTimestamp: Number.NaN };
      series.set(key, target);
    }
    outputTargets[seriesIndex] = target;
  } else if (target.lastTimestamp === timestamp) {
    throw new TypeError('vector cannot contain metrics with the same labelset');
  }
  return target;
}

export async function loadPreparedSelectorSeries(
  selector: SelectorExpression,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
): Promise<PreparedSelectorSeries[] | undefined> {
  const storage = context.storage;
  if (
    selector.at !== undefined ||
    selector.offsetMs !== 0 ||
    selector.rangeMs !== undefined ||
    selector.rangeModifier !== undefined ||
    !storage?.iterateRawRange ||
    storage.instantSeriesAreLabelOrdered !== true ||
    storage.instantSeriesCountHint === undefined ||
    storage.instantSeriesCountHint > 4_096
  ) {
    return undefined;
  }

  const evaluationEnd = start + Math.floor((end - start) / step) * step;
  const range = {
    start: Math.max(Number.MIN_SAFE_INTEGER, start - context.lookbackDeltaMs),
    end: evaluationEnd,
  };
  const preparedSeries: PreparedSelectorSeries[] = [];
  for await (const item of storage.iterateRawRange(
    selector.matchers,
    range,
    context,
  )) {
    context.checkTimeout();
    preparedSeries.push({
      labels: item.labels,
      samples: item.samples,
      key: labelsFingerprint(item.labels),
    });
  }
  return preparedSeries;
}
