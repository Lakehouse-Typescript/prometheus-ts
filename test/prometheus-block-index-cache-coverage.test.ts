import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import type {
  ChunkMetadata,
} from '../src/tsdb/prometheus-block/index-reading.js';
import {
  createPublicIndexSeries,
  packedMetadataBytesForSeries,
  rememberMaterializedIndexSeriesForBlock,
} from '../src/tsdb/prometheus-block/index-postings.js';
import {
  allocateDecodedSeriesCacheId,
  blockIndexSymbol,
  cachedDecodedSeries,
  cachedMaterializedIndexSeries,
  chunkCount,
  chunkMetadataAt,
  chunksByIndexSeries,
  compactSymbolTable,
  decodedSeriesCache,
  decodedSeriesCacheKey,
  decodedSymbolCache,
  decodedSymbolCacheKey,
  forgetDecodedSeries,
  forgetDecodedSymbols,
  getPublicChunks,
  hasPrometheusBlockSeriesChunkAt,
  iterateChunkMetadata,
  iterateIndexedSeriesChunks,
  materializeIndexSymbols,
  maxDecodedSeriesCacheBytes,
  maxDecodedSymbolCacheBytes,
  maxMaterializedIndexSeriesCacheBytes,
  packedChunkMetadataBytesByIndex,
  prometheusBlockIndexDecodedSeriesCache,
  prometheusBlockIndexDecodedSymbolCache,
  prometheusBlockIndexPackedChunkMetadataBytes,
  prometheusBlockIndexSymbolTableBytes,
  prometheusBlockIndexTimeRange,
  publicChunksByIndexSeries,
  readCompactIndexSymbol,
  rememberDecodedSeries,
  rememberMaterializedIndexSeries,
  sourceByIndex,
  timeRangeByIndex,
  type CompactBlockIndexSymbols,
  type PrometheusBlockIndex,
  type PrometheusBlockIndexSeries,
} from '../src/tsdb/prometheus-block/index-cache.js';

function unsigned(value: bigint | number): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) {byte |= 0x80;}
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function signed(value: bigint | number): Buffer {
  const integer = BigInt(value);
  return unsigned(integer >= 0n ? integer << 1n : ((-integer) << 1n) - 1n);
}

function chunkBytes(trailing = false): Buffer {
  const chunks = [
    signed(1_000), unsigned(1_000), unsigned(1),
    unsigned(1_000), unsigned(1_000), signed(1),
    unsigned(1_000), unsigned(1_000), signed(1),
  ];
  if (trailing) {chunks.push(unsigned(1));}
  return Buffer.concat(chunks);
}

function blockIndex(): PrometheusBlockIndex {
  return { directory: '/tmp/index-cache-test', meta: {} as never, series: [] };
}

function indexSeries(
  seriesRef: number,
  chunks: PrometheusBlockIndexSeries['chunks'] = [],
): PrometheusBlockIndexSeries {
  return {
    seriesRef,
    labels: normalizeLabels([
      { name: '__name__', value: `metric_${seriesRef}` },
    ]),
    minTime: 1_000,
    maxTime: 6_000,
    chunks,
  };
}

test('decodes compact symbol tables and tracks the decoded symbol cache', () => {
  const text = Buffer.from('job');
  const compact: CompactBlockIndexSymbols = {
    bytes: Buffer.concat([
      unsigned(text.length),
      text,
      unsigned(3),
      Buffer.from('pod'),
    ]),
    offsets: new Uint32Array([0, 4, 8]),
  };
  expect(compactSymbolTable(compact)).toBe(true);
  expect(compactSymbolTable(['job', 'pod'])).toBe(false);
  expect(readCompactIndexSymbol(compact, 0)).toBe('job');
  expect(readCompactIndexSymbol(compact, 1)).toBe('pod');
  expect(readCompactIndexSymbol(compact, -1)).toBeUndefined();
  expect(readCompactIndexSymbol(compact, 2)).toBeUndefined();
  expect(blockIndexSymbol(['job', 'pod'], 1)).toBe('pod');
  expect(blockIndexSymbol(compact, 0)).toBe('job');
  const cacheId = allocateDecodedSeriesCacheId();
  expect(blockIndexSymbol(compact, 1, cacheId)).toBe('pod');
  expect(
    decodedSymbolCache.get(decodedSymbolCacheKey(cacheId, 1))?.symbol,
  ).toBe('pod');
  expect(blockIndexSymbol(compact, 1, cacheId)).toBe('pod');
  expect(blockIndexSymbol(compact, -1, cacheId)).toBeUndefined();
  expect(materializeIndexSymbols(compact)).toEqual(['job', 'pod']);
  expect(materializeIndexSymbols(['a', 'b'])).toEqual(['a', 'b']);
  expect(prometheusBlockIndexDecodedSymbolCache().limitBytes).toBeGreaterThan(
    0,
  );
  forgetDecodedSymbols(cacheId);
  expect(decodedSymbolCache.has(decodedSymbolCacheKey(cacheId, 1))).toBe(false);

  const malformed: CompactBlockIndexSymbols = {
    bytes: Buffer.from([1, 97, 0]),
    offsets: new Uint32Array([0, 3]),
  };
  expect(() => readCompactIndexSymbol(malformed, 0)).toThrow(
    'Invalid index symbol record',
  );
});

