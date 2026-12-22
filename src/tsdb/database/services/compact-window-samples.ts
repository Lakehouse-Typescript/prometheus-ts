import type { DatabaseCompactWindowSamplesContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsFingerprint } from '../../../model/labels.js';
import type { Sample, TimeSeries } from '../../../model/sample.js';
import { type PrometheusBlock } from '../../prometheus-block.js';
import { iteratePrometheusBlockSeriesInRange } from '../../prometheus-block/selections.js';
import { sortCooperatively } from '../../../util/sort.js';
import {
  blockTimeRange,
  type PrometheusBlockIntervalEntry,
} from '../compaction-helpers.js';
import {
  addBlockUlid,
  type CompactionCandidateSample,
  type CompactionCandidateSeries,
} from '../early.js';
import type { BlockCompactionState } from '../compaction-state.js';

export class DatabaseCompactWindowSamplesService {
  constructor(private readonly runtime: DatabaseCompactWindowSamplesContext) {}
  async collectRewrittenWindowSamples(
    state: BlockCompactionState,
    writeWindow?: (minTime: number) => Promise<void>,
  ): Promise<void> {
    for (const minTime of state.windowsToRewrite) {
      const range = blockTimeRange(minTime, this.runtime.state.blockDurationMs)!;
      const group = new Map<string, CompactionCandidateSeries>();
      await this.collectPersistedWindowSamples(state, range, group);
      await this.collectHeadWindowSamples(state, range, group);
      if (group.size > 0) {
        state.candidates.set(minTime, group);
        await writeWindow?.(minTime);
      } else {
        state.candidates.delete(minTime);
      }
    }
    state.walSampleIndexesByRewriteWindow?.clear();
  }

  async collectPersistedWindowSamples(
    state: BlockCompactionState,
    range: Readonly<{ minTime: number; maxTime: number }>,
    candidates: Map<string, CompactionCandidateSeries>,
  ): Promise<void> {
    const overlappingBlocks: PrometheusBlockIntervalEntry[] = [];
    await state.blockIntervalIndex.forEachOverlappingRange(range.minTime, range.maxTime, (entry) => overlappingBlocks.push(entry));
    await sortCooperatively(overlappingBlocks, (left, right) => left.order - right.order);
    for (const { block } of overlappingBlocks) {
      const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      for await (const series of iteratePrometheusBlockSeriesInRange(
        block.directory,
        index,
        { minTime: range.minTime, maxTime: range.maxTime - 1 },
      )) {
        await this.recordRewrittenBlockSeries(state, block, series, candidates);
      }
    }
  }

  async recordRewrittenBlockSeries(
    state: BlockCompactionState,
    block: PrometheusBlock,
    series: TimeSeries,
    candidates: Map<string, CompactionCandidateSeries>,
  ): Promise<void> {
    for (const sample of series.samples) {
      if (state.shouldYield()) {await yieldToEventLoop();}
      if (this.runtime.storageState.isDeleted(sample)) {continue;}
      const candidate = this.addCandidateSample(
        candidates,
        sample.labels,
        sample.timestamp,
        sample,
      );
      candidate.sourceBlockUlids = addBlockUlid(
        candidate.sourceBlockUlids,
        block.meta.ulid,
      );
    }
  }

  async collectHeadWindowSamples(
    state: BlockCompactionState,
    range: Readonly<{ minTime: number; maxTime: number }>,
    candidates: Map<string, CompactionCandidateSeries>,
  ): Promise<void> {
    const indexes = state.walSampleIndexesByRewriteWindow?.get(range.minTime)?.sampleIndexes;
    if (indexes) {
      await this.addIndexedHeadWindowSamples(state, indexes, candidates);
      return;
    }
    await this.addScannedHeadWindowSamples(state, range, candidates);
  }

  async addIndexedHeadWindowSamples(
    state: BlockCompactionState,
    indexes: Float64Array,
    candidates: Map<string, CompactionCandidateSeries>,
  ): Promise<void> {
    for (const sampleIndex of indexes) {
      this.addHeadWindowSample(state, sampleIndex, candidates);
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
  }

  async addScannedHeadWindowSamples(
    state: BlockCompactionState,
    range: Readonly<{ minTime: number; maxTime: number }>,
    candidates: Map<string, CompactionCandidateSeries>,
  ): Promise<void> {
    for (let sampleIndex = 0; sampleIndex < state.walSamplesSnapshotLength; sampleIndex += 1) {
      const seriesId = state.walSamplesReference.seriesIdAt(sampleIndex);
      if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
      const timestamp = state.walSamplesReference.timestampAt(sampleIndex)!;
      const labels = state.walSamplesReference.labelsForSeriesId(seriesId);
      if (!labels) {throw new Error(`Missing TSDB head labels for series ${seriesId}`);}
      if (state.shouldYield()) {await yieldToEventLoop();}
      if (timestamp >= range.minTime && timestamp < range.maxTime && !this.runtime.storageState.isDeletedAt(timestamp, labels)) {
        this.addCandidateSample(candidates, labels, timestamp, sampleIndex);
      }
    }
  }

  addHeadWindowSample(
    state: BlockCompactionState,
    sampleIndex: number,
    candidates: Map<string, CompactionCandidateSeries>,
  ): void {
    const seriesId = state.walSamplesReference.seriesIdAt(sampleIndex);
    if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
    const timestamp = state.walSamplesReference.timestampAt(sampleIndex)!;
    const labels = state.walSamplesReference.labelsForSeriesId(seriesId);
    if (!labels) {throw new Error(`Missing TSDB head labels for series ${seriesId}`);}
    if (!this.runtime.storageState.isDeletedAt(timestamp, labels)) {
      this.addCandidateSample(candidates, labels, timestamp, sampleIndex);
    }
  }

  addCandidateSample(
    candidates: Map<string, CompactionCandidateSeries>,
    labels: Sample['labels'],
    timestamp: number,
    candidate: Sample | number,
  ): CompactionCandidateSample {
    const key = labelsFingerprint(labels);
    const series = candidates.get(key) ?? {
      labels,
      samplesByTimestamp: new Map<number, CompactionCandidateSample>(),
    };
    if (!('samplesByTimestamp' in series)) {
      throw new Error('Unexpected head-only TSDB candidate');
    }
    const existing = series.samplesByTimestamp.get(timestamp);
    if (existing) {
      existing.value = candidate;
      return existing;
    }
    const created = { value: candidate };
    series.samplesByTimestamp.set(timestamp, created);
    candidates.set(key, series);
    return created;
  }
}
