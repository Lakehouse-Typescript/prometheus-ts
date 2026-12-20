import { yieldPromQLHistogramWork } from './engine-statistics.js';
import type { PromQLQueryContext } from './engine-query-cost.js';

export function intersectCustomBounds(
  left: readonly number[], right: readonly number[],
): readonly number[] {
  const result: number[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {result.push(left[i++]!); j += 1;}
    else if (left[i]! < right[j]!) {i += 1;}
    else {j += 1;}
  }
  return result;
}

export async function intersectCustomBoundsCooperatively(
  left: readonly number[], right: readonly number[],
  context: PromQLQueryContext,
): Promise<readonly number[]> {
  const result: number[] = [];
  let i = 0;
  let j = 0;
  let processed = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {result.push(left[i++]!); j += 1;}
    else if (left[i]! < right[j]!) {i += 1;}
    else {j += 1;}
    await yieldPromQLHistogramWork(context, ++processed);
  }
  return result;
}

export function customBucketIndex(
  bounds: readonly number[], index: number, target: readonly number[],
): number {
  if (bounds.length === target.length) {return index;}
  const upper = bounds[index] ?? Infinity;
  let low = 0;
  let high = target.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (target[middle]! < upper) {low = middle + 1;}
    else {high = middle;}
  }
  return low;
}

export function customBoundsMatch(
  left: readonly number[], right: readonly number[],
): boolean {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}
