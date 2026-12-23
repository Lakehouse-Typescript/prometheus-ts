import type { PromQLVector } from '../ast.js';
import { isNativeHistogramSample } from '../../model/sample.js';

export function scalarFromVector(input: PromQLVector): number {
  let value = Number.NaN;
  let found = false;
  for (const sample of input.samples) {
    if (isNativeHistogramSample(sample)) {continue;}
    if (found) {return Number.NaN;}
    found = true;
    value = sample.value;
  }
  return value;
}

export function scalarExtrema(
  name: 'min_of' | 'max_of', left: number, right: number,
): number {
  // Match the min and max aggregators: NaN only results when both are NaN.
  if (name === 'min_of') {
    return left > right || Number.isNaN(left) ? right : left;
  }
  return left < right || Number.isNaN(left) ? right : left;
}
