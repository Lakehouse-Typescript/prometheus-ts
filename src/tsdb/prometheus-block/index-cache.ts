import { type Label } from '../../model/labels.js';
import { type TimeSeries } from '../../model/sample.js';
import { type BlockToc, type ChunkMetadata } from './index-reading.js';
import { BinaryReader, type ChunkMeta, safeNumber, addTimestampDelta } from './binary-format.js';

export const indexMagic = 0xbaaad700;

export const chunksMagic = 0x85bd40dd;

export const chunkSegmentHeaderSize = 8;

export const PROMETHEUS_MAX_CHUNK_SAMPLES = 120;

export const maxPrometheusHistogramChunkBytes = 1024 * 1024;

export const maxChunkSegmentBytes = 512 * 1024 * 1024;

export const postingTableAnchorInterval = 128;

export const maxPostingListCacheBytes = 16 * 1024 * 1024;

export const maxPostingListReadBytes = 4 * 1024 * 1024;

export const chunkSegmentWriteBufferBytes = 4 * 1024 * 1024;

export const blockIndexWriteBufferBytes = 4 * 1024 * 1024;

export const staleNaNBits = 0x7ff0000000000002n;

export const crockfordBase32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export type PrometheusBlockMeta = Readonly<{
  ulid: string;
  minTime: number;
  maxTime: number;
  stats: Readonly<{
    numSamples: number;
    numFloatSamples: number;
    numHistogramSamples: number;
    numSeries: number;
    numChunks: number;
    numTombstones?: number;
  }>;
  compaction: Readonly<{
    level: number;
    sources: readonly string[];
    deletable?: boolean;
    parents?: readonly PrometheusBlockParent[];
    failed?: boolean;
    hints?: readonly string[];
  }>;
  version: 1;
}>;

export type PrometheusBlockParent = Readonly<{
  ulid: string;
  minTime: number;
  maxTime: number;
}>;

export type PrometheusBlock = Readonly<{
  directory: string;
  meta: PrometheusBlockMeta;
  series: readonly TimeSeries[];
}>;

export type PrometheusBlockIndexChunk = Readonly<{
  chunkRef: string;
  minTime: number;
  maxTime: number;
  encoding?: number;
  dataBytes?: number;
  recordBytes?: number;
  numSamples?: number;
  histogramBucketCount?: number;
}>;

export type PrometheusBlockIndexSeries = Readonly<{
  seriesRef: number;
  labels: readonly Label[];
  minTime: number;
  maxTime: number;
  chunks: readonly PrometheusBlockIndexChunk[];
}>;

export type PrometheusBlockIndexPostingAnchor = Readonly<{
  name: string;
  value: string;
  entryIndex: number;
  fileOffset: number;
}>;

export type PrometheusBlockIndexPostings = Readonly<{
  anchors: readonly PrometheusBlockIndexPostingAnchor[];
  entryCount: number;
  bodyEnd: number;
  postingsEnd: number;
}>;

export type PrometheusBlockIndex = Readonly<{
  directory: string;
  meta: PrometheusBlockMeta;
  series: readonly PrometheusBlockIndexSeries[];
}>;

export type CompactBlockIndexSymbols = Readonly<{
  bytes: Buffer;
  offsets: Uint32Array | Float64Array;
}>;

export type BlockIndexSymbols = readonly string[] | CompactBlockIndexSymbols;

export type PrometheusBlockIndexSource = Readonly<{
  path: string;
  toc: BlockToc;
  symbols: BlockIndexSymbols;
  cacheId: number;
}>;

export const postingsByIndex = new WeakMap<PrometheusBlockIndex, PrometheusBlockIndexPostings>();

export const packedChunkMetadataBytesByIndex = new WeakMap<PrometheusBlockIndex, number>();

export const seriesByIndex = new WeakMap<PrometheusBlockIndex, readonly PrometheusBlockIndexSeries[]>();

export const maxMaterializedIndexSeriesCacheBytes = 32 * 1024 * 1024;

const materializedIndexSeriesCache = new Map<PrometheusBlockIndex, number>();
let materializedIndexSeriesCacheBytes = 0;

