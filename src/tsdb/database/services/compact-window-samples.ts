import type { DatabaseCompactWindowSamplesContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsFingerprint } from '../../../model/labels.js';
import type { Sample, TimeSeries } from '../../../model/sample.js';
import { readPrometheusBlockSelections, type PrometheusBlock } from '../../prometheus-block.js';
import { sortCooperatively } from '../../../util/sort.js';
import {
  seriesTimestampKey,
  blockTimeRange,
  type PrometheusBlockIntervalEntry,
  type CompactionSampleKey,
  compactionSampleKey,
} from '../compaction-helpers.js';
import { addBlockUlid, type CompactionCandidateSeries } from '../early.js';
import type { BlockCompactionState } from '../compaction-state.js';

export class DatabaseCompactWindowSamplesService {
  constructor(private readonly runtime: DatabaseCompactWindowSamplesContext) {}
  async collectRewrittenWindowSamples(state: BlockCompactionState): Promise<void> {
    for (const minTime of state.windowsToRewrite) {
      const range = blockTimeRange(minTime, this.runtime.state.blockDurationMs)!;
      const rewrittenSamples = new Map<CompactionSampleKey, number | Sample>();
      await this.collectPersistedWindowSamples(state, range, rewrittenSamples);
      await this.collectHeadWindowSamples(state, range, rewrittenSamples);
      const group = this.candidateSeriesFromRewrittenSamples(state, rewrittenSamples);
      if (group.size > 0) {state.candidates.set(minTime, group);}
    }
    state.walSampleIndexesByRewriteWindow?.clear();
  }

  async collectPersistedWindowSamples(
    state: BlockCompactionState,
    range: Readonly<{ minTime: number; maxTime: number }>,
    rewrittenSamples: Map<CompactionSampleKey, number | Sample>,
  ): Promise<void> {
    const overlappingBlocks: PrometheusBlockIntervalEntry[] = [];
    await state.blockIntervalIndex.forEachOverlappingRange(range.minTime, range.maxTime, (entry) => overlappingBlocks.push(entry));
    await sortCooperatively(overlappingBlocks, (left, right) => left.order - right.order);
    for (const { block } of overlappingBlocks) {
      const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      const blockSeries = await readPrometheusBlockSelections(
        block.directory,
        index,
        [{ matchers: [], ranges: [{ minTime: range.minTime, maxTime: range.maxTime - 1 }] }],
      );
      for (const series of blockSeries) {await this.recordRewrittenBlockSeries(state, block, series, rewrittenSamples);}
    }
  }

  async recordRewrittenBlockSeries(
    state: BlockCompactionState,
    block: PrometheusBlock,
    series: TimeSeries,
    rewrittenSamples: Map<CompactionSampleKey, number | Sample>,
  ): Promise<void> {
    for (const sample of series.samples) {
      if (state.shouldYield()) {await yieldToEventLoop();}
      if (this.runtime.storageState.isDeleted(sample)) {continue;}
      const key = compactionSampleKey(sample, state.walSamplesReference);
      rewrittenSamples.set(key, sample);
      state.sourceBlockUlidsByRewrittenSampleKey.set(
        key,
        addBlockUlid(state.sourceBlockUlidsByRewrittenSampleKey.get(key), block.meta.ulid),
      );
    }
  }

  async collectHeadWindowSamples(
    state: BlockCompactionState,
    range: Readonly<{ minTime: number; maxTime: number }>,
    rewrittenSamples: Map<CompactionSampleKey, number | Sample>,
  ): Promise<void> {
    const indexes = state.walSampleIndexesByRewriteWindow?.get(range.minTime)?.sampleIndexes;
    if (indexes) {
      await this.addIndexedHeadWindowSamples(state, indexes, rewrittenSamples);
      return;
    }
    await this.addScannedHeadWindowSamples(state, range, rewrittenSamples);
  }

  async addIndexedHeadWindowSamples(
    state: BlockCompactionState,
    indexes: Float64Array,
    rewrittenSamples: Map<CompactionSampleKey, number | Sample>,
  ): Promise<void> {
    for (const sampleIndex of indexes) {
      this.addHeadWindowSample(state, sampleIndex, rewrittenSamples);
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
  }

  async addScannedHeadWindowSamples(
    state: BlockCompactionState,
    range: Readonly<{ minTime: number; maxTime: number }>,
    rewrittenSamples: Map<CompactionSampleKey, number | Sample>,
  ): Promise<void> {
    for (let sampleIndex = 0; sampleIndex < state.walSamplesSnapshotLength; sampleIndex += 1) {
      const seriesId = state.walSamplesReference.seriesIdAt(sampleIndex);
      if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
      const timestamp = state.walSamplesReference.timestampAt(sampleIndex)!;
      const labels = state.walSamplesReference.labelsForSeriesId(seriesId);
      if (!labels) {throw new Error(`Missing TSDB head labels for series ${seriesId}`);}
      if (state.shouldYield()) {await yieldToEventLoop();}
      if (timestamp >= range.minTime && timestamp < range.maxTime && !this.runtime.storageState.isDeletedAt(timestamp, labels)) {
        rewrittenSamples.set(seriesTimestampKey(seriesId, timestamp), sampleIndex);
      }
    }
  }

  addHeadWindowSample(
    state: BlockCompactionState,
    sampleIndex: number,
    rewrittenSamples: Map<CompactionSampleKey, number | Sample>,
  ): void {
    const seriesId = state.walSamplesReference.seriesIdAt(sampleIndex);
    if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
    const timestamp = state.walSamplesReference.timestampAt(sampleIndex)!;
    const labels = state.walSamplesReference.labelsForSeriesId(seriesId);
    if (!labels) {throw new Error(`Missing TSDB head labels for series ${seriesId}`);}
    if (!this.runtime.storageState.isDeletedAt(timestamp, labels)) {rewrittenSamples.set(seriesTimestampKey(seriesId, timestamp), sampleIndex);}
  }

  candidateSeriesFromRewrittenSamples(
    state: BlockCompactionState,
    rewrittenSamples: Map<CompactionSampleKey, number | Sample>,
  ): Map<string, CompactionCandidateSeries> {
    const group = new Map<string, CompactionCandidateSeries>();
    for (const candidate of rewrittenSamples.values()) {
      const sample = typeof candidate === 'number'
        ? state.walSamplesReference.sampleAt(candidate)!
        : candidate;
      const key = labelsFingerprint(sample.labels);
      const series = group.get(key) ?? { labels: sample.labels, samples: [], sampleIndexes: [] };
      if (typeof candidate === 'number') {series.sampleIndexes.push(candidate);}
      else {series.samples.push(candidate);}
      group.set(key, series);
    }
    return group;
  }
}
