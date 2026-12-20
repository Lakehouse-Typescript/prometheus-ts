import type { DatabaseCompactRetentionContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PrometheusBlock } from '../../prometheus-block.js';
import { sortCooperatively } from '../../../util/sort.js';
import { isBlockAlignedToBase, blockHasRewriteWindow, type CompactionSampleKey } from '../compaction-helpers.js';
import type { BlockCompactionState } from '../compaction-state.js';
import { directoryByteSize } from '../options.js';

export class DatabaseCompactRetentionService {
  constructor(private readonly runtime: DatabaseCompactRetentionContext) {}
  async selectRetainedCompactionBlocks(state: BlockCompactionState): Promise<void> {
    const allBlocks = [...state.existingBlocks, ...state.createdBlocks];
    const newestBlockTime = allBlocks.reduce(
      (latest, block) => Math.max(latest, block.meta.maxTime),
      Number.MIN_SAFE_INTEGER,
    );
    state.effectiveRetentionCutoff = this.retentionCutoffFor(newestBlockTime);
    const originalBlockUlids = new Set(state.existingBlocks.map((block) => block.meta.ulid));
    const timeRetainedBlocks = allBlocks.filter((block) => this.isTimeRetainedBlock(state, block, originalBlockUlids));
    const sizeSelection = await this.selectByRetentionSize(timeRetainedBlocks);
    state.retainedBlocks = sizeSelection.retained;
    state.sizeExpiredBlocks = sizeSelection.expired;
    state.hasRetainedBlockedBlocks = state.retainedBlocks.some((block) => state.blockedBlockUlids.has(block.meta.ulid));
    state.retainedBlockUlids = new Set(state.retainedBlocks.map((block) => block.meta.ulid));
    state.sizeExpiredBlockUlids = new Set(state.sizeExpiredBlocks.map((block) => block.meta.ulid));
    await this.collectBlockedRetainedWindows(state);
    this.initializeRetainedWalState(state);
  }

  retentionCutoffFor(newestBlockTime: number): number | undefined {
    if (this.runtime.state.retentionDurationMs === 0 || newestBlockTime === Number.MIN_SAFE_INTEGER) {return undefined;}
    return Math.max(Number.MIN_SAFE_INTEGER, newestBlockTime - this.runtime.state.retentionDurationMs);
  }

  isTimeRetainedBlock(
    state: BlockCompactionState,
    block: PrometheusBlock,
    originalBlockUlids: ReadonlySet<string>,
  ): boolean {
    const canRetain = isBlockAlignedToBase(block, this.runtime.state.blockDurationMs)
      || state.blockedBlockUlids.has(block.meta.ulid);
    const wasRewritten = originalBlockUlids.has(block.meta.ulid)
      && blockHasRewriteWindow(block, state.windowsToRewrite, this.runtime.state.blockDurationMs);
    const beforeCutoff = state.effectiveRetentionCutoff !== undefined
      && block.meta.maxTime <= state.effectiveRetentionCutoff;
    return canRetain && !wasRewritten && !beforeCutoff;
  }

  async selectByRetentionSize(blocks: PrometheusBlock[]): Promise<{ retained: PrometheusBlock[]; expired: PrometheusBlock[] }> {
    if (this.runtime.state.retentionSizeBytes <= 0) {return { retained: blocks, expired: [] };}
    const newestFirst = [...blocks];
    await sortCooperatively(newestFirst, (left, right) =>
      right.meta.maxTime - left.meta.maxTime || right.meta.minTime - left.meta.minTime);
    const maximumSize = BigInt(this.runtime.state.retentionSizeBytes);
    const retainedUlids = new Set<string>();
    // WAL files hold the active head and consume the same disk budget.
    let totalSize = await directoryByteSize(this.runtime.state.wal.filename);
    for (const block of newestFirst) {
      const size = this.runtime.state.blockSizeBytesByUlid.get(block.meta.ulid)!;
      if (totalSize + size > maximumSize) {break;}
      totalSize += size;
      retainedUlids.add(block.meta.ulid);
    }
    return {
      retained: blocks.filter((block) => retainedUlids.has(block.meta.ulid)),
      expired: blocks.filter((block) => !retainedUlids.has(block.meta.ulid)),
    };
  }

  async collectBlockedRetainedWindows(state: BlockCompactionState): Promise<void> {
    for (const entry of state.blockWindowRanges) {
      if (!state.blockedBlockUlids.has(entry.block.meta.ulid)
        || !state.retainedBlockUlids.has(entry.block.meta.ulid)) {continue;}
      await this.addRetainedBlockWindows(state, entry.firstMinTime, entry.lastMinTime);
    }
  }

  async addRetainedBlockWindows(
    state: BlockCompactionState,
    firstMinTime: number,
    lastMinTime: number,
  ): Promise<void> {
    for (let minTime = firstMinTime; minTime <= lastMinTime;) {
      state.blockedRetainedWindows.add(minTime);
      if (state.shouldYield()) {await yieldToEventLoop();}
      const nextMinTime = minTime + this.runtime.state.blockDurationMs;
      if (!Number.isSafeInteger(nextMinTime) || nextMinTime <= minTime) {break;}
      minTime = nextMinTime;
    }
  }

  initializeRetainedWalState(state: BlockCompactionState): void {
    state.retainedWalSamples = [];
    state.retainedSnapshotSlots = new Uint8Array(state.compactionSampleIndexes.length);
    state.retainedSnapshotSampleCount = 0;
    state.retainedCatchupKeys = new Set<CompactionSampleKey>();
    state.earliestRetainedWalBlockEnd = undefined;
  }
}
