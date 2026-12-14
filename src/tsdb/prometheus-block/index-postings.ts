import { closeSync, openSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { matchesLabels, type LabelMatcher } from '../../model/labels.js';
import { compareUtf8Strings as compareUtf8 } from '../../util/utf8.js';
import { type IndexedSeries, type BlockToc, decodeIndexSeriesBody, readIndexSection } from './index-reading.js';
import { type PrometheusBlockIndexSeries, chunkMetadataAt, chunkCount, getPublicChunks, chunksByIndexSeries, type BlockIndexSymbols, type PrometheusBlockIndex, cachedMaterializedIndexSeries, rememberMaterializedIndexSeries, maxMaterializedIndexSeriesCacheBytes, sourceByIndex, postingsByIndex, maxPostingListReadBytes, cachedDecodedSeries, rememberDecodedSeries, type PrometheusBlockIndexPostings, type PrometheusBlockIndexPostingAnchor, postingTableAnchorInterval } from './index-cache.js';
import { FileRangeReader, indexReadBufferBytes } from './chunk-io.js';
import { readAt, readAtSync } from './chunk-decoding.js';
import { verifyChecksumValue, safeNumber, BinaryReader, verifyChecksum, crc32cUpdate } from './binary-format.js';
import { type PostingRecordMetadata, findPostingRecordMetadata, readPostingList, findIndexedSeriesByRef } from './series-reading.js';

export function createPublicIndexSeries(entry: IndexedSeries): PrometheusBlockIndexSeries {
  const firstChunk = chunkMetadataAt(entry.chunks, 0);
  const lastChunk = chunkMetadataAt(entry.chunks, chunkCount(entry.chunks) - 1);
  const series = Object.defineProperties({
    seriesRef: entry.ref,
    labels: entry.labels,
    minTime: firstChunk.minTime,
    maxTime: lastChunk.maxTime,
  }, {
    chunks: { enumerable: true, get: getPublicChunks },
  }) as PrometheusBlockIndexSeries;
  chunksByIndexSeries.set(series, entry.chunks);
  Object.freeze(series);
  return series;
}

export function packedMetadataBytesForSeries(series: PrometheusBlockIndexSeries): number {
  const chunks = chunksByIndexSeries.get(series);
  if (!chunks) {return 0;}
  let bytes = chunks.bytes.byteLength;
  if (chunks.checkpoints) {
    bytes += chunks.checkpoints.byteOffsets.byteLength
      + chunks.checkpoints.previousMaxTimes.byteLength
      + chunks.checkpoints.previousRefs.byteLength
      + chunks.checkpoints.maxTimes.byteLength;
  }
  return bytes;
}

export function rememberMaterializedIndexSeriesForBlock(
  index: PrometheusBlockIndex,
  series: readonly PrometheusBlockIndexSeries[],
): void {
  let bytes = 0;
  for (const item of series) {
    bytes += materializedIndexSeriesBytes(item);
  }
  rememberMaterializedIndexSeries(index, series, bytes);
}

function materializedIndexSeriesBytes(series: PrometheusBlockIndexSeries): number {
  let bytes = 128 + packedMetadataBytesForSeries(series);
  for (const label of series.labels) {
    bytes += 48 + Buffer.byteLength(label.name) + Buffer.byteLength(label.value);
  }
  return bytes;
}

export async function* readIndexSeries(
  file: FileHandle,
  toc: BlockToc,
  symbols: BlockIndexSymbols,
  targetSeriesRef?: number,
  cacheId?: number,
  readBuffer?: Buffer,
): AsyncGenerator<IndexedSeries> {
  let workUnits = 0;
  const reader = new FileRangeReader(file, toc.series, toc.labelIndices, 'Index series', readBuffer);
  if (targetSeriesRef !== undefined) {
    const targetPosition = targetSeriesRef * 16;
    if (!Number.isSafeInteger(targetPosition) || targetPosition < toc.series
      || targetPosition >= toc.labelIndices || targetPosition % 16 !== 0) {return;}
    reader.seek(targetPosition);
  }
  while (reader.position < toc.labelIndices) {
    while (reader.position < toc.labelIndices && reader.position % 16 !== 0) {
      if (await reader.readByte() !== 0) {throw new TypeError('Nonzero padding before an index series');}
    }
    if (reader.position >= toc.labelIndices) {break;}
    const recordStart = reader.position;
    if (targetSeriesRef !== undefined && recordStart / 16 !== targetSeriesRef) {return;}
    const bodyLength = await reader.readUvarintNumber();
    const bodyStart = reader.position;
    const bodyEnd = bodyStart + bodyLength;
    if (!Number.isSafeInteger(bodyEnd) || bodyEnd + 4 > toc.labelIndices) {
      throw new TypeError('Index series record exceeds its section');
    }
    reader.resetChecksum();
    const bodyBytes = await reader.readBytes(bodyLength);
    const bodyChecksum = reader.checksum;
    const checksum = Buffer.allocUnsafe(4);
    await readAt(file, checksum, checksum.length, bodyEnd, 'Index series');
    verifyChecksumValue(bodyChecksum, checksum.readUInt32BE(0), 'Index series');
    const entry = decodeIndexSeriesBody(recordStart / 16, bodyBytes, symbols, cacheId);
    reader.seek(bodyEnd + 4);
    yield entry;
    workUnits += 1;
    if (workUnits % 4_096 === 0) {await yieldToEventLoop();}
    if (targetSeriesRef !== undefined) {return;}
  }
}

export function* readIndexSeriesSync(
  path: string,
  toc: BlockToc,
  symbols: BlockIndexSymbols,
  cacheId?: number,
): Generator<IndexedSeries> {
  const fd = openSync(path, 'r');
  try {
    const positionByte = Buffer.allocUnsafe(1);
    let position = toc.series;
    while (position < toc.labelIndices) {
      while (position < toc.labelIndices && position % 16 !== 0) {
        readAtSync(fd, positionByte, 1, position, 'Index series');
        if (positionByte[0] !== 0) {throw new TypeError('Nonzero padding before an index series');}
        position += 1;
      }
      if (position >= toc.labelIndices) {break;}
      const recordStart = position;
      const lengthBytes: number[] = [];
      let terminated = false;
      for (let shift = 0n; shift < 70n; shift += 7n) {
        if (position >= toc.labelIndices) {throw new TypeError('Unexpected end of index series record length');}
        readAtSync(fd, positionByte, 1, position, 'Index series');
        position += 1;
        const byte = positionByte[0]!;
        lengthBytes.push(byte);
        if (shift === 63n && byte > 1) {throw new TypeError('Unsigned varint exceeds 64 bits');}
        if ((byte & 0x80) === 0) {
          terminated = true;
          break;
        }
      }
      if (!terminated) {throw new TypeError('Unsigned varint exceeds 64 bits');}
      const bodyLength = safeNumber(
        new BinaryReader(Buffer.from(lengthBytes)).readUvarintBigInt(),
        'Index series record length',
      );
      const bodyStart = position;
      const bodyEnd = bodyStart + bodyLength;
      if (!Number.isSafeInteger(bodyEnd) || bodyEnd + 4 > toc.labelIndices) {
        throw new TypeError('Index series record exceeds its section');
      }
      const bodyBytes = Buffer.allocUnsafe(bodyLength);
      readAtSync(fd, bodyBytes, bodyLength, bodyStart, 'Index series');
      const checksum = Buffer.allocUnsafe(4);
      readAtSync(fd, checksum, checksum.length, bodyEnd, 'Index series');
      verifyChecksum(bodyBytes, checksum.readUInt32BE(0), 'Index series');
      yield decodeIndexSeriesBody(recordStart / 16, bodyBytes, symbols, cacheId);
      position = bodyEnd + 4;
    }
  } finally {
    closeSync(fd);
  }
}

export async function* iteratePrometheusBlockIndexSeries(
  index: PrometheusBlockIndex,
  checkTimeout?: () => void,
): AsyncGenerator<PrometheusBlockIndexSeries> {
  const eagerSeries = cachedMaterializedIndexSeries(index);
  if (eagerSeries) {
    for (let indexOfSeries = 0; indexOfSeries < eagerSeries.length; indexOfSeries += 1) {
      checkTimeout?.();
      yield eagerSeries[indexOfSeries]!;
      if ((indexOfSeries + 1) % 4_096 === 0) {await yieldToEventLoop();}
    }
    return;
  }
  const source = sourceByIndex.get(index);
  if (!source) {
    const eager = index.series;
    for (const series of eager) {
      checkTimeout?.();
      yield series;
      await yieldToEventLoop();
    }
    return;
  }
  const file = await open(source.path, 'r');
  const canCacheSeries = index.meta.stats.numSeries <= 16_384
    && index.meta.stats.numChunks <= 131_072;
  let materialized = canCacheSeries ? [] as PrometheusBlockIndexSeries[] : undefined;
  let materializedBytes = 0;
  try {
    for await (const entry of readIndexSeries(file, source.toc, source.symbols, undefined, source.cacheId)) {
      checkTimeout?.();
      const series = createPublicIndexSeries(entry);
      if (materialized) {
        materializedBytes += materializedIndexSeriesBytes(series);
        if (materializedBytes <= maxMaterializedIndexSeriesCacheBytes) {materialized.push(series);}
        else {materialized = undefined;}
      }
      yield series;
    }
  } finally {
    await file.close();
  }
  if (materialized) {rememberMaterializedIndexSeriesForBlock(index, Object.freeze(materialized));}
}

export type MatcherSetPostingPlan = Readonly<{
  matcherSetIndex: number;
  matchers: readonly LabelMatcher[];
  metadata: PostingRecordMetadata;
}>;

async function findSmallestMatcherSetPosting(
  file: FileHandle,
  postingTable: PrometheusBlockIndexPostings,
  matchers: readonly LabelMatcher[],
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<Readonly<{ posting: PostingRecordMetadata | undefined; missing: boolean }>> {
  let smallest: PostingRecordMetadata | undefined;
  for (const matcher of matchers) {
    if (shouldYield()) {await yieldForWork();}
    const metadata = await findPostingRecordMetadata(file, postingTable, matcher.name, matcher.value);
    if (!metadata) {return { posting: undefined, missing: true };}
    if (!smallest || metadata.count < smallest.count) {smallest = metadata;}
  }
  return { posting: smallest, missing: false };
}

async function planMatcherSets(
  directory: string,
  index: PrometheusBlockIndex,
  matcherSets: readonly (readonly LabelMatcher[])[],
  postingTable: PrometheusBlockIndexPostings | undefined,
  openPostingFile: () => Promise<FileHandle>,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<Readonly<{ plans: readonly MatcherSetPostingPlan[]; requiresFullScan: boolean }>> {
  const plans: MatcherSetPostingPlan[] = [];
  let requiresFullScan = !postingTable;
  if (!postingTable) {return { plans, requiresFullScan };}
  for (let matcherSetIndex = 0; matcherSetIndex < matcherSets.length; matcherSetIndex += 1) {
    const matchers = matcherSets[matcherSetIndex]!;
    const exactMatchers = matchers.filter((matcher) => matcher.operator === '=' && matcher.value !== '');
    if (exactMatchers.length === 0) {
      requiresFullScan = true;
      break;
    }
    const found = await findSmallestMatcherSetPosting(
      await openPostingFile(),
      postingTable,
      exactMatchers,
      shouldYield,
      yieldForWork,
    );
    if (found.missing || found.posting?.count === 0) {continue;}
    const smallestPosting = found.posting;
    if (!smallestPosting
      || smallestPosting.count * Uint32Array.BYTES_PER_ELEMENT > maxPostingListReadBytes
      || smallestPosting.count * Math.ceil(Math.log2(index.meta.stats.numSeries + 1)) >= index.meta.stats.numSeries) {
      requiresFullScan = true;
      break;
    }
    plans.push(Object.freeze({ matcherSetIndex, matchers, metadata: smallestPosting }));
    if (shouldYield()) {await yieldForWork();}
  }
  return { plans, requiresFullScan };
}

async function visitMatcherSetsByFullScan(
  index: PrometheusBlockIndex,
  matcherSets: readonly (readonly LabelMatcher[])[],
  visit: (series: PrometheusBlockIndexSeries, matcherSetIndex: number) => boolean | Promise<boolean>,
  checkTimeout: (() => void) | undefined,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<boolean> {
  for await (const series of iteratePrometheusBlockIndexSeries(index, checkTimeout)) {
    for (let matcherSetIndex = 0; matcherSetIndex < matcherSets.length; matcherSetIndex += 1) {
      if (matchesLabels(series.labels, matcherSets[matcherSetIndex]!)
        && await visit(series, matcherSetIndex)) {return true;}
      if (shouldYield()) {await yieldForWork();}
    }
  }
  return false;
}

async function visitMatcherSetPlans(
  directory: string,
  index: PrometheusBlockIndex,
  postingFile: FileHandle,
  postingTable: PrometheusBlockIndexPostings,
  plans: readonly MatcherSetPostingPlan[],
  visit: (series: PrometheusBlockIndexSeries, matcherSetIndex: number) => boolean | Promise<boolean>,
  checkTimeout: (() => void) | undefined,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<boolean> {
  const seriesReadBuffer = Buffer.allocUnsafe(indexReadBufferBytes);
  for (const plan of plans) {
    const refs = await readPostingList(directory, postingFile, postingTable, plan.metadata, checkTimeout);
    for (const seriesRef of refs) {
      const series = await readPrometheusBlockIndexSeriesByRefFromFile(
        index,
        seriesRef,
        checkTimeout,
        postingFile,
        seriesReadBuffer,
      );
      if (series && matchesLabels(series.labels, plan.matchers)
        && await visit(series, plan.matcherSetIndex)) {return true;}
      if (shouldYield()) {await yieldForWork();}
    }
  }
  return false;
}

export async function visitPrometheusBlockSeriesByMatcherSets(
  directory: string,
  index: PrometheusBlockIndex,
  matcherSets: readonly (readonly LabelMatcher[])[],
  visit: (series: PrometheusBlockIndexSeries, matcherSetIndex: number) => boolean | Promise<boolean>,
  checkTimeout?: () => void,
): Promise<boolean> {
  if (matcherSets.length === 0) {return false;}
  let postingFile: FileHandle | undefined;
  let workUnits = 0;
  const shouldYield = (): boolean => {
    workUnits += 1;
    return workUnits % 4_096 === 0;
  };
  const yieldForWork = async (): Promise<void> => {
    checkTimeout?.();
    await yieldToEventLoop();
    checkTimeout?.();
  };
  const openPostingFile = async (): Promise<FileHandle> => postingFile ??= await open(join(directory, 'index'), 'r');

  try {
    const postingTable = postingsByIndex.get(index);
    const { plans, requiresFullScan } = await planMatcherSets(
      directory,
      index,
      matcherSets,
      postingTable,
      openPostingFile,
      shouldYield,
      yieldForWork,
    );
    if (requiresFullScan) {
      return await visitMatcherSetsByFullScan(
        index,
        matcherSets,
        visit,
        checkTimeout,
        shouldYield,
        yieldForWork,
      );
    }
    if (!postingTable || !postingFile) {return false;}
    return await visitMatcherSetPlans(
      directory,
      index,
      postingFile,
      postingTable,
      plans,
      visit,
      checkTimeout,
      shouldYield,
      yieldForWork,
    );
  } finally {
    await postingFile?.close();
  }
}

export async function readPrometheusBlockIndexSeriesByRef(
  index: PrometheusBlockIndex,
  seriesRef: number,
  checkTimeout?: () => void,
): Promise<PrometheusBlockIndexSeries | undefined> {
  return readPrometheusBlockIndexSeriesByRefFromFile(index, seriesRef, checkTimeout);
}

export async function readPrometheusBlockIndexSeriesByRefFromFile(
  index: PrometheusBlockIndex,
  seriesRef: number,
  checkTimeout: (() => void) | undefined,
  sharedFile?: FileHandle,
  sharedReadBuffer?: Buffer,
): Promise<PrometheusBlockIndexSeries | undefined> {
  const eagerSeries = cachedMaterializedIndexSeries(index);
  if (eagerSeries) {return findIndexedSeriesByRef(eagerSeries, seriesRef);}
  const source = sourceByIndex.get(index);
  if (!source) {return findIndexedSeriesByRef(index.series, seriesRef);}
  const cached = cachedDecodedSeries(source.cacheId, seriesRef);
  if (cached) {return cached;}
  const file = sharedFile ?? await open(source.path, 'r');
  try {
    for await (const entry of readIndexSeries(
      file,
      source.toc,
      source.symbols,
      seriesRef,
      source.cacheId,
      sharedReadBuffer,
    )) {
      checkTimeout?.();
      const series = createPublicIndexSeries(entry);
      rememberDecodedSeries(source.cacheId, series);
      return series;
    }
    return undefined;
  } finally {
    if (sharedFile === undefined) {await file.close();}
  }
}

export async function verifyIndexPostings(file: FileHandle, toc: BlockToc): Promise<PrometheusBlockIndexPostings> {
  let position = toc.postings;
  let workUnits = 0;
  while (position < toc.postingsTable) {
    const aligned = Math.ceil(position / 4) * 4;
    if (aligned > position) {
      const padding = Buffer.allocUnsafe(aligned - position);
      await readAt(file, padding, padding.length, position, 'Index postings');
      if (padding.some((byte) => byte !== 0)) {throw new TypeError('Nonzero padding in index postings');}
      position = aligned;
    }
    if (position >= toc.postingsTable) {break;}
    const header = Buffer.allocUnsafe(4);
    await readAt(file, header, header.length, position, 'Index postings');
    const bodyLength = header.readUInt32BE(0);
    const bodyStart = position + header.length;
    const bodyEnd = bodyStart + bodyLength;
    if (!Number.isSafeInteger(bodyEnd) || bodyEnd + 4 > toc.postingsTable) {
      throw new TypeError('Unexpected end of binary data');
    }
    if (bodyLength < 4) {throw new TypeError('Index posting list is too short');}
    const bodyHeader = Buffer.allocUnsafe(4);
    await readAt(file, bodyHeader, bodyHeader.length, bodyStart, 'Index postings');
    const count = bodyHeader.readUInt32BE(0);
    if (bodyLength !== 4 + count * 4) {throw new TypeError('Invalid raw index posting list length');}
    const checksum = Buffer.allocUnsafe(4);
    await readAt(file, checksum, checksum.length, bodyEnd, 'Index postings');
    let checksumState = crc32cUpdate(0xffffffff, bodyHeader);
    let previousRef = -1;
    const refsPerBatch = 16_384;
    for (let start = 0; start < count; start += refsPerBatch) {
      const batchCount = Math.min(refsPerBatch, count - start);
      const refs = Buffer.allocUnsafe(batchCount * 4);
      await readAt(file, refs, refs.length, bodyStart + 4 + start * 4, 'Index postings');
      checksumState = crc32cUpdate(checksumState, refs);
      for (let index = 0; index < batchCount; index += 1) {
        const ref = refs.readUInt32BE(index * 4);
        if (ref <= previousRef) {throw new TypeError('Index posting references are not increasing');}
        previousRef = ref;
        workUnits += 1;
        if (workUnits % 4_096 === 0) {await yieldToEventLoop();}
      }
    }
    verifyChecksumValue(
      (checksumState ^ 0xffffffff) >>> 0,
      checksum.readUInt32BE(0),
      'Index postings',
    );
    position = bodyEnd + 4;
    workUnits += 1;
    if (workUnits % 4_096 === 0) {await yieldToEventLoop();}
  }

  const tableSection = await readIndexSection(file, toc.postingsTable, toc.offset, 'Index postings table');
  if (tableSection.bodyEnd + 4 !== toc.offset) {
    throw new TypeError('Unexpected bytes after the index postings table');
  }
  const entries = new FileRangeReader(file, tableSection.bodyStart, tableSection.bodyEnd, 'Index postings table');
  const count = await entries.readBE32();
  const anchors: PrometheusBlockIndexPostingAnchor[] = [];
  let previousName: string | undefined;
  let previousValue: string | undefined;
  for (let index = 0; index < count; index += 1) {
    const entryPosition = entries.position;
    if (await entries.readUvarintNumber() !== 2) {throw new TypeError('Invalid index postings table key');}
    const name = (await entries.readBytes(await entries.readUvarintNumber())).toString('utf8');
    const value = (await entries.readBytes(await entries.readUvarintNumber())).toString('utf8');
    const postingOffset = await entries.readUvarintNumber();
    if (postingOffset < toc.postings || postingOffset >= toc.postingsTable) {throw new TypeError('Invalid index posting offset');}
    if (previousName !== undefined) {
      const order = compareUtf8(previousName, name) || compareUtf8(previousValue!, value);
      if (order >= 0) {throw new TypeError('Index postings table is not sorted');}
    }
    if (index % postingTableAnchorInterval === 0) {
      anchors.push(Object.freeze({
        name,
        value,
        entryIndex: index,
        fileOffset: entryPosition,
      }));
    }
    previousName = name;
    previousValue = value;
    workUnits += 1;
    if (workUnits % 4_096 === 0) {await yieldToEventLoop();}
  }
  if (entries.remaining !== 0) {throw new TypeError('Unexpected bytes in the index postings table');}
  verifyChecksumValue(entries.checksum, tableSection.expectedChecksum, 'Index postings table');
  return Object.freeze({
    anchors: Object.freeze(anchors),
    entryCount: count,
    bodyEnd: tableSection.bodyEnd,
    postingsEnd: toc.postingsTable,
  });
}
