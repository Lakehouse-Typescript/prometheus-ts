import { labelsFingerprint } from '../../model/labels.js';
import type { PromQLVectorSample } from '../ast.js';

export function appendUniqueBinaryResult(
  results: PromQLVectorSample[],
  keys: Set<string>,
  sample: PromQLVectorSample | undefined,
): void {
  if (!sample) {return;}
  const key = labelsFingerprint(sample.labels);
  if (keys.has(key)) {
    throw new TypeError('vector cannot contain metrics with the same labelset');
  }
  keys.add(key);
  results.push(sample);
}
