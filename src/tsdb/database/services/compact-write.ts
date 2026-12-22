import type { DatabaseCompactWriteContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Sample, TimeSeries } from '../../../model/sample.js';
import { compareLabelSets } from '../../../model/labels.js';
import { readPrometheusBlockIndex, type PrometheusBlock, type PrometheusBlockMeta, type PrometheusBlockParent } from '../../prometheus-block.js';
import { writeStoredPrometheusBlockFromSeries } from '../../prometheus-block/block-writing.js';
import { makeUlid } from '../../prometheus-block/xor-encoding.js';
import { sortByTimestamp, sortCooperatively } from '../../../util/sort.js';
import { directoryByteSize } from '../options.js';
import {
  blockTimeRange,
  isBlockAlignedToBase,
  blockHasRewriteWindow,
  compactionSampleKey,
} from '../compaction-helpers.js';
import {
  addBlockUlid,
  addReplacedBlockUlids,
  blockWithoutSeries,
  type BlockUlidReferences,
  type CompactionCandidateSeries,
} from '../early.js';
import type { BlockCompactionState } from '../compaction-state.js';
import { retentionCutoff } from '../retention-cutoff.js';

export class DatabaseCompactWriteService {
  constructor(private readonly runtime: DatabaseCompactWriteContext) {}
  prepareCompactionRetention(state: BlockCompactionState): void {
    let projectedNewestBlockTime = state.existingBlocks.reduce(
      (latest, block) => Math.max(latest, block.meta.maxTime),
      Number.MIN_SAFE_INTEGER,
    );
    for (const minTime of new Set([
      ...state.candidates.keys(), ...state.windowsToRewrite,
    ])) {
      const range = blockTimeRange(minTime, this.runtime.state.blockDurationMs)!;
      projectedNewestBlockTime = Math.max(projectedNewestBlockTime, range.maxTime);
    }
    state.retentionCutoff = retentionCutoff(
      projectedNewestBlockTime, this.runtime.state.retentionDurationMs,
    );
    state.replacedBlockUlids = new Set(state.existingBlocks
      .filter((block) => !state.blockedBlockUlids.has(block.meta.ulid)
        && (!isBlockAlignedToBase(block, this.runtime.state.blockDurationMs)
          || blockHasRewriteWindow(block, state.windowsToRewrite, this.runtime.state.blockDurationMs)))
      .map((block) => block.meta.ulid));
    state.existingBlockMetadataByUlid = new Map(state.existingBlocks.map((block) => [block.meta.ulid, block.meta]));
  }

  async writeCompactionCandidateBlocks(
    state: BlockCompactionState, windows?: readonly number[],
  ): Promise<void> {
    const selected = windows ?? [...state.candidates.keys()];
    for (const minTime of selected) {
      const seriesByKey = state.candidates.get(minTime);
      if (!seriesByKey) {continue;}
      const parents = this.collectCandidateParents(state, seriesByKey);
      if (parents.length > 0) {state.compactionParentsByMinTime.set(minTime, Object.freeze(parents));}
    }
    const candidateWindowMinTimes = [...selected];
    await sortCooperatively(candidateWindowMinTimes, (left, right) => left - right);
    const pendingOutputUlidsByMinTime = new Map<number, string>();
    const pendingOutputUlids: string[] = [];
    for (const minTime of candidateWindowMinTimes) {
      if (state.compactionParentsByMinTime.has(minTime)) {continue;}
      const range = blockTimeRange(minTime, this.runtime.state.blockDurationMs);
      if (!range || (state.retentionCutoff !== undefined && range.maxTime <= state.retentionCutoff)) {continue;}
      const ulid = makeUlid(Date.now());
      pendingOutputUlidsByMinTime.set(minTime, ulid);
      pendingOutputUlids.push(ulid);
    }
    if (pendingOutputUlids.length > 0) {
      await this.runtime.storageState.recordPendingCompactionOutputs(pendingOutputUlids);
    }
    for (const minTime of candidateWindowMinTimes) {
      const seriesByKey = state.candidates.get(minTime);
      if (seriesByKey) {
        await this.writeCandidateWindow(
          state,
          minTime,
          seriesByKey,
          pendingOutputUlidsByMinTime.get(minTime),
        );
      }
    }
  }

  collectCandidateParents(
    state: BlockCompactionState,
    seriesByKey: Map<string, CompactionCandidateSeries>,
  ): PrometheusBlockParent[] {
    const parentUlids = new Set<string>();
    for (const series of seriesByKey.values()) {
      if ('headSampleIndexes' in series) {continue;}
      for (const candidate of series.samplesByTimestamp.values()) {
        this.addCandidateParent(state, candidate.sourceBlockUlids, parentUlids);
      }
    }
    return [...parentUlids].sort().flatMap((ulid) => {
      const meta = state.existingBlockMetadataByUlid.get(ulid);
      return meta ? [{ ulid, minTime: meta.minTime, maxTime: meta.maxTime }] : [];
    });
  }

