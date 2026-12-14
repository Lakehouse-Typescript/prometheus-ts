import { open } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sortCooperatively } from '../../util/sort.js';
import { compareUtf8Strings as compareUtf8 } from '../../util/utf8.js';
import { type NormalizedSeries, type ChunkMeta, BinaryWriter, crc32c, crc32cCooperatively, type PostingEntry } from './binary-format.js';
import { indexMagic, blockIndexWriteBufferBytes } from './index-cache.js';

export type PrometheusBlockIndexSeriesInput = Pick<
  NormalizedSeries,
  'labels' | 'indexLabels'
>;

async function collectSortedSymbols(
  series: readonly PrometheusBlockIndexSeriesInput[],
): Promise<string[]> {
  const symbols = new Set<string>();
  for (let seriesIndex = 0; seriesIndex < series.length; seriesIndex += 1) {
    for (const { name, value } of series[seriesIndex]!.indexLabels) {
      symbols.add(name);
      symbols.add(value);
    }
    if (seriesIndex > 0 && seriesIndex % 512 === 0) {await yieldToEventLoop();}
  }
  const result: string[] = [];
  let processed = 0;
  for (const symbol of symbols) {
    result.push(symbol);
    processed += 1;
    if (processed % 4_096 === 0) {await yieldToEventLoop();}
  }
  await sortCooperatively(result, compareUtf8);
  return result;
}

async function writeSymbolTable(
  file: Awaited<ReturnType<typeof open>>,
  index: BinaryWriter,
  symbols: readonly string[],
): Promise<Readonly<{ offset: number; refs: Map<string, number> }>> {
  const refs = new Map<string, number>();
  for (let ref = 0; ref < symbols.length; ref += 1) {
    refs.set(symbols[ref]!, ref);
    if (ref > 0 && ref % 4_096 === 0) {await yieldToEventLoop();}
  }
  const body = new BinaryWriter();
  body.writeBE32(symbols.length);
  for (let symbolIndex = 0; symbolIndex < symbols.length; symbolIndex += 1) {
    const bytes = Buffer.from(symbols[symbolIndex]!);
    body.writeUvarint(bytes.length);
    body.write(bytes);
    if (symbolIndex > 0 && symbolIndex % 4_096 === 0) {await yieldToEventLoop();}
  }
  const payload = body.takeBuffer();
  const offset = index.length;
  index.writeBE32(payload.length);
  if (payload.length >= blockIndexWriteBufferBytes) {await index.writeDirectlyTo(file, payload);}
  else {index.write(payload);}
  index.writeBE32(await crc32cCooperatively(payload));
  await index.flushTo(file);
  return { offset, refs };
}

function getPosting(postings: Map<string, PostingEntry>, name: string, value: string): PostingEntry {
  const key = JSON.stringify([name, value]);
  let entry = postings.get(key);
  if (!entry) {
    entry = { name, value, refs: [] };
    postings.set(key, entry);
  }
  return entry;
}

function writeSeriesLabels(body: BinaryWriter, labels: NormalizedSeries['indexLabels'], symbolRefs: ReadonlyMap<string, number>): void {
  body.writeUvarint(labels.length);
  for (const { name, value } of labels) {
    body.writeUvarint(symbolRefs.get(name)!);
    body.writeUvarint(symbolRefs.get(value)!);
  }
}

function writeSeriesChunks(body: BinaryWriter, chunks: readonly ChunkMeta[]): void {
  body.writeUvarint(chunks.length);
  let previousMaxTime = 0;
  let previousRef = 0n;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]!;
    if (index === 0) {
      body.writeVarint(chunk.minTime);
      body.writeUvarint(BigInt(chunk.maxTime) - BigInt(chunk.minTime));
      body.writeUvarint(chunk.ref);
    } else {
      body.writeUvarint(BigInt(chunk.minTime) - BigInt(previousMaxTime));
      body.writeUvarint(BigInt(chunk.maxTime) - BigInt(chunk.minTime));
      body.writeVarint(chunk.ref - previousRef);
    }
    previousMaxTime = chunk.maxTime;
    previousRef = chunk.ref;
  }
}

async function writeSeriesRecords(
  file: Awaited<ReturnType<typeof open>>,
  index: BinaryWriter,
  series: readonly PrometheusBlockIndexSeriesInput[],
  chunkMetas: readonly (readonly ChunkMeta[])[],
  symbolRefs: ReadonlyMap<string, number>,
): Promise<Map<string, PostingEntry>> {
  const postings = new Map<string, PostingEntry>();
  for (let seriesIndex = 0; seriesIndex < series.length; seriesIndex += 1) {
    const item = series[seriesIndex]!;
    index.align(16);
    const seriesRef = index.length / 16;
    const body = new BinaryWriter();
    writeSeriesLabels(body, item.indexLabels, symbolRefs);
    writeSeriesChunks(body, chunkMetas[seriesIndex]!);
    const payload = body.takeBuffer();
    index.writeUvarint(payload.length);
    if (payload.length >= blockIndexWriteBufferBytes) {await index.writeDirectlyTo(file, payload);}
    else {index.write(payload);}
    index.writeBE32(await crc32cCooperatively(payload));
    getPosting(postings, '', '').refs.push(seriesRef);
    for (const { name, value } of item.indexLabels) {getPosting(postings, name, value).refs.push(seriesRef);}
    if (index.bufferedBytes >= blockIndexWriteBufferBytes) {await index.flushTo(file);}
    if (seriesIndex > 0 && seriesIndex % 512 === 0) {
      await index.flushTo(file);
      await yieldToEventLoop();
    }
  }
  return postings;
}

