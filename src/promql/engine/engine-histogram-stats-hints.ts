import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsFingerprint } from '../../model/labels.js';
import type { NativeHistogramSample } from '../../model/histogram.js';
import {
  promQLHistogramResults,
} from '../../model/histogram/histogram-types.js';
import {
  isNativeHistogramSample, type Sample, type TimeSeries,
} from '../../model/sample.js';
import type { PromQLQueryContext } from './engine-query-cost.js';
import {
  nativeHistogramHasReset, nativeHistogramHasResetCooperatively,
} from './engine-histogram-counter.js';

function withResetHint(sample: NativeHistogramSample, reset: boolean) {
  const histogram = {
    ...sample.histogram,
    counterResetHint: reset ? 'reset' as const : 'no-reset' as const,
  };
  if (promQLHistogramResults.has(sample.histogram)) {
    promQLHistogramResults.add(histogram);
  }
  return { ...sample, histogram };
}

type Comparison = readonly [NativeHistogramSample, NativeHistogramSample];

function* histogramStatsSamples(
  samples: readonly Sample[], context: PromQLQueryContext,
): Generator<Comparison | undefined, Sample[], boolean> {
  const result: Sample[] = [];
  let previous: NativeHistogramSample | undefined;
  for (const sample of samples) {
    if (result.length > 0 && result.length % 1_024 === 0) {
      context.checkTimeout();
      yield undefined;
    }
    if (isNativeHistogramSample(sample) && !sample.stale) {
      if (previous && sample.histogram.counterResetHint === 'unknown') {
        result.push(withResetHint(sample, yield [previous, sample]));
      } else {
        result.push(sample);
      }
      previous = sample;
    } else {
      result.push(sample);
    }
  }
  return result;
}

export function histogramStatsRangeSamples(
  samples: readonly Sample[], context: PromQLQueryContext,
): Sample[] {
  const work = histogramStatsSamples(samples, context);
  let step = work.next();
  while (!step.done) {
    const pair = step.value;
    const reset = pair
      ? nativeHistogramHasReset(pair[0], pair[1], false) : false;
    step = work.next(reset);
  }
  return step.value;
}

export async function histogramStatsRangeSamplesCooperatively(
  samples: readonly Sample[], context: PromQLQueryContext,
): Promise<Sample[]> {
  const work = histogramStatsSamples(samples, context);
  let step = work.next();
  while (!step.done) {
    const pair = step.value;
    if (!pair) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const reset = pair
      ? await nativeHistogramHasResetCooperatively(
        pair[0], pair[1], false, context,
      )
      : false;
    step = work.next(reset);
  }
  return step.value;
}

function previousHistogram(
  samples: readonly Sample[], timestamp: number, context: PromQLQueryContext,
): NativeHistogramSample | undefined {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (samples[middle]!.timestamp < timestamp) {low = middle + 1;}
    else {high = middle;}
  }
  for (let index = low - 1; index >= 0; index -= 1) {
    context.checkTimeout();
    const sample = samples[index]!;
    if (!sample.stale && isNativeHistogramSample(sample)) {return sample;}
  }
  return undefined;
}

function historiesByLabels(series: readonly TimeSeries[]) {
  return new Map(series.map((item) => [
    labelsFingerprint(item.labels), item.samples,
  ]));
}

export function histogramStatsInstantSamples(
  samples: readonly Sample[], series: readonly TimeSeries[],
  context: PromQLQueryContext,
): readonly Sample[] {
  const histories = historiesByLabels(series);
  return samples.map((sample) => {
    if (!isNativeHistogramSample(sample)
      || sample.histogram.counterResetHint !== 'unknown') {
      return sample;
    }
    const previous = previousHistogram(
      histories.get(labelsFingerprint(sample.labels)) ?? [],
      sample.timestamp, context,
    );
    if (!previous) {return sample;}
    const reset = nativeHistogramHasReset(previous, sample, false);
    return withResetHint(sample, reset);
  });
}

export async function histogramStatsInstantSamplesCooperatively(
  samples: readonly Sample[], series: readonly TimeSeries[],
  context: PromQLQueryContext,
): Promise<readonly Sample[]> {
  const histories = historiesByLabels(series);
  const result: Sample[] = [];
  for (const sample of samples) {
    if (result.length > 0 && result.length % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    if (!isNativeHistogramSample(sample)
      || sample.histogram.counterResetHint !== 'unknown') {
      result.push(sample);
      continue;
    }
    const previous = previousHistogram(
      histories.get(labelsFingerprint(sample.labels)) ?? [],
      sample.timestamp, context,
    );
    if (!previous) {result.push(sample); continue;}
    const reset = await nativeHistogramHasResetCooperatively(
      previous, sample, false, context,
    );
    result.push(withResetHint(sample, reset));
  }
  return result;
}
