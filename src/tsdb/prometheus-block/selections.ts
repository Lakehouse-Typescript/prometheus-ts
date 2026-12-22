import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareLabelSets, matchesLabels, type Label,
  type LabelMatcher } from '../../model/labels.js';
import {
  isNativeHistogramSample, type Sample, type TimeSeries,
} from '../../model/sample.js';
import { sortByTimestamp, sortCooperatively } from '../../util/sort.js';
import {
  type PrometheusBlockIndex,
  type PrometheusBlockIndexSeries,
  seriesByIndex,
  sourceByIndex,
  type PrometheusBlock,
  type BlockIndexSymbols,
  iterateChunkMetadata,
} from './index-cache.js';
import { type PrometheusBlockTimeRange, type PrometheusBlockSelector, safeNumber, readPrometheusBlockMeta } from './binary-format.js';
import { readTombstones, readTombstonesSync } from './chunk-decoding.js';
import { AsyncChunkSegmentReadCache, indexReadBufferBytes, SyncChunkSegmentReadCache } from './chunk-io.js';
import {
  readPrometheusBlockIndexSeriesByRef,
  readPrometheusBlockIndexSeriesByRefFromFile,
  verifyIndexPostings,
  readIndexSeries,
  iteratePrometheusBlockIndexSeries,
} from './index-postings.js';
import { visitBlockSeriesByMatchers, mergeRanges } from './series-reading.js';
import { mergeRangesSync } from './range-merging.js';
import { readChunkRecordDetails } from './chunk-record-reading.js';
import { type BlockToc, type TombstoneInterval, readBlockToc, readIndexSymbols } from './index-reading.js';
import {
  cachedSamplesInRanges,
  readSeriesSamplesInRanges,
  readSeriesSamplesInRangesSync,
} from './range-sample-selection.js';
import {
  type BlockSelectionContext,
  flushPreparedSampleUnits,
} from './selection-context.js';

export async function readPrometheusBlockRanges(
  directory: string,
  index: PrometheusBlockIndex,
  ranges: readonly PrometheusBlockTimeRange[],
  matchers: readonly LabelMatcher[] = [],
  checkTimeout?: () => void,
): Promise<readonly TimeSeries[]> {
  return readPrometheusBlockSelections(directory, index, [{ matchers, ranges }], checkTimeout);
}

export async function* iteratePrometheusBlockSeriesInRange(
  directory: string,
  index: PrometheusBlockIndex,
  range: PrometheusBlockTimeRange,
  checkTimeout?: () => void,
): AsyncGenerator<TimeSeries> {
  const tombstones = await readTombstones(directory);
  const segmentFiles = new AsyncChunkSegmentReadCache(directory, true);
  let workUnits = 0;
  const context: BlockSelectionContext = {
    directory,
    index,
    selectors: [],
    checkTimeout,
    shouldYield: () => {
      workUnits += 1;
      return workUnits % 4_096 === 0;
    },
    yieldForQueryWork: async () => {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    },
    processedSampleWorkUnits: 0,
    indexFile: undefined,
    indexSeriesReadBuffer: undefined,
    rangesBySeriesRef: new Map(),
    selectedSeriesByRef: new Map(),
    selectedSeriesAreOrdered: true,
    latestSampleOnly: false,
    lastSelectedSeriesRef: undefined,
    onSamplePreparedUnits: undefined,
    pendingPreparedSampleUnits: 0,
  };
  try {
    for await (const series of iteratePrometheusBlockIndexSeries(index, checkTimeout)) {
      const selected = await readSeriesSamplesInRanges(
        series,
        [range],
        tombstones.get(series.seriesRef) ?? [],
        false,
        context,
        segmentFiles,
        undefined,
      );
      if (selected.samples.length === 0) {continue;}
      if (!selected.ordered) {await sortByTimestamp(selected.samples, checkTimeout);}
      yield Object.freeze({
        labels: series.labels,
        samples: Object.freeze(selected.samples),
      });
    }
  } finally {
    await segmentFiles.close();
  }
}

async function hasSelectionRanges(
  selectors: readonly PrometheusBlockSelector[],
  shouldYield: () => boolean,
  yieldForQueryWork: () => Promise<void>,
): Promise<boolean> {
  for (const selector of selectors) {
    if (selector.ranges.length > 0) {return true;}
    if (shouldYield()) {await yieldForQueryWork();}
  }
  return false;
}

