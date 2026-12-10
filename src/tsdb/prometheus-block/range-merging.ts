import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sortCooperatively } from '../../util/sort.js';
import type { PrometheusBlockTimeRange } from './binary-format.js';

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
    const range = sorted[index]!;
    const previous = merged.at(-1);
    if (previous && (range.minTime <= previous.maxTime
      || (previous.maxTime < Number.MAX_SAFE_INTEGER && range.minTime === previous.maxTime + 1))) {
      merged[merged.length - 1] = Object.freeze({ minTime: previous.minTime, maxTime: Math.max(previous.maxTime, range.maxTime) });
    } else {
      merged.push(Object.freeze({ minTime: range.minTime, maxTime: range.maxTime }));
    }
    if (index > 0 && index % 4_096 === 0) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
  return Object.freeze(merged);
}
