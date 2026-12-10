import { isNativeHistogramSample, type Sample } from '../../model/sample.js';
import type { PrometheusBlockIndexSeries } from './index-cache.js';
import { iterateIndexedSeriesChunks } from './index-cache.js';
import { type PrometheusBlockTimeRange, safeNumber } from './binary-format.js';
import { type TombstoneInterval } from './index-reading.js';
import type { AsyncChunkSegmentReadCache, SyncChunkSegmentReadCache } from './chunk-io.js';
import { readChunkRecord, readChunkRecordSync } from './series-reading.js';
import { cachedDecodedChunkSamples, rememberDecodedChunkSamples } from './decoded-chunk-cache.js';
import type { BlockSelectionContext } from './selection-context.js';
import { reportPreparedSample, reportPreparedSampleUnitCount } from './selection-context.js';

const latestSampleBySeries = new WeakMap<PrometheusBlockIndexSeries, Sample>();

export function chunkOverlapsRanges(
  chunk: ReturnType<typeof iterateIndexedSeriesChunks> extends Iterable<infer Chunk> ? Chunk : never,
  ranges: readonly PrometheusBlockTimeRange[],
): boolean {
  return ranges.some((range) => chunk.maxTime >= range.minTime && chunk.minTime <= range.maxTime);
}

function lowerBoundSampleTimestamp(samples: readonly Sample[], timestamp: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (samples[middle]!.timestamp < timestamp) {low = middle + 1;}
    else {high = middle;}
  }
  return low;
}

function upperBoundSampleTimestamp(samples: readonly Sample[], timestamp: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (samples[middle]!.timestamp <= timestamp) {low = middle + 1;}
    else {high = middle;}
  }
  return low;
}

function isDeletedSample(sample: Sample, deleted: readonly TombstoneInterval[]): boolean {
  return deleted.some(({ minTime, maxTime }) =>
    BigInt(sample.timestamp) >= minTime && BigInt(sample.timestamp) <= maxTime);
}

type IndexedSeriesChunk = ReturnType<typeof iterateIndexedSeriesChunks> extends Iterable<infer Chunk> ? Chunk : never;

type SampleOrdering = { previousTimestamp: number; ordered: boolean };

type SampleRangeIndexes = Readonly<{ start: number; end: number }>;

async function readDecodedChunkSamples(
  series: PrometheusBlockIndexSeries,
  chunk: IndexedSeriesChunk,
  context: BlockSelectionContext,
  segmentFiles: AsyncChunkSegmentReadCache,
): Promise<readonly Sample[]> {
  const cacheKey = `${context.directory}\0${chunk.ref}`;
  let decoded = cachedDecodedChunkSamples(cacheKey);
  if (!decoded) {
    const segmentIndex = safeNumber(chunk.ref >> 32n, 'Chunk segment index');
    const offset = safeNumber(chunk.ref & 0xffffffffn, 'Chunk segment offset');
    const segment = await segmentFiles.get(segmentIndex);
    decoded = await readChunkRecord(segment.file, segment.size, offset, series.labels, segment.readWindow);
    rememberDecodedChunkSamples(cacheKey, decoded);
  }
  const first = decoded[0];
  const last = decoded.at(-1);
  if (!first || !last || first.timestamp !== chunk.minTime || last.timestamp !== chunk.maxTime) {
    throw new TypeError('Chunk sample timestamps do not match the index');
  }
  return decoded;
}

function sampleRangeIndexes(samples: readonly Sample[], range: PrometheusBlockTimeRange): SampleRangeIndexes | undefined {
  const first = samples[0]!;
  const last = samples.at(-1)!;
  if (range.minTime > last.timestamp || range.maxTime < first.timestamp) {return undefined;}
  return {
    start: lowerBoundSampleTimestamp(samples, range.minTime),
    end: upperBoundSampleTimestamp(samples, range.maxTime),
  };
}

