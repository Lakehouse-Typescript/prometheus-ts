import type { DatabaseHeadReadContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareLabelSets, labelsFingerprint, matchesLabels, type Label, type LabelMatcher } from '../../../model/labels.js';
import { type Exemplar } from '../../../model/exemplar.js';
import { type StoredMetricMetadata } from '../../../model/metadata.js';
import { type Sample } from '../../../model/sample.js';
import type { QueryExecutionContext, TimeRange } from '../../../storage/interfaces.js';
import { type HeadSampleStore } from '../../head-sample-store.js';
import { hasPrometheusBlockSeriesChunkAt, iteratePrometheusBlockIndexSeries, readPrometheusBlockSelections, readPrometheusBlockRangesSync, type PrometheusBlock, type PrometheusBlockIndex, type PrometheusBlockIndexSeries, type PrometheusBlockSelector } from '../../prometheus-block.js';
import { sortCooperatively } from '../../../util/sort.js';
import { type HeadSeries, type MutableSeries, type PersistedSampleLocation, addBlockUlid } from '../early.js';
import { lowerBound } from '../options.js';
import { type CompactionSampleKey, compactionSampleKey } from '../compaction-helpers.js';

type PersistedBlockSelector = { ranges: { minTime: number; maxTime: number }[] };
type PersistedHeadIndexState = {
  selectorsByBlock: Map<string, Map<number, PersistedBlockSelector>>;
  processedSamples: number;
};

