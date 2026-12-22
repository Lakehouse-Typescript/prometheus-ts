import type { DatabaseCompactCandidateContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsFingerprint } from '../../../model/labels.js';
import type { PrometheusBlock } from '../../prometheus-block.js';
import {
  seriesTimestampKey,
  blockTimeRange,
  type PrometheusBlockIntervalEntry,
  isBlockAlignedToBase,
  addBlockWindowsToRewrite,
  isSingleAlignedBlock,
  compactionSampleKey,
  blockHasRewriteWindow,
} from '../compaction-helpers.js';
import type { CompactionCandidateSeries } from '../early.js';
import type { BlockCompactionState } from '../compaction-state.js';

export class DatabaseCompactCandidateService {
  constructor(private readonly runtime: DatabaseCompactCandidateContext) {}
  async collectHeadCompactionCandidates(state: BlockCompactionState): Promise<void> {
    if (state.existingBlocks.length > 0) {
      const persisted = await this.runtime.headRead.findPersistedHeadSamples(
        state.compactionSampleIndexes, state.walSamplesReference,
      );
      for (const { sample, blockUlids } of persisted.values()) {
        state.blockUlidsBySampleKey.set(
          compactionSampleKey(sample, state.walSamplesReference), blockUlids,
        );
        if (state.shouldYield()) {await yieldToEventLoop();}
      }
      persisted.clear();
    }
    state.blocksBeingRewritten = new Set(state.existingBlocks
      .filter((block) => !isBlockAlignedToBase(block, this.runtime.state.blockDurationMs)
        || blockHasRewriteWindow(block, state.windowsToRewrite, this.runtime.state.blockDurationMs))
      .map((block) => block.meta.ulid));
    if (state.latestTimestamp === undefined) {return;}
    await this.addUnpersistedHeadCandidates(state);
  }

  async addUnpersistedHeadCandidates(state: BlockCompactionState): Promise<void> {
    const cache: CandidateBlockCache = { byTimestamp: new Map(), references: 0 };
    const safeTimestamp = state.latestTimestamp! - this.runtime.state.outOfOrderTimeWindowMs;
    const safeFrontier = Number.isSafeInteger(safeTimestamp) ? safeTimestamp : Number.MIN_SAFE_INTEGER;
    for (const sampleIndex of state.compactionSampleIndexes) {
      const seriesId = state.walSamplesReference.seriesIdAt(sampleIndex);
      if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
      const timestamp = state.walSamplesReference.timestampAt(sampleIndex)!;
      const labels = state.walSamplesReference.labelsForSeriesId(seriesId);
      if (!labels) {throw new Error(`Missing TSDB head labels for series ${seriesId}`);}
      if (state.shouldYield()) {await yieldToEventLoop();}
      const range = blockTimeRange(timestamp, this.runtime.state.blockDurationMs);
      if (!range || range.maxTime > safeFrontier || state.blockedCompactionWindows.has(range.minTime)) {continue;}
      if (state.blockUlidsBySampleKey.has(seriesTimestampKey(seriesId, timestamp))) {continue;}
      const coveringBlocks = state.existingBlocks.length === 0
        ? []
        : await this.coveringBlocksForCandidate(state, cache, timestamp);
      if (coveringBlocks.length > 0) {
        for (const block of coveringBlocks) {
          addBlockWindowsToRewrite(block, state.windowsToRewrite, this.runtime.state.blockDurationMs);
          state.blocksBeingRewritten.add(block.meta.ulid);
        }
        continue;
      }
      const group = state.candidates.get(range.minTime) ?? new Map<string, CompactionCandidateSeries>();
      const key = labelsFingerprint(labels);
      const series = group.get(key) ?? { labels, headSampleIndexes: [] };
      if (!('headSampleIndexes' in series)) {
        throw new Error('Unexpected rewritten TSDB candidate');
      }
      series.headSampleIndexes.push(sampleIndex);
      group.set(key, series);
      state.candidates.set(range.minTime, group);
    }
    cache.byTimestamp.clear();
  }

  async coveringBlocksForCandidate(
    state: BlockCompactionState,
    cache: CandidateBlockCache,
    timestamp: number,
  ): Promise<PrometheusBlock[]> {
    const cached = cache.byTimestamp.get(timestamp);
    if (cache.byTimestamp.has(timestamp)) {
      cache.byTimestamp.delete(timestamp);
      cache.byTimestamp.set(timestamp, cached ?? null);
      return (cached ?? state.existingBlocks).filter((block) =>
        !state.blocksBeingRewritten.has(block.meta.ulid)
        && timestamp >= block.meta.minTime
        && timestamp < block.meta.maxTime);
    }
    const allCovering: PrometheusBlock[] = [];
    const available: PrometheusBlock[] = [];
    let exceedsCacheBudget = false;
    await state.blockIntervalIndex.forEachCovering(timestamp, (block) => {
      if (!(timestamp >= block.meta.minTime && timestamp < block.meta.maxTime)) {return;}
      if (allCovering.length < maxCachedCandidateBlockReferences) {allCovering.push(block);}
      else {exceedsCacheBudget = true;}
      if (!state.blocksBeingRewritten.has(block.meta.ulid)) {available.push(block);}
    });
    if (exceedsCacheBudget) {
      this.evictCandidateBlockTimestamps(cache);
      cache.byTimestamp.set(timestamp, null);
    } else {
      this.evictCandidateBlocksToFit(cache, allCovering.length);
      cache.byTimestamp.set(timestamp, allCovering);
      cache.references += allCovering.length;
    }
    return available;
  }