export function cachedMaterializedIndexSeries(
  index: PrometheusBlockIndex,
): readonly PrometheusBlockIndexSeries[] | undefined {
  const cached = seriesByIndex.get(index);
  if (!cached) {return undefined;}
  const bytes = materializedIndexSeriesCache.get(index);
  if (bytes !== undefined) {
    materializedIndexSeriesCache.delete(index);
    materializedIndexSeriesCache.set(index, bytes);
  }
  return cached;
}

export function rememberMaterializedIndexSeries(
  index: PrometheusBlockIndex,
  series: readonly PrometheusBlockIndexSeries[],
  bytes: number,
): void {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxMaterializedIndexSeriesCacheBytes) {return;}
  const previousBytes = materializedIndexSeriesCache.get(index);
  if (previousBytes !== undefined) {
    materializedIndexSeriesCacheBytes -= previousBytes;
    materializedIndexSeriesCache.delete(index);
  }
  while (materializedIndexSeriesCacheBytes + bytes > maxMaterializedIndexSeriesCacheBytes) {
    const oldest = materializedIndexSeriesCache.entries().next().value as [PrometheusBlockIndex, number] | undefined;
    if (oldest === undefined) {break;}
    materializedIndexSeriesCache.delete(oldest[0]);
    seriesByIndex.delete(oldest[0]);
    materializedIndexSeriesCacheBytes -= oldest[1];
  }
  seriesByIndex.set(index, series);
  materializedIndexSeriesCache.set(index, bytes);
  materializedIndexSeriesCacheBytes += bytes;
}

export const sourceByIndex = new WeakMap<PrometheusBlockIndex, PrometheusBlockIndexSource>();

export const timeRangeByIndex = new WeakMap<PrometheusBlockIndex, Readonly<{
  startTime: number | undefined;
  endTime: number | undefined;
}>>();

export const chunksByIndexSeries = new WeakMap<PrometheusBlockIndexSeries, ChunkMetadata>();

export const publicChunksByIndexSeries = new WeakMap<PrometheusBlockIndexSeries, readonly PrometheusBlockIndexChunk[]>();

export const chunkCheckpointInterval = 128;

export const maxDecodedSeriesCacheBytes = 8 * 1024 * 1024;

export const maxDecodedSymbolCacheBytes = 4 * 1024 * 1024;

export const decodedSeriesCache = new Map<string, Readonly<{ series: PrometheusBlockIndexSeries; bytes: number }>>();

export const decodedSymbolCache = new Map<string, Readonly<{ symbol: string; bytes: number }>>();

export let decodedSeriesCacheBytes = 0;

export let decodedSymbolCacheBytes = 0;

export let nextDecodedSeriesCacheId = 0;

export function allocateDecodedSeriesCacheId(): number {
  nextDecodedSeriesCacheId += 1;
  return nextDecodedSeriesCacheId;
}

export function decodedSeriesCacheKey(cacheId: number, seriesRef: number): string {
  return `${cacheId}\0${seriesRef}`;
}

export function cachedDecodedSeries(cacheId: number, seriesRef: number): PrometheusBlockIndexSeries | undefined {
  const key = decodedSeriesCacheKey(cacheId, seriesRef);
  const cached = decodedSeriesCache.get(key);
  if (!cached) {return undefined;}
  decodedSeriesCache.delete(key);
  decodedSeriesCache.set(key, cached);
  return cached.series;
}