function addSelectedRanges(
  context: BlockSelectionContext,
  series: PrometheusBlockIndexSeries,
  ranges: readonly PrometheusBlockTimeRange[],
): void | Promise<void> {
  if (ranges.length === 0) {return;}
  if (!context.selectedSeriesByRef.has(series.seriesRef)) {
    context.onSeriesSelected?.(series.labels);
    if (context.lastSelectedSeriesRef !== undefined && series.seriesRef < context.lastSelectedSeriesRef) {
      context.selectedSeriesAreOrdered = false;
    }
    context.lastSelectedSeriesRef = series.seriesRef;
  }
  context.selectedSeriesByRef.set(series.seriesRef, series);
  if (context.latestSampleOnly) {
    context.rangesBySeriesRef.set(series.seriesRef, ranges as PrometheusBlockTimeRange[]);
    return;
  }
  const selectedRanges = context.rangesBySeriesRef.get(series.seriesRef) ?? [];
  const appendRanges = (startIndex: number): void | Promise<void> => {
    for (let index = startIndex; index < ranges.length; index += 1) {
      selectedRanges.push(ranges[index]!);
      if (context.shouldYield()) {
        return context.yieldForQueryWork().then(() => appendRanges(index + 1));
      }
    }
    context.rangesBySeriesRef.set(series.seriesRef, selectedRanges);
  };
  return appendRanges(0);
}

async function readSelectedSeriesRef(
  context: BlockSelectionContext,
  seriesRef: number,
): Promise<PrometheusBlockIndexSeries | undefined> {
  if (seriesByIndex.has(context.index) || !sourceByIndex.has(context.index)) {
    return readPrometheusBlockIndexSeriesByRef(context.index, seriesRef, context.checkTimeout);
  }
  context.indexFile ??= await open(join(context.directory, 'index'), 'r');
  context.indexSeriesReadBuffer ??= Buffer.allocUnsafe(indexReadBufferBytes);
  return readPrometheusBlockIndexSeriesByRefFromFile(
    context.index,
    seriesRef,
    context.checkTimeout,
    context.indexFile,
    context.indexSeriesReadBuffer,
  );
}

async function collectBlockSelections(context: BlockSelectionContext): Promise<void> {
  for (const selector of context.selectors) {
    if (context.shouldYield()) {await context.yieldForQueryWork();}
    if (selector.ranges.length === 0) {continue;}
    if (selector.seriesRef !== undefined) {
      const series = await readSelectedSeriesRef(context, selector.seriesRef);
      if (series) {
        const added = addSelectedRanges(context, series, selector.ranges);
        if (added instanceof Promise) {await added;}
      }
      continue;
    }
    await visitBlockSeriesByMatchers(
      context.directory,
      context.index,
      selector.matchers,
      async () => context.indexFile ??= await open(join(context.directory, 'index'), 'r'),
      (series) => {
        const added = addSelectedRanges(context, series, selector.ranges);
        return added instanceof Promise ? added.then(() => false) : false;
      },
      context.checkTimeout,
      context.shouldYield,
      context.yieldForQueryWork,
      () => context.indexSeriesReadBuffer ??= Buffer.allocUnsafe(indexReadBufferBytes),
    );
  }
}

function appendSelectedSeries(
  series: PrometheusBlockIndexSeries,
  context: BlockSelectionContext,
  tombstones: ReadonlyMap<number, readonly TombstoneInterval[]>,
  segmentFiles: AsyncChunkSegmentReadCache,
  result: TimeSeries[],
  onSamplePrepared: ((sample: Sample) => void) | undefined,
): void | Promise<void> {
  const shouldYield = context.shouldYield();
  const ranges = context.rangesBySeriesRef.get(series.seriesRef) ?? [];
  if (!shouldYield && ranges.length === 1) {
    const selected = cachedSamplesInRanges(
      context.directory,
      series,
      ranges,
      tombstones.get(series.seriesRef) ?? [],
      context,
      context.latestSampleOnly,
      onSamplePrepared,
    );
    if (selected.cached) {
      if (selected.samples.length === 0) {return;}
      if (!selected.ordered) {
        return sortByTimestamp(selected.samples, context.checkTimeout).then(() => {
          result.push(Object.freeze({ labels: series.labels, samples: Object.freeze(selected.samples) }));
        });
      }
      result.push(Object.freeze({ labels: series.labels, samples: Object.freeze(selected.samples) }));
      return;
    }
  }
  return appendSelectedSeriesAsync(series, context, tombstones, segmentFiles, result, onSamplePrepared, shouldYield);
}

