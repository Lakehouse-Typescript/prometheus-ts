import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sortCooperatively } from '../../util/sort.js';
import type { PrometheusBlockTimeRange } from './binary-format.js';

function appendMergedRange(
  merged: PrometheusBlockTimeRange[],
  range: PrometheusBlockTimeRange,
): void {
  const previous = merged.at(-1);
  const adjacent = previous && previous.maxTime < Number.MAX_SAFE_INTEGER
    && range.minTime === previous.maxTime + 1;
  if (previous && (range.minTime <= previous.maxTime || adjacent)) {
    merged[merged.length - 1] = Object.freeze({
      minTime: previous.minTime,
      maxTime: Math.max(previous.maxTime, range.maxTime),
    });
  } else {
    merged.push(Object.freeze({
      minTime: range.minTime, maxTime: range.maxTime,
    }));
  }
}

export function mergeRangesSync(
  ranges: readonly PrometheusBlockTimeRange[],
): readonly PrometheusBlockTimeRange[] {
  if (ranges.length < 2) {return ranges;}
  const sorted = [...ranges].sort((left, right) =>
    left.minTime - right.minTime || left.maxTime - right.maxTime);
  const merged: PrometheusBlockTimeRange[] = [];
  for (const range of sorted) {appendMergedRange(merged, range);}
  return Object.freeze(merged);
}

export async function mergeRanges(
  ranges: readonly PrometheusBlockTimeRange[],
  checkTimeout?: () => void,
): Promise<readonly PrometheusBlockTimeRange[]> {
  if (ranges.length < 2) {return ranges;}
  const sorted: PrometheusBlockTimeRange[] = [];
  for (const range of ranges) {
    sorted.push(range);
    if (sorted.length % 4_096 === 0) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
  await sortCooperatively(sorted, (left, right) => left.minTime - right.minTime || left.maxTime - right.maxTime, checkTimeout);
  const merged: PrometheusBlockTimeRange[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    appendMergedRange(merged, sorted[index]!);
    if (index > 0 && index % 4_096 === 0) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
  return Object.freeze(merged);
}
