import { labelsFingerprint } from '../../model/labels.js';
import { type Sample } from '../../model/sample.js';
import { compareUtf8Strings } from '../../util/utf8.js';

export class BoundedStringSet {
  private readonly heap: string[] = [];
  private readonly valuesSet = new Set<string>();

  constructor(private readonly maximumSize: number) {
    if (!Number.isSafeInteger(maximumSize) || maximumSize <= 0) {
      throw new RangeError('The bounded string set size must be a positive safe integer');
    }
  }

  add(value: string): void {
    if (this.valuesSet.has(value)) {return;}
    if (this.heap.length < this.maximumSize) {
      this.valuesSet.add(value);
      this.heap.push(value);
      this.siftUp(this.heap.length - 1);
      return;
    }

    const largest = this.heap[0];
    if (largest === undefined || compareUtf8Strings(value, largest) >= 0) {return;}
    this.valuesSet.delete(largest);
    this.valuesSet.add(value);
    this.heap[0] = value;
    this.siftDown(0);
  }

  toArray(): string[] {
    return [...this.heap];
  }

  private siftUp(index: number): void {
    let current = index;
    while (current > 0) {
      const parent = Math.floor((current - 1) / 2);
      if (compareUtf8Strings(this.heap[parent]!, this.heap[current]!) >= 0) {return;}
      [this.heap[parent], this.heap[current]] = [this.heap[current]!, this.heap[parent]!];
      current = parent;
    }
  }

  private siftDown(index: number): void {
    let current = index;
    while (true) {
      const left = current * 2 + 1;
      const right = left + 1;
      let largest = current;
      if (left < this.heap.length && compareUtf8Strings(this.heap[left]!, this.heap[largest]!) > 0) {
        largest = left;
      }
      if (right < this.heap.length && compareUtf8Strings(this.heap[right]!, this.heap[largest]!) > 0) {
        largest = right;
      }
      if (largest === current) {return;}
      [this.heap[current], this.heap[largest]] = [this.heap[largest]!, this.heap[current]!];
      current = largest;
    }
  }
}

export function upperBound(samples: readonly Sample[], timestamp: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (samples[middle]!.timestamp <= timestamp) {low = middle + 1;}
    else {high = middle;}
  }
  return low;
}

export function subtractTimestampWindow(timestamp: number, windowMs: number): number {
  return timestamp < Number.MIN_SAFE_INTEGER + windowMs
    ? Number.MIN_SAFE_INTEGER
    : timestamp - windowMs;
}

export function* headSampleStoreIndexes(length: number): IterableIterator<number> {
  for (let index = 0; index < length; index += 1) {yield index;}
}

export function sampleKey(sample: Sample, fingerprint = labelsFingerprint(sample.labels)): string {
  return `${fingerprint}\u0000${sample.timestamp}`;
}