  addCandidateParent(
    state: BlockCompactionState,
    sourceBlockUlids: BlockUlidReferences | undefined,
    parentUlids: Set<string>,
  ): void {
    addReplacedBlockUlids(
      sourceBlockUlids,
      state.replacedBlockUlids,
      parentUlids,
    );
  }

  async writeCandidateWindow(
    state: BlockCompactionState,
    minTime: number,
    seriesByKey: Map<string, CompactionCandidateSeries>,
    blockUlid?: string,
  ): Promise<void> {
    const range = blockTimeRange(minTime, this.runtime.state.blockDurationMs)!;
    if (state.retentionCutoff !== undefined && range.maxTime <= state.retentionCutoff) {
      state.candidates.delete(minTime);
      seriesByKey.clear();
      return;
    }
    const parents = state.compactionParentsByMinTime.get(minTime);
    const parentMetadata = parents?.flatMap((parent) => {
      const meta = state.existingBlockMetadataByUlid.get(parent.ulid);
      return meta ? [meta] : [];
    }) ?? [];
    const sourceUlids = this.collectParentSources(state, parents ?? []);
    const includesHeadSamples = this.candidatesIncludeHeadSamples(
      seriesByKey.values(),
    );
    const hints = this.sharedParentHints(parentMetadata, includesHeadSamples);
    const orderedSeries = [...seriesByKey.values()];
    await sortCooperatively(orderedSeries, (left, right) => compareLabelSets(left.labels, right.labels));
    const outputUlid = blockUlid ?? makeUlid(Date.now());
    const block = await writeStoredPrometheusBlockFromSeries(
      this.runtime.state.blockDirectory,
      () => this.iterateCandidateTimeSeries(state, orderedSeries),
      {
        timeRange: range,
        ...(parents === undefined ? {} : {
          parents,
          compactionLevel: parentMetadata.reduce((level, meta) => Math.max(level, meta.compaction.level), 1) + 1,
          sources: [...sourceUlids].sort(),
          includeBlockUlidInSources: includesHeadSamples,
          ...(hints.length === 0 ? {} : { hints }),
        }),
      },
      state.includeSeries,
      outputUlid,
    );
    if (!block) {
      state.candidates.delete(minTime);
      seriesByKey.clear();
      return;
    }
    await this.recordCreatedBlockSamples(state, block, seriesByKey);
    state.createdBlocks.push(state.includeSeries ? block : blockWithoutSeries(block));
    this.runtime.state.blockIndexes.set(block.meta.ulid, await readPrometheusBlockIndex(block.directory, { lazySeries: true }));
    this.runtime.state.blockSizeBytesByUlid.set(block.meta.ulid, await directoryByteSize(block.directory));
    state.candidates.delete(minTime);
    seriesByKey.clear();
  }

  async *iterateCandidateTimeSeries(
    state: BlockCompactionState,
    candidates: readonly CompactionCandidateSeries[],
  ): AsyncGenerator<TimeSeries> {
    for (const candidate of candidates) {
      const samples: Sample[] = [];
      if ('headSampleIndexes' in candidate) {
        for (const index of candidate.headSampleIndexes) {
          samples.push(state.walSamplesReference.sampleAt(index)!);
          if (state.shouldYield()) {await yieldToEventLoop();}
        }
      } else {
        for (const candidateSample of candidate.samplesByTimestamp.values()) {
          const sample = typeof candidateSample.value === 'number'
            ? state.walSamplesReference.sampleAt(candidateSample.value)!
            : candidateSample.value;
          samples.push(sample);
          if (state.shouldYield()) {await yieldToEventLoop();}
        }
      }
      await sortByTimestamp(samples);
      yield Object.freeze({ labels: candidate.labels, samples: Object.freeze(samples) });
    }
  }

  candidatesIncludeHeadSamples(candidates: Iterable<CompactionCandidateSeries>): boolean {
    for (const candidate of candidates) {
      if ('headSampleIndexes' in candidate) {return true;}
      for (const candidateSample of candidate.samplesByTimestamp.values()) {
        if (typeof candidateSample.value === 'number') {return true;}
      }
    }
    return false;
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
    seriesByKey: ReadonlyMap<string, CompactionCandidateSeries>,
  ): Promise<void> {
    for (const item of seriesByKey.values()) {
      if ('headSampleIndexes' in item) {
        state.createdHeadSamples ??= new Uint8Array(
          state.walSamplesSnapshotLength,
        );
        state.createdHeadBlocksByMinTime.set(
          block.meta.minTime, block.meta.ulid,
        );
        for (const index of item.headSampleIndexes) {
          state.createdHeadSamples[index] = 1;
          if (state.shouldYield()) {await yieldToEventLoop();}
        }
        continue;
      }
      for (const candidateSample of item.samplesByTimestamp.values()) {
        const sample = typeof candidateSample.value === 'number'
          ? state.walSamplesReference.sampleAt(candidateSample.value)!
          : candidateSample.value;
        const key = compactionSampleKey(sample, state.walSamplesReference);
        state.blockUlidsBySampleKey.set(key, addBlockUlid(state.blockUlidsBySampleKey.get(key), block.meta.ulid));
        if (state.shouldYield()) {await yieldToEventLoop();}
      }
    }
  }
}