function latestUndeletedSampleInRange(
  samples: readonly Sample[],
  range: PrometheusBlockTimeRange,
  deleted: readonly TombstoneInterval[],
): Sample | undefined {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || range.minTime > last.timestamp || range.maxTime < first.timestamp) {return undefined;}
  if (range.maxTime >= last.timestamp) {
    if (deleted.length === 0) {return last.timestamp >= range.minTime ? last : undefined;}
    for (let index = samples.length - 1; index >= 0; index -= 1) {
      const sample = samples[index]!;
      if (sample.timestamp < range.minTime) {break;}
      if (!isDeletedSample(sample, deleted)) {return sample;}
    }
    return undefined;
  }
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (samples[middle]!.timestamp <= range.maxTime) {low = middle + 1;}
    else {high = middle;}
  }
  for (let index = low - 1; index >= 0; index -= 1) {
    const sample = samples[index]!;
    if (sample.timestamp < range.minTime) {break;}
    if (deleted.length > 0 && isDeletedSample(sample, deleted)) {continue;}
    return sample;
  }
  return undefined;
}

async function appendSamplesInRange(
  samples: readonly Sample[],
  indexes: SampleRangeIndexes,
  deleted: readonly TombstoneInterval[],
  context: BlockSelectionContext,
  order: SampleOrdering,
  selectedSamples: Sample[],
  onSamplePrepared: ((sample: Sample) => void) | undefined,
): Promise<void> {
  for (let index = indexes.start; index < indexes.end; index += 1) {
    context.processedSampleWorkUnits += 1;
    if ((context.processedSampleWorkUnits & 0xff) === 0) {context.checkTimeout?.();}
    if ((context.processedSampleWorkUnits & 0x3fff) === 0) {await context.yieldForQueryWork();}
    const sample = samples[index]!;
    if (deleted.length > 0 && isDeletedSample(sample, deleted)) {continue;}
    if (sample.timestamp < order.previousTimestamp) {order.ordered = false;}
    order.previousTimestamp = sample.timestamp;
    reportPreparedSample(context, sample, onSamplePrepared);
    selectedSamples.push(sample);
  }
}

export async function readSeriesSamplesInRanges(
  series: PrometheusBlockIndexSeries,
  ranges: readonly PrometheusBlockTimeRange[],
  deleted: readonly TombstoneInterval[],
  latestSampleOnly: boolean,
  context: BlockSelectionContext,
  segmentFiles: AsyncChunkSegmentReadCache,
  onSamplePrepared: ((sample: Sample) => void) | undefined,
): Promise<Readonly<{ samples: Sample[]; ordered: boolean }>> {
  const samples: Sample[] = [];
  const order = { previousTimestamp: Number.MIN_SAFE_INTEGER, ordered: true };
  let latestSample: Sample | undefined;
  for (const chunk of iterateIndexedSeriesChunks(series)) {
    if (context.shouldYield()) {await context.yieldForQueryWork();}
    context.checkTimeout?.();
    if (!chunkOverlapsRanges(chunk, ranges)) {continue;}
    const decoded = await readDecodedChunkSamples(series, chunk, context, segmentFiles);
    for (const range of ranges) {
      if (range.minTime > chunk.maxTime) {break;}
      if (latestSampleOnly) {
        const sample = latestUndeletedSampleInRange(decoded, range, deleted);
        if (sample && (!latestSample || sample.timestamp > latestSample.timestamp)) {latestSample = sample;}
        continue;
      }
      const indexes = sampleRangeIndexes(decoded, range);
      if (!indexes) {continue;}
      await appendSamplesInRange(decoded, indexes, deleted, context, order, samples, onSamplePrepared);
    }
  }
  if (latestSampleOnly) {
    if (deleted.length === 0 && latestSample?.timestamp === series.maxTime) {
      latestSampleBySeries.set(series, latestSample);
    }
    if (latestSample) {
      reportPreparedSample(context, latestSample, onSamplePrepared);
      samples.push(latestSample);
    }
    return Object.freeze({ samples, ordered: true });
  }
  return Object.freeze({ samples, ordered: order.ordered });
}

type CachedRangeChunk = Readonly<{ samples: readonly Sample[]; indexes: SampleRangeIndexes; floatSamples: boolean }>;

type CachedSampleResult = Readonly<{ cached: false }>
  | Readonly<{ cached: true; samples: Sample[]; ordered: boolean }>;

