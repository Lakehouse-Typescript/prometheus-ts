import type { DatabaseCompactPlanningContext } from '../runtime.js';
import { mkdir } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsFingerprint } from '../../../model/labels.js';
import { matchingDeletions } from '../deletion-scope.js';
import {
  iteratePrometheusBlockIndexSeries,
  visitPrometheusBlockSeriesByMatcherSets,
  type PrometheusBlock,
} from '../../prometheus-block.js';
import { sortCooperatively } from '../../../util/sort.js';
import type { DeletionMatcherGroup, DeletionMatcherRange } from '../options.js';
import {
  blockTimeRange,
  type PrometheusBlockIntervalEntry,
  isBlockAlignedToBase,
  addBlockWindowsToRewrite,
  isSingleAlignedBlock,
} from '../compaction-helpers.js';
import { PrometheusBlockIntervalIndex } from '../block-interval.js';
import type { BlockCompactionState } from '../compaction-state.js';
import { CompactionSnapshotIndex } from '../compaction-snapshot-index.js';

export class DatabaseCompactPlanningService {
  constructor(private readonly runtime: DatabaseCompactPlanningContext) {}
  async prepareCompactionSnapshot(includeSeries: boolean): Promise<BlockCompactionState> {
    let processedWorkUnits = 0;
    const shouldYield = (): boolean => {
      processedWorkUnits += 1;
      return processedWorkUnits % 4_096 === 0;
    };
    const snapshotGate = this.runtime.storageState.holdAppendQueue();
    let existingBlocks: PrometheusBlock[];
    let walSamplesReference = this.runtime.state.walSamples;
    let walSamplesSnapshotLength = 0;
    let deletionsSnapshot: typeof this.runtime.state.deletions;
    let latestTimestamp: number | undefined;
    try {
      await snapshotGate.preceding;
      existingBlocks = [...this.runtime.state.blocks];
      walSamplesReference = this.runtime.state.walSamples;
      walSamplesSnapshotLength = walSamplesReference.length;
      deletionsSnapshot = [...this.runtime.state.deletions];
      latestTimestamp = this.runtime.state.latestTimestamp;
    } finally {
      snapshotGate.release();
    }
    const walSampleIndexByKeyAtSnapshot = new CompactionSnapshotIndex(
      walSamplesReference,
      walSamplesSnapshotLength,
      (seriesId, timestamp) => {
        const labels = walSamplesReference.labelsForSeriesId(seriesId);
        if (!labels) {
          throw new Error(`Missing TSDB head labels for series ${seriesId}`);
        }
        return this.runtime.storageState.isDeletedAt(timestamp, labels);
      },
    );
    const compactionSampleIndexes: number[] = [];
    for (let sampleIndex = 0; sampleIndex < walSamplesSnapshotLength; sampleIndex += 1) {
      const seriesId = walSamplesReference.seriesIdAt(sampleIndex);
      if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
      const timestamp = walSamplesReference.timestampAt(sampleIndex)!;
      const previousSlot = walSampleIndexByKeyAtSnapshot.record(
        seriesId,
        timestamp,
        sampleIndex,
        compactionSampleIndexes,
      );
      if (previousSlot !== undefined && previousSlot !== null) {
        compactionSampleIndexes[previousSlot] = sampleIndex;
      }
      if (shouldYield()) {await yieldToEventLoop();}
    }
    return {
      includeSeries,
      shouldYield,
      existingBlocks,
      walSamplesReference,
      walSamplesSnapshotLength,
      deletionsSnapshot,
      latestTimestamp,
      walSampleIndexByKeyAtSnapshot,
      compactionSampleIndexes,
      windowsToRewrite: new Set(),
      blockedCompactionWindows: new Set(),
      blockedBlockUlids: new Set(),
      blockWindowRanges: [],
      blockIntervalIndex: new PrometheusBlockIntervalIndex([]),
      deletionMatcherGroups: [],
      blockUlidsBySampleKey: new Map(),
      createdHeadSamples: undefined,
      createdHeadBlocksByMinTime: new Map(),
      blocksBeingRewritten: new Set(),
      candidates: new Map(),
      retentionCutoff: undefined,
      effectiveRetentionCutoff: undefined,
      createdBlocks: [],
      replacedBlockUlids: new Set(),
      existingBlockMetadataByUlid: new Map(),
      directoriesToRemove: [],
      preparedWalReplacement: undefined,
      preparedWalMetadataKeys: new Set(),
      preparedHeadState: undefined,
      preparedBlockState: undefined,
      releaseCommitGate: undefined,
      stateCommitted: false,
      retainedBlocks: [],
      sizeExpiredBlocks: [],
      hasRetainedBlockedBlocks: false,
      blockedRetainedWindows: new Set(),
      retainedBlockUlids: new Set(),
      sizeExpiredBlockUlids: new Set(),
      retainedWalSamples: [],
      retainedSnapshotSlots: new Uint8Array(0),
      retainedSnapshotSampleCount: 0,
      retainedCatchupKeys: new Set(),
      earliestRetainedWalBlockEnd: undefined,
      walSnapshotReplacementNeeded: false,
      walSamplesStagedThroughLength: walSamplesSnapshotLength,
      catchupPreservesSnapshot: false,
      catchupWalSampleCount: walSamplesSnapshotLength,
      compactionParentsByMinTime: new Map(),
      walSampleIndexesByRewriteWindow: undefined,
    };
  }

