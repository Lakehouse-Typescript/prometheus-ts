import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsFingerprint, type Label } from '../../model/labels.js';
import type { NativeHistogramSample } from '../../model/histogram.js';
import {
  type PrometheusBlockIndex,
  allocateDecodedSeriesCacheId,
  type BlockIndexSymbols,
  type PrometheusBlockIndexPostings,
  type PrometheusBlockIndexSeries,
  chunkCount,
  chunkMetadataAt,
  type PrometheusBlockIndexChunk,
  iterateChunkMetadata,
  publicChunksByIndexSeries,
  materializeIndexSymbols,
  forgetDecodedSeries,
  forgetDecodedSymbols,
  sourceByIndex,
  seriesByIndex,
  cachedMaterializedIndexSeries,
  packedChunkMetadataBytesByIndex,
  postingsByIndex,
  timeRangeByIndex,
} from './index-cache.js';
import { readPrometheusBlockMeta, safeNumber } from './binary-format.js';
import {
  verifyIndexPostings,
  readIndexSeries,
  createPublicIndexSeries,
  rememberMaterializedIndexSeriesForBlock,
  readIndexSeriesSync,
  packedMetadataBytesForSeries,
} from './index-postings.js';
import { AsyncChunkSegmentReadCache } from './chunk-io.js';
import { readChunkRecordDetails } from './series-reading.js';
import type { BlockToc, IndexedSeries } from './index-reading.js';
import { readBlockToc, readIndexSymbols } from './index-reading.js';

export function histogramBucketCount(sample: NativeHistogramSample): number {
  return sample.histogram.negativeSpans.reduce((total, span) => total + span.length, 0)
    + sample.histogram.positiveSpans.reduce((total, span) => total + span.length, 0);
}

type IndexReadOptions = Readonly<{
  includeChunkDetails?: boolean;
  lazySeries?: boolean;
  labelSets?: Map<string, readonly Label[]>;
  labelSetCache?: Readonly<{ intern: (labels: readonly Label[]) => readonly Label[] }>;
}>;

type IndexReadProgress = {
  rawSampleCount: number;
  rawFloatSampleCount: number;
  rawHistogramSampleCount: number;
  rawChunkCount: number;
  packedChunkMetadataBytes: number;
  workUnits: number;
  indexedSeriesCount: number;
  startTime: number | undefined;
  endTime: number | undefined;
  series: PrometheusBlockIndexSeries[];
};

type IndexReadContext = Readonly<{
  meta: Awaited<ReturnType<typeof readPrometheusBlockMeta>>;
  includeChunkDetails: boolean;
  lazySeries: boolean;
  options: IndexReadOptions;
  segmentFiles: AsyncChunkSegmentReadCache;
  progress: IndexReadProgress;
}>;

function createIndexReadProgress(): IndexReadProgress {
  return {
    rawSampleCount: 0,
    rawFloatSampleCount: 0,
    rawHistogramSampleCount: 0,
    rawChunkCount: 0,
    packedChunkMetadataBytes: 0,
    workUnits: 0,
    indexedSeriesCount: 0,
    startTime: undefined,
    endTime: undefined,
    series: [],
  };
}

async function recordIndexWork(progress: IndexReadProgress): Promise<void> {
  progress.workUnits += 1;
  if (progress.workUnits % 4_096 === 0) {await yieldToEventLoop();}
}

function labelsForIndexSeries(labels: readonly Label[], options: IndexReadOptions): readonly Label[] {
  if (options.labelSetCache) {return options.labelSetCache.intern(labels);}
  if (!options.labelSets) {return labels;}
  const fingerprint = labelsFingerprint(labels);
  const interned = options.labelSets.get(fingerprint) ?? labels;
  options.labelSets.set(fingerprint, interned);
  return interned;
}

function recordDecodedSampleCount(encoding: number, count: number, progress: IndexReadProgress): void {
  if (encoding === 1 || encoding === 4) {
    progress.rawFloatSampleCount += count;
    return;
  }
  if (encoding === 2 || encoding === 3 || encoding === 5 || encoding === 6) {
    progress.rawHistogramSampleCount += count;
    return;
  }
  throw new TypeError(`Unsupported Prometheus chunk encoding ${encoding}`);
}

