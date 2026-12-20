import type {
  HistogramCounterResetHint, NativeHistogram,
} from '../../model/histogram.js';
import {
  addQueryAnnotation, type PromQLQueryContext,
} from './engine-query-cost.js';

export function mergeHistogramResetHints(
  current: HistogramCounterResetHint, next: HistogramCounterResetHint,
): HistogramCounterResetHint {
  if (current === next || current === 'gauge') {return current;}
  return next === 'gauge' ? 'gauge' : 'unknown';
}

export function combinedHistogramResetHint(
  histograms: readonly NativeHistogram[],
): HistogramCounterResetHint {
  let hint = histograms[0]?.counterResetHint ?? 'unknown';
  for (let index = 1; index < histograms.length; index += 1) {
    hint = mergeHistogramResetHints(hint, histograms[index]!.counterResetHint);
  }
  return hint;
}

export function annotateHistogramResetCollision(
  histograms: readonly NativeHistogram[],
  context: PromQLQueryContext,
  position: string,
  operation: 'aggregation' | 'addition' | 'subtraction' = 'aggregation',
): void {
  let reset = false;
  let noReset = false;
  for (const histogram of histograms) {
    reset ||= histogram.counterResetHint === 'reset';
    noReset ||= histogram.counterResetHint === 'no-reset';
    if (reset && noReset) {
      addQueryAnnotation(context, 'warning',
        'PromQL warning: conflicting counter resets during histogram '
        + `${operation} (${position})`);
      return;
    }
  }
}
