import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const fsFaults = vi.hoisted(() => ({
  readFileSuffix: undefined as string | undefined,
  readFileError: undefined as Error | undefined,
  openSuffix: undefined as string | undefined,
  openError: undefined as Error | undefined,
  writeFileSuffix: undefined as string | undefined,
  writeFileError: undefined as Error | undefined,
  syncSuffix: undefined as string | undefined,
  syncError: undefined as Error | undefined,
  renameError: undefined as Error | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (fsFaults.readFileSuffix && String(args[0]).endsWith(fsFaults.readFileSuffix) && fsFaults.readFileError) {
        throw fsFaults.readFileError;
      }
      return actual.readFile(...args);
    },
    open: async (...args: any[]) => {
      const path = String(args[0]);
      if (fsFaults.openSuffix && path.endsWith(fsFaults.openSuffix) && fsFaults.openError) {throw fsFaults.openError;}
      const handle = await actual.open(...args);
      return {
        writeFile: async (...writeArgs: any[]) => {
          if (fsFaults.writeFileSuffix && path.endsWith(fsFaults.writeFileSuffix) && fsFaults.writeFileError) {
            throw fsFaults.writeFileError;
          }
          return handle.writeFile(...writeArgs);
        },
        sync: async () => {
          if (fsFaults.syncSuffix && path.endsWith(fsFaults.syncSuffix) && fsFaults.syncError) {throw fsFaults.syncError;}
          return handle.sync();
        },
        close: () => handle.close(),
        read: handle.read.bind(handle),
        stat: handle.stat.bind(handle),
      } as typeof handle;
    },
    rename: async (...args: any[]) => {
      if (fsFaults.renameError) {throw fsFaults.renameError;}
      return actual.rename(...args);
    },
  };
});
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample, type TimeSeries } from '../src/model/sample.js';
import {
  countPrometheusChunks,
  decodePrometheusChunk,
  decodePrometheusChunkAsync,
  encodePrometheusXor2Chunk,
  encodePrometheusXorChunk,
  readPrometheusBlock,
  readPrometheusBlockIndex,
  readPrometheusBlockSelections,
  readPrometheusBlockRangesSync,
  readPrometheusBlockMeta,
  writePrometheusBlock,
} from '../src/tsdb/prometheus-block.js';
import {
  iteratePrometheusBlockIndexSeries,
  readIndexSeriesSync,
  readPrometheusBlockIndexSeriesByRef,
  visitPrometheusBlockSeriesByMatcherSets,
} from '../src/tsdb/prometheus-block/index-postings.js';
import {
  forgetDecodedSeries,
  sourceByIndex,
} from '../src/tsdb/prometheus-block/index-cache.js';
import { encodeNativeHistogramChunk } from '../src/tsdb/histogram-chunk.js';
import { leadingZeros, trailingZeros } from '../src/tsdb/xor-bits.js';

const directories: string[] = [];
const upstreamPrometheusBlockDirectory = join(
  import.meta.dirname,
  'fixtures',
  'prometheus-block',
  '01M9BH47982007ZE1E0YA4SYVA',
);

afterEach(async () => {
  fsFaults.readFileSuffix = undefined;
  fsFaults.readFileError = undefined;
  fsFaults.openSuffix = undefined;
  fsFaults.openError = undefined;
  fsFaults.writeFileSuffix = undefined;
  fsFaults.writeFileError = undefined;
  fsFaults.syncSuffix = undefined;
  fsFaults.syncError = undefined;
  fsFaults.renameError = undefined;
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-block-'));
  directories.push(path);
  return path;
}

function sample(labels: ReturnType<typeof normalizeLabels>, timestamp: number, value: number, stale = false, startTimestamp?: number): FloatSample {
  return createSample({ labels, timestamp, value, ...(stale ? { stale: true as const } : {}), ...(startTimestamp === undefined ? {} : { startTimestamp }) });
}

function unsignedVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) {byte |= 0x80;}
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function signedVarint(value: number): Buffer {
  return unsignedVarint(value >= 0 ? value * 2 : -value * 2 - 1);
}

function crc32c(input: Buffer): number {
  let value = 0xffff_ffff;
  for (const byte of input) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {value = (value >>> 1) ^ ((value & 1) ? 0x82f63b78 : 0);}
  }
  return (value ^ 0xffff_ffff) >>> 0;
}

function tombstonesFile(seriesRef: number, minTime: number, maxTime: number): Buffer {
  const encoded = Buffer.concat([Buffer.from([1]), unsignedVarint(seriesRef), signedVarint(minTime), signedVarint(maxTime)]);
  const result = Buffer.alloc(8 + encoded.length);
  result.writeUInt32BE(0x0130ba30, 0);
  encoded.copy(result, 4);
  result.writeUInt32BE(crc32c(encoded.subarray(1)), result.length - 4);
  return result;
}

const indexTocFields = ['symbols', 'series', 'labelIndices', 'labelIndicesTable', 'postings', 'postingsTable'] as const;
type IndexTocField = typeof indexTocFields[number];

function readIndexTocOffsets(index: Buffer): Record<IndexTocField, number> {
  const offset = index.length - (6 * 8 + 4);
  return Object.fromEntries(indexTocFields.map((field, position) => [field, Number(index.readBigUInt64BE(offset + position * 8))])) as Record<IndexTocField, number>;
}

function rewriteIndexToc(index: Buffer, offsets: Partial<Record<IndexTocField, number>>): Buffer {
  const result = Buffer.from(index);
  const tocOffset = result.length - (6 * 8 + 4);
  for (const [position, field] of indexTocFields.entries()) {
    const value = offsets[field];
    if (value !== undefined) {result.writeBigUInt64BE(BigInt(value), tocOffset + position * 8);}
  }
  result.writeUInt32BE(crc32c(result.subarray(tocOffset, result.length - 4)), result.length - 4);
  return result;
}

function readUvarintAt(bytes: Buffer, start: number): Readonly<{ value: number; next: number }> {
  let value = 0;
  let shift = 0;
  let cursor = start;
  while (true) {
    const byte = bytes[cursor] ?? 0;
    value |= (byte & 0x7f) << shift;
    cursor += 1;
    if ((byte & 0x80) === 0) {return { value, next: cursor };}
    shift += 7;
  }
}

function writeUvarintAt(bytes: Buffer, start: number, value: number): number {
  const encoded = unsignedVarint(value);
  const previous = readUvarintAt(bytes, start);
  if (previous.next - start !== encoded.length) {throw new Error('Replacement varint must retain its encoded length');}
  encoded.copy(bytes, start);
  return previous.next;
}

function writeVarintAt(bytes: Buffer, start: number, value: number): number {
  const encoded = signedVarint(value);
  const previous = readUvarintAt(bytes, start);
  if (previous.next - start !== encoded.length) {throw new Error('Replacement varint must retain its encoded length');}
  encoded.copy(bytes, start);
  return previous.next;
}

function repairChecksum(bytes: Buffer, start: number, end: number): void {
  bytes.writeUInt32BE(crc32c(bytes.subarray(start, end)), end);
}

function seriesRecordBounds(index: Buffer): Readonly<{ recordStart: number; bodyStart: number; bodyEnd: number; checksum: number }> {
  const toc = readIndexTocOffsets(index);
  let position = toc.series;
  while (position % 16 !== 0) {position += 1;}
  const length = readUvarintAt(index, position);
  const bodyStart = length.next;
  const bodyEnd = bodyStart + length.value;
  return { recordStart: position, bodyStart, bodyEnd, checksum: bodyEnd };
}

function firstSeriesChunkOffsets(index: Buffer): Readonly<{ bodyStart: number; bodyEnd: number; chunkCount: number; minTime: number; duration: number; ref: number }> {
  const record = seriesRecordBounds(index);
  const labelCount = readUvarintAt(index, record.bodyStart);
  let cursor = labelCount.next;
  cursor = labelCount.next;
  for (let label = 0; label < labelCount.value; label += 1) {
    cursor = readUvarintAt(index, cursor).next;
    cursor = readUvarintAt(index, cursor).next;
  }
  const chunkCount = readUvarintAt(index, cursor);
  if (chunkCount.value === 0) {throw new Error('Series fixture has no chunks');}
  const chunkCountOffset = cursor;
  cursor = chunkCount.next;
  const minTime = cursor;
  cursor = readUvarintAt(index, cursor).next;
  const duration = cursor;
  cursor = readUvarintAt(index, cursor).next;
  return { ...record, chunkCount: chunkCountOffset, minTime, duration, ref: cursor };
}

function seriesChunkOffsets(index: Buffer): readonly Readonly<{ minTime: number; duration: number; ref: number }>[] {
  const record = seriesRecordBounds(index);
  const labelCount = readUvarintAt(index, record.bodyStart);
  let cursor = labelCount.next;
  for (let label = 0; label < labelCount.value; label += 1) {
    cursor = readUvarintAt(index, cursor).next;
    cursor = readUvarintAt(index, cursor).next;
  }
  const chunkCount = readUvarintAt(index, cursor);
  cursor = chunkCount.next;
  const chunks = [];
  for (let chunk = 0; chunk < chunkCount.value; chunk += 1) {
    const minTime = cursor;
    cursor = readUvarintAt(index, cursor).next;
    const duration = cursor;
    cursor = readUvarintAt(index, cursor).next;
    const ref = cursor;
    cursor = readUvarintAt(index, cursor).next;
    chunks.push({ minTime, duration, ref });
  }
  return chunks;
}

