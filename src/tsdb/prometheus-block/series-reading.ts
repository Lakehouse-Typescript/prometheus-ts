import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { matchesLabels, type LabelMatcher } from '../../model/labels.js';
import { compareUtf8Strings as compareUtf8 } from '../../util/utf8.js';
import { cachedDecodedSeries, cachedMaterializedIndexSeries, maxPostingListCacheBytes, type PrometheusBlockIndexPostings, type PrometheusBlockIndexSeries, type PrometheusBlockIndex, postingsByIndex, maxPostingListReadBytes, sourceByIndex } from './index-cache.js';
import { readAt } from './chunk-decoding.js';
export { mergeRanges } from './range-merging.js';
export { decodeChunkRecord, decodeChunkRecordDetails, chunkRecordLength, readChunkRecord, readChunkRecordDetails, readChunkRecordSync } from './chunk-record-reading.js';
export type { DecodedChunkRecord } from './chunk-record-reading.js';
import { BinaryReader, verifyChecksumCooperatively, type PrometheusBlockTimeRange } from './binary-format.js';
import { indexReadBufferBytes } from './chunk-io.js';
import { readPrometheusBlockIndexSeriesByRefFromFile, iteratePrometheusBlockIndexSeries, packedMetadataBytesForSeries } from './index-postings.js';

export type PostingRecordMetadata = Readonly<{
  offset: number;
  bodyLength: number;
  count: number;
}>;

export type PostingListCacheEntry = Readonly<{
  refs: Uint32Array<ArrayBuffer>;
  bytes: number;
}>;

export const postingListCache = new Map<string, PostingListCacheEntry>();

export let postingListCacheBytes = 0;

export function cachedPostingList(key: string): Uint32Array<ArrayBuffer> | undefined {
  const entry = postingListCache.get(key);
  if (!entry) {return undefined;}
  postingListCache.delete(key);
  postingListCache.set(key, entry);
  return entry.refs;
}

export function rememberPostingList(key: string, refs: Uint32Array<ArrayBuffer>): void {
  if (refs.byteLength === 0 || refs.byteLength > maxPostingListCacheBytes) {return;}
  const previous = postingListCache.get(key);
  if (previous) {
    postingListCacheBytes -= previous.bytes;
    postingListCache.delete(key);
  }
  while (postingListCacheBytes + refs.byteLength > maxPostingListCacheBytes) {
    const oldestKey = postingListCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) {break;}
    const oldest = postingListCache.get(oldestKey)!;
    postingListCacheBytes -= oldest.bytes;
    postingListCache.delete(oldestKey);
  }
  postingListCache.set(key, Object.freeze({ refs, bytes: refs.byteLength }));
  postingListCacheBytes += refs.byteLength;
}

export function comparePostingKey(
  left: Readonly<{ name: string; value: string }>,
  name: string,
  value: string,
): number {
  return compareUtf8(left.name, name) || compareUtf8(left.value, value);
}

export async function findPostingRecordMetadata(
  file: FileHandle,
  postings: PrometheusBlockIndexPostings,
  name: string,
  value: string,
): Promise<PostingRecordMetadata | undefined> {
  const anchors = postings.anchors;
  let low = 0;
  let high = anchors.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (comparePostingKey(anchors[middle]!, name, value) <= 0) {low = middle + 1;}
    else {high = middle;}
  }
  const anchorIndex = low - 1;
  if (anchorIndex < 0) {return undefined;}
  const anchor = anchors[anchorIndex]!;
  const nextAnchor = anchors[anchorIndex + 1];
  const endOffset = nextAnchor?.fileOffset ?? postings.bodyEnd;
  const byteLength = endOffset - anchor.fileOffset;
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    throw new TypeError('Invalid sparse index postings table range');
  }
  const bytes = Buffer.allocUnsafe(byteLength);
  await readAt(file, bytes, byteLength, anchor.fileOffset, 'Prometheus index postings table');
  const entries = new BinaryReader(bytes);
  const endIndex = nextAnchor?.entryIndex ?? postings.entryCount;
  for (let entryIndex = anchor.entryIndex; entryIndex < endIndex; entryIndex += 1) {
    if (entries.readUvarintNumber() !== 2) {throw new TypeError('Invalid index postings table key');}
    const postingName = entries.readBytes(entries.readUvarintNumber()).toString('utf8');
    const postingValue = entries.readBytes(entries.readUvarintNumber()).toString('utf8');
    const offset = entries.readUvarintNumber();
    const order = comparePostingKey({ name: postingName, value: postingValue }, name, value);
    if (order === 0) {return readPostingRecordMetadata(file, postings, offset);}
    if (order > 0) {return undefined;}
  }
  if (entries.remaining !== 0) {throw new TypeError('Unexpected bytes in the sparse index postings table range');}
  return undefined;
}

