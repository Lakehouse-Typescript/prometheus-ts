import { getLabel, type Label } from '../../model/labels.js';
import type { Sample } from '../../model/sample.js';
import {
  addQueryAnnotation, type PromQLQueryContext,
} from './engine-query-cost.js';

export function hasStartTimeOverlap(
  previous: Sample, current: Sample,
): boolean {
  const start = current.startTimestamp ?? 0;
  return start !== 0 && start < previous.timestamp
    && start !== (previous.startTimestamp ?? 0);
}

export function annotateStartTimeOverlap(
  context: PromQLQueryContext, labels: readonly Label[], position: string,
): void {
  const metric = JSON.stringify(getLabel(labels, '__name__') ?? '');
  addQueryAnnotation(context, 'warning',
    'PromQL warning: sample has start time that overlaps with previous '
    + `sample timestamp for metric ${metric} (${position})`);
}

export function hasOverlapInWindow(
  indexes: readonly number[], start: number, end: number,
): boolean {
  let low = 0;
  let high = indexes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (indexes[middle]! <= start) {low = middle + 1;}
    else {high = middle;}
  }
  return low < indexes.length && indexes[low]! < end;
}