async function appendSelectedSeriesAsync(
  series: PrometheusBlockIndexSeries,
  context: BlockSelectionContext,
  tombstones: ReadonlyMap<number, readonly TombstoneInterval[]>,
  segmentFiles: AsyncChunkSegmentReadCache,
  result: TimeSeries[],
  onSamplePrepared: ((sample: Sample) => void) | undefined,
  shouldYield: boolean,
): Promise<void> {
  if (shouldYield) {await context.yieldForQueryWork();}
  context.checkTimeout?.();
  const ranges = await mergeRanges(context.rangesBySeriesRef.get(series.seriesRef) ?? [], context.checkTimeout);
  if (ranges.length === 0) {return;}
  const selected = await readSeriesSamplesInRanges(
    series,
    ranges,
    tombstones.get(series.seriesRef) ?? [],
    context.latestSampleOnly,
    context,
    segmentFiles,
    onSamplePrepared,
  );
  const { samples, ordered } = selected;
  if (samples.length === 0) {return;}
  if (!ordered) {await sortByTimestamp(samples, context.checkTimeout);}
  result.push(Object.freeze({ labels: series.labels, samples: Object.freeze(samples) }));
}

async function readSelectedSeries(
  context: BlockSelectionContext,
  tombstones: ReadonlyMap<number, readonly TombstoneInterval[]>,
  segmentFiles: AsyncChunkSegmentReadCache,
  result: TimeSeries[],
  onSamplePrepared: ((sample: Sample) => void) | undefined,
): Promise<void> {
  let series: Iterable<PrometheusBlockIndexSeries> = context.selectedSeriesByRef.values();
  if (!context.selectedSeriesAreOrdered) {
    const sorted = [...context.selectedSeriesByRef.values()];
    await sortCooperatively(sorted, (left, right) => left.seriesRef - right.seriesRef, context.checkTimeout);
    series = sorted;
  }
  let nextSampleYieldAt = 16_384;
  for (const item of series) {
    const selected = appendSelectedSeries(item, context, tombstones, segmentFiles, result, onSamplePrepared);
    if (selected instanceof Promise) {
      await selected;
      nextSampleYieldAt = (Math.floor(context.processedSampleWorkUnits / 16_384) + 1) * 16_384;
    } else {
      while (context.processedSampleWorkUnits >= nextSampleYieldAt) {
        await context.yieldForQueryWork();
        nextSampleYieldAt += 16_384;
      }
    }
  }
}


export async function readPrometheusBlockSelections(
  directory: string,
  index: PrometheusBlockIndex,
  selectors: readonly PrometheusBlockSelector[],
  checkTimeout?: () => void,
  onSamplePrepared?: (sample: Sample) => void,
  onSamplePreparedUnits?: (units: number) => void,
  onSeriesSelected?: (labels: readonly Label[]) => void,
): Promise<readonly TimeSeries[]> {
  let processedWorkUnits = 0;
  const shouldYield = (): boolean => {
    processedWorkUnits += 1;
    return processedWorkUnits % 4_096 === 0;
  };
  const yieldForQueryWork = async (): Promise<void> => {
    checkTimeout?.();
    await yieldToEventLoop();
    checkTimeout?.();
  };
  if (!await hasSelectionRanges(selectors, shouldYield, yieldForQueryWork)) {return Object.freeze([]);}
  const tombstones = await readTombstones(directory);
  const segmentFiles = new AsyncChunkSegmentReadCache(directory, true);
  const context: BlockSelectionContext = {
    directory,
    index,
    selectors,
    checkTimeout,
    shouldYield,
    yieldForQueryWork,
    processedSampleWorkUnits: 0,
    indexFile: undefined,
    indexSeriesReadBuffer: undefined,
    rangesBySeriesRef: new Map(),
    selectedSeriesByRef: new Map(),
    selectedSeriesAreOrdered: true,
    latestSampleOnly: selectors.length === 1 && selectors[0]!.latestSampleOnly === true,
    lastSelectedSeriesRef: undefined,
    onSamplePreparedUnits,
    onSeriesSelected,
    pendingPreparedSampleUnits: 0,
  };
  const result: TimeSeries[] = [];
  try {
    await collectBlockSelections(context);
    await readSelectedSeries(context, tombstones, segmentFiles, result, onSamplePrepared);
    flushPreparedSampleUnits(context);
  } finally {
    await Promise.all([
      segmentFiles.close(),
      ...(context.indexFile ? [context.indexFile.close()] : []),
    ]);
  }
  if (!context.selectedSeriesAreOrdered) {
    await sortCooperatively(result, (left, right) => compareLabelSets(left.labels, right.labels), checkTimeout);
  }
  return Object.freeze(result);
}

