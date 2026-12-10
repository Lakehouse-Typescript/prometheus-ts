import type { DatabaseCompactLargerContext } from '../runtime.js';
import { open } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { join } from 'node:path';
import { labelsFingerprint } from '../../../model/labels.js';
import { samplesEqual, type TimeSeries } from '../../../model/sample.js';
import {
  readPrometheusBlockIndex,
  readPrometheusBlockSelections,
  writeStoredPrometheusBlock,
  type PrometheusBlock,
  type PrometheusBlockParent,
} from '../../prometheus-block.js';
import { sortByTimestamp, sortCooperatively } from '../../../util/sort.js';
import { prometheusBlockRanges } from '../compaction-helpers.js';
import { type MutableSeries, blockWithoutSeries } from '../early.js';
import { DuplicateSampleError, directoryByteSize } from '../options.js';

type LargerCompactionState = {
  blockRanges: readonly number[];
  safeFrontier: number;
  retentionCutoff: number | undefined;
  blocksToPromote: PrometheusBlock[];
  createdBlocks: PrometheusBlock[];
  replacedBlockUlids: Set<string>;
  shouldYield: () => boolean;
};

type PromotionCandidateGroups = {
  highTime: number | undefined;
  groups: Map<number, PrometheusBlock[]>;
};

type PromotionRange = Readonly<{ minTime: number; maxTime: number }>;

export class DatabaseCompactLargerService {
  constructor(private readonly runtime: DatabaseCompactLargerContext) {}
  async compactLargerBlocks(includeSeries: boolean): Promise<readonly PrometheusBlock[]> {
    const state = this.createLargerCompactionState();
    if (!state) {return Object.freeze([]);}
    try {
      for (const targetDuration of state.blockRanges.slice(1)) {
        await this.promoteTargetDuration(state, targetDuration, includeSeries);
      }
      return await this.finishLargerCompaction(state);
    } catch (error) {
      await this.recoverLargerCompaction();
      this.runtime.state.maintenanceNeeded = true;
      throw error;
    }
  }

  createLargerCompactionState(): LargerCompactionState | undefined {
    const blockRanges = prometheusBlockRanges(this.runtime.state.blockDurationMs, this.runtime.state.maxBlockDurationMs);
    if (blockRanges.length < 2 || this.runtime.state.blocks.length < 2 || this.runtime.state.latestTimestamp === undefined) {return undefined;}
    const safeFrontierValue = this.runtime.state.latestTimestamp - this.runtime.state.outOfOrderTimeWindowMs;
    return {
      blockRanges,
      safeFrontier: Number.isSafeInteger(safeFrontierValue) ? safeFrontierValue : Number.MIN_SAFE_INTEGER,
      retentionCutoff: this.runtime.state.retentionDurationMs === 0
        ? undefined
        : Math.max(Number.MIN_SAFE_INTEGER, this.runtime.state.latestTimestamp - this.runtime.state.retentionDurationMs),
      blocksToPromote: [...this.runtime.state.blocks],
      createdBlocks: [],
      replacedBlockUlids: new Set(),
      shouldYield: this.createLargerYieldCheck(),
    };
  }

  createLargerYieldCheck(): () => boolean {
    let processedWorkUnits = 0;
    return () => {
      processedWorkUnits += 1;
      return processedWorkUnits % 4_096 === 0;
    };
  }

  async promoteTargetDuration(
    state: LargerCompactionState,
    targetDuration: number,
    includeSeries: boolean,
  ): Promise<void> {
    const candidates = await this.groupPromotionCandidates(state, targetDuration);
    await this.promoteTargetGroups(state, targetDuration, candidates, includeSeries);
  }