function cachedLatestSampleInRanges(
  directory: string,
  series: PrometheusBlockIndexSeries,
  ranges: readonly PrometheusBlockTimeRange[],
  deleted: readonly TombstoneInterval[],
  context: BlockSelectionContext,
  onSamplePrepared: ((sample: Sample) => void) | undefined,
): CachedSampleResult {
  const range = ranges.length === 1 ? ranges[0] : undefined;
  const cached = deleted.length === 0 ? latestSampleBySeries.get(series) : undefined;
  if (range && cached && range.maxTime >= series.maxTime) {
    if (range.minTime > series.maxTime) {return { cached: true, samples: [], ordered: true };}
    reportPreparedSample(context, cached, onSamplePrepared);
    return { cached: true, samples: [cached], ordered: true };
  }
  let latestSample: Sample | undefined;
  for (const chunk of iterateIndexedSeriesChunks(series)) {
    context.checkTimeout?.();
    if (!chunkOverlapsRanges(chunk, ranges)) {continue;}
    const decoded = cachedDecodedChunkSamples(`${directory}\0${chunk.ref}`);
    if (!decoded) {return { cached: false };}
    for (const rangeInChunk of ranges) {
      if (rangeInChunk.minTime > chunk.maxTime) {break;}
      const sample = latestUndeletedSampleInRange(decoded, rangeInChunk, deleted);
      if (sample && (!latestSample || sample.timestamp > latestSample.timestamp)) {latestSample = sample;}
    }
  }
  if (!latestSample) {return { cached: true, samples: [], ordered: true };}
  if (deleted.length === 0 && latestSample.timestamp === series.maxTime) {latestSampleBySeries.set(series, latestSample);}
  reportPreparedSample(context, latestSample, onSamplePrepared);
  return { cached: true, samples: [latestSample], ordered: true };
}

function cachedChunksInRanges(
  directory: string,
  series: PrometheusBlockIndexSeries,
  ranges: readonly PrometheusBlockTimeRange[],
  context: BlockSelectionContext,
): Readonly<{ chunks: CachedRangeChunk[]; sampleCount: number }> | undefined {
  const chunks: CachedRangeChunk[] = [];
  let sampleCount = 0;
  for (const chunk of iterateIndexedSeriesChunks(series)) {
    context.checkTimeout?.();
    if (!chunkOverlapsRanges(chunk, ranges)) {continue;}
    const decoded = cachedDecodedChunkSamples(`${directory}\0${chunk.ref}`);
    if (!decoded) {return undefined;}
    for (const range of ranges) {
      if (range.minTime > chunk.maxTime) {break;}
      const indexes = sampleRangeIndexes(decoded, range);
      if (!indexes) {continue;}
      sampleCount += indexes.end - indexes.start;
      if (sampleCount > 16_384) {return undefined;}
      chunks.push({ samples: decoded, indexes, floatSamples: !isNativeHistogramSample(decoded[0]!) });
    }
  }
  return { chunks, sampleCount };
}

function appendCachedFloatSamples(
  chunks: readonly CachedRangeChunk[],
  sampleCount: number,
  context: BlockSelectionContext,
): Readonly<{ samples: Sample[]; ordered: boolean }> {
  const samples = new Array<Sample>(sampleCount);
  let selectedIndex = 0;
  let previousTimestamp = Number.MIN_SAFE_INTEGER;
  let ordered = true;
  let nextTimeoutCheck = (Math.floor(context.processedSampleWorkUnits / 256) + 1) * 256;
  for (const { samples: chunkSamples, indexes } of chunks) {
    const first = chunkSamples[indexes.start]!;
    const last = chunkSamples[indexes.end - 1]!;
    if (first.timestamp < previousTimestamp) {ordered = false;}
    previousTimestamp = last.timestamp;
    for (let index = indexes.start; index < indexes.end; index += 1) {samples[selectedIndex++] = chunkSamples[index]!;}
    context.processedSampleWorkUnits += indexes.end - indexes.start;
    while (context.processedSampleWorkUnits >= nextTimeoutCheck) {
      context.checkTimeout?.();
      nextTimeoutCheck += 256;
    }
  }
  reportPreparedSampleUnitCount(context, sampleCount);
  return { samples, ordered };
}

