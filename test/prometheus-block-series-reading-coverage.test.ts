import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  writePrometheusBlock,
} from '../src/tsdb/prometheus-block/block-writing.js';
import {
  readPrometheusBlockIndex,
} from '../src/tsdb/prometheus-block/index-reading.js';
import { crc32c } from '../src/tsdb/prometheus-block/binary-format.js';
import {
  maxPostingListCacheBytes,
  maxPostingListReadBytes,
  postingsByIndex,
  forgetDecodedSeries,
  type PrometheusBlockIndex,
  type PrometheusBlockIndexPostings,
  type PrometheusBlockIndexSeries,
  sourceByIndex,
} from '../src/tsdb/prometheus-block/index-cache.js';
import {
  cachedPostingList,
  comparePostingKey,
  findIndexedSeriesByRef,
  findPostingRecordMetadata,
  rangeContains,
  readPostingList,
  readPostingRecordMetadata,
  rememberPostingList,
  visitBlockSeriesByMatchers,
  visitPrometheusBlockSeriesByMatchers,
} from '../src/tsdb/prometheus-block/series-reading.js';

let nextDirectory = 0;

function directoryForTest(): string {
  nextDirectory += 1;
  return `series-reading-coverage-${nextDirectory}`;
}

function fileHandleForBytes(bytes: Buffer): FileHandle {
  return {
    read: async (
      target: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => {
      const bytesRead = Math.max(0, Math.min(length, bytes.length - position));
      if (bytesRead > 0) {
        bytes.copy(target, offset, position, position + bytesRead);
      }
      return { bytesRead, buffer: target };
    },
  } as unknown as FileHandle;
}

describe('Prometheus block series reading coverage', () => {
  test('stops asynchronous visitors in sparse, merged, and full scans',
    async () => {
      const parent = await mkdtemp(join(tmpdir(), 'prometheus-ts-visitor-'));
      let file: FileHandle | undefined;
      try {
        const input = Array.from({ length: 20 }, (_, index) => {
          const labels = normalizeLabels([
            { name: '__name__', value: 'requests' },
            { name: 'instance', value: String(index) },
            { name: 'job', value: index === 0 ? 'rare' : 'api' },
            ...(index < 5 ? [{ name: 'zone', value: 'west' }] : []),
          ]);
          return { labels, samples: [createSample({
            labels, timestamp: 1_000, value: index,
          })] };
        });
        const block = await writePrometheusBlock(parent, input);
        file = await open(join(block.directory, 'index'), 'r');
        const matchers = [
          [{ name: 'job', operator: '=', value: 'rare' }],
          [{ name: 'zone', operator: '=', value: 'west' }],
          [{ name: 'job', operator: '=~', value: 'api|rare' }],
        ] as const;
        for (const lazySeries of [false, true]) {
          const index = await readPrometheusBlockIndex(block.directory, {
            lazySeries,
          });
          for (const filter of matchers) {
            const limit = filter[0].value === 'rare' ? 1 : 2;
            let visited = 0;
            const visit = vi.fn(async () => ++visited >= limit);
            const yieldForWork = vi.fn(async () => undefined);
            expect(await visitBlockSeriesByMatchers(
              block.directory, index, filter, async () => file!, visit,
              undefined, () => true, yieldForWork,
            )).toBe(true);
            expect(visit).toHaveBeenCalledTimes(limit);
            expect(yieldForWork).toHaveBeenCalled();
          }
        }
      } finally {
        await file?.close();
        await rm(parent, { recursive: true, force: true });
      }
    });

  test('maintains bounded posting-list cache entries and key order', () => {
    const prefix = directoryForTest();
    const firstKey = `${prefix}-first`;
    const secondKey = `${prefix}-second`;
    const thirdKey = `${prefix}-third`;
    const initialBytes = new Uint32Array([1]);
    expect(cachedPostingList(firstKey)).toBeUndefined();
    rememberPostingList(firstKey, new Uint32Array());
    expect(cachedPostingList(firstKey)).toBeUndefined();
    rememberPostingList(firstKey, initialBytes);
    expect(cachedPostingList(firstKey)).toBe(initialBytes);
    expect(comparePostingKey({ name: 'a', value: 'z' }, 'b', 'a')).toBeLessThan(
      0,
    );
    expect(
      comparePostingKey({ name: 'a', value: 'z' }, 'a', 'a'),
    ).toBeGreaterThan(0);
    expect(comparePostingKey({ name: 'a', value: 'z' }, 'a', 'z')).toBe(0);

    const large = new Uint32Array(
      maxPostingListCacheBytes / Uint32Array.BYTES_PER_ELEMENT,
    );
    rememberPostingList(secondKey, large);
    expect(cachedPostingList(firstKey)).toBeUndefined();
    expect(cachedPostingList(secondKey)).toBe(large);
    rememberPostingList(thirdKey, new Uint32Array([9]));
    expect(cachedPostingList(secondKey)).toBeUndefined();
    expect(cachedPostingList(thirdKey)).toEqual(new Uint32Array([9]));
    rememberPostingList(thirdKey, new Uint32Array([5, 6]));
    expect(cachedPostingList(thirdKey)).toEqual(new Uint32Array([5, 6]));

    const oversizedKey = `${prefix}-oversized`;
    const oversized = new Uint32Array(
      maxPostingListCacheBytes / Uint32Array.BYTES_PER_ELEMENT + 1,
    );
    rememberPostingList(oversizedKey, oversized);
    expect(cachedPostingList(oversizedKey)).toBeUndefined();
  });

  test('finds posting metadata, validates records, and serves cached refs', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'prometheus-ts-posting-read-'));
    let indexFile: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const seriesInput = Array.from({ length: 20 }, (_, index) => {
        const labels = normalizeLabels([
          { name: '__name__', value: 'posting_read_coverage' },
          { name: 'instance', value: String(index) },
          { name: 'job', value: index === 0 ? 'rare' : 'api' },
        ]);
        return {
          labels,
          samples: [createSample({ labels, timestamp: 1_000, value: index })],
        };
      });
      const block = await writePrometheusBlock(parent, seriesInput);
      const index = await readPrometheusBlockIndex(block.directory);
      const postings = postingsByIndex.get(index)!;
      indexFile = await open(join(block.directory, 'index'), 'r');

      expect(
        await findPostingRecordMetadata(
          indexFile,
          { ...postings, anchors: [] },
          'job',
          'rare',
        ),
      ).toBeUndefined();
      expect(
        await findPostingRecordMetadata(
          indexFile,
          postings,
          '\0',
          'before-first',
        ),
      ).toBeUndefined();
      expect(
        await findPostingRecordMetadata(indexFile, postings, 'job', 'mix'),
      ).toBeUndefined();
      expect(
        await findPostingRecordMetadata(indexFile, postings, 'job', 'zzz'),
      ).toBeUndefined();

      const metadata = await findPostingRecordMetadata(
        indexFile,
        postings,
        'job',
        'rare',
      );
      expect(metadata).toMatchObject({ count: 1 });
      expect(
        await readPostingRecordMetadata(indexFile, postings, metadata!.offset),
      ).toEqual(metadata);
      await expect(
        readPostingRecordMetadata(indexFile, postings, -1),
      ).rejects.toThrow('Invalid index posting offset');
      await expect(
        readPostingRecordMetadata(indexFile, postings, postings.postingsEnd),
      ).rejects.toThrow('Invalid index posting offset');
      await expect(
        readPostingRecordMetadata(indexFile, postings, 0),
      ).rejects.toThrow('Invalid raw index posting list length');

      await expect(
        findPostingRecordMetadata(
          indexFile,
          {
            ...postings,
            bodyEnd: postings.anchors.at(-1)!.fileOffset - 1,
          },
          'job',
          'zzz',
        ),
      ).rejects.toThrow('Invalid sparse index postings table range');
      const fileSize = (await indexFile.stat()).size;
      if (postings.bodyEnd + 1 < fileSize) {
        await expect(
          findPostingRecordMetadata(
            indexFile,
            { ...postings, bodyEnd: postings.bodyEnd + 1 },
            'job',
            'zzz',
          ),
        ).rejects.toThrow(
          'Unexpected bytes in the sparse index postings table range',
        );
      }

      await expect(
        readPostingList(`${block.directory}-bad-count`, indexFile, postings, {
          ...metadata!,
          count: metadata!.count + 1,
        }),
      ).rejects.toThrow('Invalid raw index posting list length');
      const refs = await readPostingList(
        block.directory,
        indexFile,
        postings,
        metadata!,
        vi.fn(),
      );
      expect(refs).toHaveLength(1);
      expect(refs[0]).toBe(index.series[0]?.seriesRef);
      expect(
        await readPostingList(block.directory, indexFile, postings, metadata!),
      ).toBe(refs);
      expect(
        findIndexedSeriesByRef(index.series, index.series[0]!.seriesRef),
      ).toBe(index.series[0]);
      expect(findIndexedSeriesByRef(index.series, -1)).toBeUndefined();
      expect(
        findIndexedSeriesByRef(index.series, Number.MAX_SAFE_INTEGER),
      ).toBeUndefined();
    } finally {
      await indexFile?.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  test('visits sparse, merged, full-scan, cached, and early-stop matcher paths', async () => {
    const parent = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-posting-visit-'),
    );
    try {
      const seriesInput = Array.from({ length: 20 }, (_, index) => {
        const labels = normalizeLabels([
          { name: '__name__', value: 'posting_visit_coverage' },
          { name: 'instance', value: String(index) },
          { name: 'job', value: index === 0 ? 'rare' : 'api' },
          ...(index < 5 ? [{ name: 'zone', value: 'west' }] : []),
        ]);
        return {
          labels,
          samples: [createSample({ labels, timestamp: 2_000, value: index })],
        };
      });
      const block = await writePrometheusBlock(parent, seriesInput);
      const index = await readPrometheusBlockIndex(block.directory);
      const rareMatcher = [
        { name: 'job', operator: '=', value: 'rare' },
      ] as const;
      const rareRefs: number[] = [];
      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          index,
          rareMatcher,
          (series) => {
            rareRefs.push(series.seriesRef);
            return false;
          },
        ),
      ).toBe(false);
      expect(rareRefs).toHaveLength(1);

      const cachedVisits = vi.fn(() => false);
      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          index,
          rareMatcher,
          cachedVisits,
        ),
      ).toBe(false);
      expect(cachedVisits).toHaveBeenCalledOnce();
      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          index,
          rareMatcher,
          async () => true,
        ),
      ).toBe(true);

      const apiMatcher = [
        { name: 'job', operator: '=', value: 'api' },
      ] as const;
      const mergedRefs: number[] = [];
      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          index,
          apiMatcher,
          (series) => {
            mergedRefs.push(series.seriesRef);
            return false;
          },
        ),
      ).toBe(false);
      expect(mergedRefs).toHaveLength(19);

      const materializedFilter = [
        { name: 'zone', operator: '=', value: 'west' },
        { name: 'job', operator: '=', value: 'api' },
      ] as const;
      const materializedMergedRefs: number[] = [];
      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          index,
          materializedFilter,
          (series) => {
            materializedMergedRefs.push(series.seriesRef);
            return false;
          },
        ),
      ).toBe(false);
      expect(materializedMergedRefs).toHaveLength(4);

      const lazyIndex = await readPrometheusBlockIndex(block.directory, {
        lazySeries: true,
      });
      const lazySource = sourceByIndex.get(lazyIndex)!;
      forgetDecodedSeries(lazySource.cacheId);
      const lazyRareRefs: number[] = [];
      const lazyRareMatcher = [
        { name: 'job', operator: '=', value: 'rare' },
        { name: 'instance', operator: '=', value: '0' },
      ] as const;
      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          lazyIndex,
          lazyRareMatcher,
          (series) => {
            lazyRareRefs.push(series.seriesRef);
            return false;
          },
        ),
      ).toBe(false);
      expect(lazyRareRefs).toHaveLength(1);

      forgetDecodedSeries(lazySource.cacheId);
      const mergedFilter = [
        { name: 'zone', operator: '=', value: 'west' },
        { name: 'job', operator: '=', value: 'api' },
        { name: 'instance', operator: '!=', value: '99' },
      ] as const;
      const lazyMergedRefs: number[] = [];
      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          lazyIndex,
          mergedFilter,
          (series) => {
            lazyMergedRefs.push(series.seriesRef);
            return false;
          },
        ),
      ).toBe(false);
      expect(lazyMergedRefs).toHaveLength(4);

      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          index,
          [{ name: 'job', operator: '=', value: 'absent' }],
          () => false,
        ),
      ).toBe(false);
      const inequalityRefs: number[] = [];
      expect(
        await visitPrometheusBlockSeriesByMatchers(
          block.directory,
          index,
          [{ name: 'job', operator: '!=', value: 'absent' }],
          (series) => {
            inequalityRefs.push(series.seriesRef);
            return false;
          },
        ),
      ).toBe(false);
      expect(inequalityRefs).toHaveLength(20);

      const scanIndex = Object.freeze({
        ...index,
        directory: `${block.directory}-scan`,
        meta: Object.freeze({ ...index.meta, ulid: `${index.meta.ulid}-scan` }),
      }) as PrometheusBlockIndex;
      const shouldYield = vi.fn(() => true);
      const yieldForWork = vi.fn(async () => undefined);
      const allSeries: number[] = [];
      expect(await visitBlockSeriesByMatchers(
        scanIndex.directory,
        scanIndex,
        [],
        async () => {throw new Error('full scan should not open postings');},
        (series) => {
          allSeries.push(series.seriesRef);
          return false;
        },
        vi.fn(),
        shouldYield,
        yieldForWork,
      )).toBe(false);
      expect(allSeries).toHaveLength(20);
      expect(yieldForWork).toHaveBeenCalledTimes(20);

      const cachedAll = vi.fn(() => false);
      expect(
        await visitBlockSeriesByMatchers(
          scanIndex.directory,
          scanIndex,
          [],
          async () => {
            throw new Error('cached full scan should not open postings');
          },
          cachedAll,
          undefined,
          () => true,
          yieldForWork,
        ),
      ).toBe(false);
      expect(cachedAll).toHaveBeenCalledTimes(20);
      expect(rangeContains([], 100)).toBe(false);
      expect(
        rangeContains(
          [
            { minTime: 10, maxTime: 20 },
            { minTime: 40, maxTime: 50 },
          ],
          10,
        ),
      ).toBe(true);
      expect(
        rangeContains(
          [
            { minTime: 10, maxTime: 20 },
            { minTime: 40, maxTime: 50 },
          ],
          35,
        ),
      ).toBe(false);
      expect(
        rangeContains(
          [
            { minTime: 10, maxTime: 20 },
            { minTime: 40, maxTime: 50 },
          ],
          50,
        ),
      ).toBe(true);
      expect(
        rangeContains(
          [
            { minTime: 10, maxTime: 20 },
            { minTime: 40, maxTime: 50 },
          ],
          60,
        ),
      ).toBe(false);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  test('scans instead of loading a posting list over the memory limit', async () => {
    const directory = directoryForTest();
    const labels = normalizeLabels([
      { name: '__name__', value: 'oversized_posting_coverage' },
      { name: 'job', value: 'api' },
    ]);
    const series: PrometheusBlockIndexSeries[] = [1, 2].map((seriesRef) => ({
      seriesRef,
      labels,
      minTime: 1,
      maxTime: 1,
      chunks: [],
    }));
    const index = {
      directory,
      meta: { ulid: directory, stats: { numSeries: series.length } },
      series,
    } as unknown as PrometheusBlockIndex;
    const count =
      Math.floor(maxPostingListReadBytes / Uint32Array.BYTES_PER_ELEMENT) + 1;
    const bodyLength = 4 + count * Uint32Array.BYTES_PER_ELEMENT;
    const table = Buffer.from([2, 3, 106, 111, 98, 3, 97, 112, 105, 16]);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(bodyLength, 0);
    header.writeUInt32BE(count, 4);
    const bytes = Buffer.alloc(24);
    table.copy(bytes, 0);
    header.copy(bytes, 16);
    const fakePostings: PrometheusBlockIndexPostings = {
      anchors: [{ name: 'job', value: 'api', entryIndex: 0, fileOffset: 0 }],
      entryCount: 1,
      bodyEnd: table.length,
      postingsEnd: 16 + bodyLength + 8,
    };
    postingsByIndex.set(index, fakePostings);

    const visits = vi.fn(() => false);
    const yieldForWork = vi.fn(async () => undefined);
    expect(await visitBlockSeriesByMatchers(
      directory,
      index,
      [{ name: 'job', operator: '=', value: 'api' }],
      async () => fileHandleForBytes(bytes),
      visits,
      undefined,
      () => true,
      yieldForWork,
    )).toBe(false);
    expect(visits).toHaveBeenCalledTimes(2);
    expect(yieldForWork).toHaveBeenCalledTimes(3);

    expect(await visitBlockSeriesByMatchers(
      directory,
      index,
      [
        { name: 'job', operator: '=', value: 'api' },
        { name: 'job', operator: '=', value: 'api' },
      ],
      async () => fileHandleForBytes(bytes),
      () => true,
      undefined,
      () => false,
      async () => undefined,
    )).toBe(true);
  });

  test('reads sparse posting refs and filters mismatched candidate series', async () => {
    const run = async (directory: string, job: string) => {
      const series: PrometheusBlockIndexSeries[] = Array.from(
        { length: 20 },
        (_, index) => {
          const labels = normalizeLabels([
            { name: '__name__', value: 'sparse_candidate_coverage' },
            { name: 'instance', value: String(index) },
            { name: 'job', value: job },
          ]);
          return {
            seriesRef: index + 1,
            labels,
            minTime: 1,
            maxTime: 1,
            chunks: [],
          };
        },
      );
      const index = {
        directory,
        meta: { ulid: directory, stats: { numSeries: series.length } },
        series,
      } as unknown as PrometheusBlockIndex;
      const table = Buffer.from([2, 3, 106, 111, 98, 3, 97, 112, 105, 16]);
      const header = Buffer.alloc(8);
      header.writeUInt32BE(8, 0);
      header.writeUInt32BE(1, 4);
      const body = Buffer.alloc(8);
      body.writeUInt32BE(1, 0);
      body.writeUInt32BE(1, 4);
      const bytes = Buffer.alloc(32);
      table.copy(bytes, 0);
      header.copy(bytes, 16);
      body.copy(bytes, 20);
      bytes.writeUInt32BE(crc32c(body), 28);
      postingsByIndex.set(index, {
        anchors: [{ name: 'job', value: 'api', entryIndex: 0, fileOffset: 0 }],
        entryCount: 1,
        bodyEnd: table.length,
        postingsEnd: bytes.length,
      });

      const yieldForWork = vi.fn(async () => undefined);
      const visit = vi.fn(async () => false);
      expect(await visitBlockSeriesByMatchers(
        directory,
        index,
        [{ name: 'job', operator: '=', value: 'api' }],
        async () => fileHandleForBytes(bytes),
        visit,
        undefined,
        () => true,
        yieldForWork,
      )).toBe(false);
      expect(visit).toHaveBeenCalledTimes(job === 'api' ? 1 : 0);
      expect(yieldForWork).toHaveBeenCalledTimes(2);
    };
    await run(directoryForTest(), 'api');
    await run(directoryForTest(), 'other');
  });

  test('yields while decoding a posting list with thousands of refs', async () => {
    const parent = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-large-posting-read-'),
    );
    let indexFile: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const seriesInput = Array.from({ length: 4_096 }, (_, index) => {
        const labels = normalizeLabels([
          { name: '__name__', value: 'large_posting_coverage' },
          { name: 'instance', value: String(index) },
          { name: 'job', value: 'api' },
        ]);
        return {
          labels,
          samples: [createSample({ labels, timestamp: 1, value: index })],
        };
      });
      const block = await writePrometheusBlock(parent, seriesInput);
      const index = await readPrometheusBlockIndex(block.directory);
      const postings = postingsByIndex.get(index)!;
      indexFile = await open(join(block.directory, 'index'), 'r');
      const metadata = await findPostingRecordMetadata(
        indexFile,
        postings,
        'job',
        'api',
      );
      expect(metadata?.count).toBe(4_096);
      const checkTimeout = vi.fn();
      const refs = await readPostingList(
        block.directory,
        indexFile,
        postings,
        metadata!,
        checkTimeout,
      );
      expect(refs).toHaveLength(4_096);
      expect(checkTimeout).toHaveBeenCalledTimes(4);
    } finally {
      await indexFile?.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  test('yields during uncached and cached visits of thousands of series', async () => {
    const directory = directoryForTest();
    const labels = normalizeLabels([
      { name: '__name__', value: 'many_series_coverage' },
    ]);
    const series: PrometheusBlockIndexSeries[] = Array.from(
      { length: 4_096 },
      (_, index) => ({
        seriesRef: index + 1,
        labels,
        minTime: 1,
        maxTime: 1,
        chunks: [],
      }),
    );
    const index = {
      directory,
      meta: { ulid: directory, stats: { numSeries: series.length } },
      series,
    } as unknown as PrometheusBlockIndex;
    const checkTimeout = vi.fn();
    const firstVisit = vi.fn(() => false);
    expect(
      await visitPrometheusBlockSeriesByMatchers(
        directory,
        index,
        [],
        firstVisit,
        checkTimeout,
      ),
    ).toBe(false);
    expect(firstVisit).toHaveBeenCalledTimes(4_096);
    expect(checkTimeout).toHaveBeenCalledTimes(4_098);

    const secondVisit = vi.fn(() => false);
    expect(
      await visitPrometheusBlockSeriesByMatchers(
        directory,
        index,
        [],
        secondVisit,
      ),
    ).toBe(false);
    expect(secondVisit).toHaveBeenCalledTimes(4_096);
  });

  test('replaces reentrant matcher cache entries and evicts large entries', async () => {
    const directory = directoryForTest();
    const label = { name: 'job', value: 'api' };
    const series: PrometheusBlockIndexSeries[] = [{
      seriesRef: 1,
      labels: [label],
      minTime: 1,
      maxTime: 1,
      chunks: [],
    }];
    const index = {
      directory,
      meta: { ulid: directory, stats: { numSeries: 1 } },
      series,
    } as unknown as PrometheusBlockIndex;
    let nested = false;
    const reentrantVisitor = async () => {
      if (!nested) {
        nested = true;
        await visitBlockSeriesByMatchers(
          directory,
          index,
          [],
          async () => {throw new Error('full scan should not open postings');},
          () => false,
          undefined,
          () => false,
          async () => undefined,
        );
      }
      return false;
    };
    expect(await visitBlockSeriesByMatchers(
      directory,
      index,
      [],
      async () => {throw new Error('full scan should not open postings');},
      reentrantVisitor,
      undefined,
      () => false,
      async () => undefined,
    )).toBe(false);
    expect(nested).toBe(true);

    const createLargeIndex = (value: string): PrometheusBlockIndex => {
      const largeDirectory = directoryForTest();
      const largeSeries: PrometheusBlockIndexSeries[] = [{
        seriesRef: 1,
        labels: [{ name: 'payload', value }],
        minTime: 1,
        maxTime: 1,
        chunks: [],
      }];
      return {
        directory: largeDirectory,
        meta: { ulid: largeDirectory, stats: { numSeries: 1 } },
        series: largeSeries,
      } as unknown as PrometheusBlockIndex;
    };
    const visitFullScan = (largeIndex: PrometheusBlockIndex) =>
      visitBlockSeriesByMatchers(
        largeIndex.directory,
        largeIndex,
        [],
        async () => {
          throw new Error('full scan should not open postings');
        },
        () => false,
        undefined,
        () => false,
        async () => undefined,
      );
    expect(await visitFullScan(createLargeIndex('a'.repeat(4_500_000)))).toBe(
      false,
    );
    expect(await visitFullScan(createLargeIndex('b'.repeat(4_500_000)))).toBe(
      false,
    );
    expect(await visitFullScan(createLargeIndex('c'.repeat(9_000_000)))).toBe(
      false,
    );
  });
});