  async groupPromotionCandidates(
    state: LargerCompactionState,
    targetDuration: number,
  ): Promise<PromotionCandidateGroups> {
    const candidates = [...state.blocksToPromote];
    await sortCooperatively(candidates, comparePrometheusBlocks);
    candidates.pop();
    const highTime = candidates.at(-1)?.meta.minTime;
    const groups = new Map<number, PrometheusBlock[]>();
    for (const block of candidates) {
      this.addPromotionCandidate(state, groups, block, targetDuration);
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    return { highTime, groups };
  }

  addPromotionCandidate(
    state: LargerCompactionState,
    groups: Map<number, PrometheusBlock[]>,
    block: PrometheusBlock,
    targetDuration: number,
  ): void {
    const duration = block.meta.maxTime - block.meta.minTime;
    if (duration <= 0 || duration >= targetDuration || block.meta.compaction.failed) {return;}
    const targetMinTime = Math.floor(block.meta.minTime / targetDuration) * targetDuration;
    const targetMaxTime = targetMinTime + targetDuration;
    if (!Number.isSafeInteger(targetMinTime) || !Number.isSafeInteger(targetMaxTime)
      || block.meta.minTime < targetMinTime || block.meta.maxTime > targetMaxTime) {return;}
    const targetBlocks = groups.get(targetMinTime) ?? [];
    targetBlocks.push(block);
    groups.set(targetMinTime, targetBlocks);
  }

  async promoteTargetGroups(
    state: LargerCompactionState,
    targetDuration: number,
    candidates: PromotionCandidateGroups,
    includeSeries: boolean,
  ): Promise<void> {
    const groups = [...candidates.groups];
    await sortCooperatively(groups, ([left], [right]) => left - right);
    const createdAtLevel: PrometheusBlock[] = [];
    const parentsAtLevel = new Set<string>();
    for (const [targetMinTime, targetBlocks] of groups) {
      const block = await this.promoteTargetGroup(state, targetMinTime, targetDuration, targetBlocks, candidates.highTime, includeSeries);
      if (!block) {continue;}
      createdAtLevel.push(block);
      for (const parent of targetBlocks) {
        parentsAtLevel.add(parent.meta.ulid);
        state.replacedBlockUlids.add(parent.meta.ulid);
      }
    }
    if (createdAtLevel.length > 0) {this.replacePromotedBlocks(state, parentsAtLevel, createdAtLevel);}
  }

  async promoteTargetGroup(
    state: LargerCompactionState,
    targetMinTime: number,
    targetDuration: number,
    targetBlocks: PrometheusBlock[],
    highTime: number | undefined,
    includeSeries: boolean,
  ): Promise<PrometheusBlock | undefined> {
    await sortCooperatively(targetBlocks, comparePrometheusBlocks);
    const range = await this.promotionRange(targetMinTime, targetDuration, targetBlocks);
    if (!range || !this.isPromotionEligible(state, range, targetMinTime, targetDuration, targetBlocks, highTime)) {return undefined;}
    const seriesByFingerprint = await this.readPromotionSeries(state, targetBlocks, range);
    if (seriesByFingerprint.size === 0) {return undefined;}
    const series = await this.buildPromotedSeries(state, seriesByFingerprint);
    const block = await this.writePromotedBlock(targetBlocks, range, series);
    const resultBlock = includeSeries ? block : blockWithoutSeries(block);
    state.createdBlocks.push(resultBlock);
    return resultBlock;
  }

  async promotionRange(
    targetMinTime: number,
    targetDuration: number,
    blocks: PrometheusBlock[],
  ): Promise<PromotionRange | undefined> {
    if (!Number.isSafeInteger(targetMinTime + targetDuration) || blocks.length < 2) {return undefined;}
    await sortCooperatively(blocks, comparePrometheusBlocks);
    let minTime = Number.MAX_SAFE_INTEGER;
    let maxTime = Number.MIN_SAFE_INTEGER;
    for (const block of blocks) {
      minTime = Math.min(minTime, block.meta.minTime);
      maxTime = Math.max(maxTime, block.meta.maxTime);
    }
    return { minTime, maxTime };
  }

  isPromotionEligible(
    state: LargerCompactionState,
    range: PromotionRange,
    targetMinTime: number,
    targetDuration: number,
    blocks: readonly PrometheusBlock[],
    highTime: number | undefined,
  ): boolean {
    const spansTargetRange = range.minTime === targetMinTime && range.maxTime === targetMinTime + targetDuration;
    const isOlderRange = highTime !== undefined && range.maxTime <= highTime;
    return (spansTargetRange || isOlderRange)
      && range.maxTime <= state.safeFrontier
      && (state.retentionCutoff === undefined || range.maxTime > state.retentionCutoff)
      && blocks.length > 1;
  }

  async readPromotionSeries(
    state: LargerCompactionState,
    blocks: readonly PrometheusBlock[],
    range: PromotionRange,
  ): Promise<Map<string, MutableSeries>> {
    const releases = blocks.map((block) => this.runtime.storageState.acquireBlockReadLease(block.meta.ulid));
    const grouped = new Map<string, MutableSeries>();
    try {
      for (const block of blocks) {await this.collectPromotionBlockSeries(state, block, range, grouped);}
    } finally {
      for (const release of releases) {release();}
    }
    return grouped;
  }

  async collectPromotionBlockSeries(
    state: LargerCompactionState,
    block: PrometheusBlock,
    range: PromotionRange,
    grouped: Map<string, MutableSeries>,
  ): Promise<void> {
    const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
    if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
    const series = await readPrometheusBlockSelections(block.directory, index, [
      { matchers: [], ranges: [{ minTime: range.minTime, maxTime: range.maxTime - 1 }] },
    ]);
    for (const item of series) {
      await this.appendPromotedSamples(state, grouped, item);
    }
  }

  async appendPromotedSamples(
    state: LargerCompactionState,
    grouped: Map<string, MutableSeries>,
    item: TimeSeries,
  ): Promise<void> {
    const fingerprint = labelsFingerprint(item.labels);
    let candidate = grouped.get(fingerprint);
    for (const sample of item.samples) {
      if (!this.runtime.storageState.isDeleted(sample)) {
        candidate ??= { labels: item.labels, samples: [] };
        candidate.samples.push(sample);
      }
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    if (candidate) {grouped.set(fingerprint, candidate);}
  }

  async buildPromotedSeries(
    state: LargerCompactionState,
    grouped: Map<string, MutableSeries>,
  ): Promise<TimeSeries[]> {
    const result: TimeSeries[] = [];
    for (const candidate of grouped.values()) {
      await sortByTimestamp(candidate.samples);
      await this.removeDuplicatePromotedSamples(state, candidate.samples);
      result.push(Object.freeze({ labels: candidate.labels, samples: Object.freeze(candidate.samples) }));
    }
    grouped.clear();
    return result;
  }

  async removeDuplicatePromotedSamples(state: LargerCompactionState, samples: MutableSeries['samples']): Promise<void> {
    let uniqueCount = 0;
    for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex += 1) {
      const sample = samples[sampleIndex]!;
      const previous = uniqueCount === 0 ? undefined : samples[uniqueCount - 1];
      if (previous?.timestamp === sample.timestamp) {
        if (!samplesEqual(previous, sample)) {throw new DuplicateSampleError(sample);}
      } else {
        samples[uniqueCount] = sample;
        uniqueCount += 1;
      }
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    samples.length = uniqueCount;
  }

  async writePromotedBlock(
    targetBlocks: readonly PrometheusBlock[],
    range: PromotionRange,
    series: readonly TimeSeries[],
  ): Promise<PrometheusBlock> {
    const parents = this.promotionParents(targetBlocks);
    const sources = this.promotionSources(targetBlocks);
    const hints = this.sharedPromotionHints(targetBlocks);
    const block = await writeStoredPrometheusBlock(this.runtime.state.blockDirectory, series, {
      timeRange: range,
      parents,
      compactionLevel: targetBlocks.reduce((level, parent) => Math.max(level, parent.meta.compaction.level), 1) + 1,
      sources: [...sources].sort(),
      ...(hints.length === 0 ? {} : { hints }),
    });
    this.runtime.state.blockIndexes.set(block.meta.ulid, await readPrometheusBlockIndex(block.directory, { lazySeries: true }));
    this.runtime.state.blockSizeBytesByUlid.set(block.meta.ulid, await directoryByteSize(block.directory));
    return block;
  }

  promotionParents(blocks: readonly PrometheusBlock[]): PrometheusBlockParent[] {
    return blocks
      .map(({ meta }) => Object.freeze({ ulid: meta.ulid, minTime: meta.minTime, maxTime: meta.maxTime }))
      .sort((left, right) => left.ulid.localeCompare(right.ulid));
  }

  promotionSources(blocks: readonly PrometheusBlock[]): Set<string> {
    const sources = new Set<string>();
    for (const block of blocks) {
      const parentSources = block.meta.compaction.sources;
      for (const source of parentSources.length > 0 ? parentSources : [block.meta.ulid]) {sources.add(source);}
    }
    return sources;
  }

  sharedPromotionHints(blocks: readonly PrometheusBlock[]): readonly string[] {
    const parentHints = blocks[0]?.meta.compaction.hints ?? [];
    return parentHints.filter((hint) => blocks.every((block) => block.meta.compaction.hints?.includes(hint) ?? false));
  }

  replacePromotedBlocks(
    state: LargerCompactionState,
    parentsAtLevel: ReadonlySet<string>,
    createdAtLevel: readonly PrometheusBlock[],
  ): void {
    state.blocksToPromote = state.blocksToPromote.filter((block) => !parentsAtLevel.has(block.meta.ulid));
    state.blocksToPromote.push(...createdAtLevel);
  }

  async finishLargerCompaction(state: LargerCompactionState): Promise<readonly PrometheusBlock[]> {
    if (state.createdBlocks.length === 0) {return Object.freeze([]);}
    this.runtime.storageState.installBlockState(await this.runtime.storageState.prepareBlockState(state.blocksToPromote));
    await this.removePromotedParentDirectories(state.replacedBlockUlids);
    return Object.freeze(state.createdBlocks);
  }

  async removePromotedParentDirectories(replacedUlids: ReadonlySet<string>): Promise<void> {
    const paths = [...replacedUlids].map((ulid) => join(this.runtime.state.blockDirectory, ulid));
    const cleanup = await Promise.allSettled(paths.map((path) => this.runtime.storageState.removeObsoleteBlockPath(path)));
    const errors = cleanup.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length > 0) {throw new AggregateError(errors, 'Unable to remove compacted TSDB blocks');}
    const directory = await open(this.runtime.state.blockDirectory, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  async recoverLargerCompaction(): Promise<void> {
    try {
      const blocks = await this.runtime.storageState.readBlocks();
      await this.runtime.storageState.setBlocks(blocks, { rebuildBlockSeriesFingerprints: true });
    } catch {
      return;
    }
  }
}

function comparePrometheusBlocks(left: PrometheusBlock, right: PrometheusBlock): number {
  return left.meta.minTime - right.meta.minTime
    || left.meta.maxTime - right.meta.maxTime
    || left.meta.ulid.localeCompare(right.meta.ulid);
}
