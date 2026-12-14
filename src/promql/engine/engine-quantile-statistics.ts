import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PromQLQueryContext } from './engine-query-cost.js';

export function quantile(q: number, values: readonly number[]): number {
  if (Number.isNaN(q) || values.length === 0) {return Number.NaN;}
  if (q < 0) {return -Infinity;}
  if (q > 1) {return Infinity;}
  const sorted = [...values].sort((left, right) => {
    if (Number.isNaN(left)) {return Number.isNaN(right) ? 0 : -1;}
    if (Number.isNaN(right)) {return 1;}
    if (left < right) {return -1;}
    if (left > right) {return 1;}
    return 0;
  });
  if (sorted.length === 1) {return sorted[0]!;}
  const rank = q * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = sorted[lower]!;
  const high = sorted[upper]!;
  const weight = rank - lower;
  if (weight === 0) {return low;}
  if (low === high && Object.is(low, high)) {return low;}
  return low * (1 - weight) + high * weight;
}

export async function stableSortCooperatively<T>(
  values: T[],
  compare: (left: T, right: T) => number,
  context: PromQLQueryContext,
  preserveInput = true,
): Promise<T[]> {
  let source = preserveInput ? [...values] : values;
  if (source.length < 2) {return source;}
  let destination = new Array<T>(source.length);
  let processed = 0;
  const checkpoint = (): Promise<void> | undefined => {
    processed += 1;
    if (processed % 1_024 !== 0) {return undefined;}
    context.checkTimeout();
    return yieldToEventLoop().then(() => context.checkTimeout());
  };

  for (let width = 1; width < source.length; width *= 2) {
    for (let start = 0; start < source.length; start += width * 2) {
      const middle = Math.min(start + width, source.length);
      const end = Math.min(start + width * 2, source.length);
      let leftIndex = start;
      let rightIndex = middle;
      let outputIndex = start;
      while (leftIndex < middle && rightIndex < end) {
        const yielding = checkpoint();
        if (yielding) {await yielding;}
        const order = compare(source[leftIndex]!, source[rightIndex]!);
        if (Number.isNaN(order) || order <= 0) {
          destination[outputIndex] = source[leftIndex]!;
          leftIndex += 1;
        } else {
          destination[outputIndex] = source[rightIndex]!;
          rightIndex += 1;
        }
        outputIndex += 1;
      }
      while (leftIndex < middle) {
        const yielding = checkpoint();
        if (yielding) {await yielding;}
        destination[outputIndex] = source[leftIndex]!;
        leftIndex += 1;
        outputIndex += 1;
      }
      while (rightIndex < end) {
        const yielding = checkpoint();
        if (yielding) {await yielding;}
        destination[outputIndex] = source[rightIndex]!;
        rightIndex += 1;
        outputIndex += 1;
      }
    }
    [source, destination] = [destination, source];
  }
  return source;
}

export async function quantileCooperatively(
  q: number,
  values: number[],
  context: PromQLQueryContext,
): Promise<number> {
  if (Number.isNaN(q) || values.length === 0) {return Number.NaN;}
  if (q < 0) {return -Infinity;}
  if (q > 1) {return Infinity;}
  let sorted: number[];
  if (values.length <= 64) {
    context.checkTimeout();
    return quantileInPlace(q, values);
  } else {
    sorted = await stableSortCooperatively(
      values,
      compareQuantileValues,
      context,
      false,
    );
  }
  return quantileFromSortedValues(q, sorted);
}

export function quantileInPlace(q: number, values: number[]): number {
  if (Number.isNaN(q) || values.length === 0) {return Number.NaN;}
  if (q < 0) {return -Infinity;}
  if (q > 1) {return Infinity;}
  return quantileFromSortedValues(q, values.sort(compareQuantileValues));
}

export function quantileSelectInPlace(q: number, values: number[]): number {
  if (Number.isNaN(q) || values.length === 0) {return Number.NaN;}
  if (q < 0) {return -Infinity;}
  if (q > 1) {return Infinity;}
  let hasNegativeZero = false;
  let hasPositiveZero = false;
  for (const value of values) {
    if (value === 0) {
      if (Object.is(value, -0)) {hasNegativeZero = true;}
      else {hasPositiveZero = true;}
    }
  }
  if (hasNegativeZero && hasPositiveZero) {return quantileInPlace(q, values);}
  const rank = q * (values.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = selectQuantileValue(values, lower);
  const high = upper === lower ? low : selectQuantileValue(values, upper);
  const weight = rank - lower;
  if (weight === 0) {return low;}
  if (low === high && Object.is(low, high)) {return low;}
  return low * (1 - weight) + high * weight;
}

function selectQuantileValue(values: number[], target: number): number {
  let low = 0;
  let high = values.length - 1;
  while (low < high) {
    const pivot = values[(low + high) >>> 1]!;
    let left = low;
    let right = high;
    while (left <= right) {
      while (compareQuantileValues(values[left]!, pivot) < 0) {left += 1;}
      while (compareQuantileValues(values[right]!, pivot) > 0) {right -= 1;}
      if (left <= right) {
        [values[left], values[right]] = [values[right]!, values[left]!];
        left += 1;
        right -= 1;
      }
    }
    if (target <= right) {high = right;}
    else if (target >= left) {low = left;}
    else {return values[target]!;}
  }
  return values[low]!;
}

export function compareQuantileValues(left: number, right: number): number {
  if (Number.isNaN(left)) {return Number.isNaN(right) ? 0 : -1;}
  if (Number.isNaN(right)) {return 1;}
  if (left < right) {return -1;}
  if (left > right) {return 1;}
  return 0;
}

export function quantileFromSortedValues(
  q: number,
  sorted: readonly number[],
): number {
  if (Number.isNaN(q) || sorted.length === 0) {
    return Number.NaN;
  }
  if (q < 0) {
    return -Infinity;
  }
  if (q > 1) {
    return Infinity;
  }
  if (sorted.length === 1) {
    return sorted[0]!;
  }
  const rank = q * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = sorted[lower]!;
  const high = sorted[upper]!;
  const weight = rank - lower;
  if (weight === 0) {
    return low;
  }
  if (low === high && Object.is(low, high)) {
    return low;
  }
  return low * (1 - weight) + high * weight;
}
