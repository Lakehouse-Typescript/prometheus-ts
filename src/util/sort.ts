import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

async function mergeSortedRun<T>(
  source: readonly T[],
  target: T[],
  start: number,
  middle: number,
  end: number,
  compare: (left: T, right: T) => number,
  shouldYield: () => boolean,
  checkTimeout?: () => void,
): Promise<void> {
  let left = start;
  let right = middle;
  let output = start;
  while (left < middle || right < end) {
    if (right >= end || (left < middle && compare(source[left]!, source[right]!) <= 0)) {
      target[output] = source[left]!;
      left += 1;
    } else {
      target[output] = source[right]!;
      right += 1;
    }
    output += 1;
    if (shouldYield()) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
}

export async function sortCooperatively<T>(
  items: T[],
  compare: (left: T, right: T) => number,
  checkTimeout?: () => void,
): Promise<void> {
  const runSize = 4_096;
  if (items.length <= runSize) {
    checkTimeout?.();
    items.sort(compare);
    checkTimeout?.();
    return;
  }

  let processed = 0;
  const shouldYield = (): boolean => {
    processed += 1;
    return processed % runSize === 0;
  };

  for (let start = 0; start < items.length; start += runSize) {
    checkTimeout?.();
    const end = Math.min(items.length, start + runSize);
    const sorted = items.slice(start, end).sort(compare);
    for (let index = start; index < end; index += 1) {
      items[index] = sorted[index - start]!;
      if (shouldYield()) {
        checkTimeout?.();
        await yieldToEventLoop();
        checkTimeout?.();
      }
    }
    if (end < items.length) {
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }

  const scratch = new Array<T>(items.length);
  let source = items;
  let target = scratch;
  for (let width = runSize; width < items.length; width *= 2) {
    for (let start = 0; start < items.length; start += width * 2) {
      const middle = Math.min(items.length, start + width);
      const end = Math.min(items.length, start + width * 2);
      await mergeSortedRun(source, target, start, middle, end, compare, shouldYield, checkTimeout);
    }
    [source, target] = [target, source];
  }

  if (source !== items) {
    for (let index = 0; index < items.length; index += 1) {
      items[index] = source[index]!;
      if (shouldYield()) {
        checkTimeout?.();
        await yieldToEventLoop();
        checkTimeout?.();
      }
    }
  }
}

export async function sortByTimestamp<T extends Readonly<{ timestamp: number }>>(
  items: T[],
  checkTimeout?: () => void,
): Promise<void> {
  await sortCooperatively(items, (left, right) => left.timestamp - right.timestamp, checkTimeout);
}
