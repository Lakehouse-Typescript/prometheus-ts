import type { Label } from '../model/labels.js';

export function estimateLabelSetBytes(labels: readonly Label[]): number {
  let bytes = 128;
  for (const { name, value } of labels) {
    bytes += 48 + 2 * (Buffer.byteLength(name) + Buffer.byteLength(value));
  }
  return bytes;
}
