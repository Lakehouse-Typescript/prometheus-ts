import type { HeadSampleStore } from '../head-sample-store.js';
import {
  compactionSampleTimestampBits,
  compactionSampleTimestampOffset,
  seriesTimestampKey,
  type CompactionSampleKey,
} from './compaction-helpers.js';

const deletedEntryMask = 0x8000_0000;
const entryValueMask = 0x7fff_ffff;
const maxIndexedSamples = entryValueMask;
const timestampMask = (1n << compactionSampleTimestampBits) - 1n;
const maximumInitialCapacity = 8;
const maximumLoadFactor = 0.7;

export class CompactionSnapshotIndex {
  private entries: Uint32Array;
  private entryCount = 0;

  constructor(
    private readonly samples: HeadSampleStore,
    sampleCount: number,
    private readonly isDeletedAtSnapshot: (
      seriesId: number,
      timestamp: number,
    ) => boolean,
  ) {
    if (
      !Number.isSafeInteger(sampleCount) ||
      sampleCount < 0 ||
      sampleCount > maxIndexedSamples
    ) {
      throw new RangeError(
        'TSDB head is too large for the compaction snapshot index',
      );
    }
    if (sampleCount === 0) {
      this.entries = new Uint32Array(0);
      return;
    }
    let capacity = 1;
    const initialCapacity = Math.min(
      maximumInitialCapacity,
      Math.ceil(sampleCount / maximumLoadFactor),
    );
    while (capacity < initialCapacity) {
      capacity *= 2;
    }
    this.entries = new Uint32Array(capacity);
  }

  get size(): number {
    return this.entryCount;
  }

  record(
    seriesId: number,
    timestamp: number,
    sampleIndex: number,
    compactionSampleIndexes: number[],
  ): number | null | undefined {
    let entry = this.find(seriesId, timestamp, compactionSampleIndexes);
    if (entry.value !== 0) {
      return (entry.value & deletedEntryMask) === 0 ? entry.value - 1 : null;
    }
    if (this.entryCount + 1 > this.entries.length * maximumLoadFactor) {
      this.grow(compactionSampleIndexes);
      entry = this.find(seriesId, timestamp, compactionSampleIndexes);
    }
    if (this.isDeletedAtSnapshot(seriesId, timestamp)) {
      this.entries[entry.position] = deletedEntryMask | (sampleIndex + 1);
    } else {
      this.entries[entry.position] = compactionSampleIndexes.length + 1;
      compactionSampleIndexes.push(sampleIndex);
    }
    this.entryCount += 1;
    return undefined;
  }

  has(
    key: CompactionSampleKey,
    compactionSampleIndexes: readonly number[],
  ): boolean {
    if (typeof key !== 'bigint' || this.entries.length === 0) {
      return false;
    }
    const seriesId = Number(key >> compactionSampleTimestampBits);
    const timestamp = Number(
      (key & timestampMask) - compactionSampleTimestampOffset,
    );
    return this.find(seriesId, timestamp, compactionSampleIndexes).value !== 0;
  }

  *scanValues(): IterableIterator<number | undefined | null> {
    for (const entry of this.entries) {
      if (entry === 0) {
        yield null;
      } else {
        yield (entry & deletedEntryMask) === 0 ? entry - 1 : undefined;
      }
    }
  }

  clear(): void {
    this.entries = new Uint32Array(0);
    this.entryCount = 0;
  }

  private find(
    seriesId: number,
    timestamp: number,
    compactionSampleIndexes: readonly number[],
  ): Readonly<{ position: number; value: number }> {
    if (this.entries.length === 0) {
      throw new Error('Cannot index an empty TSDB head snapshot');
    }
    const mask = this.entries.length - 1;
    let position = this.hash(seriesId, timestamp) & mask;
    for (let probes = 0; probes < this.entries.length; probes += 1) {
      const value = this.entries[position]!;
      if (value === 0) {
        return { position, value };
      }
      const sampleIndex = this.sampleIndexForValue(
        value,
        compactionSampleIndexes,
      );
      if (
        sampleIndex !== undefined &&
        this.samples.seriesIdAt(sampleIndex) === seriesId &&
        this.samples.timestampAt(sampleIndex) === timestamp
      ) {
        return { position, value };
      }
      position = (position + 1) & mask;
    }
    throw new Error('Compaction snapshot index is full');
  }

  private hash(seriesId: number, timestamp: number): number {
    const key = seriesTimestampKey(seriesId, timestamp);
    let folded = key ^ (key >> 32n) ^ (key >> 64n);
    folded ^= folded >> 29n;
    let hash = Number(BigInt.asUintN(32, folded));
    hash = Math.imul(hash ^ (hash >>> 16), 0x7feb_352d);
    hash = Math.imul(hash ^ (hash >>> 15), 0x846c_a68b);
    return (hash ^ (hash >>> 16)) >>> 0;
  }

  private grow(compactionSampleIndexes: readonly number[]): void {
    const previous = this.entries;
    const next = new Uint32Array(previous.length * 2);
    const mask = next.length - 1;
    for (const value of previous) {
      if (value === 0) {
        continue;
      }
      const sampleIndex = this.sampleIndexForValue(
        value,
        compactionSampleIndexes,
      );
      if (sampleIndex === undefined) {
        throw new Error('Missing sample in TSDB compaction snapshot index');
      }
      const seriesId = this.samples.seriesIdAt(sampleIndex);
      const timestamp = this.samples.timestampAt(sampleIndex);
      if (seriesId === undefined || timestamp === undefined) {
        throw new Error('Invalid sample in TSDB compaction snapshot index');
      }
      let position = this.hash(seriesId, timestamp) & mask;
      while (next[position] !== 0) {
        position = (position + 1) & mask;
      }
      next[position] = value;
    }
    this.entries = next;
  }

  private sampleIndexForValue(
    value: number,
    compactionSampleIndexes: readonly number[],
  ): number | undefined {
    return (value & deletedEntryMask) === 0
      ? compactionSampleIndexes[value - 1]
      : (value & entryValueMask) - 1;
  }
}