export function readPrometheusBlockRangesSync(
  directory: string,
  index: PrometheusBlockIndex,
  ranges: readonly PrometheusBlockTimeRange[],
  matchers: readonly LabelMatcher[] = [],
): readonly TimeSeries[] {
  if (ranges.length === 0) {return Object.freeze([]);}
  const mergedRanges = mergeRangesSync(ranges);
  const tombstones = readTombstonesSync(directory);
  const segmentFiles = new SyncChunkSegmentReadCache(directory);
  const result: TimeSeries[] = [];
  try {
    for (const series of index.series) {
      if (!matchesLabels(series.labels, matchers)) {continue;}
      const deleted = tombstones.get(series.seriesRef) ?? [];
      const selected = readSeriesSamplesInRangesSync(
        directory, series, mergedRanges, deleted, segmentFiles,
      );
      const { samples, ordered } = selected;
      if (samples.length > 0) {
        if (!ordered) {samples.sort((left, right) => left.timestamp - right.timestamp);}
        result.push(Object.freeze({ labels: series.labels, samples: Object.freeze(samples) }));
      }
    }
  } finally {
    segmentFiles.close();
  }
  return Object.freeze(result.sort((left, right) => compareLabelSets(left.labels, right.labels)));
}

export async function readPrometheusBlock(directory: string): Promise<PrometheusBlock> {
  const meta = await readPrometheusBlockMeta(directory);
  const indexFile = await open(join(directory, 'index'), 'r');
  let toc: BlockToc;
  let symbols: BlockIndexSymbols;
  let tombstones: ReadonlyMap<number, readonly TombstoneInterval[]>;
  try {
    const information = await indexFile.stat();
    toc = await readBlockToc(indexFile, information.size);
    symbols = await readIndexSymbols(indexFile, toc);
    await verifyIndexPostings(indexFile, toc);
    tombstones = await readTombstones(directory);
  } catch (error) {
    await indexFile.close();
    throw error;
  }
  const segmentCache = new AsyncChunkSegmentReadCache(directory);
  const series: TimeSeries[] = [];
  let indexedSeriesCount = 0;
  let rawSampleCount = 0;
  let rawFloatSampleCount = 0;
  let rawHistogramSampleCount = 0;
  let rawChunkCount = 0;

  try {
    for await (const entry of readIndexSeries(indexFile, toc, symbols)) {
      indexedSeriesCount += 1;
      const samples: Sample[] = [];
      for (const chunk of iterateChunkMetadata(entry.chunks)) {
        rawChunkCount += 1;
        const segmentIndex = safeNumber(chunk.ref >> 32n, 'Chunk segment index');
        const offset = safeNumber(chunk.ref & 0xffffffffn, 'Chunk segment offset');
        const segment = await segmentCache.get(segmentIndex);
        const decoded = await readChunkRecordDetails(segment.file, segment.size, offset, entry.labels);
        const { samples: decodedSamples } = decoded;
        const first = decodedSamples[0];
        const last = decodedSamples.at(-1);
        if (!first || !last || first.timestamp !== chunk.minTime || last.timestamp !== chunk.maxTime) {
          throw new TypeError('Chunk sample timestamps do not match the index');
        }
        if (isNativeHistogramSample(first)) {
          rawHistogramSampleCount += decodedSamples.length;
        } else {
          rawFloatSampleCount += decodedSamples.length;
        }
        rawSampleCount += decodedSamples.length;
        samples.push(...decodedSamples);
      }
      const deleted = tombstones.get(entry.ref) ?? [];
      const visibleSamples = deleted.length === 0
        ? samples
        : samples.filter((sample) => !deleted.some(({ minTime, maxTime }) =>
          BigInt(sample.timestamp) >= minTime && BigInt(sample.timestamp) <= maxTime));
      series.push(Object.freeze({ labels: entry.labels, samples: Object.freeze(visibleSamples) }));
    }
  } finally {
    await Promise.all([segmentCache.close(), indexFile.close()]);
  }

  if (meta.stats.numSamples !== rawSampleCount
    || meta.stats.numFloatSamples !== rawFloatSampleCount
    || meta.stats.numHistogramSamples !== rawHistogramSampleCount
    || meta.stats.numSeries !== indexedSeriesCount
    || meta.stats.numChunks !== rawChunkCount) {
    throw new TypeError('Block statistics do not match its index and chunks');
  }

  return Object.freeze({ directory, meta, series: Object.freeze(series) });
}