function rewriteChunkRecordChecksum(segment: Buffer, offset: number): void {
  const dataLength = readUvarintAt(segment, offset);
  const encodingOffset = dataLength.next;
  const dataStart = encodingOffset + 1;
  const checksumOffset = dataStart + dataLength.value;
  const input = Buffer.concat([segment.subarray(encodingOffset, dataStart), segment.subarray(dataStart, checksumOffset)]);
  segment.writeUInt32BE(crc32c(input), checksumOffset);
}

function packedBits(bits: string): Buffer {
  const bytes = Buffer.alloc(Math.ceil(bits.length / 8));
  for (let index = 0; index < bits.length; index += 1) {
    if (bits[index] === '1') {bytes[Math.floor(index / 8)]! |= 1 << (7 - (index % 8));}
  }
  return bytes;
}

function xorPayload(count: number, bits: string, timestampDelta = 1, timestamp = 0): Buffer {
  const value = Buffer.alloc(8);
  value.writeDoubleBE(1, 0);
  return Buffer.concat([
    Buffer.from([count >> 8, count & 0xff]),
    signedVarint(timestamp),
    value,
    ...(count > 1 ? [unsignedVarint(timestampDelta)] : []),
    packedBits(bits),
  ]);
}

function xor2Payload(
  count: number,
  bits: string,
  header = 0,
  timestampDelta = 1,
  timestamp = 0,
  firstStartDifference = 0,
): Buffer {
  const value = Buffer.alloc(8);
  value.writeDoubleBE(1, 0);
  return Buffer.concat([
    Buffer.from([count >> 8, count & 0xff, header]),
    signedVarint(timestamp),
    value,
    ...((header & 0x80) !== 0 ? [signedVarint(firstStartDifference)] : []),
    ...(count > 1 ? [unsignedVarint(timestampDelta)] : []),
    packedBits(bits),
  ]);
}

