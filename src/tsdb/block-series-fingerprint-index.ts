import { createHash } from 'node:crypto';
import type { Label } from '../model/labels.js';

const fingerprintBytes = 32;
const minimumCapacity = 16;
const occupied = 1;
const deleted = 2;

function fingerprintLabels(labels: readonly Label[]): Buffer {
  const hash = createHash('sha256').update(String(labels.length)).update('\0');
  for (const { name, value } of labels) {
    const nameBytes = Buffer.byteLength(name);
    const valueBytes = Buffer.byteLength(value);
    hash.update(String(nameBytes)).update(':').update(name);
    hash.update(String(valueBytes)).update(':').update(value);
  }
  return hash.digest();
}

export class BlockSeriesFingerprintIndex {
  private keys: Buffer;
  private occurrences: Float64Array;
  private states: Uint8Array;
  private sizeValue = 0;
  private deletedValue = 0;

  constructor(capacity = minimumCapacity) {
    if (!Number.isSafeInteger(capacity) || capacity < minimumCapacity || (capacity & (capacity - 1)) !== 0) {
      throw new RangeError('Fingerprint index capacity must be a power of two');
    }
    this.keys = Buffer.alloc(capacity * fingerprintBytes);
    this.occurrences = new Float64Array(capacity);
    this.states = new Uint8Array(capacity);
  }

  get size(): number {
    return this.sizeValue;
  }

  get backingBytes(): number {
    return this.keys.byteLength + this.occurrences.byteLength + this.states.byteLength;
  }

  clone(): BlockSeriesFingerprintIndex {
    const copy = new BlockSeriesFingerprintIndex(this.states.length);
    copy.keys = Buffer.from(this.keys);
    copy.occurrences = this.occurrences.slice();
    copy.states = this.states.slice();
    copy.sizeValue = this.sizeValue;
    copy.deletedValue = this.deletedValue;
    return copy;
  }

  has(labels: readonly Label[]): boolean {
    return this.find(fingerprintLabels(labels), false) >= 0;
  }

  add(labels: readonly Label[]): void {
    const fingerprint = fingerprintLabels(labels);
    const existingIndex = this.find(fingerprint, false);
    if (existingIndex >= 0) {
      const next = this.occurrences[existingIndex]! + 1;
      if (!Number.isSafeInteger(next)) {throw new RangeError('Fingerprint occurrence count exceeds safe integer precision');}
      this.occurrences[existingIndex] = next;
      return;
    }

    if ((this.sizeValue + this.deletedValue + 1) * 10 >= this.states.length * 7) {
      const capacity = this.states.length;
      const rehashCapacity = this.deletedValue > 0 && this.sizeValue * 10 < capacity * 7
        ? capacity
        : capacity * 2;
      this.rehash(rehashCapacity);
    }
    const insertion = this.find(fingerprint, true);
    if (insertion === -1) {throw new Error('Fingerprint index has no available slot');}
    const slot = -insertion - 2;
    if (this.states[slot] === deleted) {this.deletedValue -= 1;}
    fingerprint.copy(this.keys, slot * fingerprintBytes);
    this.occurrences[slot] = 1;
    this.states[slot] = occupied;
    this.sizeValue += 1;
  }

  remove(labels: readonly Label[]): void {
    const slot = this.find(fingerprintLabels(labels), false);
    if (slot < 0) {return;}
    const count = this.occurrences[slot]!;
    if (count > 1) {
      this.occurrences[slot] = count - 1;
      return;
    }
    this.occurrences[slot] = 0;
    this.states[slot] = deleted;
    this.sizeValue -= 1;
    this.deletedValue += 1;

    if (this.states.length > minimumCapacity && this.sizeValue * 4 < this.states.length) {
      let capacity = minimumCapacity;
      while (capacity * 2 <= this.sizeValue * 4) {capacity *= 2;}
      this.rehash(capacity);
    } else if (this.deletedValue * 4 > this.states.length) {
      this.rehash(this.states.length);
    }
  }

  private find(fingerprint: Buffer, allowDeleted: boolean): number {
    const mask = this.states.length - 1;
    let index = fingerprint.readUInt32LE(0) & mask;
    let firstDeleted = -1;
    for (let probed = 0; probed < this.states.length; probed += 1) {
      const state = this.states[index]!;
      if (state === 0) {
        return -(allowDeleted && firstDeleted >= 0 ? firstDeleted : index) - 2;
      }
      if (state === occupied && this.matches(index, fingerprint)) {return index;}
      if (allowDeleted && state === deleted && firstDeleted < 0) {firstDeleted = index;}
      index = (index + 1) & mask;
    }
    return allowDeleted && firstDeleted >= 0 ? -firstDeleted - 2 : -1;
  }

  private matches(index: number, fingerprint: Buffer): boolean {
    const offset = index * fingerprintBytes;
    for (let byte = 0; byte < fingerprintBytes; byte += 1) {
      if (this.keys[offset + byte] !== fingerprint[byte]) {return false;}
    }
    return true;
  }

  private rehash(capacity: number): void {
    const previousKeys = this.keys;
    const previousOccurrences = this.occurrences;
    const previousStates = this.states;
    this.keys = Buffer.alloc(capacity * fingerprintBytes);
    this.occurrences = new Float64Array(capacity);
    this.states = new Uint8Array(capacity);
    this.deletedValue = 0;
    for (let previousIndex = 0; previousIndex < previousStates.length; previousIndex += 1) {
      if (previousStates[previousIndex] !== occupied) {continue;}
      const fingerprint = previousKeys.subarray(
        previousIndex * fingerprintBytes,
        (previousIndex + 1) * fingerprintBytes,
      );
      const insertion = this.find(fingerprint, true);
      if (insertion === -1) {throw new Error('Fingerprint index has no available slot during rehash');}
      const slot = -insertion - 2;
      fingerprint.copy(this.keys, slot * fingerprintBytes);
      this.occurrences[slot] = previousOccurrences[previousIndex]!;
      this.states[slot] = occupied;
    }
  }
}