export function rememberDecodedSeries(cacheId: number, series: PrometheusBlockIndexSeries): void {
  const chunks = chunksByIndexSeries.get(series);
  if (!chunks) {return;}
  let bytes = 128 + chunks.bytes.byteLength;
  if (chunks.checkpoints) {
    bytes += chunks.checkpoints.byteOffsets.byteLength
      + chunks.checkpoints.previousMaxTimes.byteLength
      + chunks.checkpoints.previousRefs.byteLength
      + chunks.checkpoints.maxTimes.byteLength;
  }
  for (const label of series.labels) {
    bytes += 48 + Buffer.byteLength(label.name) + Buffer.byteLength(label.value);
  }
  if (bytes > maxDecodedSeriesCacheBytes) {return;}
  const key = decodedSeriesCacheKey(cacheId, series.seriesRef);
  const previous = decodedSeriesCache.get(key);
  if (previous) {
    decodedSeriesCacheBytes -= previous.bytes;
    decodedSeriesCache.delete(key);
  }
  while (decodedSeriesCacheBytes + bytes > maxDecodedSeriesCacheBytes) {
    const oldestKey = decodedSeriesCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) {break;}
    const oldest = decodedSeriesCache.get(oldestKey)!;
    decodedSeriesCacheBytes -= oldest.bytes;
    decodedSeriesCache.delete(oldestKey);
  }
  decodedSeriesCache.set(key, Object.freeze({ series, bytes }));
  decodedSeriesCacheBytes += bytes;
}

export function forgetDecodedSeries(cacheId: number): void {
  const prefix = `${cacheId}\0`;
  for (const [key, cached] of decodedSeriesCache) {
    if (!key.startsWith(prefix)) {continue;}
    decodedSeriesCacheBytes -= cached.bytes;
    decodedSeriesCache.delete(key);
  }
}

export function compactSymbolTable(symbols: BlockIndexSymbols): symbols is CompactBlockIndexSymbols {
  return !Array.isArray(symbols);
}

export function decodedSymbolCacheKey(cacheId: number, symbolIndex: number): string {
  return `${cacheId}\0${symbolIndex}`;
}

export function forgetDecodedSymbols(cacheId: number): void {
  const prefix = `${cacheId}\0`;
  for (const [key, cached] of decodedSymbolCache) {
    if (!key.startsWith(prefix)) {continue;}
    decodedSymbolCacheBytes -= cached.bytes;
    decodedSymbolCache.delete(key);
  }
}

export function readCompactIndexSymbol(symbols: CompactBlockIndexSymbols, symbolIndex: number): string | undefined {
  if (!Number.isSafeInteger(symbolIndex) || symbolIndex < 0 || symbolIndex + 1 >= symbols.offsets.length) {
    return undefined;
  }
  const start = symbols.offsets[symbolIndex]!;
  const end = symbols.offsets[symbolIndex + 1]!;
  const reader = new BinaryReader(symbols.bytes, start, end);
  const symbol = reader.readBytes(reader.readUvarintNumber()).toString('utf8');
  if (reader.remaining !== 0) {throw new TypeError('Invalid index symbol record');}
  return symbol;
}

export function blockIndexSymbol(
  symbols: BlockIndexSymbols,
  symbolIndex: number,
  cacheId?: number,
): string | undefined {
  if (!compactSymbolTable(symbols)) {return symbols[symbolIndex];}
  if (cacheId === undefined) {return readCompactIndexSymbol(symbols, symbolIndex);}
  const key = decodedSymbolCacheKey(cacheId, symbolIndex);
  const cached = decodedSymbolCache.get(key);
  if (cached) {
    decodedSymbolCache.delete(key);
    decodedSymbolCache.set(key, cached);
    return cached.symbol;
  }
  const symbol = readCompactIndexSymbol(symbols, symbolIndex);
  if (symbol === undefined) {return undefined;}
  const bytes = 48 + Buffer.byteLength(symbol) * 2;
  if (bytes <= maxDecodedSymbolCacheBytes) {
    while (decodedSymbolCacheBytes + bytes > maxDecodedSymbolCacheBytes) {
      const oldestKey = decodedSymbolCache.keys().next().value as string | undefined;
      if (oldestKey === undefined) {break;}
      const oldest = decodedSymbolCache.get(oldestKey)!;
      decodedSymbolCacheBytes -= oldest.bytes;
      decodedSymbolCache.delete(oldestKey);
    }
    decodedSymbolCache.set(key, Object.freeze({ symbol, bytes }));
    decodedSymbolCacheBytes += bytes;
  }
  return symbol;
}

