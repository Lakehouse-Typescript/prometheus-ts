import type { DatabaseCompactWriteContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { TimeSeries } from '../../../model/sample.js';
import { readPrometheusBlockIndex, writeStoredPrometheusBlock, type PrometheusBlock, type PrometheusBlockMeta, type PrometheusBlockParent } from '../../prometheus-block.js';
import { sortByTimestamp, sortCooperatively } from '../../../util/sort.js';
import { directoryByteSize } from '../options.js';
import { blockTimeRange, isBlockAlignedToBase, blockHasRewriteWindow, compactionSampleKey, seriesTimestampKey, type CompactionSampleKey } from '../compaction-helpers.js';
import { addBlockUlid, addReplacedBlockUlids, blockWithoutSeries, type CompactionCandidateSeries } from '../early.js';
import type { BlockCompactionState } from '../compaction-state.js';

export class DatabaseCompactWriteService {
  constructor(private readonly runtime: DatabaseCompactWriteContext) {}
  prepareCompactionRetention(state: BlockCompactionState): void {
    let projectedNewestBlockTime = state.existingBlocks.reduce(
      (latest, block) => Math.max(latest, block.meta.maxTime),
      Number.MIN_SAFE_INTEGER,
    );
    for (const minTime of state.candidates.keys()) {
      const range = blockTimeRange(minTime, this.runtime.state.blockDurationMs)!;
      projectedNewestBlockTime = Math.max(projectedNewestBlockTime, range.maxTime);
    }
    state.retentionCutoff = this.runtime.state.retentionDurationMs === 0 || projectedNewestBlockTime === Number.MIN_SAFE_INTEGER
      ? undefined
      : Math.max(Number.MIN_SAFE_INTEGER, projectedNewestBlockTime - this.runtime.state.retentionDurationMs);
    state.replacedBlockUlids = new Set(state.existingBlocks
      .filter((block) => !state.blockedBlockUlids.has(block.meta.ulid)
        && (!isBlockAlignedToBase(block, this.runtime.state.blockDurationMs)
          || blockHasRewriteWindow(block, state.windowsToRewrite, this.runtime.state.blockDurationMs)))
      .map((block) => block.meta.ulid));
    state.existingBlockMetadataByUlid = new Map(state.existingBlocks.map((block) => [block.meta.ulid, block.meta]));
  }

  async writeCompactionCandidateBlocks(state: BlockCompactionState): Promise<void> {
    for (const [minTime, seriesByKey] of state.candidates) {
      const parents = this.collectCandidateParents(state, seriesByKey);
      if (parents.length > 0) {state.compactionParentsByMinTime.set(minTime, Object.freeze(parents));}
    }
    state.sourceBlockUlidsByRewrittenSampleKey.clear();
    const candidateWindowMinTimes = [...state.candidates.keys()];
    await sortCooperatively(candidateWindowMinTimes, (left, right) => left - right);
    for (const minTime of candidateWindowMinTimes) {
      const seriesByKey = state.candidates.get(minTime);
      if (seriesByKey) {await this.writeCandidateWindow(state, minTime, seriesByKey);}
    }
  }

  collectCandidateParents(
    state: BlockCompactionState,
    seriesByKey: Map<string, CompactionCandidateSeries>,
  ): PrometheusBlockParent[] {
    const parentUlids = new Set<string>();
    for (const { samples, sampleIndexes } of seriesByKey.values()) {
      for (const sample of samples) {
        const key = compactionSampleKey(sample, state.walSamplesReference);
        this.addCandidateParent(state, key, parentUlids);
      }
      for (const sampleIndex of sampleIndexes) {
        const seriesId = state.walSamplesReference.seriesIdAt(sampleIndex);
        if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
        const timestamp = state.walSamplesReference.timestampAt(sampleIndex)!;
        this.addCandidateParent(state, seriesTimestampKey(seriesId, timestamp), parentUlids);
      }
    }
    return [...parentUlids].sort().flatMap((ulid) => {
      const meta = state.existingBlockMetadataByUlid.get(ulid);
      return meta ? [{ ulid, minTime: meta.minTime, maxTime: meta.maxTime }] : [];
    });
  }

  addCandidateParent(
    state: BlockCompactionState,
    sampleKey: CompactionSampleKey,
    parentUlids: Set<string>,
  ): void {
    addReplacedBlockUlids(
      state.sourceBlockUlidsByRewrittenSampleKey.get(sampleKey),
      state.replacedBlockUlids,
      parentUlids,
    );
  }

  async writeCandidateWindow(
    state: BlockCompactionState,
    minTime: number,
    seriesByKey: Map<string, CompactionCandidateSeries>,
  ): Promise<void> {
    const range = blockTimeRange(minTime, this.runtime.state.blockDurationMs)!;
    if (state.retentionCutoff !== undefined && range.maxTime <= state.retentionCutoff) {
      state.candidates.delete(minTime);
      seriesByKey.clear();
      return;
    }
    const series = await this.buildCandidateTimeSeries(state, seriesByKey);
    const parents = state.compactionParentsByMinTime.get(minTime);
    const parentMetadata = parents?.flatMap((parent) => {
      const meta = state.existingBlockMetadataByUlid.get(parent.ulid);
      return meta ? [meta] : [];
    }) ?? [];
    const sourceUlids = this.collectParentSources(state, parents ?? []);
    const includesHeadSamples = [...seriesByKey.values()].some((candidate) => candidate.sampleIndexes.length > 0);
    const hints = this.sharedParentHints(parentMetadata, includesHeadSamples);
    const block = await writeStoredPrometheusBlock(this.runtime.state.blockDirectory, series, {
      timeRange: range,
      ...(parents === undefined ? {} : {
        parents,
        compactionLevel: parentMetadata.reduce((level, meta) => Math.max(level, meta.compaction.level), 1) + 1,
        sources: [...sourceUlids].sort(),
        includeBlockUlidInSources: includesHeadSamples,
        ...(hints.length === 0 ? {} : { hints }),
      }),
    });
    await this.recordCreatedBlockSamples(state, block, series);
    state.createdBlocks.push(state.includeSeries ? block : blockWithoutSeries(block));
    this.runtime.state.blockIndexes.set(block.meta.ulid, await readPrometheusBlockIndex(block.directory, { lazySeries: true }));
    this.runtime.state.blockSizeBytesByUlid.set(block.meta.ulid, await directoryByteSize(block.directory));
    state.candidates.delete(minTime);
    seriesByKey.clear();
  }

  async buildCandidateTimeSeries(
    state: BlockCompactionState,
    seriesByKey: Map<string, CompactionCandidateSeries>,
  ): Promise<TimeSeries[]> {
    const series: TimeSeries[] = [];
    for (const candidate of seriesByKey.values()) {
      for (const sampleIndex of candidate.sampleIndexes) {
        candidate.samples.push(state.walSamplesReference.sampleAt(sampleIndex)!);
        if (state.shouldYield()) {await yieldToEventLoop();}
      }
      await sortByTimestamp(candidate.samples);
      series.push(Object.freeze({ labels: candidate.labels, samples: Object.freeze(candidate.samples) }));
    }
    return series;
  }

  collectParentSources(
    state: BlockCompactionState,
    parents: readonly PrometheusBlockParent[],
  ): Set<string> {
    const sources = new Set<string>();
    for (const parent of parents) {
      const metadata = state.existingBlockMetadataByUlid.get(parent.ulid);
      const parentSources = metadata?.compaction.sources ?? [];
      for (const source of parentSources.length > 0 ? parentSources : [parent.ulid]) {sources.add(source);}
    }
    return sources;
  }

  sharedParentHints(
    parentMetadata: readonly PrometheusBlockMeta[],
    includesHeadSamples: boolean,
  ): readonly string[] {
    if (includesHeadSamples || parentMetadata.length === 0) {return [];}
    return (parentMetadata[0]?.compaction.hints ?? []).filter((hint) =>
      parentMetadata.every((meta) => meta.compaction.hints?.includes(hint) ?? false));
  }

  async recordCreatedBlockSamples(
    state: BlockCompactionState,
    block: PrometheusBlock,
    series: readonly TimeSeries[],
  ): Promise<void> {
    for (const item of series) {
      for (const sample of item.samples) {
        const key = compactionSampleKey(sample, state.walSamplesReference);
        state.blockUlidsBySampleKey.set(key, addBlockUlid(state.blockUlidsBySampleKey.get(key), block.meta.ulid));
        if (state.shouldYield()) {await yieldToEventLoop();}
      }
    }
  }
}
