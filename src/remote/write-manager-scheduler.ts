import type { PendingRequest } from './write-manager-types.js';

export type RemoteWriteBatchSelection = Readonly<{
  requests: readonly PendingRequest[];
  blockedByLimit: boolean;
}>;

export function queuedRequestItemCount(reference: PendingRequest): number {
  return reference.samples + reference.histograms + reference.exemplars;
}

export class RemoteWriteQueueScheduler {
  private readonly activeShards = new Set<number>();
  private readonly requestsByShard = new Map<number, PendingRequest[]>();
  private readonly shardHeadIndexes = new Map<number, number>();
  private readonly readyShardHeap: number[] = [];
  private readonly readyShardIndexes = new Map<number, number>();

  add(reference: PendingRequest): void {
    const shard = reference.shard ?? 0;
    const requests = this.requestsByShard.get(shard);
    if (requests) {
      requests.push(reference);
      return;
    }
    this.requestsByShard.set(shard, [reference]);
    this.shardHeadIndexes.set(shard, 0);
    this.refreshReadyShard(shard);
  }

  remove(reference: PendingRequest, pending: Iterable<PendingRequest | undefined>): void {
    const shard = reference.shard ?? 0;
    const requests = this.requestsByShard.get(shard);
    const head = this.shardHeadIndexes.get(shard) ?? 0;
    if (!requests || requests[head]?.id !== reference.id) {
      this.replaceAll(pending);
      return;
    }
    const nextHead = head + 1;
    if (nextHead >= requests.length) {
      this.requestsByShard.delete(shard);
      this.shardHeadIndexes.delete(shard);
      this.removeReadyShard(shard);
      return;
    }
    if (nextHead >= 256 && nextHead >= requests.length - nextHead) {
      requests.splice(0, nextHead);
      this.shardHeadIndexes.set(shard, 0);
    } else {
      this.shardHeadIndexes.set(shard, nextHead);
    }
    this.refreshReadyShard(shard);
  }

  replaceAll(pending: Iterable<PendingRequest | undefined>): void {
    this.requestsByShard.clear();
    this.shardHeadIndexes.clear();
    this.readyShardHeap.length = 0;
    this.readyShardIndexes.clear();
    for (const reference of pending) {
      if (!reference) {continue;}
      const shard = reference.shard ?? 0;
      const requests = this.requestsByShard.get(shard) ?? [];
      requests.push(reference);
      this.requestsByShard.set(shard, requests);
    }
    for (const shard of this.requestsByShard.keys()) {
      this.shardHeadIndexes.set(shard, 0);
      this.refreshReadyShard(shard);
    }
  }

  takeReady(): PendingRequest | undefined {
    while (this.readyShardHeap.length > 0) {
      const shard = this.removeReadyShardAt(0);
      const requests = this.requestsByShard.get(shard);
      const reference = requests?.[this.shardHeadIndexes.get(shard) ?? 0];
      if (!reference || this.activeShards.has(shard)) {continue;}
      this.activeShards.add(shard);
      return reference;
    }
    return undefined;
  }

  selectAdditionalBatchRequests(
    shard: number,
    alreadySelected: number,
    remainingItems: number,
    remainingJournalBytes: number,
    remainingDecompressedBytes: number,
    maximumRequests: number,
  ): RemoteWriteBatchSelection {
    const requests = this.requestsByShard.get(shard);
    if (!requests) {return { requests: Object.freeze([]), blockedByLimit: false };}
    const head = this.shardHeadIndexes.get(shard) ?? 0;
    const selected: PendingRequest[] = [];
    let selectedItems = 0;
    let selectedJournalBytes = 0;
    let selectedDecompressedBytes = 0;
    for (let index = head + alreadySelected; index < requests.length; index += 1) {
      const reference = requests[index]!;
      const count = queuedRequestItemCount(reference);
      if (selected.length >= maximumRequests
        || count > remainingItems - selectedItems
        || reference.journalLength > remainingJournalBytes - selectedJournalBytes
        || reference.decompressedBytes > remainingDecompressedBytes - selectedDecompressedBytes) {
        return { requests: Object.freeze(selected), blockedByLimit: true };
      }
      selected.push(reference);
      selectedItems += count;
      selectedJournalBytes += reference.journalLength;
      selectedDecompressedBytes += reference.decompressedBytes;
    }
    return { requests: Object.freeze(selected), blockedByLimit: false };
  }