export function materializeIndexSymbols(symbols: BlockIndexSymbols): readonly string[] {
  if (!compactSymbolTable(symbols)) {return symbols;}
  const materialized: string[] = [];
  for (let index = 0; index + 1 < symbols.offsets.length; index += 1) {
    materialized.push(readCompactIndexSymbol(symbols, index)!);
  }
  return Object.freeze(materialized);
}

export function prometheusBlockIndexPackedChunkMetadataBytes(index: PrometheusBlockIndex): number {
  return packedChunkMetadataBytesByIndex.get(index) ?? 0;
}

export function prometheusBlockIndexDecodedSeriesCache(): Readonly<{ bytes: number; limitBytes: number }> {
  return Object.freeze({ bytes: decodedSeriesCacheBytes, limitBytes: maxDecodedSeriesCacheBytes });
}

export function prometheusBlockIndexDecodedSymbolCache(): Readonly<{ bytes: number; limitBytes: number }> {
  return Object.freeze({ bytes: decodedSymbolCacheBytes, limitBytes: maxDecodedSymbolCacheBytes });
}

export function prometheusBlockIndexSymbolTableBytes(index: PrometheusBlockIndex): number {
  const symbols = sourceByIndex.get(index)?.symbols;
  return symbols && compactSymbolTable(symbols) ? symbols.bytes.byteLength + symbols.offsets.byteLength : 0;
}

export function prometheusBlockIndexTimeRange(index: PrometheusBlockIndex): Readonly<{
  startTime: number | undefined;
  endTime: number | undefined;
}> {
  return timeRangeByIndex.get(index) ?? Object.freeze({ startTime: undefined, endTime: undefined });
}

export function chunkCount(chunks: ChunkMetadata): number {
  return chunks.length;
}

export function chunkMetadataAt(chunks: ChunkMetadata, index: number): ChunkMeta {
  const checkpoints = chunks.checkpoints;
  const checkpointIndex = checkpoints ? Math.floor(index / chunkCheckpointInterval) : 0;
  let chunkIndex = checkpointIndex * chunkCheckpointInterval;
  const reader = new BinaryReader(chunks.bytes, checkpoints?.byteOffsets[checkpointIndex] ?? 0);
  let previousMaxTime = checkpoints?.previousMaxTimes[checkpointIndex] ?? 0;
  let previousRef = checkpoints?.previousRefs[checkpointIndex] ?? 0n;
  while (chunkIndex <= index) {
    const minTime = chunkIndex === 0
      ? safeNumber(reader.readVarintBigInt(), 'Index chunk minTime')
      : addTimestampDelta(previousMaxTime, reader.readUvarintNumberOrBigInt(), 'Index chunk minTime');
    const maxTime = addTimestampDelta(minTime, reader.readUvarintNumberOrBigInt(), 'Index chunk maxTime');
    const ref = chunkIndex === 0
      ? reader.readUvarintBigInt()
      : previousRef + reader.readVarintBigInt();
    const chunk = Object.freeze({
      ref,
      minTime,
      maxTime,
    });
    previousMaxTime = maxTime;
    previousRef = ref;
    if (chunkIndex === index) {return chunk;}
    chunkIndex += 1;
  }
  throw new RangeError(`Invalid TSDB block chunk index ${index}`);
}

export function *iterateChunkMetadata(chunks: ChunkMetadata): Generator<ChunkMeta> {
  const reader = new BinaryReader(chunks.bytes);
  let previousMaxTime = 0;
  let previousRef = 0n;
  for (let index = 0; index < chunks.length; index += 1) {
    const minTime = index === 0
      ? safeNumber(reader.readVarintBigInt(), 'Index chunk minTime')
      : addTimestampDelta(previousMaxTime, reader.readUvarintNumberOrBigInt(), 'Index chunk minTime');
    const maxTime = addTimestampDelta(minTime, reader.readUvarintNumberOrBigInt(), 'Index chunk maxTime');
    const ref = index === 0
      ? reader.readUvarintBigInt()
      : previousRef + reader.readVarintBigInt();
    previousMaxTime = maxTime;
    previousRef = ref;
    yield Object.freeze({
      ref,
      minTime,
      maxTime,
    });
  }
  if (reader.remaining !== 0) {throw new TypeError('Unexpected bytes in index chunk metadata');}
}