test('caches decoded series, reports cache sizes, and removes entries by cache id', () => {
  const cacheId = allocateDecodedSeriesCacheId();
  const series = indexSeries(7);
  expect(cachedDecodedSeries(cacheId, 7)).toBeUndefined();
  rememberDecodedSeries(cacheId, series);
  expect(cachedDecodedSeries(cacheId, 7)).toBeUndefined();
  chunksByIndexSeries.set(series, {
    kind: 'encoded',
    bytes: Buffer.from([1, 2, 3]),
    length: 1,
  });
  rememberDecodedSeries(cacheId, series);
  expect(
    decodedSeriesCache.get(decodedSeriesCacheKey(cacheId, 7))?.series,
  ).toBe(series);
  expect(cachedDecodedSeries(cacheId, 7)).toBe(series);
  expect(prometheusBlockIndexDecodedSeriesCache().bytes).toBeGreaterThan(0);
  expect(prometheusBlockIndexDecodedSeriesCache().limitBytes).toBe(
    maxDecodedSeriesCacheBytes,
  );

  const tooLarge = indexSeries(8);
  chunksByIndexSeries.set(tooLarge, {
    kind: 'encoded', bytes: Buffer.alloc(maxDecodedSeriesCacheBytes), length: 1,
  });
  rememberDecodedSeries(cacheId, tooLarge);
  expect(cachedDecodedSeries(cacheId, 8)).toBeUndefined();
  const anotherId = allocateDecodedSeriesCacheId();
  expect(decodedSeriesCacheKey(cacheId, 7)).not.toBe(
    decodedSeriesCacheKey(anotherId, 7),
  );
  forgetDecodedSeries(cacheId);
  expect(cachedDecodedSeries(cacheId, 7)).toBeUndefined();
  expect(cachedDecodedSeries(anotherId, 7)).toBeUndefined();
});

