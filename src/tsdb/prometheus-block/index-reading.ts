import type { FileHandle } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { normalizeLabels, type Label } from '../../model/labels.js';
import { compareUtf8Strings as compareUtf8 } from '../../util/utf8.js';
import { type BlockIndexSymbols, indexMagic, blockIndexSymbol, chunkCheckpointInterval } from './index-cache.js';
import { safeNumber, verifyChecksum, BinaryReader, verifyChecksumCooperatively, verifyChecksumValue } from './binary-format.js';
import { FileRangeReader } from './chunk-io.js';
import { readAt } from './chunk-decoding.js';
export { parseBlockMeta } from './meta-validation.js';
export { histogramBucketCount, readPrometheusBlockIndex } from './index-loading.js';

export type BlockToc = Readonly<{
  symbols: number;
  series: number;
  labelIndices: number;
  labelIndicesTable: number;
  postings: number;
  postingsTable: number;
  offset: number;
}>;

export type IndexedSeries = Readonly<{
  ref: number;
  labels: readonly Label[];
  chunks: ChunkMetadata;
}>;

export type EncodedChunkMetadata = Readonly<{
  kind: 'encoded';
  bytes: Buffer;
  length: number;
  checkpoints?: Readonly<{
    byteOffsets: Uint32Array;
    previousMaxTimes: Float64Array;
    previousRefs: BigUint64Array;
    maxTimes: Float64Array;
  }>;
}>;

export type ChunkMetadata = EncodedChunkMetadata;

export type TombstoneInterval = Readonly<{ minTime: bigint; maxTime: bigint }>;

export async function readBlockToc(file: FileHandle, fileSize: number): Promise<BlockToc> {
  const tocLength = 6 * 8 + 4;
  if (fileSize < 5 + tocLength) {throw new TypeError('Prometheus index is too short');}
  const header = Buffer.allocUnsafe(5);
  await readAt(file, header, header.length, 0, 'Prometheus index header');
  if (header.readUInt32BE(0) !== indexMagic) {throw new TypeError('Invalid Prometheus index magic number');}
  if (header[4] !== 2) {throw new TypeError(`Unsupported Prometheus index format ${String(header[4])}`);}
  const offset = fileSize - tocLength;
  const tocBytes = Buffer.allocUnsafe(tocLength);
  await readAt(file, tocBytes, tocBytes.length, offset, 'Prometheus index TOC');
  const body = tocBytes.subarray(0, tocLength - 4);
  verifyChecksum(body, tocBytes.readUInt32BE(tocLength - 4), 'Index TOC');
  const reader = new BinaryReader(body);
  const toc = Object.freeze({
    symbols: safeNumber(reader.readBE64(), 'Index symbols offset'),
    series: safeNumber(reader.readBE64(), 'Index series offset'),
    labelIndices: safeNumber(reader.readBE64(), 'Index label indices offset'),
    labelIndicesTable: safeNumber(reader.readBE64(), 'Index label indices table offset'),
    postings: safeNumber(reader.readBE64(), 'Index postings offset'),
    postingsTable: safeNumber(reader.readBE64(), 'Index postings table offset'),
    offset,
  });
  for (const value of [toc.symbols, toc.series, toc.labelIndices, toc.labelIndicesTable, toc.postings, toc.postingsTable]) {
    if (value < 5 || value > offset) {throw new TypeError('Prometheus index TOC contains an invalid section offset');}
  }
  if (toc.series < toc.symbols || toc.labelIndices < toc.series || toc.postings < toc.labelIndices || toc.postingsTable < toc.postings) {
    throw new TypeError('Prometheus index TOC sections are out of order');
  }
  return toc;
}

export type IndexSection = Readonly<{
  bodyStart: number;
  bodyEnd: number;
  expectedChecksum: number;
}>;

export async function readIndexSection(
  file: FileHandle,
  start: number,
  end: number,
  context: string,
): Promise<IndexSection> {
  const header = Buffer.allocUnsafe(4);
  await readAt(file, header, header.length, start, context);
  const bodyLength = header.readUInt32BE(0);
  const bodyStart = start + header.length;
  const bodyEnd = bodyStart + bodyLength;
  if (!Number.isSafeInteger(bodyEnd) || bodyEnd + 4 > end) {throw new TypeError('Unexpected end of binary data');}
  const checksum = Buffer.allocUnsafe(4);
  await readAt(file, checksum, checksum.length, bodyEnd, context);
  return Object.freeze({
    bodyStart,
    bodyEnd,
    expectedChecksum: checksum.readUInt32BE(0),
  });
}