export async function readPostingRecordMetadata(
  file: FileHandle,
  postings: PrometheusBlockIndexPostings,
  offset: number,
): Promise<PostingRecordMetadata> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 8 > postings.postingsEnd) {
    throw new TypeError('Invalid index posting offset');
  }
  const header = Buffer.allocUnsafe(8);
  await readAt(file, header, header.length, offset, 'Prometheus index posting');
  const bodyLength = header.readUInt32BE(0);
  const count = header.readUInt32BE(4);
  if (bodyLength !== 4 + count * 4 || offset + bodyLength + 8 > postings.postingsEnd) {
    throw new TypeError('Invalid raw index posting list length');
  }
  return Object.freeze({ offset, bodyLength, count });
}

export async function readPostingList(
  directory: string,
  file: FileHandle,
  postings: PrometheusBlockIndexPostings,
  metadata: PostingRecordMetadata,
  checkTimeout?: () => void,
): Promise<Uint32Array<ArrayBuffer>> {
  const cacheKey = `${directory}\0${metadata.offset}`;
  const cached = cachedPostingList(cacheKey);
  if (cached) {return cached;}
  const body = Buffer.allocUnsafe(metadata.bodyLength);
  await readAt(file, body, body.length, metadata.offset + 4, 'Prometheus index posting');
  const checksumBytes = Buffer.allocUnsafe(4);
  await readAt(file, checksumBytes, checksumBytes.length, metadata.offset + 4 + body.length, 'Prometheus index posting');
  await verifyChecksumCooperatively(body, checksumBytes.readUInt32BE(0), 'Index postings', checkTimeout);
  if (body.length !== 4 + metadata.count * 4 || body.readUInt32BE(0) !== metadata.count) {
    throw new TypeError('Invalid raw index posting list length');
  }
  const refs = new Uint32Array(metadata.count);
  let previousRef = -1;
  for (let index = 0; index < metadata.count; index += 1) {
    const ref = body.readUInt32BE(4 + index * 4);
    if (ref <= previousRef) {throw new TypeError('Index posting references are not increasing');}
    refs[index] = ref;
    previousRef = ref;
    if ((index + 1) % 4_096 === 0) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
  rememberPostingList(cacheKey, refs);
  return refs;
}

export function findIndexedSeriesByRef(
  series: readonly PrometheusBlockIndexSeries[],
  seriesRef: number,
): PrometheusBlockIndexSeries | undefined {
  let low = 0;
  let high = series.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const candidate = series[middle]!;
    if (candidate.seriesRef < seriesRef) {low = middle + 1;}
    else {high = middle;}
  }
  const candidate = series[low];
  return candidate?.seriesRef === seriesRef ? candidate : undefined;
}

function cachedSeriesByRef(
  index: PrometheusBlockIndex,
  seriesRef: number,
): PrometheusBlockIndexSeries | undefined {
  const eagerSeries = cachedMaterializedIndexSeries(index);
  if (eagerSeries) {return findIndexedSeriesByRef(eagerSeries, seriesRef);}
  const source = sourceByIndex.get(index);
  if (!source) {return findIndexedSeriesByRef(index.series, seriesRef);}
  return cachedDecodedSeries(source.cacheId, seriesRef);
}