  async prepareBlockRewritePlan(state: BlockCompactionState): Promise<void> {
    await mkdir(this.runtime.state.blockDirectory, { recursive: true });
    await this.collectBlockWindowRanges(state);
    await sortCooperatively(state.blockWindowRanges, (left, right) => left.firstMinTime - right.firstMinTime
      || left.lastMinTime - right.lastMinTime
      || left.block.meta.ulid.localeCompare(right.block.meta.ulid));
    const entries: PrometheusBlockIntervalEntry[] = state.existingBlocks.map((block, order) => ({ block, order }));
    const unordered = entries.some((entry, index) => index > 0
      && entries[index - 1]!.block.meta.minTime > entry.block.meta.minTime);
    if (unordered) {
      await sortCooperatively(entries, (left, right) => left.block.meta.minTime - right.block.meta.minTime
        || left.order - right.order);
    }
    state.blockIntervalIndex = new PrometheusBlockIntervalIndex(entries);
    await this.preserveFailedOverlappingRanges(state);
    state.deletionMatcherGroups = await this.groupCompactionDeletions(state);
  }

  async collectBlockWindowRanges(state: BlockCompactionState): Promise<void> {
    for (const block of state.existingBlocks) {
      const firstRange = blockTimeRange(block.meta.minTime, this.runtime.state.blockDurationMs);
      const lastRange = blockTimeRange(block.meta.maxTime - 1, this.runtime.state.blockDurationMs);
      if (!firstRange || !lastRange) {
        const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
        if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
        let fullyDeleted = true;
        for await (const series of iteratePrometheusBlockIndexSeries(index)) {
          if (this.isSeriesFullyDeleted(series, state.deletionsSnapshot)) {continue;}
          fullyDeleted = false;
          break;
        }
        if (!fullyDeleted) {state.blockedBlockUlids.add(block.meta.ulid);}
        continue;
      }
      state.blockWindowRanges.push({ block, firstMinTime: firstRange.minTime, lastMinTime: lastRange.minTime });
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
  }

  isSeriesFullyDeleted(
    series: Readonly<{ labels: PrometheusBlock['series'][number]['labels']; minTime: number; maxTime: number }>,
    deletions: BlockCompactionState['deletionsSnapshot'],
  ): boolean {
    return matchingDeletions(deletions, series.labels).some((deletion) =>
      deletion.start <= series.minTime && deletion.end >= series.maxTime);
  }

  async preserveFailedOverlappingRanges(state: BlockCompactionState): Promise<void> {
    let group: typeof state.blockWindowRanges = [];
    let end: number | undefined;
    let hasFailedBlock = false;
    const preserve = async (): Promise<void> => {
      if (!hasFailedBlock) {return;}
      for (const entry of group) {
        state.blockedBlockUlids.add(entry.block.meta.ulid);
        await this.addBlockedWindowRange(state, entry.firstMinTime, entry.lastMinTime);
      }
    };
    for (const entry of state.blockWindowRanges) {
      if (end !== undefined && entry.firstMinTime > end) {
        await preserve();
        group = [];
        end = undefined;
        hasFailedBlock = false;
      }
      group.push(entry);
      end = Math.max(end ?? entry.lastMinTime, entry.lastMinTime);
      hasFailedBlock ||= entry.block.meta.compaction.failed === true;
    }
    await preserve();
  }

  async addBlockedWindowRange(
    state: BlockCompactionState,
    firstMinTime: number,
    lastMinTime: number,
  ): Promise<void> {
    for (let minTime = firstMinTime; minTime <= lastMinTime;) {
      state.blockedCompactionWindows.add(minTime);
      if (state.shouldYield()) {await yieldToEventLoop();}
      const nextMinTime = minTime + this.runtime.state.blockDurationMs;
      if (!Number.isSafeInteger(nextMinTime) || nextMinTime <= minTime) {break;}
      minTime = nextMinTime;
    }
  }

  async groupCompactionDeletions(state: BlockCompactionState): Promise<DeletionMatcherGroup[]> {
    const groupsByKey = new Map<string, DeletionMatcherGroup>();
    for (const deletion of state.deletionsSnapshot) {
      const groupsInDeletion = new Set<DeletionMatcherGroup>();
      for (const matchers of deletion.matchers) {
        const group = this.getDeletionMatcherGroup(
          groupsByKey, matchers, deletion.seriesKey,
        );
        if (!groupsInDeletion.has(group)) {
          group.ranges.push({ start: deletion.start, end: deletion.end });
          groupsInDeletion.add(group);
        }
        if (state.shouldYield()) {await yieldToEventLoop();}
      }
    }
    const groups = [...groupsByKey.values()];
    for (const group of groups) {await this.mergeDeletionMatcherRanges(group, state);}
    return groups;
  }

  getDeletionMatcherGroup(
    groupsByKey: Map<string, DeletionMatcherGroup>,
    matchers: DeletionMatcherGroup['matchers'],
    seriesKey?: string,
  ): DeletionMatcherGroup {
    const key = JSON.stringify([
      seriesKey,
      matchers.map(({ name, operator, value }) => [name, operator, value]),
    ]);
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        matchers, ranges: [], ...(seriesKey === undefined ? {} : { seriesKey }),
      };
      groupsByKey.set(key, group);
    }
    return group;
  }

  async mergeDeletionMatcherRanges(group: DeletionMatcherGroup, state: BlockCompactionState): Promise<void> {
    if (group.ranges.length > 1) {
      await sortCooperatively(group.ranges, (left, right) => left.start - right.start || left.end - right.end);
    }
    const merged: DeletionMatcherRange[] = [];
    for (const range of group.ranges) {
      const previous = merged.at(-1);
      const adjacent = previous !== undefined
        && previous.end < Number.MAX_SAFE_INTEGER
        && range.start === previous.end + 1;
      if (previous && (range.start <= previous.end || adjacent)) {
        merged[merged.length - 1] = { start: previous.start, end: Math.max(previous.end, range.end) };
      } else {
        merged.push(range);
      }
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    group.ranges = merged;
  }

  async applyCompactionDeletions(state: BlockCompactionState): Promise<void> {
    let processedBlockWindows = 0;
    for (const block of state.existingBlocks) {
      await this.applyBlockDeletionGroups(state, block);
      processedBlockWindows += block.meta.stats.numSeries;
      if (processedBlockWindows % 512 === 0) {await yieldToEventLoop();}
    }
  }

  async applyBlockDeletionGroups(state: BlockCompactionState, block: PrometheusBlock): Promise<void> {
    const aligned = isBlockAlignedToBase(block, this.runtime.state.blockDurationMs);
    if (!aligned) {addBlockWindowsToRewrite(block, state.windowsToRewrite, this.runtime.state.blockDurationMs);}
    const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
    if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
    const activeGroups = await this.activeDeletionGroupsForBlock(state, block);
    if (activeGroups.length === 0) {return;}
    let blockHasDeletion = false;
    const scopedGroups = new Map<string, DeletionMatcherGroup[]>();
    const unscopedGroups: DeletionMatcherGroup[] = [];
    for (const group of activeGroups) {
      if (group.seriesKey === undefined) {unscopedGroups.push(group); continue;}
      const groups = scopedGroups.get(group.seriesKey) ?? [];
      groups.push(group);
      scopedGroups.set(group.seriesKey, groups);
    }
    if (scopedGroups.size > 0) {
      for await (const series of iteratePrometheusBlockIndexSeries(index)) {
        const groups = scopedGroups.get(
          labelsFingerprint(series.labels),
        ) ?? [];
        for (const group of groups) {
          const deleted = await this.markDeletedSeriesWindows(
            state, block, group, series,
          );
          if (deleted) {
            blockHasDeletion = true;
          }
        }
        if (state.shouldYield()) {await yieldToEventLoop();}
      }
    }
    await visitPrometheusBlockSeriesByMatcherSets(
      block.directory,
      index,
      unscopedGroups.map(({ matchers }) => matchers),
      async (series, matcherSetIndex) => {
        const group = unscopedGroups[matcherSetIndex]!;
        if (await this.markDeletedSeriesWindows(state, block, group, series)) {
          blockHasDeletion = true;
        }
        return false;
      },
    );
    if (blockHasDeletion && !isSingleAlignedBlock(block, this.runtime.state.blockDurationMs)) {
      addBlockWindowsToRewrite(block, state.windowsToRewrite, this.runtime.state.blockDurationMs);
    }
  }

  async activeDeletionGroupsForBlock(
    state: BlockCompactionState,
    block: PrometheusBlock,
  ): Promise<DeletionMatcherGroup[]> {
    const active: DeletionMatcherGroup[] = [];
    const blockLastTimestamp = block.meta.maxTime - 1;
    for (const group of state.deletionMatcherGroups) {
      const first = await this.firstDeletionRangeAtOrAfter(group.ranges, block.meta.minTime, state);
      let end = first;
      while (end < group.ranges.length && group.ranges[end]!.start <= blockLastTimestamp) {
        end += 1;
        if (state.shouldYield()) {await yieldToEventLoop();}
      }
      if (end > first) {
        active.push({ ...group, ranges: group.ranges.slice(first, end) });
      }
    }
    return active;
  }

  async firstDeletionRangeAtOrAfter(
    ranges: readonly DeletionMatcherRange[],
    timestamp: number,
    state: BlockCompactionState,
  ): Promise<number> {
    let low = 0;
    let high = ranges.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (ranges[middle]!.end < timestamp) {low = middle + 1;}
      else {high = middle;}
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    return low;
  }

  async markDeletedSeriesWindows(
    state: BlockCompactionState,
    block: PrometheusBlock,
    group: DeletionMatcherGroup,
    series: Readonly<{ labels: PrometheusBlock['series'][number]['labels']; minTime: number; maxTime: number }>,
  ): Promise<boolean> {
    const first = await this.firstDeletionRangeAtOrAfter(group.ranges, series.minTime, state);
    let deleted = false;
    for (let rangeIndex = first; rangeIndex < group.ranges.length; rangeIndex += 1) {
      const range = group.ranges[rangeIndex]!;
      if (range.start > series.maxTime) {break;}
      const firstTimestamp = Math.max(range.start, series.minTime, block.meta.minTime);
      const lastTimestamp = Math.min(range.end, series.maxTime, block.meta.maxTime - 1);
      if (firstTimestamp > lastTimestamp) {continue;}
      deleted = true;
      const firstRange = blockTimeRange(firstTimestamp, this.runtime.state.blockDurationMs);
      const lastRange = blockTimeRange(lastTimestamp, this.runtime.state.blockDurationMs);
      if (!firstRange || !lastRange) {continue;}
      await this.addRewriteWindowRange(state, firstRange.minTime, lastRange.minTime);
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    return deleted;
  }

  async addRewriteWindowRange(
    state: BlockCompactionState,
    firstMinTime: number,
    lastMinTime: number,
  ): Promise<void> {
    for (let minTime = firstMinTime; minTime <= lastMinTime;) {
      state.windowsToRewrite.add(minTime);
      if (state.shouldYield()) {await yieldToEventLoop();}
      const nextMinTime = minTime + this.runtime.state.blockDurationMs;
      if (!Number.isSafeInteger(nextMinTime) || nextMinTime <= minTime) {break;}
      minTime = nextMinTime;
    }
  }


}