describe('Prometheus block chunks and indexes', () => {
  test('reads a block created by Prometheus 3.13.6', async () => {
    const block = await readPrometheusBlock(upstreamPrometheusBlockDirectory);

    expect(block.meta).toMatchObject({
      ulid: '01M9BH47982007ZE1E0YA4SYVA',
      minTime: 1_710_000_000_000,
      maxTime: 1_710_000_002_001,
      stats: { numSamples: 5, numFloatSamples: 5, numHistogramSamples: 0, numSeries: 2, numChunks: 2 },
      compaction: { level: 1 },
      version: 1,
    });
    expect(block.series.map(({ labels, samples }) => ({
      labels: labels.map(({ name, value }) => [name, value]),
      samples: samples.map(({ timestamp, value }) => [timestamp, value]),
    }))).toEqual([
      {
        labels: [['__name__', 'upstream_counter_total'], ['job', 'compatibility']],
        samples: [[1_710_000_000_000, 4], [1_710_000_001_000, 7], [1_710_000_002_000, 10]],
      },
      {
        labels: [['__name__', 'upstream_temperature'], ['job', 'compatibility'], ['zone', 'west']],
        samples: [[1_710_000_000_000, 18.5], [1_710_000_002_000, 19.25]],
      },
    ]);
  });

  test('uses sparse postings for exact matchers and preserves fallback matcher semantics', async () => {
    const parent = await temporaryDirectory();
    const series = Array.from({ length: 130 }, (_, index) => {
      const labels = normalizeLabels([
        { name: '__name__', value: 'indexed_metric' },
        { name: 'job', value: 'api' },
        { name: 'pod', value: `pod-${String(index).padStart(3, '0')}` },
      ]);
      return { labels, samples: [sample(labels, 1_000, index)] };
    });
    const missingJobLabels = normalizeLabels([
      { name: '__name__', value: 'indexed_metric' },
      { name: 'pod', value: 'pod-130' },
    ]);
    series.push({ labels: missingJobLabels, samples: [sample(missingJobLabels, 1_000, 130)] });
    const block = await writePrometheusBlock(parent, series);
    const index = await readPrometheusBlockIndex(block.directory);
    const select = (matchers: readonly { name: string; operator: '=' | '!=' | '=~' | '!~'; value: string }[]) =>
      readPrometheusBlockSelections(block.directory, index, [{
        matchers,
        ranges: [{ minTime: 1_000, maxTime: 1_000 }],
      }]);

    const exact = await select([
      { name: 'job', operator: '=', value: 'api' },
      { name: 'pod', operator: '=', value: 'pod-129' },
    ]);
    expect(exact).toHaveLength(1);
    expect(exact[0]?.labels).toEqual(series[129]?.labels);

    const broadExact = await select([
      { name: 'job', operator: '=', value: 'api' },
    ]);
    expect(broadExact).toHaveLength(130);
    expect(
      await select([{ name: 'job', operator: '=', value: 'missing' }]),
    ).toEqual([]);

    const reversed = await readPrometheusBlockSelections(
      block.directory,
      index,
      [
        {
          matchers: [{ name: 'pod', operator: '=', value: 'pod-129' }],
          ranges: [{ minTime: 1_000, maxTime: 1_000 }],
        },
        {
          matchers: [{ name: 'pod', operator: '=', value: 'pod-000' }],
          ranges: [{ minTime: 1_000, maxTime: 1_000 }],
        },
      ],
    );
    expect(
      reversed.map(
        ({ labels }) => labels.find(({ name }) => name === 'pod')?.value,
      ),
    ).toEqual(['pod-000', 'pod-129']);

    const visitedMatcherSets: number[] = [];
    await visitPrometheusBlockSeriesByMatcherSets(
      block.directory,
      index,
      [
        [{ name: 'pod', operator: '=', value: 'pod-000' }],
        [{ name: 'pod', operator: '=', value: 'pod-129' }],
      ],
      (_entry, matcherSetIndex) => {
        visitedMatcherSets.push(matcherSetIndex);
        return true;
      },
    );
    expect(visitedMatcherSets).toEqual([0]);
    expect(await visitPrometheusBlockSeriesByMatcherSets(
      block.directory,
      index,
      [[{ name: 'pod', operator: '=', value: 'pod-129' }]],
      () => false,
    )).toBe(false);

    const regex = await select([{ name: 'pod', operator: '=~', value: 'pod-12[0-9]' }]);
    expect(regex).toHaveLength(10);
    const emptyValue = await select([{ name: 'job', operator: '=', value: '' }]);
    expect(emptyValue.map(({ labels }) => labels)).toEqual([missingJobLabels]);
    const negative = await select([{ name: 'job', operator: '!=', value: 'api' }]);
    expect(negative.map(({ labels }) => labels)).toEqual([missingJobLabels]);
  });

  test('reads lazy block series through indexed, streamed, and eager paths', async () => {
    const parent = await temporaryDirectory();
    const firstLabels = normalizeLabels([
      { name: '__name__', value: 'lazy_first' },
      { name: 'job', value: 'api' },
    ]);
    const secondLabels = normalizeLabels([
      { name: '__name__', value: 'lazy_second' },
      { name: 'job', value: 'worker' },
    ]);
    const block = await writePrometheusBlock(parent, [
      { labels: firstLabels, samples: [sample(firstLabels, 1_000, 1)] },
      { labels: secondLabels, samples: [sample(secondLabels, 1_000, 2)] },
    ]);

    const firstRef =
      readIndexTocOffsets(await readFile(join(block.directory, 'index')))
        .series / 16;
    const lazyIndex = await readPrometheusBlockIndex(block.directory, {
      lazySeries: true,
    });
    expect(
      await readPrometheusBlockIndexSeriesByRef(lazyIndex, firstRef),
    ).toMatchObject({ seriesRef: firstRef, labels: firstLabels });
    expect(
      await readPrometheusBlockIndexSeriesByRef(lazyIndex, firstRef),
    ).toMatchObject({ seriesRef: firstRef, labels: firstLabels });
    expect(
      await readPrometheusBlockIndexSeriesByRef(lazyIndex, -1),
    ).toBeUndefined();
    expect(
      await readPrometheusBlockIndexSeriesByRef(lazyIndex, 100),
    ).toBeUndefined();
    expect(lazyIndex.series).toHaveLength(2);

    const streamingIndex = await readPrometheusBlockIndex(block.directory, {
      lazySeries: true,
    });
    const streamTimeout = vi.fn();
    const streamed: number[] = [];
    for await (const series of iteratePrometheusBlockIndexSeries(
      streamingIndex,
      streamTimeout,
    )) {
      streamed.push(series.seriesRef);
    }
    expect(streamed).toEqual(
      lazyIndex.series.map(({ seriesRef }) => seriesRef),
    );
    expect(streamTimeout).toHaveBeenCalledTimes(2);

    const eagerIndex = {
      directory: block.directory,
      meta: block.meta,
      series: lazyIndex.series,
    } as never;
    const eagerTimeout = vi.fn();
    const eagerRefs: number[] = [];
    for await (const series of iteratePrometheusBlockIndexSeries(
      eagerIndex,
      eagerTimeout,
    )) {
      eagerRefs.push(series.seriesRef);
    }
    expect(eagerRefs).toEqual(
      lazyIndex.series.map(({ seriesRef }) => seriesRef),
    );
    expect(eagerTimeout).toHaveBeenCalledTimes(2);
    expect(
      await readPrometheusBlockIndexSeriesByRef(
        eagerIndex,
        lazyIndex.series[1]!.seriesRef,
      ),
    ).toMatchObject({ labels: secondLabels });

    const source = sourceByIndex.get(streamingIndex)!;
    expect(() => [...readIndexSeriesSync(join(block.directory, 'index'), {
      ...source.toc,
      labelIndices: source.toc.series + 1,
    }, source.symbols)]).toThrow('Index series record exceeds its section');

    const fullScanIndex = await readPrometheusBlockIndex(block.directory);
    const matcherScan = await visitPrometheusBlockSeriesByMatcherSets(
      block.directory,
      fullScanIndex,
      [[{ name: 'job', operator: '!=', value: 'missing' }]],
      () => false,
    );
    expect(matcherScan).toBe(false);
    expect(await visitPrometheusBlockSeriesByMatcherSets(
      block.directory,
      fullScanIndex,
      [[{ name: 'job', operator: '!=', value: 'missing' }]],
      () => true,
    )).toBe(true);
    const sparseScan = await visitPrometheusBlockSeriesByMatcherSets(
      block.directory,
      fullScanIndex,
      [
        [
          { name: 'job', operator: '=', value: 'api' },
          { name: '__name__', operator: '=', value: 'lazy_first' },
        ],
      ],
      () => false,
    );
    expect(sparseScan).toBe(false);
    const manyMatcherSets = Array.from({ length: 2_048 }, () => [
      { name: 'job', operator: '=', value: 'api' },
    ] as const);
    const yielded = vi.fn();
    expect(await visitPrometheusBlockSeriesByMatcherSets(
      block.directory, fullScanIndex, manyMatcherSets, () => false, yielded,
    )).toBe(false);
    expect(yielded).toHaveBeenCalled();
  });

  test('yields while reading and visiting thousands of indexed block series', async () => {
    const parent = await temporaryDirectory();
    const series = Array.from({ length: 4_096 }, (_, index) => {
      const labels = normalizeLabels([
        { name: '__name__', value: 'many_indexed_series' },
        { name: 'instance', value: String(index) },
        { name: 'job', value: 'api' },
      ]);
      return { labels, samples: [sample(labels, 1_000, index)] };
    });
    const block = await writePrometheusBlock(parent, series);
    const index = await readPrometheusBlockIndex(block.directory, {
      lazySeries: true,
    });
    const source = sourceByIndex.get(index)!;
    forgetDecodedSeries(source.cacheId);
    const streamTimeout = vi.fn();
    let streamed = 0;
    for await (const entry of iteratePrometheusBlockIndexSeries(
      index,
      streamTimeout,
    )) {
      streamed += 1;
      if (streamed === 4_096) {
        expect(entry.labels).toContainEqual({ name: 'job', value: 'api' });
      }
    }
    expect(streamed).toBe(4_096);
    expect(streamTimeout).toHaveBeenCalled();

    const eagerTimeout = vi.fn();
    let eagerlyRead = 0;
    for await (const _entry of iteratePrometheusBlockIndexSeries(
      index,
      eagerTimeout,
    )) {
      eagerlyRead += 1;
    }
    expect(eagerlyRead).toBe(4_096);
    expect(eagerTimeout).toHaveBeenCalledTimes(4_096);

    const planIndex = await readPrometheusBlockIndex(block.directory, {
      lazySeries: true,
    });
    forgetDecodedSeries(sourceByIndex.get(planIndex)!.cacheId);
    const twoMatchers = Array.from({ length: 2_048 }, () => [
      { name: 'instance', operator: '=', value: '17' },
      { name: 'job', operator: '=', value: 'api' },
    ] as const);
    const planTimeout = vi.fn();
    expect(await visitPrometheusBlockSeriesByMatcherSets(
      block.directory, planIndex, twoMatchers, () => false, planTimeout,
    )).toBe(false);
    expect(planTimeout).toHaveBeenCalled();

    const oneMatcher = Array.from({ length: 2_048 }, () => [
      { name: 'instance', operator: '=', value: '17' },
    ] as const);
    const planningTimeout = vi.fn();
    expect(await visitPrometheusBlockSeriesByMatcherSets(
      block.directory, planIndex, oneMatcher, () => false, planningTimeout,
    )).toBe(false);
    expect(planningTimeout).toHaveBeenCalled();
  });

  test('merges block selection ranges, accounts reads, and reuses latest samples', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([
      { name: '__name__', value: 'range_selection_metric' },
      { name: 'job', value: 'api' },
    ]);
    const block = await writePrometheusBlock(parent, [
      {
        labels,
        samples: [1_000, 2_000, 3_000, 4_000].map((timestamp) =>
          sample(labels, timestamp, timestamp / 1_000),
        ),
      },
    ]);
    const index = await readPrometheusBlockIndex(block.directory);
    const matcher = [{ name: 'job', operator: '=', value: 'api' }] as const;
    const seriesRef = index.series[0]!.seriesRef;
    expect(
      await readPrometheusBlockSelections(block.directory, index, []),
    ).toEqual([]);
    expect(
      await readPrometheusBlockSelections(block.directory, index, [
        { matchers: matcher, ranges: [] },
      ]),
    ).toEqual([]);
    expect(
      await readPrometheusBlockSelections(block.directory, index, [
        {
          matchers: [],
          seriesRef: seriesRef + 10,
          ranges: [{ minTime: 1_000, maxTime: 4_000 }],
        },
      ]),
    ).toEqual([]);

    const prepared: number[] = [];
    const preparedUnits: number[] = [];
    const overlapping = await readPrometheusBlockSelections(
      block.directory,
      index,
      [
        {
          matchers: matcher,
          ranges: [
            { minTime: 1_000, maxTime: 3_000 },
            { minTime: 2_000, maxTime: 4_000 },
          ],
        },
      ],
      undefined,
      (selected) => prepared.push(selected.timestamp),
      (units) => preparedUnits.push(units),
    );
    expect(overlapping[0]?.samples.map(({ timestamp }) => timestamp)).toEqual([
      1_000, 2_000, 3_000, 4_000,
    ]);
    expect(prepared).toEqual([1_000, 2_000, 3_000, 4_000]);
    expect(preparedUnits.reduce((sum, units) => sum + units, 0)).toBe(4);
    expect(
      readPrometheusBlockRangesSync(
        block.directory,
        index,
        [{ minTime: 2_000, maxTime: 3_000 }],
        matcher,
      )[0]?.samples,
    ).toMatchObject([
      { timestamp: 2_000, value: 2 },
      { timestamp: 3_000, value: 3 },
    ]);

    const latest = await readPrometheusBlockSelections(block.directory, index, [
      {
        matchers: matcher,
        ranges: [{ minTime: 1_000, maxTime: 4_000 }],
        latestSampleOnly: true,
      },
    ]);
    expect(latest[0]?.samples).toMatchObject([{ timestamp: 4_000, value: 4 }]);
    const afterEnd = await readPrometheusBlockSelections(
      block.directory,
      index,
      [
        {
          matchers: matcher,
          ranges: [{ minTime: 5_000, maxTime: 6_000 }],
          latestSampleOnly: true,
        },
      ],
    );
    expect(afterEnd).toEqual([]);
  });

  test('round trips bounded XOR chunks, start timestamps, stale markers, and native histogram indexes', async () => {
    const parent = await temporaryDirectory();
    const floatLabels = normalizeLabels([{ name: '__name__', value: 'requests_total' }, { name: 'job', value: 'api' }]);
    const histogramLabels = normalizeLabels([{ name: '__name__', value: 'latency' }, { name: 'job', value: 'api' }]);
    const floats = Array.from({ length: 121 }, (_, index) => sample(
      floatLabels,
      index * 1_000,
      floatSampleValue(index),
      index === 30,
      index === 0 ? undefined : index * 500,
    ));
    const histogram = createNativeHistogramSample({
      labels: histogramLabels,
      timestamp: 60_000,
      histogram: {
        representation: 'integer', schema: 0, count: 2n, sum: 1.5, zeroCount: 0n, zeroThreshold: 0,
        negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }], negativeDeltas: [], positiveDeltas: [2n],
        customValues: [], counterResetHint: 'unknown',
      },
    });
    const encodedHistogram = encodeNativeHistogramChunk(histogram);
    expect(decodePrometheusChunk(encodedHistogram.encoding, encodedHistogram.data, histogramLabels)).toEqual([histogram]);
    const integerWithStart = createNativeHistogramSample({
      labels: histogramLabels,
      timestamp: 61_000,
      startTimestamp: 60_000,
      histogram: {
        representation: 'integer', schema: 0, count: 2n, sum: 1, zeroCount: 0n, zeroThreshold: 0,
        negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }], negativeDeltas: [], positiveDeltas: [2n],
        customValues: [], counterResetHint: 'unknown',
      },
    });
    const floatHistogram = createNativeHistogramSample({
      labels: histogramLabels,
      timestamp: 62_000,
      histogram: {
        representation: 'float', schema: 0, count: 2, sum: 1, zeroCount: 0, zeroThreshold: 0,
        negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }], negativeCounts: [], positiveCounts: [2],
        customValues: [], counterResetHint: 'unknown',
      },
    });
    const floatWithStart = createNativeHistogramSample({
      labels: histogramLabels,
      timestamp: 63_000,
      startTimestamp: 62_000,
      histogram: {
        representation: 'float', schema: 0, count: 2, sum: 1, zeroCount: 0, zeroThreshold: 0,
        negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }], negativeCounts: [], positiveCounts: [2],
        customValues: [], counterResetHint: 'unknown',
      },
    });
    for (const sample of [integerWithStart, floatHistogram, floatWithStart]) {
      const chunk = encodeNativeHistogramChunk(sample);
      expect(decodePrometheusChunk(chunk.encoding, chunk.data, histogramLabels)).toEqual([sample]);
    }
    const series: readonly TimeSeries[] = [
      { labels: floatLabels, samples: floats },
      { labels: histogramLabels, samples: [histogram] },
    ];

    expect(countPrometheusChunks(series)).toBe(3);
    const block = await writePrometheusBlock(parent, series);
    expect(block.meta.stats).toEqual({ numSamples: 122, numFloatSamples: 121, numHistogramSamples: 1, numSeries: 2, numChunks: 3 });
    const index = await readPrometheusBlockIndex(block.directory);
    const detailedIndex = await readPrometheusBlockIndex(block.directory, { includeChunkDetails: true });
    const floatIndex = detailedIndex.series.find((item) => item.labels.some(({ name, value }) => name === '__name__' && value === 'requests_total'));
    const histogramIndex = detailedIndex.series.find((item) => item.labels.some(({ name, value }) => name === '__name__' && value === 'latency'));
    expect(index.series.find((item) => item.labels.some(({ name, value }) => name === '__name__' && value === 'requests_total'))?.chunks)
      .toHaveLength(2);
    expect(floatIndex?.chunks.map(({ encoding, numSamples }) => [encoding, numSamples])).toEqual([[4, 120], [4, 1]]);
    expect(histogramIndex?.chunks[0]).toMatchObject({ encoding: 2, numSamples: 1, histogramBucketCount: 1 });

    const decoded = await readPrometheusBlock(block.directory);
    expect(decoded.meta).toEqual(block.meta);
    const recoveredFloats = decoded.series.find((item) => item.labels.some(({ name, value }) => name === '__name__' && value === 'requests_total'))?.samples;
    expect(recoveredFloats?.[0]).toMatchObject({ timestamp: 0, value: 0 });
    expect(recoveredFloats?.[30]).toMatchObject({ timestamp: 30_000, stale: true, value: Number.NaN });
    expect(recoveredFloats?.[120]).toMatchObject({ timestamp: 120_000, value: 120 });
    expect(decoded.series.find((item) => item.labels.some(({ name, value }) => name === '__name__' && value === 'latency'))?.samples[0])
      .toMatchObject({ kind: 'histogram', timestamp: 60_000, histogram: { count: 2n } });
  });

  test('round trips timestamp delta encodings and rejects malformed block inputs', async () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'encoded' }]);
    for (const timestampDelta of [0, 4_000, 32_768, 262_144, 2_097_152]) {
      const values = [sample(labels, 0, 1), sample(labels, 1, 1), sample(labels, timestampDelta + 2, 1)];
      expect(decodePrometheusChunk(1, encodePrometheusXorChunk(values), labels).map(({ timestamp }) => timestamp))
        .toEqual(values.map(({ timestamp }) => timestamp));
    }
    const withStart = [sample(labels, 100, 1, false, 50), sample(labels, 200, 2, false, 50), sample(labels, 300, Number.NaN, true, 50)];
    const xor2 = encodePrometheusXor2Chunk(withStart);
    expect(decodePrometheusChunk(4, xor2, labels)).toMatchObject([
      { timestamp: 100, startTimestamp: 50, value: 1 },
      { timestamp: 200, startTimestamp: 50, value: 2 },
      { timestamp: 300, startTimestamp: 50, stale: true, value: Number.NaN },
    ]);
    expect(() => decodePrometheusChunk(99, Buffer.alloc(0), labels)).toThrow('Unsupported Prometheus chunk encoding');

    const parent = await temporaryDirectory();
    await expect(writePrometheusBlock(parent, [])).rejects.toThrow('at least one non-empty series');
    const oneSampleSeries: readonly TimeSeries[] = [{ labels, samples: [sample(labels, 10, 1)] }];
    await expect(writePrometheusBlock(parent, oneSampleSeries, { timeRange: { minTime: 20, maxTime: 30 } }))
      .rejects.toThrow('must contain every sample');
    const block = await writePrometheusBlock(parent, oneSampleSeries);
    const metaPath = join(block.directory, 'meta.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    meta.version = 2;
    await writeFile(metaPath, JSON.stringify(meta));
    await expect(readPrometheusBlockMeta(block.directory)).rejects.toThrow('Unsupported block metadata version');
  });

  test('round trips wide XOR2 timestamp deltas, changing start times, and repeated value windows', () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'xor2_edges' }]);
    const values = [
      sample(labels, 1_000, 1, false, 500),
      sample(labels, 2_000, 1, false, 500),
      sample(labels, 3_500, 2, false, 1_000),
      sample(labels, 100_000, 2.5, false, 1_000),
      sample(labels, 2_000_000, 2.5, false, 1_500),
      sample(labels, 2_001_000, 3, false, 1_500),
    ];
    const encoded = encodePrometheusXor2Chunk(values);
    expect(decodePrometheusChunk(4, encoded, labels)).toEqual(values);
    expect(() => decodePrometheusChunk(1, Buffer.from([0, 0]), labels)).toThrow('contains no samples');
    expect(() => decodePrometheusChunk(4, Buffer.from([0, 0, 0]), labels)).toThrow('shorter than its header');
    expect(() => decodePrometheusChunk(4, Buffer.from([0, 0, 0, 0]), labels)).toThrow('contains no samples');
  });

  test('round trips XOR value-window reuse, stale values, and start timestamp deltas', () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'xor_window_edges' }]);
    const xorSamples = [
      sample(labels, 0, 1),
      sample(labels, 1_000, 1),
      sample(labels, 2_000, 1),
      sample(labels, 3_000, 1.5),
      sample(labels, 4_000, 1.75),
      sample(labels, 5_000, Number.NaN, true),
    ];
    expect(decodePrometheusChunk(1, encodePrometheusXorChunk(xorSamples), labels)).toEqual(xorSamples);

    const xor2Samples = [
      sample(labels, 1_000, 1, false, 500),
      sample(labels, 2_000, 1.5, false, 1_000),
      sample(labels, 3_000, 1.75, false, 2_500),
      sample(labels, 4_000, 1.75, false, 2_500),
      sample(labels, 5_000, Number.NaN, true, 2_500),
    ];
    expect(decodePrometheusChunk(4, encodePrometheusXor2Chunk(xor2Samples), labels)).toEqual(xor2Samples);
  });

  test('covers signed timestamp widths, mixed chunk boundaries, and histogram bucket counts', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'delta_widths' }]);
    const deltaOfDeltas = [-8_191, 8_192, -65_535, 65_536, -524_287, 524_288, 524_289];
    for (const difference of deltaOfDeltas) {
      const values = [
        sample(labels, 0, 1),
        sample(labels, 1_000_000, 1),
        sample(labels, 2_000_000 + difference, 1.25),
      ];
      expect(decodePrometheusChunk(1, encodePrometheusXorChunk(values), labels)).toEqual(values);
    }

    const xor2Differences = [0, 4_096, 4_097, 524_288, 524_289];
    for (const difference of xor2Differences) {
      const values = [
        sample(labels, 0, 1),
        sample(labels, 100_000, 1),
        sample(labels, 200_000 + difference, 1.5),
      ];
      expect(decodePrometheusChunk(4, encodePrometheusXor2Chunk(values), labels)).toEqual(values);
    }

    const histogramLabels = normalizeLabels([{ name: '__name__', value: 'bucket_counts' }]);
    const histogram = createNativeHistogramSample({
      labels: histogramLabels,
      timestamp: 100,
      histogram: {
        representation: 'integer', schema: 0, count: 2n, sum: 0, zeroCount: 0n, zeroThreshold: 0,
        negativeSpans: [{ offset: 0, length: 1 }], positiveSpans: [{ offset: 0, length: 1 }],
        negativeDeltas: [1n], positiveDeltas: [1n], customValues: [], counterResetHint: 'unknown',
      },
    });
    const floatOne = sample(histogramLabels, 50, 1);
    const floatTwo = sample(histogramLabels, 150, 2);
    expect(countPrometheusChunks([{ labels: histogramLabels, samples: [floatOne, histogram, floatTwo] }])).toBe(3);
    expect(countPrometheusChunks([{ labels, samples: new Array(1) as FloatSample[] }])).toBe(0);

    const block = await writePrometheusBlock(parent, [{ labels: histogramLabels, samples: [floatOne, histogram, floatTwo] }]);
    const detailed = await readPrometheusBlockIndex(block.directory, { includeChunkDetails: true });
    expect(detailed.series[0]?.chunks.find(({ encoding }) => encoding === 2)?.histogramBucketCount).toBe(2);
  });

  test('covers empty encodings, XOR value windows, ULID bounds, and extended block ranges', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'edge_values' }]);
    expect(() => encodePrometheusXorChunk([])).toThrow('require 1 to 65535 samples');
    expect(() => encodePrometheusXor2Chunk([])).toThrow('require 1 to 65535 samples');
    const sparseSamples = new Array<FloatSample>(1);
    expect(() => encodePrometheusXorChunk(sparseSamples)).toThrow('contains a missing sample');
    expect(() => encodePrometheusXor2Chunk(sparseSamples)).toThrow('contains a missing sample');

    const windowed = [
      sample(labels, 0, 1),
      sample(labels, 1, 1.5),
      sample(labels, 2, 1.625),
      sample(labels, 3, 1.625 + Number.EPSILON),
    ];
    expect(decodePrometheusChunk(1, encodePrometheusXorChunk(windowed), labels)).toEqual(windowed);
    const narrowDifference = [sample(labels, 0, 1), sample(labels, 1, 1 + Number.EPSILON)];
    expect(decodePrometheusChunk(1, encodePrometheusXorChunk(narrowDifference), labels)).toEqual(narrowDifference);
    await expect(writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }], {
      timeRange: { minTime: 0, maxTime: 20 },
    })).resolves.toMatchObject({ meta: { minTime: 0, maxTime: 20 } });

    const now = vi.spyOn(Date, 'now').mockReturnValue(-1);
    try {
      await expect(writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }]))
        .rejects.toThrow('must fit the ULID timestamp range');
    } finally {
      now.mockRestore();
    }

    expect(() => encodePrometheusXor2Chunk([sample(labels, 10, 1), sample(labels, 10, 2)]))
      .toThrow('strictly increasing');
    expect(() => encodePrometheusXor2Chunk([
      sample(labels, 10, 1), sample(labels, 20, 2), sample(labels, 20, 3),
    ])).toThrow('strictly increasing');
    const negativeTimestampBlock = await writePrometheusBlock(parent, [{ labels, samples: [sample(labels, -1, 1)] }]);
    await expect(readPrometheusBlock(negativeTimestampBlock.directory)).resolves.toMatchObject({
      series: [{ samples: [{ timestamp: -1, value: 1 }] }],
    });
  });

  test('rejects overflowing block timestamps and malformed metadata objects', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'overflow_timestamp' }]);
    await expect(writePrometheusBlock(parent, [{ labels, samples: [sample(labels, Number.MAX_SAFE_INTEGER, 1)] }]))
      .rejects.toThrow('exceeds JavaScript safe integer precision');
    await expect(writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }], {
      timeRange: { minTime: Number.NaN, maxTime: 20 },
    })).rejects.toThrow('safe integer boundaries');

    const block = await writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }]);
    const metaPath = join(block.directory, 'meta.json');
    const original = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    await writeFile(metaPath, 'null');
    await expect(readPrometheusBlockMeta(block.directory)).rejects.toThrow('Block meta must be a JSON object');
    await writeFile(metaPath, JSON.stringify({ ...original, stats: [] }));
    await expect(readPrometheusBlockMeta(block.directory)).rejects.toThrow('Block stats must be a JSON object');
    await writeFile(metaPath, JSON.stringify({ ...original, compaction: [] }));
    await expect(readPrometheusBlockMeta(block.directory)).rejects.toThrow('Block compaction metadata must be a JSON object');
  });

  test('rejects malformed XOR varints before decoding samples', () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'invalid_varint' }]);
    const overflowingTimestamp = Buffer.concat([Buffer.from([0, 1]), Buffer.alloc(10, 0xff)]);
    expect(() => decodePrometheusChunk(1, Buffer.from([0]), labels)).toThrow('shorter than its sample count');
    expect(() => decodePrometheusChunk(1, overflowingTimestamp, labels)).toThrow('Unsigned varint exceeds 64 bits');
  });

  test('handles empty and nonempty XOR bit-count inputs', () => {
    expect(leadingZeros(0n)).toBe(64);
    expect(trailingZeros(0n)).toBe(64);
    expect(leadingZeros(1n)).toBe(63);
    expect(trailingZeros(0x100n)).toBe(8);
  });

  test('enforces chunk sample limits and increasing timestamps', async () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'limits' }]);
    const valid = xorPayload(2, '0');
    const repeatedTimestamp = xorPayload(2, '0', 0);
    expect(() => decodePrometheusChunk(1, repeatedTimestamp, labels))
      .toThrow('timestamps are not increasing');
    for (const limit of [-1, Number.NaN, 0, 1]) {
      const message = limit < 0 || Number.isNaN(limit)
        ? 'sample limit is invalid' : 'exceeds its sample limit';
      expect(() => decodePrometheusChunk(1, valid, labels, limit))
        .toThrow(message);
      await expect(decodePrometheusChunkAsync(
        1, valid, labels, undefined, undefined, limit,
      )).rejects.toThrow(message);
    }
    expect(decodePrometheusChunk(1, valid, labels, 2)).toHaveLength(2);
  });

  test('covers XOR and XOR2 decoder value windows, timestamp controls, and stale baselines', () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'decoder_controls' }]);
    expect(() => decodePrometheusChunk(1, Buffer.from([0, 1, 0]), labels)).toThrow('Unexpected end of XOR chunk');
    expect(() => decodePrometheusChunk(1, xorPayload(2, '10'), labels)).toThrow('uninitialized value window');
    expect(() => decodePrometheusChunk(1, xorPayload(2, `11${'1'.repeat(5)}${'1'.repeat(6)}`), labels))
      .toThrow('Invalid XOR value window');
    expect(decodePrometheusChunk(1, xorPayload(2, `11${'0'.repeat(11)}${'0'.repeat(64)}`), labels)).toHaveLength(2);
    expect(() => decodePrometheusChunk(1, xorPayload(3, `0${'10'}${'1'.repeat(13)}0${'0'}`, 1), labels))
      .toThrow('XOR chunk timestamps are not increasing');
    const negativeWideDelta = xorPayload(3, `0${'1'.repeat(4)}${'1'.repeat(64)}0`, 100);
    expect(decodePrometheusChunk(1, negativeWideDelta, labels).map(({ timestamp }) => timestamp)).toEqual([0, 100, 199]);

    expect(() => decodePrometheusChunk(4, xor2Payload(2, '10'), labels)).toThrow('uninitialized value window');
    expect(() => decodePrometheusChunk(4, xor2Payload(2, `110${'1'.repeat(5)}${'1'.repeat(6)}`), labels))
      .toThrow('Invalid XOR2 value window');
    expect(decodePrometheusChunk(4, xor2Payload(2, `110${'0'.repeat(11)}${'0'.repeat(64)}`), labels)).toHaveLength(2);
    expect(() => decodePrometheusChunk(4, xor2Payload(3, '0100'), labels)).toThrow('uninitialized value window');
    expect(() => decodePrometheusChunk(4, xor2Payload(3, '0', 3), labels))
      .toThrow('start timestamp change index exceeds the sample count');
    expect(() => decodePrometheusChunk(4, xor2Payload(2, '0', 0, 0), labels)).toThrow('XOR2 timestamps are not increasing');
    expect(() => decodePrometheusChunk(4, xor2Payload(3, `0${'110'}${'1'.repeat(12)}0${'0'}`, 0, 2), labels))
      .toThrow('XOR2 timestamps are not increasing');

    const wideStartChange = xor2Payload(2, `0${'1'.repeat(8)}${'0'.repeat(61)}101`, 0x81, 1, 100, 0);
    expect(decodePrometheusChunk(4, wideStartChange, labels)[1]).toMatchObject({ timestamp: 101, startTimestamp: 95 });
    const staleInitial = [sample(labels, 0, Number.NaN, true), sample(labels, 1, 1)];
    expect(decodePrometheusChunk(4, encodePrometheusXor2Chunk(staleInitial), labels)).toEqual(staleInitial);
    const staleSecond = [sample(labels, 0, 1), sample(labels, 1, Number.NaN, true)];
    expect(decodePrometheusChunk(4, encodePrometheusXor2Chunk(staleSecond), labels)).toEqual(staleSecond);
  });

  test('covers repeated and full-width XOR encoder windows and empty series normalization', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'encoder_windows' }]);
    const repeatedBits = [
      sample(labels, 0, 1),
      sample(labels, 1, 1 + Number.EPSILON),
      sample(labels, 2, 1 + 3 * Number.EPSILON),
    ];
    expect(decodePrometheusChunk(1, encodePrometheusXorChunk(repeatedBits), labels)).toEqual(repeatedBits);
    const fullWidthXor2 = [sample(labels, 0, 0), sample(labels, 1, -Number.MIN_VALUE)];
    expect(decodePrometheusChunk(4, encodePrometheusXor2Chunk(fullWidthXor2), labels)).toEqual(fullWidthXor2);
    expect(decodePrometheusChunk(4, encodePrometheusXor2Chunk([
      sample(labels, 0, 1), sample(labels, 1, 1 + Number.EPSILON), sample(labels, 3, 1 + 3 * Number.EPSILON),
    ]), labels)).toHaveLength(3);
    expect(decodePrometheusChunk(4, encodePrometheusXor2Chunk([
      sample(labels, 100, 1, false, 90), sample(labels, 101, 2, false, 100),
    ]), labels)[1]).toMatchObject({ startTimestamp: 100 });
    for (const difference of [1, 4, 64, 512, 4_096, 1_000_000, 2 ** 30]) {
      const withStartChange = [
        sample(labels, 1_000, 1, false, 900),
        sample(labels, 1_001, 2, false, 1_000 - difference),
      ];
      expect(decodePrometheusChunk(4, encodePrometheusXor2Chunk(withStartChange), labels)).toEqual(withStartChange);
    }
    expect(countPrometheusChunks([{ labels, samples: [] }])).toBe(0);
    await expect(writePrometheusBlock(parent, [
      { labels, samples: [] },
      { labels: normalizeLabels([{ name: '__name__', value: 'encoder_windows' }, { name: 'job', value: 'api' }]), samples: [sample(
        normalizeLabels([{ name: '__name__', value: 'encoder_windows' }, { name: 'job', value: 'api' }]), 1, 1,
      )] },
    ])).resolves.toMatchObject({ meta: { stats: { numSeries: 1 } } });
  });

  test('validates series invariants, metadata fields and index headers', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'validation_metric' }]);
    const first = sample(labels, 10, 1);
    const second = sample(labels, 20, 2);
    await expect(writePrometheusBlock(parent, [{ labels, samples: [first, sample(labels, 10, 2)] }]))
      .rejects.toThrow('strictly increasing timestamps');
    await expect(writePrometheusBlock(parent, [
      { labels, samples: [first] }, { labels, samples: [second] },
    ])).rejects.toThrow('duplicate series label sets');
    await expect(writePrometheusBlock(parent, [{ labels, samples: [createSample({
      labels: normalizeLabels([{ name: '__name__', value: 'another_metric' }]), timestamp: 10, value: 1,
    })] }])).rejects.toThrow('Every sample in a block series');

    const block = await writePrometheusBlock(parent, [{ labels, samples: [first, second] }]);
    const metaPath = join(block.directory, 'meta.json');
    const originalMeta = await readFile(metaPath, 'utf8');
    const validMeta = JSON.parse(originalMeta) as Record<string, any>;
    const compatibleMeta = {
      ...validMeta,
      stats: { ...validMeta.stats, numSamples: undefined, numHistogramSamples: undefined },
      compaction: { ...validMeta.compaction, sources: ['00000000000000000000000000'] },
    };
    await writeFile(metaPath, JSON.stringify(compatibleMeta));
    await expect(readPrometheusBlockMeta(block.directory)).resolves.toMatchObject({
      stats: { numSamples: 2, numFloatSamples: 2, numHistogramSamples: 0 },
      compaction: { sources: ['00000000000000000000000000'] },
    });
    const fallbackMeta = {
      ...validMeta,
      stats: { numSamples: 2, numHistogramSamples: 0, numSeries: 1, numChunks: 1 },
      compaction: { level: 1 },
    };
    await writeFile(metaPath, JSON.stringify(fallbackMeta));
    await expect(readPrometheusBlockMeta(block.directory)).resolves.toMatchObject({
      stats: { numSamples: 2, numFloatSamples: 2 },
      compaction: { sources: [] },
    });
    const invalidMetadata: readonly Readonly<{ value: Record<string, unknown>; message: string }>[] = [
      { value: { ...validMeta, ulid: 'invalid' }, message: 'valid ULID' },
      { value: { ...validMeta, minTime: '10' }, message: 'Block minTime must be a safe integer' },
      { value: { ...validMeta, maxTime: validMeta.minTime }, message: 'maxTime must be greater than minTime' },
      { value: { ...validMeta, stats: { ...validMeta.stats, numHistogramSamples: 1 } }, message: 'statistics do not add up' },
      { value: { ...validMeta, compaction: { ...validMeta.compaction, sources: 'not-a-list' } }, message: 'sources must be a sequence of valid ULIDs' },
    ];
    for (const invalid of invalidMetadata) {
      await writeFile(metaPath, JSON.stringify(invalid.value));
      await expect(readPrometheusBlockMeta(block.directory)).rejects.toThrow(invalid.message);
    }
    await writeFile(metaPath, originalMeta);

    const indexPath = join(block.directory, 'index');
    const originalIndex = await readFile(indexPath);
    const invalidIndexes = [
      { bytes: Buffer.from(originalIndex).fill(0, 0, 4), message: 'magic number' },
      { bytes: Buffer.from(originalIndex).fill(3, 4, 5), message: 'Unsupported Prometheus index format' },
      { bytes: Buffer.from(originalIndex).fill((originalIndex.at(-1) ?? 0) ^ 0xff, originalIndex.length - 1), message: 'Index TOC checksum mismatch' },
    ];
    for (const invalid of invalidIndexes) {
      await writeFile(indexPath, invalid.bytes);
      await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow(invalid.message);
    }
  });

  test('rejects malformed index offsets, symbol checksums, and series records', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: 'a', value: '1' }, { name: 'b', value: '2' }]);
    const block = await writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }]);
    const indexPath = join(block.directory, 'index');
    const original = await readFile(indexPath);
    const toc = readIndexTocOffsets(original);
    const rejectIndex = async (bytes: Buffer, message: string) => {
      await writeFile(indexPath, bytes);
      await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow(message);
    };

    await rejectIndex(Buffer.alloc(8), 'index is too short');
    await rejectIndex(rewriteIndexToc(original, { symbols: 4 }), 'invalid section offset');
    await rejectIndex(rewriteIndexToc(original, { labelIndices: toc.series - 1 }), 'sections are out of order');

    const oversizedOffset = Buffer.from(original);
    const tocOffset = oversizedOffset.length - (6 * 8 + 4);
    oversizedOffset.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, tocOffset);
    repairChecksum(oversizedOffset, tocOffset, oversizedOffset.length - 4);
    await rejectIndex(oversizedOffset, 'Index symbols offset exceeds JavaScript safe integer precision');

    const symbolsChecksum = Buffer.from(original);
    const symbolsLength = symbolsChecksum.readUInt32BE(toc.symbols);
    const symbolsChecksumOffset = toc.symbols + 4 + symbolsLength;
    symbolsChecksum[symbolsChecksumOffset] = (symbolsChecksum[symbolsChecksumOffset] ?? 0) ^ 1;
    await rejectIndex(symbolsChecksum, 'Index symbols checksum mismatch');
    await rejectIndex(rewriteIndexToc(original, { series: toc.series + 1 }), 'Unexpected data between the index symbols and series sections');
    await rejectIndex(rewriteIndexToc(original, { labelIndices: toc.labelIndices - 1 }), 'Index series record exceeds its section');

    const record = seriesRecordBounds(original);
    const labelCount = readUvarintAt(original, record.bodyStart);
    const firstNameOffset = labelCount.next;
    const firstValueOffset = readUvarintAt(original, firstNameOffset).next;
    const secondNameOffset = readUvarintAt(original, firstValueOffset).next;
    const secondValueOffset = readUvarintAt(original, secondNameOffset).next;
    const unknownSymbol = Buffer.from(original);
    writeUvarintAt(unknownSymbol, firstNameOffset, 127);
    repairChecksum(unknownSymbol, record.bodyStart, record.bodyEnd);
    await rejectIndex(unknownSymbol, 'Index series refers to an unknown symbol');

    const unsortedLabels = Buffer.from(original);
    const firstPair = [unsortedLabels[firstNameOffset], unsortedLabels[firstValueOffset]];
    const secondPair = [unsortedLabels[secondNameOffset], unsortedLabels[secondValueOffset]];
    unsortedLabels[firstNameOffset] = secondPair[0] ?? 0;
    unsortedLabels[firstValueOffset] = secondPair[1] ?? 0;
    unsortedLabels[secondNameOffset] = firstPair[0] ?? 0;
    unsortedLabels[secondValueOffset] = firstPair[1] ?? 0;
    repairChecksum(unsortedLabels, record.bodyStart, record.bodyEnd);
    await rejectIndex(unsortedLabels, 'Index series labels are not sorted');

    await writeFile(indexPath, original);
  });

  test('validates postings records and postings-table entries', async () => {
    const parent = await temporaryDirectory();
    const firstLabels = normalizeLabels([{ name: 'x', value: 'a' }]);
    const secondLabels = normalizeLabels([{ name: 'x', value: 'b' }]);
    const block = await writePrometheusBlock(parent, [
      { labels: firstLabels, samples: [sample(firstLabels, 10, 1)] },
      { labels: secondLabels, samples: [sample(secondLabels, 10, 2)] },
    ]);
    const indexPath = join(block.directory, 'index');
    const original = await readFile(indexPath);
    const toc = readIndexTocOffsets(original);
    await expect(readPrometheusBlockIndex(block.directory)).resolves.toMatchObject({
      series: [
        { chunks: [{ minTime: 10, maxTime: 10 }] },
        { chunks: [{ minTime: 10, maxTime: 10 }] },
      ],
    });
    const postingStart = Math.ceil(toc.postings / 4) * 4;
    const recordLength = original.readUInt32BE(postingStart);
    const postingBody = postingStart + 4;
    const postingBodyEnd = postingBody + recordLength;
    const rejectIndex = async (bytes: Buffer, message: string) => {
      await writeFile(indexPath, bytes);
      await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow(message);
    };

    const nonzeroPaddingStart = toc.postings + 1 + (((toc.postings + 1) % 4) === 0 ? 1 : 0);
    const nonzeroPadding = rewriteIndexToc(original, { postings: nonzeroPaddingStart });
    nonzeroPadding[nonzeroPaddingStart] = 1;
    repairChecksum(nonzeroPadding, nonzeroPadding.length - 52, nonzeroPadding.length - 4);
    await rejectIndex(nonzeroPadding, 'Nonzero padding in index postings');

    const shortPosting = Buffer.from(original);
    shortPosting.writeUInt32BE(0, postingStart);
    shortPosting.writeUInt32BE(0, postingStart + 4);
    await rejectIndex(shortPosting, 'Index posting list is too short');

    const oversizedPosting = Buffer.from(original);
    oversizedPosting.writeUInt32BE(0xffff_ffff, postingStart);
    await rejectIndex(oversizedPosting, 'Unexpected end of binary data');

    const wrongPostingLength = Buffer.from(original);
    wrongPostingLength.writeUInt32BE(1, postingBody);
    repairChecksum(wrongPostingLength, postingBody, postingBodyEnd);
    await rejectIndex(wrongPostingLength, 'Invalid raw index posting list length');

    const duplicatePostingRef = Buffer.from(original);
    const firstRef = duplicatePostingRef.readUInt32BE(postingBody + 4);
    duplicatePostingRef.writeUInt32BE(firstRef, postingBody + 8);
    repairChecksum(duplicatePostingRef, postingBody, postingBodyEnd);
    await rejectIndex(duplicatePostingRef, 'Index posting references are not increasing');

    const tableLength = original.readUInt32BE(toc.postingsTable);
    const tableBody = toc.postingsTable + 4;
    const tableBodyEnd = tableBody + tableLength;
    const tableEntries = (): { keyStart: number; nameStart: number; nameLength: number; valueStart: number; valueLength: number; offsetStart: number }[] => {
      const entries = [];
      const count = original.readUInt32BE(tableBody);
      let cursor = tableBody + 4;
      for (let index = 0; index < count; index += 1) {
        const keyStart = cursor;
        const keyLength = readUvarintAt(original, cursor);
        cursor = keyLength.next;
        const nameLength = readUvarintAt(original, cursor);
        const nameStart = nameLength.next;
        cursor = nameStart + nameLength.value;
        const valueLength = readUvarintAt(original, cursor);
        const valueStart = valueLength.next;
        cursor = valueStart + valueLength.value;
        const offsetStart = cursor;
        cursor = readUvarintAt(original, cursor).next;
        entries.push({ keyStart, nameStart, nameLength: nameLength.value, valueStart, valueLength: valueLength.value, offsetStart });
      }
      return entries;
    };
    const entries = tableEntries();

    const invalidKey = Buffer.from(original);
    writeUvarintAt(invalidKey, entries[0]!.keyStart, 1);
    repairChecksum(invalidKey, tableBody, tableBodyEnd);
    await rejectIndex(invalidKey, 'Invalid index postings table key');

    const invalidOffset = Buffer.from(original);
    writeUvarintAt(invalidOffset, entries[0]!.offsetStart, toc.postingsTable);
    repairChecksum(invalidOffset, tableBody, tableBodyEnd);
    await rejectIndex(invalidOffset, 'Invalid index posting offset');

    const unsortedTable = Buffer.from(original);
    const prior = entries[1]!;
    const next = entries[2]!;
    Buffer.from(unsortedTable.subarray(prior.nameStart, prior.nameStart + prior.nameLength))
      .copy(unsortedTable, next.nameStart);
    Buffer.from(unsortedTable.subarray(prior.valueStart, prior.valueStart + prior.valueLength))
      .copy(unsortedTable, next.valueStart);
    repairChecksum(unsortedTable, tableBody, tableBodyEnd);
    await rejectIndex(unsortedTable, 'Index postings table is not sorted');

    const trailingTableEntry = Buffer.from(original);
    trailingTableEntry.writeUInt32BE(original.readUInt32BE(tableBody) - 1, tableBody);
    repairChecksum(trailingTableEntry, tableBody, tableBodyEnd);
    await rejectIndex(trailingTableEntry, 'Unexpected bytes in the index postings table');

    const trailingTableBytes = Buffer.from(original);
    trailingTableBytes.writeUInt32BE(tableLength - 1, toc.postingsTable);
    repairChecksum(trailingTableBytes, tableBody, tableBodyEnd - 1);
    await rejectIndex(trailingTableBytes, 'Unexpected bytes after the index postings table');

    await writeFile(indexPath, original);
  });

  test('validates chunk references, checksums, encodings, ranges, and statistics', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'chunk_validation' }]);
    const block = await writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }], {
      timeRange: { minTime: 0, maxTime: 100 },
    });
    const indexPath = join(block.directory, 'index');
    const segmentPath = join(block.directory, 'chunks', '000001');
    const metaPath = join(block.directory, 'meta.json');
    const originalIndex = await readFile(indexPath);
    const originalSegment = await readFile(segmentPath);
    const originalMeta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, any>;
    const offsets = firstSeriesChunkOffsets(originalIndex);
    const chunkOffset = Number(readUvarintAt(originalIndex, offsets.ref).value & 0xffff_ffff);
    const rejectIndex = async (bytes: Buffer, message: string, details = false) => {
      await writeFile(indexPath, bytes);
      await expect(readPrometheusBlockIndex(block.directory, { includeChunkDetails: details })).rejects.toThrow(message);
    };
    const rejectBlock = async (bytes: Buffer, message: string) => {
      await writeFile(indexPath, bytes);
      await expect(readPrometheusBlock(block.directory)).rejects.toThrow(message);
    };

    const badReference = Buffer.from(originalIndex);
    writeUvarintAt(badReference, offsets.ref, 1);
    repairChecksum(badReference, offsets.bodyStart, offsets.bodyEnd);
    await rejectIndex(badReference, 'Chunk reference is outside its segment', true);
    await rejectBlock(badReference, 'Chunk reference is outside its segment');

    const outsideRange = Buffer.from(originalIndex);
    writeVarintAt(outsideRange, offsets.minTime, -1);
    repairChecksum(outsideRange, offsets.bodyStart, offsets.bodyEnd);
    await writeFile(indexPath, outsideRange);
    await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow('Index chunk falls outside the block metadata time range');

    const mismatchedTime = Buffer.from(originalIndex);
    writeVarintAt(mismatchedTime, offsets.minTime, 11);
    repairChecksum(mismatchedTime, offsets.bodyStart, offsets.bodyEnd);
    await rejectIndex(mismatchedTime, 'Chunk sample timestamps do not match the index', true);
    await rejectBlock(mismatchedTime, 'Chunk sample timestamps do not match the index');
    await writeFile(indexPath, originalIndex);

    const corruptChecksum = Buffer.from(originalSegment);
    const checksumOffset = readUvarintAt(corruptChecksum, chunkOffset).next + 1
      + readUvarintAt(corruptChecksum, chunkOffset).value;
    corruptChecksum[checksumOffset] = (corruptChecksum[checksumOffset] ?? 0) ^ 1;
    await writeFile(segmentPath, corruptChecksum);
    await expect(readPrometheusBlockIndex(block.directory, { includeChunkDetails: true })).rejects.toThrow('Prometheus chunk checksum mismatch');
    await expect(readPrometheusBlock(block.directory)).rejects.toThrow('Prometheus chunk checksum mismatch');

    const unsupportedEncoding = Buffer.from(originalSegment);
    unsupportedEncoding[readUvarintAt(unsupportedEncoding, chunkOffset).next] = 7;
    rewriteChunkRecordChecksum(unsupportedEncoding, chunkOffset);
    await writeFile(segmentPath, unsupportedEncoding);
    await expect(readPrometheusBlockIndex(block.directory, { includeChunkDetails: true })).rejects.toThrow('Unsupported Prometheus chunk encoding 7');
    await expect(readPrometheusBlock(block.directory)).rejects.toThrow('Unsupported Prometheus chunk encoding 7');
    await writeFile(segmentPath, originalSegment);

    const badIndexStats = { ...originalMeta, stats: { ...originalMeta.stats, numChunks: originalMeta.stats.numChunks + 1 } };
    await writeFile(metaPath, JSON.stringify(badIndexStats));
    await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow('Block statistics do not match its index');
    const badDetailedStats = {
      ...originalMeta,
      stats: { ...originalMeta.stats, numSamples: originalMeta.stats.numSamples + 1, numFloatSamples: originalMeta.stats.numFloatSamples + 1 },
    };
    await writeFile(metaPath, JSON.stringify(badDetailedStats));
    await expect(readPrometheusBlockIndex(block.directory, { includeChunkDetails: true }))
      .rejects.toThrow('Block statistics do not match its index and chunks');
    await expect(readPrometheusBlock(block.directory)).rejects.toThrow('Block statistics do not match its index and chunks');
  });

  test('rejects invalid symbol tables, series padding, and truncated series records', async () => {
    const parent = await temporaryDirectory();
    const firstLabels = normalizeLabels([{ name: 'a', value: '1' }, { name: 'job', value: 'api' }]);
    const secondLabels = normalizeLabels([{ name: 'a', value: '1' }, { name: 'job', value: 'batch' }]);
    const block = await writePrometheusBlock(parent, [
      { labels: firstLabels, samples: [sample(firstLabels, 10, 1)] },
      { labels: secondLabels, samples: [sample(secondLabels, 10, 2)] },
    ]);
    const indexPath = join(block.directory, 'index');
    const original = await readFile(indexPath);
    const toc = readIndexTocOffsets(original);
    const rejectIndex = async (bytes: Buffer, message: string) => {
      await writeFile(indexPath, bytes);
      await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow(message);
    };

    const symbolLength = original.readUInt32BE(toc.symbols);
    const symbolBody = toc.symbols + 4;
    let symbolCursor = symbolBody + 4;
    const firstSymbolLength = readUvarintAt(original, symbolCursor);
    const firstSymbol = firstSymbolLength.next;
    symbolCursor = firstSymbol + firstSymbolLength.value;
    const secondSymbolLength = readUvarintAt(original, symbolCursor);
    const secondSymbol = secondSymbolLength.next;

    const unsortedSymbols = Buffer.from(original);
    [unsortedSymbols[firstSymbol], unsortedSymbols[secondSymbol]] = [unsortedSymbols[secondSymbol]!, unsortedSymbols[firstSymbol]!];
    repairChecksum(unsortedSymbols, symbolBody, symbolBody + symbolLength);
    await rejectIndex(unsortedSymbols, 'Index symbols are not strictly sorted');

    const trailingSymbolBytes = Buffer.from(original);
    trailingSymbolBytes.writeUInt32BE(original.readUInt32BE(symbolBody) - 1, symbolBody);
    repairChecksum(trailingSymbolBytes, symbolBody, symbolBody + symbolLength);
    await rejectIndex(trailingSymbolBytes, 'Unexpected bytes in the index symbol table');

    const firstRecord = seriesRecordBounds(original);
    const firstEnd = firstRecord.checksum + 4;
    const alignedEnd = Math.ceil(firstEnd / 16) * 16;
    expect(alignedEnd).toBeGreaterThan(firstEnd);
    const nonzeroSeriesPadding = Buffer.from(original);
    nonzeroSeriesPadding[firstEnd] = 1;
    await rejectIndex(nonzeroSeriesPadding, 'Nonzero padding before an index series');

    const truncatedSeriesSection = rewriteIndexToc(original, { labelIndices: firstEnd + 1 });
    await rejectIndex(truncatedSeriesSection, 'Block statistics do not match its index');

    const noChunks = Buffer.from(original);
    const chunkOffsets = firstSeriesChunkOffsets(original);
    writeUvarintAt(noChunks, chunkOffsets.chunkCount, 0);
    repairChecksum(noChunks, chunkOffsets.bodyStart, chunkOffsets.bodyEnd);
    await rejectIndex(noChunks, 'Unexpected bytes in index chunk metadata');

    const zeroChunkSeries = Buffer.from(original);
    const record = seriesRecordBounds(original);
    const chunkCountEnd = chunkOffsets.chunkCount + 1;
    const nextSeriesStart = Math.ceil((record.checksum + 4) / 16) * 16;
    writeUvarintAt(zeroChunkSeries, record.recordStart, chunkCountEnd - record.bodyStart);
    writeUvarintAt(zeroChunkSeries, chunkOffsets.chunkCount, 0);
    zeroChunkSeries.writeUInt32BE(crc32c(zeroChunkSeries.subarray(record.bodyStart, chunkCountEnd)), chunkCountEnd);
    zeroChunkSeries.fill(0, chunkCountEnd + 4, nextSeriesStart);
    await rejectIndex(zeroChunkSeries, 'Prometheus index series must contain at least one chunk');
  });

  test('rejects truncated symbol bodies and overflowing symbol lengths', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([
      { name: 'alpha', value: 'one' },
      { name: 'bravo', value: 'two' },
      { name: 'user08', value: 'three' },
      { name: 'delta', value: 'four' },
    ]);
    const block = await writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }]);
    const indexPath = join(block.directory, 'index');
    const original = await readFile(indexPath);
    const toc = readIndexTocOffsets(original);

    const truncated = Buffer.from(original);
    truncated.writeUInt32BE(original.readUInt32BE(toc.symbols) + 1, toc.symbols);
    await writeFile(indexPath, truncated);
    await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow('Unexpected end of binary data');

    const overflow = Buffer.from(original);
    const symbolBody = toc.symbols + 4;
    const firstSymbolLength = symbolBody + 4;
    overflow.fill(0x80, firstSymbolLength, firstSymbolLength + 10);
    overflow[firstSymbolLength + 9] = 2;
    repairChecksum(overflow, symbolBody, symbolBody + original.readUInt32BE(toc.symbols));
    await writeFile(indexPath, overflow);
    await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow('Unsigned varint exceeds 64 bits');
  });

  test('stops postings scanning when alignment reaches the postings table', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: 'a', value: '1' }, { name: 'b', value: '2' }]);
    const block = await writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }]);
    const indexPath = join(block.directory, 'index');
    const original = await readFile(indexPath);
    const toc = readIndexTocOffsets(original);
    expect(toc.postings % 4).not.toBe(0);
    const truncated = rewriteIndexToc(original, { postingsTable: toc.postings + 1 });
    await writeFile(indexPath, truncated);
    await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow();
  });

  test('rejects non-increasing chunk time and reference metadata', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'chunk_order' }]);
    const values = Array.from({ length: 121 }, (_, index) => sample(labels, index, index));
    const block = await writePrometheusBlock(parent, [{ labels, samples: values }]);
    const indexPath = join(block.directory, 'index');
    const original = await readFile(indexPath);
    const record = seriesRecordBounds(original);
    const chunks = seriesChunkOffsets(original);
    expect(chunks).toHaveLength(2);
    const reject = async (bytes: Buffer) => {
      await writeFile(indexPath, bytes);
      await expect(readPrometheusBlockIndex(block.directory)).rejects.toThrow('Index chunk metadata is not in increasing order');
    };

    const overlappingTime = Buffer.from(original);
    writeUvarintAt(overlappingTime, chunks[1]!.minTime, 0);
    repairChecksum(overlappingTime, record.bodyStart, record.bodyEnd);
    await reject(overlappingTime);

    const backwardReference = Buffer.from(original);
    const refLength = readUvarintAt(original, chunks[1]!.ref).next - chunks[1]!.ref;
    writeVarintAt(backwardReference, chunks[1]!.ref, -(2 ** (7 * (refLength - 1))));
    repairChecksum(backwardReference, record.bodyStart, record.bodyEnd);
    await reject(backwardReference);
  });

  test('applies block tombstones and rejects corrupt tombstone records', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'tombstoned_metric' }]);
    const block = await writePrometheusBlock(parent, [{ labels, samples: [
      sample(labels, 100, 1), sample(labels, 200, 2), sample(labels, 300, 3),
    ] }]);
    const index = await readFile(join(block.directory, 'index'));
    const tocOffset = index.length - (6 * 8 + 4);
    const seriesOffset = Number(index.readBigUInt64BE(tocOffset + 8));
    const seriesRef = Math.ceil(seriesOffset / 16);
    const tombstonesPath = join(block.directory, 'tombstones');

    await writeFile(tombstonesPath, tombstonesFile(seriesRef, 200, 200));
    const recovered = await readPrometheusBlock(block.directory);
    expect(recovered.series[0]?.samples.map(({ timestamp }) => timestamp)).toEqual([100, 300]);

    await writeFile(tombstonesPath, Buffer.alloc(9));
    await expect(readPrometheusBlock(block.directory)).rejects.toThrow('Invalid Prometheus tombstones file');
    const invalidVersion = tombstonesFile(seriesRef, 200, 100);
    invalidVersion[4] = 2;
    await writeFile(tombstonesPath, invalidVersion);
    await expect(readPrometheusBlock(block.directory)).rejects.toThrow('Unsupported Prometheus tombstones format');
    await writeFile(tombstonesPath, tombstonesFile(seriesRef, 200, 100));
    await expect(readPrometheusBlock(block.directory)).rejects.toThrow('maxTime before minTime');
  });

  test('rejects a damaged chunk segment before decoding indexed samples', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'corrupt_chunk_segment' }]);
    const block = await writePrometheusBlock(parent, [{ labels, samples: [sample(labels, 10, 1)] }]);
    const segmentPath = join(block.directory, 'chunks', '000001');
    const segment = await readFile(segmentPath);
    const corrupted = Buffer.from(segment);
    corrupted[0] = (corrupted[0] ?? 0) ^ 0xff;
    await writeFile(segmentPath, corrupted);
    await expect(readPrometheusBlockIndex(block.directory, { includeChunkDetails: true }))
      .rejects.toThrow('Invalid Prometheus chunk segment');
    await expect(readPrometheusBlock(block.directory)).rejects.toThrow('Invalid Prometheus chunk segment');
  });

  test('cleans temporary blocks after durable write failures and propagates tombstone I/O errors', async () => {
    const parent = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'durable_write_failure' }]);
    const series: readonly TimeSeries[] = [{ labels, samples: [sample(labels, 10, 1)] }];
    const noTemporaryBlocks = async () => {
      expect((await readdir(parent)).filter((entry) => entry.startsWith('.tmp-'))).toEqual([]);
    };

    const openError = Object.assign(new Error('open failed'), { code: 'EIO' });
    fsFaults.openSuffix = '/index';
    fsFaults.openError = openError;
    await expect(writePrometheusBlock(parent, series)).rejects.toBe(openError);
    await noTemporaryBlocks();
    fsFaults.openSuffix = undefined;
    fsFaults.openError = undefined;

    const writeError = Object.assign(new Error('write failed'), { code: 'EIO' });
    fsFaults.writeFileSuffix = '/meta.json';
    fsFaults.writeFileError = writeError;
    await expect(writePrometheusBlock(parent, series)).rejects.toBe(writeError);
    await noTemporaryBlocks();
    fsFaults.writeFileSuffix = undefined;
    fsFaults.writeFileError = undefined;

    const syncError = Object.assign(new Error('directory sync failed'), { code: 'EIO' });
    fsFaults.syncSuffix = '/chunks';
    fsFaults.syncError = syncError;
    await expect(writePrometheusBlock(parent, series)).rejects.toBe(syncError);
    await noTemporaryBlocks();
    fsFaults.syncSuffix = undefined;
    fsFaults.syncError = undefined;

    const renameError = Object.assign(new Error('rename failed'), { code: 'EIO' });
    fsFaults.renameError = renameError;
    await expect(writePrometheusBlock(parent, series)).rejects.toBe(renameError);
    await noTemporaryBlocks();
    fsFaults.renameError = undefined;

    const block = await writePrometheusBlock(parent, series);
    const readError = Object.assign(new Error('tombstone read failed'), { code: 'EIO' });
    fsFaults.readFileSuffix = '/tombstones';
    fsFaults.readFileError = readError;
    await expect(readPrometheusBlock(block.directory)).rejects.toBe(readError);
  });
});

function floatSampleValue(index: number): number {
  if (index === 30) {return Number.NaN;}
  if (index === 60) {return Infinity;}
  if (index === 90) {return -Infinity;}
  return index;
}