export type IndexedSeriesVisitor = (series: PrometheusBlockIndexSeries) => boolean | Promise<boolean>;

type BlockMatcherSeriesCacheEntry = Readonly<{
  series: readonly PrometheusBlockIndexSeries[];
  bytes: number;
}>;

const maxBlockMatcherSeriesCacheBytes = 8 * 1024 * 1024;
const blockMatcherSeriesCache = new Map<string, BlockMatcherSeriesCacheEntry>();
let blockMatcherSeriesCacheBytes = 0;

function blockMatcherSeriesCacheKey(index: PrometheusBlockIndex, matchers: readonly LabelMatcher[]): string {
  return `${index.directory}\0${index.meta.ulid}\0${JSON.stringify(
    matchers.map(({ name, operator, value }) => [name, operator, value]),
  )}`;
}

function cachedBlockMatcherSeries(key: string): readonly PrometheusBlockIndexSeries[] | undefined {
  const cached = blockMatcherSeriesCache.get(key);
  if (!cached) {return undefined;}
  blockMatcherSeriesCache.delete(key);
  blockMatcherSeriesCache.set(key, cached);
  return cached.series;
}

function rememberBlockMatcherSeries(key: string, series: readonly PrometheusBlockIndexSeries[]): void {
  let bytes = 128 + Buffer.byteLength(key) + series.length * 8;
  for (const item of series) {
    bytes += 128 + packedMetadataBytesForSeries(item);
    for (const label of item.labels) {
      bytes += 48 + Buffer.byteLength(label.name) + Buffer.byteLength(label.value);
    }
  }
  if (bytes > maxBlockMatcherSeriesCacheBytes) {return;}
  const previous = blockMatcherSeriesCache.get(key);
  if (previous) {
    blockMatcherSeriesCacheBytes -= previous.bytes;
    blockMatcherSeriesCache.delete(key);
  }
  while (blockMatcherSeriesCacheBytes + bytes > maxBlockMatcherSeriesCacheBytes) {
    const oldestKey = blockMatcherSeriesCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) {break;}
    const oldest = blockMatcherSeriesCache.get(oldestKey)!;
    blockMatcherSeriesCacheBytes -= oldest.bytes;
    blockMatcherSeriesCache.delete(oldestKey);
  }
  blockMatcherSeriesCache.set(key, Object.freeze({ series, bytes }));
  blockMatcherSeriesCacheBytes += bytes;
}