  evictCandidateBlockTimestamps(cache: CandidateBlockCache): void {
    while (cache.byTimestamp.size >= maxCachedCandidateBlockTimestamps) {this.evictOldestCandidateBlockTimestamp(cache);}
  }

  evictCandidateBlocksToFit(cache: CandidateBlockCache, newCount: number): void {
    while (cache.byTimestamp.size >= maxCachedCandidateBlockTimestamps
      || cache.references + newCount > maxCachedCandidateBlockReferences) {
      this.evictOldestCandidateBlockTimestamp(cache);
    }
  }

  evictOldestCandidateBlockTimestamp(cache: CandidateBlockCache): void {
    const oldest = cache.byTimestamp.keys().next();
    if (oldest.done) {return;}
    const blocks = cache.byTimestamp.get(oldest.value);
    if (blocks) {cache.references -= blocks.length;}
    cache.byTimestamp.delete(oldest.value);
  }

  async expandBlockRewriteWindows(state: BlockCompactionState): Promise<void> {
    const pending = [...state.windowsToRewrite];
    const expanded = new Uint8Array(state.existingBlocks.length);
    for (let windowIndex = 0; windowIndex < pending.length; windowIndex += 1) {
      const range = blockTimeRange(pending[windowIndex]!, this.runtime.state.blockDurationMs);
      if (range) {
        await state.blockIntervalIndex.forEachOverlappingRange(range.minTime, range.maxTime, (entry) => {
          this.expandOverlappingBlockRewrite(state, pending, expanded, entry);
        });
      }
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    for (const minTime of state.blockedCompactionWindows) {
      state.windowsToRewrite.delete(minTime);
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    await this.indexWalSamplesByRewriteWindow(state);
  }

  expandOverlappingBlockRewrite(
    state: BlockCompactionState,
    pending: number[],
    expanded: Uint8Array,
    entry: PrometheusBlockIntervalEntry,
  ): void {
    const { block, order } = entry;
    if (state.blockedBlockUlids.has(block.meta.ulid)
      || expanded[order] === 1
      || isSingleAlignedBlock(block, this.runtime.state.blockDurationMs)) {return;}
    const firstRange = blockTimeRange(block.meta.minTime, this.runtime.state.blockDurationMs);
    const lastRange = blockTimeRange(block.meta.maxTime - 1, this.runtime.state.blockDurationMs);
    if (!firstRange || !lastRange) {return;}
    expanded[order] = 1;
    addBlockWindowsToRewrite(block, state.windowsToRewrite, this.runtime.state.blockDurationMs, (minTime) => pending.push(minTime));
  }

  async indexWalSamplesByRewriteWindow(state: BlockCompactionState): Promise<void> {
    if (state.windowsToRewrite.size < 4 || state.windowsToRewrite.size > maxIndexedRewriteWindowCount) {return;}
    const counts = new Map<number, number>();
    let indexedCount = 0;
    for (const sampleIndex of state.compactionSampleIndexes) {
      const range = blockTimeRange(state.walSamplesReference.timestampAt(sampleIndex)!, this.runtime.state.blockDurationMs);
      if (range && state.windowsToRewrite.has(range.minTime)) {
        indexedCount += 1;
        if (indexedCount > maxIndexedRewriteSampleCount) {return;}
        counts.set(range.minTime, (counts.get(range.minTime) ?? 0) + 1);
      }
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    const byWindow = new Map<number, { sampleIndexes: Float64Array; nextIndex: number }>();
    for (const [minTime, count] of counts) {byWindow.set(minTime, { sampleIndexes: new Float64Array(count), nextIndex: 0 });}
    counts.clear();
    for (const sampleIndex of state.compactionSampleIndexes) {
      const range = blockTimeRange(state.walSamplesReference.timestampAt(sampleIndex)!, this.runtime.state.blockDurationMs);
      const window = range ? byWindow.get(range.minTime) : undefined;
      if (window) {
        window.sampleIndexes[window.nextIndex] = sampleIndex;
        window.nextIndex += 1;
      }
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    state.walSampleIndexesByRewriteWindow = byWindow;
  }


}

type CandidateBlockCache = {
  byTimestamp: Map<number, readonly PrometheusBlock[] | null>;
  references: number;
};
const maxCachedCandidateBlockTimestamps = 64;
const maxCachedCandidateBlockReferences = 16_384;
const maxIndexedRewriteSampleCount = 2_097_152;
const maxIndexedRewriteWindowCount = 4_096;
