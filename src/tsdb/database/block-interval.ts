import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type PrometheusBlock } from '../prometheus-block.js';
import { type PrometheusBlockIntervalEntry } from './compaction-helpers.js';

export class PrometheusBlockIntervalIndex {
  private readonly entries: readonly PrometheusBlockIntervalEntry[];
  private readonly leafCount: number;
  private readonly maxEndTree: Float64Array;

  constructor(entries: readonly PrometheusBlockIntervalEntry[]) {
    this.entries = entries;
    let leafCount = 1;
    while (leafCount < entries.length) {leafCount *= 2;}
    this.leafCount = leafCount;
    this.maxEndTree = new Float64Array(leafCount * 2);
    this.maxEndTree.fill(Number.NEGATIVE_INFINITY);
    for (let index = 0; index < entries.length; index += 1) {
      this.maxEndTree[leafCount + index] = entries[index]!.block.meta.maxTime;
    }
    for (let node = leafCount - 1; node > 0; node -= 1) {
      this.maxEndTree[node] = Math.max(this.maxEndTree[node * 2]!, this.maxEndTree[node * 2 + 1]!);
    }
  }

  async forEachCovering(timestamp: number, visit: (block: PrometheusBlock) => void): Promise<void> {
    let low = 0;
    let high = this.entries.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.entries[middle]!.block.meta.minTime <= timestamp) {low = middle + 1;}
      else {high = middle;}
    }
    await this.forEachMatchingEntry(low, timestamp, (entry) => visit(entry.block));
  }

  async forEachOverlappingRange(
    minTime: number,
    maxTime: number,
    visit: (entry: PrometheusBlockIntervalEntry) => void,
  ): Promise<void> {
    if (minTime >= maxTime) {return;}
    let low = 0;
    let high = this.entries.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.entries[middle]!.block.meta.minTime < maxTime) {low = middle + 1;}
      else {high = middle;}
    }
    await this.forEachMatchingEntry(low, minTime, visit);
  }

  private async forEachMatchingEntry(
    prefixLength: number,
    minimumExclusiveEnd: number,
    visit: (entry: PrometheusBlockIntervalEntry) => void,
  ): Promise<void> {
    if (prefixLength === 0) {return;}
    const pending: Array<Readonly<{ node: number; start: number; end: number }>> = [
      { node: 1, start: 0, end: this.leafCount },
    ];
    let visitedNodes = 0;
    while (pending.length > 0) {
      const current = pending.pop()!;
      visitedNodes += 1;
      if (visitedNodes % 4_096 === 0) {await yieldToEventLoop();}
      if (current.start >= prefixLength || this.maxEndTree[current.node]! <= minimumExclusiveEnd) {continue;}
      if (current.end - current.start === 1) {
        const entry = this.entries[current.start];
        if (entry) {visit(entry);}
        continue;
      }
      const middle = Math.floor((current.start + current.end) / 2);
      pending.push({ node: current.node * 2 + 1, start: middle, end: current.end });
      pending.push({ node: current.node * 2, start: current.start, end: middle });
    }
  }
}