  release(shard: number): void {
    this.activeShards.delete(shard);
    this.refreshReadyShard(shard);
  }

  get hasReady(): boolean {
    return this.readyShardHeap.length > 0;
  }

  get readyShardCount(): number {
    return this.readyShardHeap.length;
  }

  get activeShardCount(): number {
    return this.activeShards.size;
  }

  private refreshReadyShard(shard: number): void {
    const requests = this.requestsByShard.get(shard);
    const head = requests?.[this.shardHeadIndexes.get(shard) ?? 0];
    if (!head || this.activeShards.has(shard)) {
      this.removeReadyShard(shard);
      return;
    }
    const index = this.readyShardIndexes.get(shard);
    if (index === undefined) {
      this.readyShardHeap.push(shard);
      const insertedAt = this.readyShardHeap.length - 1;
      this.readyShardIndexes.set(shard, insertedAt);
      this.moveReadyShardUp(insertedAt);
      return;
    }
    this.moveReadyShard(index);
  }

  private removeReadyShard(shard: number): void {
    const index = this.readyShardIndexes.get(shard);
    if (index !== undefined) {this.removeReadyShardAt(index);}
  }

  private removeReadyShardAt(index: number): number {
    const removed = this.readyShardHeap[index]!;
    const last = this.readyShardHeap.pop()!;
    this.readyShardIndexes.delete(removed);
    if (index < this.readyShardHeap.length) {
      this.readyShardHeap[index] = last;
      this.readyShardIndexes.set(last, index);
      this.moveReadyShard(index);
    }
    return removed;
  }

  private moveReadyShard(index: number): void {
    if (index > 0 && this.readyShardComesBefore(
      this.readyShardHeap[index]!,
      this.readyShardHeap[Math.floor((index - 1) / 2)]!,
    )) {
      this.moveReadyShardUp(index);
      return;
    }
    this.moveReadyShardDown(index);
  }

  private moveReadyShardUp(start: number): void {
    let index = start;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (!this.readyShardComesBefore(this.readyShardHeap[index]!, this.readyShardHeap[parent]!)) {break;}
      this.swapReadyShards(index, parent);
      index = parent;
    }
  }

  private moveReadyShardDown(start: number): void {
    let index = start;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let earliest = index;
      if (left < this.readyShardHeap.length
        && this.readyShardComesBefore(this.readyShardHeap[left]!, this.readyShardHeap[earliest]!)) {
        earliest = left;
      }
      if (right < this.readyShardHeap.length
        && this.readyShardComesBefore(this.readyShardHeap[right]!, this.readyShardHeap[earliest]!)) {
        earliest = right;
      }
      if (earliest === index) {return;}
      this.swapReadyShards(index, earliest);
      index = earliest;
    }
  }

  private swapReadyShards(left: number, right: number): void {
    const leftShard = this.readyShardHeap[left]!;
    const rightShard = this.readyShardHeap[right]!;
    this.readyShardHeap[left] = rightShard;
    this.readyShardHeap[right] = leftShard;
    this.readyShardIndexes.set(leftShard, right);
    this.readyShardIndexes.set(rightShard, left);
  }

  private readyShardComesBefore(left: number, right: number): boolean {
    const leftRequest = this.requestsByShard.get(left)?.[this.shardHeadIndexes.get(left) ?? 0];
    const rightRequest = this.requestsByShard.get(right)?.[this.shardHeadIndexes.get(right) ?? 0];
    if (!leftRequest) {return false;}
    if (!rightRequest) {return true;}
    return leftRequest.journalOffset < rightRequest.journalOffset
      || (leftRequest.journalOffset === rightRequest.journalOffset && left < right);
  }
}