export function *iterateIndexedSeriesChunks(series: PrometheusBlockIndexSeries): Generator<ChunkMeta> {
  const metadata = chunksByIndexSeries.get(series);
  if (metadata) {
    yield *iterateChunkMetadata(metadata);
    return;
  }
  for (const chunk of series.chunks) {yield Object.freeze({ ref: BigInt(chunk.chunkRef), minTime: chunk.minTime, maxTime: chunk.maxTime });}
}

export function materializePublicChunks(chunks: ChunkMetadata): readonly PrometheusBlockIndexChunk[] {
  const materialized: PrometheusBlockIndexChunk[] = [];
  for (const chunk of iterateChunkMetadata(chunks)) {
    materialized.push(Object.freeze({
      chunkRef: chunk.ref.toString(),
      minTime: chunk.minTime,
      maxTime: chunk.maxTime,
    }));
  }
  return Object.freeze(materialized);
}

export function getPublicChunks(this: PrometheusBlockIndexSeries): readonly PrometheusBlockIndexChunk[] {
  const cached = publicChunksByIndexSeries.get(this);
  if (cached) {return cached;}
  const chunks = chunksByIndexSeries.get(this);
  if (!chunks) {throw new Error(`Missing packed chunks for TSDB block series ${this.seriesRef}`);}
  const materialized = materializePublicChunks(chunks);
  publicChunksByIndexSeries.set(this, materialized);
  return materialized;
}

export function hasPrometheusBlockSeriesChunkAt(series: PrometheusBlockIndexSeries, timestamp: number): boolean {
  const metadata = chunksByIndexSeries.get(series);
  if (metadata) {
    const checkpoints = metadata.checkpoints;
    if (!checkpoints) {
      const reader = new BinaryReader(metadata.bytes);
      let previousMaxTime = 0;
      for (let index = 0; index < metadata.length; index += 1) {
        const minTime = index === 0
          ? safeNumber(reader.readVarintBigInt(), 'Index chunk minTime')
          : addTimestampDelta(previousMaxTime, reader.readUvarintNumberOrBigInt(), 'Index chunk minTime');
        const maxTime = addTimestampDelta(minTime, reader.readUvarintNumberOrBigInt(), 'Index chunk maxTime');
        if (maxTime >= timestamp) {return minTime <= timestamp;}
        reader.skipUvarint();
        previousMaxTime = maxTime;
      }
      return false;
    }
    let low = 0;
    let high = checkpoints.maxTimes.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (checkpoints.maxTimes[middle]! < timestamp) {low = middle + 1;}
      else {high = middle;}
    }
    if (low >= checkpoints.maxTimes.length) {return false;}
    const checkpointIndex = low;
    const firstChunkIndex = checkpointIndex * chunkCheckpointInterval;
    const lastChunkIndex = Math.min(metadata.length, firstChunkIndex + chunkCheckpointInterval);
    const reader = new BinaryReader(metadata.bytes, checkpoints.byteOffsets[checkpointIndex]!);
    let previousMaxTime = checkpoints.previousMaxTimes[checkpointIndex]!;
    for (let index = firstChunkIndex; index < lastChunkIndex; index += 1) {
      const minTime = index === 0
        ? safeNumber(reader.readVarintBigInt(), 'Index chunk minTime')
        : addTimestampDelta(previousMaxTime, reader.readUvarintNumberOrBigInt(), 'Index chunk minTime');
      const maxTime = addTimestampDelta(minTime, reader.readUvarintNumberOrBigInt(), 'Index chunk maxTime');
      if (maxTime >= timestamp) {return minTime <= timestamp;}
      reader.skipUvarint();
      previousMaxTime = maxTime;
    }
    return false;
  }
  let low = 0;
  let high = series.chunks.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (series.chunks[middle]!.maxTime < timestamp) {low = middle + 1;}
    else {high = middle;}
  }
  const chunk = series.chunks[low];
  return chunk !== undefined && chunk.minTime <= timestamp;
}