async function visitSeriesArray(
  series: readonly PrometheusBlockIndexSeries[],
  visit: IndexedSeriesVisitor,
  checkTimeout: (() => void) | undefined,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<boolean> {
  for (let seriesIndex = 0; seriesIndex < series.length; seriesIndex += 1) {
    checkTimeout?.();
    const result = visit(series[seriesIndex]!);
    if (result instanceof Promise ? await result : result) {return true;}
    if (shouldYield()) {await yieldForWork();}
    if ((seriesIndex + 1) % 4_096 === 0) {await yieldToEventLoop();}
  }
  return false;
}

async function visitCachedMaterializedSeries(
  index: PrometheusBlockIndex,
  visit: IndexedSeriesVisitor,
  checkTimeout: (() => void) | undefined,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<boolean | undefined> {
  const series = cachedMaterializedIndexSeries(index);
  if (!series) {return undefined;}
  return visitSeriesArray(series, visit, checkTimeout, shouldYield, yieldForWork);
}

async function findSmallestPosting(
  file: FileHandle,
  postingTable: PrometheusBlockIndexPostings,
  matchers: readonly LabelMatcher[],
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<PostingRecordMetadata | undefined> {
  let smallest: PostingRecordMetadata | undefined;
  for (const matcher of matchers) {
    if (shouldYield()) {await yieldForWork();}
    const metadata = await findPostingRecordMetadata(file, postingTable, matcher.name, matcher.value);
    if (!metadata) {return undefined;}
    if (!smallest || metadata.count < smallest.count) {smallest = metadata;}
  }
  return smallest;
}

async function visitPostingRefs(
  directory: string,
  index: PrometheusBlockIndex,
  file: FileHandle,
  postingTable: PrometheusBlockIndexPostings,
  posting: PostingRecordMetadata,
  matchers: readonly LabelMatcher[],
  visit: IndexedSeriesVisitor,
  checkTimeout: (() => void) | undefined,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
  getSeriesReadBuffer: (() => Buffer) | undefined,
): Promise<boolean> {
  const refs = await readPostingList(directory, file, postingTable, posting, checkTimeout);
  const seriesCount = index.meta.stats.numSeries;
  const binarySearchCost = Math.ceil(Math.log2(seriesCount + 1));
  if (refs.length * binarySearchCost >= seriesCount) {
    return visitSeriesWhileMergingPostingRefs(index, refs, matchers, visit, checkTimeout, shouldYield, yieldForWork);
  }
  const seriesReadBuffer = getSeriesReadBuffer?.() ?? Buffer.allocUnsafe(indexReadBufferBytes);
  for (const seriesRef of refs) {
    const cached = cachedSeriesByRef(index, seriesRef);
    const series = cached ?? await readPrometheusBlockIndexSeriesByRefFromFile(
      index,
      seriesRef,
      checkTimeout,
      file,
      seriesReadBuffer,
    );
    if (series && matchesLabels(series.labels, matchers)) {
      const result = visit(series);
      if (result instanceof Promise ? await result : result) {return true;}
    }
    if (shouldYield()) {await yieldForWork();}
  }
  return false;
}

async function visitSeriesWhileMergingPostingRefs(
  index: PrometheusBlockIndex,
  refs: ArrayLike<number>,
  matchers: readonly LabelMatcher[],
  visit: IndexedSeriesVisitor,
  checkTimeout: (() => void) | undefined,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<boolean> {
  let refIndex = 0;
  const visitMaterializedSeries: IndexedSeriesVisitor = (series) => {
    while (refIndex < refs.length && refs[refIndex]! < series.seriesRef) {
      refIndex += 1;
      if (shouldYield()) {return yieldForWork().then(() => visitMaterializedSeries(series));}
    }
    if (refs[refIndex] === series.seriesRef && matchesLabels(series.labels, matchers)) {
      refIndex += 1;
      return visit(series);
    }
    return false;
  };
  const cachedResult = await visitCachedMaterializedSeries(
    index,
    visitMaterializedSeries,
    checkTimeout,
    shouldYield,
    yieldForWork,
  );
  if (cachedResult !== undefined) {return cachedResult;}
  for await (const series of iteratePrometheusBlockIndexSeries(index, checkTimeout)) {
    while (refIndex < refs.length && refs[refIndex]! < series.seriesRef) {
      refIndex += 1;
      if (shouldYield()) {await yieldForWork();}
    }
    if (refs[refIndex] === series.seriesRef && matchesLabels(series.labels, matchers)) {
      refIndex += 1;
      const result = visit(series);
      if (result instanceof Promise ? await result : result) {return true;}
    }
    if (shouldYield()) {await yieldForWork();}
  }
  return false;
}

async function visitEveryIndexedSeries(
  index: PrometheusBlockIndex,
  matchers: readonly LabelMatcher[],
  visit: IndexedSeriesVisitor,
  checkTimeout: (() => void) | undefined,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
): Promise<boolean> {
  const cachedResult = await visitCachedMaterializedSeries(
    index,
    (series) => {
      if (!matchesLabels(series.labels, matchers)) {return false;}
      return visit(series);
    },
    checkTimeout,
    shouldYield,
    yieldForWork,
  );
  if (cachedResult !== undefined) {return cachedResult;}
  for await (const series of iteratePrometheusBlockIndexSeries(index, checkTimeout)) {
    if (matchesLabels(series.labels, matchers)) {
      const result = visit(series);
      if (result instanceof Promise ? await result : result) {return true;}
    }
    if (shouldYield()) {await yieldForWork();}
  }
  return false;
}

export async function visitBlockSeriesByMatchers(
  directory: string,
  index: PrometheusBlockIndex,
  matchers: readonly LabelMatcher[],
  postingIndexFile: () => Promise<FileHandle>,
  visit: IndexedSeriesVisitor,
  checkTimeout: (() => void) | undefined,
  shouldYield: () => boolean,
  yieldForWork: () => Promise<void>,
  getSeriesReadBuffer?: () => Buffer,
): Promise<boolean> {
  const matcherCacheKey = blockMatcherSeriesCacheKey(index, matchers);
  const cachedMatches = cachedBlockMatcherSeries(matcherCacheKey);
  if (cachedMatches) {
    return visitSeriesArray(cachedMatches, visit, checkTimeout, shouldYield, yieldForWork);
  }
  const matchingSeries: PrometheusBlockIndexSeries[] = [];
  const visitAndRemember = (series: PrometheusBlockIndexSeries): boolean | Promise<boolean> => {
    matchingSeries.push(series);
    return visit(series);
  };
  const postingTable = postingsByIndex.get(index);
  const exactMatchers = matchers.filter((matcher) => matcher.operator === '=' && matcher.value !== '');
  if (!postingTable || exactMatchers.length === 0) {
    const stopped = await visitEveryIndexedSeries(
      index,
      matchers,
      visitAndRemember,
      checkTimeout,
      shouldYield,
      yieldForWork,
    );
    if (!stopped) {rememberBlockMatcherSeries(matcherCacheKey, Object.freeze(matchingSeries));}
    return stopped;
  }
  const file = await postingIndexFile();
  const smallestPosting = await findSmallestPosting(file, postingTable, exactMatchers, shouldYield, yieldForWork);
  if (!smallestPosting || smallestPosting.count === 0) {
    rememberBlockMatcherSeries(matcherCacheKey, Object.freeze([]));
    return false;
  }
  if (smallestPosting.count * Uint32Array.BYTES_PER_ELEMENT > maxPostingListReadBytes) {
    const stopped = await visitEveryIndexedSeries(
      index,
      matchers,
      visitAndRemember,
      checkTimeout,
      shouldYield,
      yieldForWork,
    );
    if (!stopped) {rememberBlockMatcherSeries(matcherCacheKey, Object.freeze(matchingSeries));}
    return stopped;
  }
  const stopped = await visitPostingRefs(
    directory,
    index,
    file,
    postingTable,
    smallestPosting,
    matchers,
    visitAndRemember,
    checkTimeout,
    shouldYield,
    yieldForWork,
    getSeriesReadBuffer,
  );
  if (!stopped) {rememberBlockMatcherSeries(matcherCacheKey, Object.freeze(matchingSeries));}
  return stopped;
}

export async function visitPrometheusBlockSeriesByMatchers(
  directory: string,
  index: PrometheusBlockIndex,
  matchers: readonly LabelMatcher[],
  visit: IndexedSeriesVisitor,
  checkTimeout?: () => void,
): Promise<boolean> {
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
  try {
    return await visitBlockSeriesByMatchers(
      directory,
      index,
      matchers,
      async () => postingFile ??= await open(join(directory, 'index'), 'r'),
      visit,
      checkTimeout,
      shouldYield,
      yieldForWork,
    );
  } finally {
    await postingFile?.close();
  }
}

export function rangeContains(ranges: readonly PrometheusBlockTimeRange[], timestamp: number): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const range = ranges[middle]!;
    if (timestamp < range.minTime) {high = middle;}
    else if (timestamp > range.maxTime) {low = middle + 1;}
    else {return true;}
  }
  return false;
}