test('evicts the least recently used decoded series and symbols', () => {
  const cacheId = allocateDecodedSeriesCacheId();
  const otherId = allocateDecodedSeriesCacheId();
  const entries = [indexSeries(1), indexSeries(2), indexSeries(3)];
  const bytes = Buffer.alloc(3 * 1024 * 1024);
  try {
    for (const series of entries) {
      chunksByIndexSeries.set(series, { kind: 'encoded', bytes, length: 1 });
    }
    rememberDecodedSeries(cacheId, entries[0]!);
    rememberDecodedSeries(cacheId, entries[1]!);
    expect(cachedDecodedSeries(cacheId, 1)).toBe(entries[0]);
    rememberDecodedSeries(cacheId, entries[2]!);
    expect(cachedDecodedSeries(cacheId, 2)).toBeUndefined();
    expect(cachedDecodedSeries(cacheId, 3)).toBe(entries[2]);
    rememberDecodedSeries(cacheId, entries[0]!);
    rememberDecodedSeries(otherId, entries[1]!);
    forgetDecodedSeries(cacheId);
    expect(cachedDecodedSeries(otherId, 2)).toBe(entries[1]);

    const symbols = ['a', 'b', 'c'].map((letter) =>
      Buffer.alloc(1_000_000, letter));
    const records = symbols.map((symbol) => Buffer.concat([
      unsigned(symbol.length), symbol,
    ]));
    const offsets = [0];
    for (const record of records) {
      offsets.push(offsets.at(-1)! + record.length);
    }
    const compact = {
      bytes: Buffer.concat(records), offsets: Uint32Array.from(offsets),
    };
    expect(blockIndexSymbol(compact, 0, cacheId)?.length).toBe(1_000_000);
    blockIndexSymbol(compact, 1, cacheId);
    blockIndexSymbol(compact, 0, cacheId);
    blockIndexSymbol(compact, 2, cacheId);
    const hasSymbol = (id: number, index: number) =>
      decodedSymbolCache.has(decodedSymbolCacheKey(id, index));
    expect(hasSymbol(cacheId, 1)).toBe(false);
    expect(hasSymbol(cacheId, 0)).toBe(true);

    const oversized = Buffer.alloc(maxDecodedSymbolCacheBytes / 2, 97);
    const record = Buffer.concat([unsigned(oversized.length), oversized]);
    expect(blockIndexSymbol({
      bytes: record, offsets: new Uint32Array([0, record.length]),
    }, 0, otherId)?.length).toBe(oversized.length);
    expect(hasSymbol(otherId, 0)).toBe(false);
  } finally {
    forgetDecodedSeries(cacheId);
    forgetDecodedSeries(otherId);
    forgetDecodedSymbols(cacheId);
    forgetDecodedSymbols(otherId);
  }
});

test('maintains materialized series LRU accounting and exposes block metadata', () => {
  const first = blockIndex();
  const second = blockIndex();
  const firstSeries = [indexSeries(1)];
  const secondSeries = [indexSeries(2)];
  rememberMaterializedIndexSeries(first, firstSeries, 0);
  rememberMaterializedIndexSeries(first, firstSeries, -1);
  rememberMaterializedIndexSeries(
    first,
    firstSeries,
    maxMaterializedIndexSeriesCacheBytes + 1,
  );
  expect(cachedMaterializedIndexSeries(first)).toBeUndefined();
  rememberMaterializedIndexSeries(first, firstSeries, 20 * 1024 * 1024);
  expect(cachedMaterializedIndexSeries(first)).toBe(firstSeries);
  rememberMaterializedIndexSeries(second, secondSeries, 20 * 1024 * 1024);
  expect(cachedMaterializedIndexSeries(first)).toBeUndefined();
  expect(cachedMaterializedIndexSeries(second)).toBe(secondSeries);
  rememberMaterializedIndexSeries(second, [indexSeries(3)], 10);
  expect(cachedMaterializedIndexSeries(second)?.[0]?.seriesRef).toBe(3);

  packedChunkMetadataBytesByIndex.set(first, 128);
  sourceByIndex.set(first, {
    path: '/tmp/index', toc: {} as never,
    symbols: { bytes: Buffer.from([1, 97]), offsets: new Uint32Array([0, 2]) },
    cacheId: 42,
  });
  timeRangeByIndex.set(first, Object.freeze({ startTime: 10, endTime: 20 }));
  expect(prometheusBlockIndexPackedChunkMetadataBytes(first)).toBe(128);
  expect(prometheusBlockIndexPackedChunkMetadataBytes(second)).toBe(0);
  expect(prometheusBlockIndexSymbolTableBytes(first)).toBeGreaterThan(0);
  expect(prometheusBlockIndexSymbolTableBytes(second)).toBe(0);
  expect(prometheusBlockIndexTimeRange(first)).toEqual({
    startTime: 10,
    endTime: 20,
  });
  expect(prometheusBlockIndexTimeRange(second)).toEqual({
    startTime: undefined,
    endTime: undefined,
  });
});