async function readChunkDetails(
  chunk: ReturnType<typeof iterateChunkMetadata> extends Iterable<infer Chunk> ? Chunk : never,
  labels: readonly Label[],
  segmentFiles: AsyncChunkSegmentReadCache,
  progress: IndexReadProgress,
): Promise<PrometheusBlockIndexChunk> {
  const segmentIndex = safeNumber(chunk.ref >> 32n, 'Chunk segment index');
  const offset = safeNumber(chunk.ref & 0xffffffffn, 'Chunk segment offset');
  const segment = await segmentFiles.get(segmentIndex);
  const decoded = await readChunkRecordDetails(segment.file, segment.size, offset, labels);
  const { samples, encoding, dataBytes, recordBytes } = decoded;
  recordDecodedSampleCount(encoding, samples.length, progress);
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || first.timestamp !== chunk.minTime || last.timestamp !== chunk.maxTime) {
    throw new TypeError('Chunk sample timestamps do not match the index');
  }
  progress.rawSampleCount += samples.length;
  return Object.freeze({
    chunkRef: chunk.ref.toString(),
    minTime: chunk.minTime,
    maxTime: chunk.maxTime,
    encoding,
    dataBytes,
    recordBytes,
    numSamples: samples.length,
    ...(encoding === 2 || encoding === 3 || encoding === 5 || encoding === 6
      ? { histogramBucketCount: samples.reduce((total, sample) => total + histogramBucketCount(sample as NativeHistogramSample), 0) }
      : {}),
  });
}

function packedMetadataByteLength(entry: IndexedSeries): number {
  const checkpoints = entry.chunks.checkpoints;
  if (!checkpoints) {return entry.chunks.bytes.byteLength;}
  return entry.chunks.bytes.byteLength
    + checkpoints.byteOffsets.byteLength
    + checkpoints.previousMaxTimes.byteLength
    + checkpoints.previousRefs.byteLength
    + checkpoints.maxTimes.byteLength;
}

async function readOneIndexSeries(entry: IndexedSeries, context: IndexReadContext): Promise<void> {
  const { progress, meta, options, includeChunkDetails, lazySeries, segmentFiles } = context;
  progress.indexedSeriesCount += 1;
  const chunkMetadata = entry.chunks;
  const count = chunkCount(chunkMetadata);
  if (count === 0) {throw new TypeError('Prometheus index series must contain at least one chunk');}
  const firstChunk = chunkMetadataAt(chunkMetadata, 0);
  const lastChunk = chunkMetadataAt(chunkMetadata, count - 1);
  progress.startTime = progress.startTime === undefined
    ? firstChunk.minTime
    : Math.min(progress.startTime, firstChunk.minTime);
  progress.endTime = progress.endTime === undefined
    ? lastChunk.maxTime
    : Math.max(progress.endTime, lastChunk.maxTime);
  const labels = labelsForIndexSeries(entry.labels, options);
  const chunks: PrometheusBlockIndexChunk[] = [];
  for (const chunk of iterateChunkMetadata(chunkMetadata)) {
    if (chunk.minTime < meta.minTime || chunk.maxTime >= meta.maxTime) {
      throw new TypeError('Index chunk falls outside the block metadata time range');
    }
    progress.rawChunkCount += 1;
    await recordIndexWork(progress);
    if (includeChunkDetails) {chunks.push(await readChunkDetails(chunk, labels, segmentFiles, progress));}
  }
  await recordIndexWork(progress);
  const indexedBlockSeries = createPublicIndexSeries({ ...entry, labels });
  if (includeChunkDetails) {publicChunksByIndexSeries.set(indexedBlockSeries, Object.freeze(chunks));}
  progress.packedChunkMetadataBytes += packedMetadataByteLength(entry);
  if (!lazySeries) {progress.series.push(indexedBlockSeries);}
}

async function collectIndexSeries(
  indexFile: FileHandle,
  toc: BlockToc,
  symbols: BlockIndexSymbols,
  cacheId: number,
  context: IndexReadContext,
): Promise<void> {
  for await (const entry of readIndexSeries(indexFile, toc, symbols, undefined, cacheId)) {
    await readOneIndexSeries(entry, context);
  }
}