export async function readIndexSymbols(
  file: FileHandle,
  toc: BlockToc,
  compact = false,
): Promise<BlockIndexSymbols> {
  const section = await readIndexSection(file, toc.symbols, toc.series, 'Index symbols');
  if (section.bodyEnd + 4 !== toc.series) {
    throw new TypeError('Unexpected data between the index symbols and series sections');
  }
  const bodyLength = section.bodyEnd - section.bodyStart;
  if (compact) {
    const bytes = Buffer.allocUnsafe(bodyLength);
    await readAt(file, bytes, bytes.length, section.bodyStart, 'Index symbols');
    await verifyChecksumCooperatively(bytes, section.expectedChecksum, 'Index symbols');
    const symbolReader = new BinaryReader(bytes);
    const count = symbolReader.readBE32();
    const offsets = bytes.length <= 0xffff_ffff
      ? new Uint32Array(count + 1)
      : new Float64Array(count + 1);
    let previous: string | undefined;
    for (let index = 0; index < count; index += 1) {
      offsets[index] = symbolReader.position;
      const symbol = symbolReader.readBytes(symbolReader.readUvarintNumber()).toString('utf8');
      if (previous !== undefined && compareUtf8(previous, symbol) >= 0) {
        throw new TypeError('Index symbols are not strictly sorted');
      }
      previous = symbol;
      if ((index + 1) % 4_096 === 0) {await yieldToEventLoop();}
    }
    offsets[count] = bytes.length;
    if (symbolReader.remaining !== 0) {throw new TypeError('Unexpected bytes in the index symbol table');}
    return Object.freeze({ bytes, offsets });
  }
  const symbolReader = new FileRangeReader(file, section.bodyStart, section.bodyEnd, 'Index symbols');
  const count = await symbolReader.readBE32();
  const symbols: string[] = [];
  let previous: string | undefined;
  for (let index = 0; index < count; index += 1) {
    const symbol = (await symbolReader.readBytes(await symbolReader.readUvarintNumber())).toString('utf8');
    if (previous !== undefined && compareUtf8(previous, symbol) >= 0) {throw new TypeError('Index symbols are not strictly sorted');}
    symbols.push(symbol);
    previous = symbol;
    if ((index + 1) % 4_096 === 0) {await yieldToEventLoop();}
  }
  if (symbolReader.remaining !== 0) {throw new TypeError('Unexpected bytes in the index symbol table');}
  verifyChecksumValue(symbolReader.checksum, section.expectedChecksum, 'Index symbols');
  return Object.freeze(symbols);
}

export function decodeIndexSeriesBody(
  recordRef: number,
  bodyBytes: Buffer,
  symbols: BlockIndexSymbols,
  cacheId?: number,
): IndexedSeries {
  const body = new BinaryReader(bodyBytes);
  const labels: Label[] = [];
  const labelCount = body.readUvarintNumber();
  for (let labelIndex = 0; labelIndex < labelCount; labelIndex += 1) {
    const name = blockIndexSymbol(symbols, body.readUvarintNumber(), cacheId);
    const value = blockIndexSymbol(symbols, body.readUvarintNumber(), cacheId);
    if (name === undefined || value === undefined) {throw new TypeError('Index series refers to an unknown symbol');}
    labels.push({ name, value });
  }
  const normalizedLabels = normalizeLabels(labels);
  for (let labelIndex = 1; labelIndex < labels.length; labelIndex += 1) {
    if (compareUtf8(labels[labelIndex - 1]!.name, labels[labelIndex]!.name) >= 0) {
      throw new TypeError('Index series labels are not sorted');
    }
  }
  const chunkCount = body.readUvarintNumber();
  if (chunkCount > Math.floor(body.remaining / 3)) {throw new TypeError('Index series chunk count exceeds its record length');}
  const chunkBytes = body.readBytes(body.remaining);
  const checkpointCount = chunkCount > chunkCheckpointInterval
    ? Math.ceil(chunkCount / chunkCheckpointInterval)
    : 0;
  const checkpoints = checkpointCount > 0 ? Object.freeze({
    byteOffsets: new Uint32Array(checkpointCount),
    previousMaxTimes: new Float64Array(checkpointCount),
    previousRefs: new BigUint64Array(checkpointCount),
    maxTimes: new Float64Array(checkpointCount),
  }) : undefined;
  const chunkReader = new BinaryReader(chunkBytes);
  let previousMaxTime = 0n;
  let previousRef = 0n;
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    if (checkpoints && chunkIndex % chunkCheckpointInterval === 0) {
      const checkpointIndex = Math.floor(chunkIndex / chunkCheckpointInterval);
      checkpoints.byteOffsets[checkpointIndex] = chunkReader.position;
      checkpoints.previousMaxTimes[checkpointIndex] = safeNumber(previousMaxTime, 'Index chunk checkpoint time');
      checkpoints.previousRefs[checkpointIndex] = previousRef;
    }
    const minTimeBig = chunkIndex === 0
      ? chunkReader.readVarintBigInt()
      : previousMaxTime + chunkReader.readUvarintBigInt();
    const maxTimeBig = minTimeBig + chunkReader.readUvarintBigInt();
    const minTime = safeNumber(minTimeBig, 'Index chunk minTime');
    const maxTime = safeNumber(maxTimeBig, 'Index chunk maxTime');
    const ref = chunkIndex === 0
      ? chunkReader.readUvarintBigInt()
      : previousRef + chunkReader.readVarintBigInt();
    if (maxTime < minTime || (chunkIndex > 0 && minTimeBig <= previousMaxTime) || ref < previousRef) {
      throw new TypeError('Index chunk metadata is not in increasing order');
    }
    if (checkpoints) {checkpoints.maxTimes[Math.floor(chunkIndex / chunkCheckpointInterval)] = maxTime;}
    previousMaxTime = maxTimeBig;
    previousRef = ref;
  }
  if (chunkReader.remaining !== 0) {throw new TypeError('Unexpected bytes in index chunk metadata');}
  if (body.remaining !== 0) {throw new TypeError('Unexpected bytes in an index series record');}
  const chunks: ChunkMetadata = Object.freeze({
    kind: 'encoded',
    bytes: chunkBytes,
    length: chunkCount,
    ...(checkpoints ? { checkpoints } : {}),
  });
  return Object.freeze({ ref: recordRef, labels: normalizedLabels, chunks });
}

