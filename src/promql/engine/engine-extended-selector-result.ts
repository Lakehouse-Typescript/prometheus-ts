import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  isNativeHistogramSample, type FloatSample,
} from '../../model/sample.js';
import type { PromQLMatrix, SelectorExpression } from '../ast.js';
import {
  computeLeftFloatBoundary, computeRightFloatBoundary,
  sampleIndexAtOrAfter, sampleIndexAtOrBefore,
} from './engine-histogram-interpolation.js';
import type { PromQLQueryContext } from './engine-query-cost.js';

function* extendedSelectorResultSteps(
  input: PromQLMatrix, selector: SelectorExpression, rangeEnd: number,
  context: PromQLQueryContext,
): Generator<void, PromQLMatrix> {
  const modifier = selector.rangeModifier!;
  const rangeStart = rangeEnd - selector.rangeMs!;
  const series: PromQLMatrix['series'][number][] = [];
  let processed = 0;
  for (const item of input.series) {
    const samples: FloatSample[] = [];
    for (const sample of item.samples) {
      processed += 1;
      if (processed % 1_024 === 0) {
        context.checkTimeout();
        yield;
      }
      if (sample.stale) {continue;}
      if (isNativeHistogramSample(sample)) {
        throw new TypeError(
          `${modifier} modifier is not supported with histograms`,
        );
      }
      samples.push(sample);
    }
    if (samples.length === 0) {continue;}
    const first = Math.max(0, sampleIndexAtOrBefore(samples, rangeStart));
    const last = modifier === 'smoothed'
      ? Math.min(sampleIndexAtOrAfter(samples, rangeEnd), samples.length - 1)
      : sampleIndexAtOrBefore(samples, rangeEnd);
    if (last < 0 || samples[last]!.timestamp <= rangeStart) {continue;}
    const left = computeLeftFloatBoundary(
      samples, first, rangeStart, rangeStart - context.lookbackDeltaMs,
      modifier, false, false,
    );
    const right = computeRightFloatBoundary(
      samples, last, rangeEnd, false, false,
    );
    const extended: FloatSample[] = [
      { labels: item.labels, timestamp: rangeStart, value: left.value },
    ];
    for (let index = first; index <= last; index += 1) {
      processed += 1;
      if (processed % 1_024 === 0) {
        context.checkTimeout();
        yield;
      }
      const sample = samples[index]!;
      if (sample.timestamp > rangeStart && sample.timestamp < rangeEnd) {
        extended.push(sample);
      }
    }
    extended.push({
      labels: item.labels, timestamp: rangeEnd, value: right.value,
    });
    series.push({ labels: item.labels, samples: extended });
  }
  return { kind: 'matrix', series };
}

export function extendedSelectorResult(
  input: PromQLMatrix, selector: SelectorExpression, rangeEnd: number,
  context: PromQLQueryContext,
): PromQLMatrix {
  const steps = extendedSelectorResultSteps(input, selector, rangeEnd, context);
  let step = steps.next();
  while (!step.done) {
    context.checkTimeout();
    step = steps.next();
  }
  return step.value;
}

export async function extendedSelectorResultCooperatively(
  input: PromQLMatrix, selector: SelectorExpression, rangeEnd: number,
  context: PromQLQueryContext,
): Promise<PromQLMatrix> {
  const steps = extendedSelectorResultSteps(input, selector, rangeEnd, context);
  let step = steps.next();
  while (!step.done) {
    await yieldToEventLoop();
    context.checkTimeout();
    step = steps.next();
  }
  return step.value;
}