function appendCachedSamplesWithFiltering(
  chunks: readonly CachedRangeChunk[],
  deleted: readonly TombstoneInterval[],
  context: BlockSelectionContext,
  onSamplePrepared: ((sample: Sample) => void) | undefined,
): Readonly<{ samples: Sample[]; ordered: boolean }> {
  const samples: Sample[] = [];
  let previousTimestamp = Number.MIN_SAFE_INTEGER;
  let ordered = true;
  for (const { samples: chunkSamples, indexes } of chunks) {
    for (let index = indexes.start; index < indexes.end; index += 1) {
      context.processedSampleWorkUnits += 1;
      if ((context.processedSampleWorkUnits & 0xff) === 0) {context.checkTimeout?.();}
      const sample = chunkSamples[index]!;
      if (deleted.length > 0 && isDeletedSample(sample, deleted)) {continue;}
      if (sample.timestamp < previousTimestamp) {ordered = false;}
      previousTimestamp = sample.timestamp;
      reportPreparedSample(context, sample, onSamplePrepared);
      samples.push(sample);
    }
  }
  return { samples, ordered };
}

export function cachedSamplesInRanges(
  directory: string,
  series: PrometheusBlockIndexSeries,
  ranges: readonly PrometheusBlockTimeRange[],
  deleted: readonly TombstoneInterval[],
  context: BlockSelectionContext,
  latestSampleOnly: boolean,
  onSamplePrepared: ((sample: Sample) => void) | undefined,
): Readonly<{ cached: false }> | Readonly<{ cached: true; samples: Sample[]; ordered: boolean }> {
  if (latestSampleOnly) {return cachedLatestSampleInRanges(directory, series, ranges, deleted, context, onSamplePrepared);}
  const cachedChunks = cachedChunksInRanges(directory, series, ranges, context);
  if (!cachedChunks) {return { cached: false };}
  const canAppendFloatChunksInBatches = deleted.length === 0
    && onSamplePrepared === undefined
    && cachedChunks.chunks.every(({ floatSamples }) => floatSamples);
  const result = canAppendFloatChunksInBatches
    ? appendCachedFloatSamples(cachedChunks.chunks, cachedChunks.sampleCount, context)
    : appendCachedSamplesWithFiltering(cachedChunks.chunks, deleted, context, onSamplePrepared);
  return { cached: true, ...result };
}

export function readSeriesSamplesInRangesSync(
  directory: string,
  series: PrometheusBlockIndexSeries,
  ranges: readonly PrometheusBlockTimeRange[],
  deleted: readonly TombstoneInterval[],
  segmentFiles: SyncChunkSegmentReadCache,
): Readonly<{ samples: Sample[]; ordered: boolean }> {
  const samples: Sample[] = [];
  let previousTimestamp = Number.MIN_SAFE_INTEGER;
  let ordered = true;
  for (const chunk of iterateIndexedSeriesChunks(series)) {
    if (!chunkOverlapsRanges(chunk, ranges)) {continue;}
    const cacheKey = `${directory}\0${chunk.ref}`;
    let decoded = cachedDecodedChunkSamples(cacheKey);
    if (!decoded) {
      const segmentIndex = safeNumber(chunk.ref >> 32n, 'Chunk segment index');
      const offset = safeNumber(chunk.ref & 0xffffffffn, 'Chunk segment offset');
      const segment = segmentFiles.get(segmentIndex);
      decoded = readChunkRecordSync(segment.fd, segment.size, offset, series.labels);
      rememberDecodedChunkSamples(cacheKey, decoded);
    }
    const first = decoded[0];
    const last = decoded.at(-1);
    if (!first || !last || first.timestamp !== chunk.minTime || last.timestamp !== chunk.maxTime) {
      throw new TypeError('Chunk sample timestamps do not match the index');
    }
    for (const range of ranges) {
      if (range.minTime > chunk.maxTime) {break;}
      if (range.maxTime < chunk.minTime) {continue;}
      const rangeStartIndex = lowerBoundSampleTimestamp(decoded, range.minTime);
      const rangeEndIndex = upperBoundSampleTimestamp(decoded, range.maxTime);
      for (let index = rangeStartIndex; index < rangeEndIndex; index += 1) {
        const sample = decoded[index]!;
        if (deleted.length > 0 && isDeletedSample(sample, deleted)) {continue;}
        if (sample.timestamp < previousTimestamp) {ordered = false;}
        previousTimestamp = sample.timestamp;
        samples.push(sample);
      }
    }
  }
  return Object.freeze({ samples, ordered });
}