test('accounts checkpointed packed metadata when materializing public index series', () => {
  const metadata = {
    kind: 'encoded',
    bytes: chunkBytes(),
    length: 3,
    checkpoints: {
      byteOffsets: new Uint32Array([0]),
      previousMaxTimes: new Float64Array([0]),
      previousRefs: new BigUint64Array([0n]),
      maxTimes: new Float64Array([6_000]),
    },
  } as ChunkMetadata;
  const series = createPublicIndexSeries({
    ref: 22,
    labels: normalizeLabels([
      { name: '__name__', value: 'checkpointed' },
      { name: 'job', value: 'api' },
    ]),
    chunks: metadata,
  } as never);
  const checkpointBytes = metadata.checkpoints!.byteOffsets.byteLength
    + metadata.checkpoints!.previousMaxTimes.byteLength
    + metadata.checkpoints!.previousRefs.byteLength
    + metadata.checkpoints!.maxTimes.byteLength;
  expect(packedMetadataBytesForSeries(series)).toBe(
    metadata.bytes.byteLength + checkpointBytes,
  );

  const index = blockIndex();
  rememberMaterializedIndexSeriesForBlock(index, [series]);
  expect(cachedMaterializedIndexSeries(index)).toEqual([series]);
});

test('reads packed chunk metadata through iterator, checkpoint, and public-chunk paths', () => {
  const metadata = {
    kind: 'encoded',
    bytes: chunkBytes(),
    length: 3,
  } as ChunkMetadata;
  const series = indexSeries(9);
  chunksByIndexSeries.set(series, metadata);
  expect(chunkCount(metadata)).toBe(3);
  expect(chunkMetadataAt(metadata, 0)).toMatchObject({
    ref: 1n,
    minTime: 1_000,
    maxTime: 2_000,
  });
  expect(chunkMetadataAt(metadata, 2)).toMatchObject({
    ref: 3n,
    minTime: 5_000,
    maxTime: 6_000,
  });
  expect(() => chunkMetadataAt(metadata, -1)).toThrow(
    'Invalid TSDB block chunk index',
  );
  expect([...iterateChunkMetadata(metadata)].map(({ ref }) => ref)).toEqual([
    1n,
    2n,
    3n,
  ]);
  expect(
    [...iterateIndexedSeriesChunks(series)].map(({ minTime }) => minTime),
  ).toEqual([1_000, 3_000, 5_000]);
  expect(hasPrometheusBlockSeriesChunkAt(series, 1_000)).toBe(true);
  expect(hasPrometheusBlockSeriesChunkAt(series, 2_500)).toBe(false);
  expect(hasPrometheusBlockSeriesChunkAt(series, 6_000)).toBe(true);
  expect(hasPrometheusBlockSeriesChunkAt(series, 7_000)).toBe(false);
  expect(getPublicChunks.call(series)).toMatchObject([
    { chunkRef: '1', minTime: 1_000, maxTime: 2_000 },
    { chunkRef: '2', minTime: 3_000, maxTime: 4_000 },
    { chunkRef: '3', minTime: 5_000, maxTime: 6_000 },
  ]);
  expect(getPublicChunks.call(series)).toBe(
    publicChunksByIndexSeries.get(series),
  );

  const checkpointed = {
    kind: 'encoded',
    bytes: chunkBytes(),
    length: 3,
    checkpoints: {
      byteOffsets: new Uint32Array([0]),
      previousMaxTimes: new Float64Array([0]),
      previousRefs: new BigUint64Array([0n]),
      maxTimes: new Float64Array([6_000]),
    },
  } as ChunkMetadata;
  const checkpointSeries = indexSeries(10);
  chunksByIndexSeries.set(checkpointSeries, checkpointed);
  expect(chunkMetadataAt(checkpointed, 2)).toMatchObject({
    ref: 3n,
    minTime: 5_000,
    maxTime: 6_000,
  });
  expect(hasPrometheusBlockSeriesChunkAt(checkpointSeries, 3_500)).toBe(true);
  expect(hasPrometheusBlockSeriesChunkAt(checkpointSeries, 7_000)).toBe(false);

  const publicSeries = indexSeries(11, [
    { chunkRef: '5', minTime: 20, maxTime: 30 },
  ]);
  expect([...iterateIndexedSeriesChunks(publicSeries)]).toEqual([
    { ref: 5n, minTime: 20, maxTime: 30 },
  ]);
  expect(hasPrometheusBlockSeriesChunkAt(publicSeries, 25)).toBe(true);
  expect(hasPrometheusBlockSeriesChunkAt(publicSeries, 40)).toBe(false);
  expect(() => getPublicChunks.call(publicSeries)).toThrow(
    'Missing packed chunks',
  );
  expect(() => [
    ...iterateChunkMetadata({ ...metadata, bytes: chunkBytes(true) }),
  ]).toThrow('Unexpected bytes');
});