async function readIndexSections(
  indexFile: FileHandle,
  lazySeries: boolean,
): Promise<Readonly<{ toc: BlockToc; symbols: BlockIndexSymbols; postings: PrometheusBlockIndexPostings }>> {
  try {
    const information = await indexFile.stat();
    const toc = await readBlockToc(indexFile, information.size);
    const symbols = await readIndexSymbols(indexFile, toc, lazySeries);
    const postings = await verifyIndexPostings(indexFile, toc);
    return { toc, symbols, postings };
  } catch (error) {
    await indexFile.close();
    throw error;
  }
}

function validateIndexStats(
  meta: Awaited<ReturnType<typeof readPrometheusBlockMeta>>,
  includeChunkDetails: boolean,
  progress: IndexReadProgress,
): void {
  if (meta.stats.numSeries !== progress.indexedSeriesCount || meta.stats.numChunks !== progress.rawChunkCount) {
    throw new TypeError('Block statistics do not match its index');
  }
  if (includeChunkDetails && (meta.stats.numSamples !== progress.rawSampleCount
    || meta.stats.numFloatSamples !== progress.rawFloatSampleCount
    || meta.stats.numHistogramSamples !== progress.rawHistogramSampleCount)) {
    throw new TypeError('Block statistics do not match its index and chunks');
  }
}

function createIndexResult(
  directory: string,
  meta: Awaited<ReturnType<typeof readPrometheusBlockMeta>>,
  toc: BlockToc,
  symbols: BlockIndexSymbols,
  postings: PrometheusBlockIndexPostings,
  cacheId: number,
  lazySeries: boolean,
  progress: IndexReadProgress,
): PrometheusBlockIndex {
  const materializedSeries: readonly PrometheusBlockIndexSeries[] | undefined = lazySeries
    ? undefined
    : Object.freeze(progress.series);
  const result = Object.freeze({
    directory,
    meta,
    get series(): readonly PrometheusBlockIndexSeries[] {
      if (materializedSeries === undefined) {
        const cached = cachedMaterializedIndexSeries(result);
        if (cached) {return cached;}
        symbols = materializeIndexSymbols(symbols);
        forgetDecodedSeries(cacheId);
        forgetDecodedSymbols(cacheId);
        sourceByIndex.set(result, Object.freeze({ path: join(directory, 'index'), toc, symbols, cacheId }));
        const loaded = Object.freeze([...readIndexSeriesSync(join(directory, 'index'), toc, symbols, cacheId)]
          .map(createPublicIndexSeries));
        rememberMaterializedIndexSeriesForBlock(result, loaded);
        packedChunkMetadataBytesByIndex.set(result, loaded.reduce(
          (total, series) => total + packedMetadataBytesForSeries(series),
          0,
        ));
        return loaded;
      }
      return materializedSeries;
    },
  });
  postingsByIndex.set(result, postings);
  sourceByIndex.set(result, Object.freeze({ path: join(directory, 'index'), toc, symbols, cacheId }));
  if (materializedSeries !== undefined) {seriesByIndex.set(result, materializedSeries);}
  packedChunkMetadataBytesByIndex.set(result, lazySeries ? 0 : progress.packedChunkMetadataBytes);
  timeRangeByIndex.set(result, Object.freeze({ startTime: progress.startTime, endTime: progress.endTime }));
  return result;
}

export async function readPrometheusBlockIndex(
  directory: string,
  options: IndexReadOptions = {},
): Promise<PrometheusBlockIndex> {
  const meta = await readPrometheusBlockMeta(directory);
  const includeChunkDetails = options.includeChunkDetails ?? false;
  const lazySeries = options.lazySeries === true && !includeChunkDetails;
  const cacheId = allocateDecodedSeriesCacheId();
  const indexFile = await open(join(directory, 'index'), 'r');
  const { toc, symbols, postings } = await readIndexSections(indexFile, lazySeries);
  const segmentFiles = new AsyncChunkSegmentReadCache(directory);
  const progress = createIndexReadProgress();
  const context: IndexReadContext = {
    meta,
    includeChunkDetails,
    lazySeries,
    options,
    segmentFiles,
    progress,
  };
  try {
    await collectIndexSeries(indexFile, toc, symbols, cacheId, context);
  } finally {
    await Promise.all([segmentFiles.close(), indexFile.close()]);
  }
  validateIndexStats(meta, includeChunkDetails, progress);
  return createIndexResult(directory, meta, toc, symbols, postings, cacheId, lazySeries, progress);
}