async function collectSortedPostings(postings: Map<string, PostingEntry>): Promise<PostingEntry[]> {
  const result: PostingEntry[] = [];
  let processed = 0;
  for (const posting of postings.values()) {
    result.push(posting);
    processed += 1;
    if (processed % 4_096 === 0) {await yieldToEventLoop();}
  }
  await sortCooperatively(result, (left, right) =>
    compareUtf8(left.name, right.name) || compareUtf8(left.value, right.value));
  return result;
}

async function writePostingRecords(
  file: Awaited<ReturnType<typeof open>>,
  index: BinaryWriter,
  postings: readonly PostingEntry[],
): Promise<Readonly<{ offset: number; entries: readonly Readonly<{ name: string; value: string; offset: number }>[] }>> {
  const offset = index.length;
  index.align(4);
  const entries: { name: string; value: string; offset: number }[] = [];
  let processedRefs = 0;
  for (let postingIndex = 0; postingIndex < postings.length; postingIndex += 1) {
    const posting = postings[postingIndex]!;
    index.align(4);
    const postingOffset = index.length;
    const body = new BinaryWriter();
    body.writeBE32(posting.refs.length);
    for (const ref of posting.refs) {
      body.writeBE32(ref);
      processedRefs += 1;
      if (processedRefs % 16_384 === 0) {await yieldToEventLoop();}
    }
    const payload = body.takeBuffer();
    index.writeBE32(payload.length);
    if (payload.length >= blockIndexWriteBufferBytes) {await index.writeDirectlyTo(file, payload);}
    else {index.write(payload);}
    index.writeBE32(await crc32cCooperatively(payload));
    entries.push({ name: posting.name, value: posting.value, offset: postingOffset });
    if (index.bufferedBytes >= blockIndexWriteBufferBytes) {await index.flushTo(file);}
    if (postingIndex > 0 && postingIndex % 512 === 0) {
      await index.flushTo(file);
      await yieldToEventLoop();
    }
  }
  return { offset, entries };
}

async function writePostingsTable(
  file: Awaited<ReturnType<typeof open>>,
  index: BinaryWriter,
  entries: readonly Readonly<{ name: string; value: string; offset: number }>[],
): Promise<number> {
  const offset = index.length;
  const table = new BinaryWriter();
  table.writeBE32(entries.length);
  for (let postingIndex = 0; postingIndex < entries.length; postingIndex += 1) {
    const entry = entries[postingIndex]!;
    table.writeUvarint(2);
    const name = Buffer.from(entry.name);
    const value = Buffer.from(entry.value);
    table.writeUvarint(name.length);
    table.write(name);
    table.writeUvarint(value.length);
    table.write(value);
    table.writeUvarint(entry.offset);
    if (postingIndex > 0 && postingIndex % 4_096 === 0) {await yieldToEventLoop();}
  }
  const payload = table.takeBuffer();
  index.writeBE32(payload.length);
  if (payload.length >= blockIndexWriteBufferBytes) {await index.writeDirectlyTo(file, payload);}
  else {index.write(payload);}
  index.writeBE32(await crc32cCooperatively(payload));
  await index.flushTo(file);
  return offset;
}

async function writeIndexToc(file: Awaited<ReturnType<typeof open>>, index: BinaryWriter, offsets: readonly number[]): Promise<void> {
  const toc = new BinaryWriter();
  for (const offset of offsets) {toc.writeBE64(BigInt(offset));}
  const payload = toc.takeBuffer();
  index.write(payload);
  index.writeBE32(crc32c(payload));
  await index.flushTo(file);
  await file.sync();
}

export async function writeIndex(
  series: readonly PrometheusBlockIndexSeriesInput[],
  chunkMetas: readonly (readonly ChunkMeta[])[],
  filename: string,
): Promise<void> {
  const file = await open(filename, 'wx');
  const index = new BinaryWriter();
  try {
    index.writeBE32(indexMagic);
    index.writeByte(2);
    const symbols = await collectSortedSymbols(series);
    const symbolTable = await writeSymbolTable(file, index, symbols);
    const seriesOffset = index.length;
    const postings = await writeSeriesRecords(file, index, series, chunkMetas, symbolTable.refs);
    const sortedPostings = await collectSortedPostings(postings);
    const postingRecords = await writePostingRecords(file, index, sortedPostings);
    const postingsTableOffset = await writePostingsTable(file, index, postingRecords.entries);
    await writeIndexToc(file, index, [
      symbolTable.offset,
      seriesOffset,
      postingRecords.offset,
      postingsTableOffset,
      postingRecords.offset,
      postingsTableOffset,
    ]);
  } finally {
    await file.close();
  }
}