export class DatabaseHeadReadService {
  constructor(private readonly runtime: DatabaseHeadReadContext) {}
addExemplars(exemplars: readonly Exemplar[]): boolean {
    if (this.runtime.state.maxExemplars === 0) {return false;}
    let evicted = false;
    for (const exemplar of exemplars) {
      if (this.runtime.state.exemplars.length < this.runtime.state.maxExemplars) {
        this.runtime.state.exemplarIndex.add(exemplar);
        this.runtime.state.exemplars.push(exemplar);
      } else {
        this.runtime.state.exemplarIndex.add(
          exemplar, this.runtime.state.exemplars[this.runtime.state.exemplarCursor],
        );
        this.runtime.state.exemplars[this.runtime.state.exemplarCursor] = exemplar;
        this.runtime.state.exemplarCursor = (this.runtime.state.exemplarCursor + 1) % this.runtime.state.maxExemplars;
        evicted = true;
      }
    }
    return evicted;
  }

storeMetricMetadata(metadata: readonly StoredMetricMetadata[]): void {
    for (const entry of metadata) {
      const name = entry.metadata.metricFamilyName;
      const records = this.runtime.state.metadata.get(name) ?? new Map<string, StoredMetricMetadata>();
      records.set(this.metricMetadataKey(entry), entry);
      this.runtime.state.metadata.set(name, records);
    }
  }

hasMetricMetadata(entry: StoredMetricMetadata): boolean {
    return this.runtime.state.metadata.get(entry.metadata.metricFamilyName)?.has(this.metricMetadataKey(entry)) ?? false;
  }

metricMetadataKey(entry: StoredMetricMetadata): string {
    return JSON.stringify([
      entry.metadata.metricFamilyName,
      entry.source,
      entry.metadata.type,
      entry.metadata.help,
      entry.metadata.unit,
    ]);
  }

allMetricMetadataRecords(): readonly StoredMetricMetadata[] {
    return Object.freeze([...this.runtime.state.metadata.values()].flatMap((entries) => [...entries.values()]));
  }

exemplarValues(): readonly Exemplar[] {
    if (this.runtime.state.exemplars.length < this.runtime.state.maxExemplars || this.runtime.state.exemplarCursor === 0) {return Object.freeze([...this.runtime.state.exemplars]);}
    return Object.freeze([
      ...this.runtime.state.exemplars.slice(this.runtime.state.exemplarCursor),
      ...this.runtime.state.exemplars.slice(0, this.runtime.state.exemplarCursor),
    ]);
  }

matchingSeries(matchers: readonly LabelMatcher[], context?: QueryExecutionContext): HeadSeries[] {
    return [...this.iterateMatchingSeries(matchers, context)];
  }

*iterateMatchingSeries(matchers: readonly LabelMatcher[], context?: QueryExecutionContext): IterableIterator<HeadSeries> {
    const seriesByKey = this.runtime.state.series;
    const labelIndex = this.runtime.state.labelIndex;
    let candidates: Set<string> | undefined;
    for (const matcher of matchers) {
      context?.checkTimeout();
      if (matcher.operator !== '=' || matcher.value === '') {continue;}
      const indexed = labelIndex.get(matcher.name)?.get(matcher.value);
      if (!indexed) {return [];}
      if (!candidates || indexed.size < candidates.size) {candidates = indexed;}
    }
    const keys = candidates ?? seriesByKey.keys();
    for (const key of keys) {
      context?.checkTimeout();
      const series = seriesByKey.get(key);
      if (series && matchesLabels(series.labels, matchers)) {yield series;}
    }
  }

hasSampleInRange(series: MutableSeries, range: TimeRange): boolean {
    for (let index = lowerBound(series.samples, range.start); index < series.samples.length; index += 1) {
      const sample = series.samples[index]!;
      if (sample.timestamp > range.end) {return false;}
      if (!sample.stale && !this.runtime.storageState.isDeleted(sample)) {return true;}
    }
    return false;
  }

*iterateSeriesLabels(matchers: readonly LabelMatcher[]): IterableIterator<readonly Label[]> {
    const blocks = this.runtime.state.blocks;
    const blockIndexes = this.runtime.state.blockIndexes;
    const seen = new Set<string>();
    for (const series of this.iterateMatchingSeries(matchers)) {
      const key = labelsFingerprint(series.labels);
      if (seen.has(key)) {continue;}
      seen.add(key);
      yield series.labels;
    }
    for (const block of blocks) {
      const index = blockIndexes.get(block.meta.ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      for (const series of index.series) {
        if (!matchesLabels(series.labels, matchers)) {continue;}
        const key = labelsFingerprint(series.labels);
        if (seen.has(key)) {continue;}
        seen.add(key);
        yield series.labels;
      }
    }
  }

  latestHeadSamples(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context?: QueryExecutionContext,
  ): Sample[] {
    const result: Sample[] = [];
    const { headState } = this.runtime;
    for (const series of this.iterateMatchingSeries(matchers, context)) {
      // Seek directly to the last sample at or before the evaluation time.
      const end = timestamp === Number.MAX_SAFE_INTEGER
        ? headState.headSeriesSampleCount(series)
        : headState.lowerBoundHeadSeries(series, timestamp + 1);
      if (end === 0) {continue;}
      const sample = headState.headSeriesSampleAt(series, end - 1)!;
      if (!sample.stale && timestamp - sample.timestamp < lookbackMs) {
        result.push(sample);
      }
    }
    return result.sort((left, right) =>
      compareLabelSets(left.labels, right.labels));
  }

querySeries(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): MutableSeries[] {
    this.runtime.storageState.validateRange(range);
    if (this.runtime.state.blocks.length === 0) {
      const result: MutableSeries[] = [];
      const hasDeletions = this.runtime.state.deletions.length > 0;
      for (const series of this.iterateMatchingSeries(matchers, context)) {
        context?.checkTimeout();
        const samples: Sample[] = [];
        const sampleCount = this.runtime.headState.headSeriesSampleCount(series);
        for (let index = this.runtime.headState.lowerBoundHeadSeries(series, range.start); index < sampleCount; index += 1) {
          context?.checkTimeout();
          const sample = this.runtime.headState.headSeriesSampleAt(series, index)!;
          if (sample.timestamp > range.end) {break;}
          if (!hasDeletions || !this.runtime.storageState.isDeleted(sample)) {samples.push(sample);}
        }
        if (samples.length > 0) {result.push({ labels: series.labels, samples });}
      }
      return result.sort((left, right) => compareLabelSets(left.labels, right.labels));
    }

    const selected = new Map<string, MutableSeries>();

    for (const block of this.runtime.state.blocks) {
      context?.checkTimeout();
      if (block.meta.maxTime <= range.start || block.meta.minTime > range.end) {continue;}
      const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      for (const series of readPrometheusBlockRangesSync(
        block.directory,
        index,
        [{ minTime: range.start, maxTime: range.end }],
        matchers,
      )) {this.appendQuerySamples(selected, series.labels, series.samples, range);}
    }

    for (const series of this.iterateMatchingSeries(matchers, context)) {
      context?.checkTimeout();
      const first = this.runtime.headState.lowerBoundHeadSeries(series, range.start);
      for (let index = first; index < this.runtime.headState.headSeriesSampleCount(series); index += 1) {
        context?.checkTimeout();
        const sample = this.runtime.headState.headSeriesSampleAt(series, index)!;
        if (sample.timestamp > range.end) {break;}
        this.appendQuerySamples(selected, series.labels, [sample], range);
      }
    }
    return this.finishQuerySeries(selected);
  }

appendQuerySamples(
    selected: Map<string, MutableSeries>,
    labels: readonly Label[],
    samples: readonly Sample[],
    range: TimeRange,
  ): void {
    if (samples.length === 0) {return;}
    const key = labelsFingerprint(labels);
    const series = selected.get(key) ?? { labels, samples: [] };
    for (const sample of samples) {
      if (sample.timestamp < range.start || sample.timestamp > range.end || this.runtime.storageState.isDeleted(sample)) {continue;}
      series.samples.push(sample);
    }
    if (series.samples.length > 0) {selected.set(key, series);}
  }

finishQuerySeries(selected: Map<string, MutableSeries>): MutableSeries[] {
    const result: MutableSeries[] = [];
    for (const series of selected.values()) {
      series.samples.sort((left, right) => left.timestamp - right.timestamp);
      const unique: Sample[] = [];
      for (const sample of series.samples) {
        const previous = unique.at(-1);
        if (previous?.timestamp === sample.timestamp) {
          continue;
        }
        unique.push(sample);
      }
      result.push({ labels: series.labels, samples: unique });
    }
    return result.sort((left, right) => compareLabelSets(left.labels, right.labels));
  }

async findPersistedHeadSamples(
    sampleIndexes: Iterable<number>,
    store: HeadSampleStore,
    include?: (timestamp: number, labels: readonly Label[]) => boolean,
  ): Promise<Map<CompactionSampleKey, PersistedSampleLocation>> {
    const samplesBySeries = await this.groupPersistedHeadSamples(sampleIndexes, store, include);
    if (samplesBySeries.size === 0) {return new Map();}
    for (const indexes of samplesBySeries.values()) {
      await sortCooperatively(indexes, (left, right) => store.timestampAt(left)! - store.timestampAt(right)!);
    }
    const state: PersistedHeadIndexState = { selectorsByBlock: new Map(), processedSamples: 0 };
    for (const block of this.runtime.state.blocks) {await this.indexPersistedBlock(state, block, samplesBySeries, store);}
    return this.readPersistedBlockSamples(state.selectorsByBlock, store);
  }

async groupPersistedHeadSamples(
    sampleIndexes: Iterable<number>,
    store: HeadSampleStore,
    include: ((timestamp: number, labels: readonly Label[]) => boolean) | undefined,
  ): Promise<Map<number, number[]>> {
    const grouped = new Map<number, number[]>();
    let processed = 0;
    for (const sampleIndex of sampleIndexes) {
      const seriesId = store.seriesIdAt(sampleIndex);
      if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
      const labels = store.labelsForSeriesId(seriesId);
      if (!labels) {throw new Error(`Missing TSDB head labels for series ${seriesId}`);}
      if (include && !include(store.timestampAt(sampleIndex)!, labels)) {continue;}
      const indexes = grouped.get(seriesId) ?? [];
      indexes.push(sampleIndex);
      grouped.set(seriesId, indexes);
      processed += 1;
      if (processed % 4_096 === 0) {await yieldToEventLoop();}
    }
    return grouped;
  }

async indexPersistedBlock(
    state: PersistedHeadIndexState,
    block: PrometheusBlock,
    samplesBySeries: ReadonlyMap<number, number[]>,
    store: HeadSampleStore,
  ): Promise<void> {
    const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
    if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
    for await (const series of iteratePrometheusBlockIndexSeries(index)) {
      await this.indexPersistedBlockSeries(state, block, series, samplesBySeries, store);
    }
  }

async indexPersistedBlockSeries(
    state: PersistedHeadIndexState,
    block: PrometheusBlock,
    series: PrometheusBlockIndexSeries,
    samplesBySeries: ReadonlyMap<number, number[]>,
    store: HeadSampleStore,
  ): Promise<void> {
    const seriesId = store.seriesIdForLabels(series.labels);
    if (seriesId === undefined) {return;}
    const indexes = samplesBySeries.get(seriesId);
    if (!indexes) {
      await this.advancePersistedHeadWork(state);
      return;
    }
    let selectorByRef: Map<number, PersistedBlockSelector> | undefined;
    let selector: PersistedBlockSelector | undefined;
    for (let sampleIndex = this.lowerBoundPersistedTimestamp(indexes, block.meta.minTime, store);
      sampleIndex < indexes.length; sampleIndex += 1) {
      const timestamp = store.timestampAt(indexes[sampleIndex]!)!;
      await this.advancePersistedHeadWork(state);
      if (timestamp >= block.meta.maxTime) {break;}
      if (!hasPrometheusBlockSeriesChunkAt(series, timestamp)) {continue;}
      selectorByRef ??= state.selectorsByBlock.get(block.meta.ulid) ?? new Map();
      selector ??= { ranges: [] };
      selectorByRef.set(series.seriesRef, selector);
      selector.ranges.push({ minTime: timestamp, maxTime: timestamp });
    }
    if (selectorByRef) {state.selectorsByBlock.set(block.meta.ulid, selectorByRef);}
  }

lowerBoundPersistedTimestamp(indexes: readonly number[], timestamp: number, store: HeadSampleStore): number {
    let low = 0;
    let high = indexes.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (store.timestampAt(indexes[middle]!)! < timestamp) {low = middle + 1;}
      else {high = middle;}
    }
    return low;
  }

async readPersistedBlockSamples(
    selectorsByBlock: PersistedHeadIndexState['selectorsByBlock'],
    store: HeadSampleStore,
  ): Promise<Map<CompactionSampleKey, PersistedSampleLocation>> {
    const persisted = new Map<CompactionSampleKey, PersistedSampleLocation>();
    const blocksByUlid = new Map(this.runtime.state.blocks.map((block) => [block.meta.ulid, block]));
    let processed = 0;
    for (const [ulid, selectorsByRef] of selectorsByBlock) {
      const block = blocksByUlid.get(ulid);
      if (!block) {continue;}
      const index = this.runtime.state.blockIndexes.get(ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${ulid}`);}
      const selectors = [...selectorsByRef].map(([seriesRef, selector]) => Object.freeze({
        seriesRef,
        matchers: Object.freeze([]),
        ranges: Object.freeze(selector.ranges),
      }));
      await this.collectPersistedSamplesForBlock(block, index, selectors, store, persisted, () => {
        processed += 1;
        return processed % 4_096 === 0;
      });
    }
    return persisted;
  }

async collectPersistedSamplesForBlock(
    block: PrometheusBlock,
    index: PrometheusBlockIndex,
    selectors: readonly PrometheusBlockSelector[],
    store: HeadSampleStore,
    persisted: Map<CompactionSampleKey, PersistedSampleLocation>,
    shouldYield: () => boolean,
  ): Promise<void> {
    const series = await readPrometheusBlockSelections(block.directory, index, selectors);
    for (const item of series) {
      for (const sample of item.samples) {
        this.recordPersistedSample(persisted, sample, store, block.meta.ulid);
        if (shouldYield()) {await yieldToEventLoop();}
      }
    }
  }

recordPersistedSample(
    persisted: Map<CompactionSampleKey, PersistedSampleLocation>,
    sample: Sample,
    store: HeadSampleStore,
    blockUlid: string,
  ): void {
    const key = compactionSampleKey(sample, store);
    const previous = persisted.get(key);
    const blockUlids = addBlockUlid(previous?.blockUlids, blockUlid);
    persisted.set(key, Object.freeze({ sample: previous?.sample ?? sample, blockUlids }));
  }

async advancePersistedHeadWork(state: PersistedHeadIndexState): Promise<void> {
    state.processedSamples += 1;
    if (state.processedSamples % 4_096 === 0) {await yieldToEventLoop();}
  }

}
