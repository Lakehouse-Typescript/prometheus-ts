import type { Label } from '../model/labels.js';

const immutableLabelBytes = new WeakMap<readonly Label[], number>();

export function estimateLabelSetBytes(labels: readonly Label[]): number {
  const cached = immutableLabelBytes.get(labels);
  if (cached !== undefined) {return cached;}
  let bytes = 128;
  for (const { name, value } of labels) {
    bytes += 48 + 2 * (Buffer.byteLength(name) + Buffer.byteLength(value));
  }
  if (Object.isFrozen(labels) && labels.every(Object.isFrozen)) {
    immutableLabelBytes.set(labels, bytes);
  }
  return bytes;
}
