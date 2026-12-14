import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type {
  PrometheusBlockTimeRange,
} from '../src/tsdb/prometheus-block/binary-format.js';
import {
  AsyncChunkSegmentReadCache,
  SyncChunkSegmentReadCache,
} from '../src/tsdb/prometheus-block/chunk-io.js';
import {
  rememberDecodedChunkSamples,
} from '../src/tsdb/prometheus-block/decoded-chunk-cache.js';
import type {
  PrometheusBlockIndex,
  PrometheusBlockIndexSeries,
} from '../src/tsdb/prometheus-block/index-cache.js';
import {
  readPrometheusBlockIndex,
} from '../src/tsdb/prometheus-block/index-reading.js';
import type {
  BlockSelectionContext,
} from '../src/tsdb/prometheus-block/selection-context.js';
import {
  writePrometheusBlock,
} from '../src/tsdb/prometheus-block/block-writing.js';
import {
  cachedSamplesInRanges,
  chunkOverlapsRanges,
  readSeriesSamplesInRanges,
  readSeriesSamplesInRangesSync,
} from '../src/tsdb/prometheus-block/range-sample-selection.js';

let nextDirectory = 0;

function createIndexedSeries(directory: string, timestamps: readonly number[]) {
  const labels = normalizeLabels([
    { name: '__name__', value: 'range_sample_selection_coverage' },
  ]);
  const samples = timestamps.map((timestamp, index) => createSample({
    labels,
    timestamp,
    value: index + 1,
  }));
  const chunkRef = '0';
  const series: PrometheusBlockIndexSeries = Object.freeze({
    seriesRef: 1,
    labels,
    minTime: timestamps[0] ?? 0,
    maxTime: timestamps.at(-1) ?? 0,
    chunks: Object.freeze([
      {
        chunkRef,
        minTime: timestamps[0] ?? 0,
        maxTime: timestamps.at(-1) ?? 0,
      },
    ]),
  });
  const index = {
    directory,
    meta: {
      ulid: directory,
      minTime: series.minTime,
      maxTime: series.maxTime,
      stats: {
        numSamples: samples.length,
        numFloatSamples: samples.length,
        numHistogramSamples: 0,
        numSeries: 1,
        numChunks: 1,
      },
      compaction: { level: 1, sources: [] },
      version: 1,
    },
    series: [series],
  } as unknown as PrometheusBlockIndex;
  rememberDecodedChunkSamples(`${directory}\0${chunkRef}`, samples);
  return { series, samples, index };
}

function createSelectionContext(
  directory: string,
  index: PrometheusBlockIndex,
  processedSampleWorkUnits = 0,
) {
  const checkTimeout = vi.fn();
  const shouldYield = vi.fn(() => false);
  const yieldForQueryWork = vi.fn(async () => undefined);
  const context: BlockSelectionContext = {
    directory,
    index,
    selectors: [],
    checkTimeout,
    shouldYield,
    yieldForQueryWork,
    processedSampleWorkUnits,
    indexFile: undefined,
    indexSeriesReadBuffer: undefined,
    rangesBySeriesRef: new Map(),
    selectedSeriesByRef: new Map(),
    selectedSeriesAreOrdered: true,
    latestSampleOnly: false,
    lastSelectedSeriesRef: undefined,
    onSamplePreparedUnits: undefined,
    pendingPreparedSampleUnits: 0,
  };
  return { context, checkTimeout, shouldYield, yieldForQueryWork };
}

function directoryForTest(): string {
  nextDirectory += 1;
  return `range-sample-selection-coverage-${nextDirectory}`;
}

describe('Prometheus block range sample selection coverage', () => {
  test('selects async and sync ranges, filters tombstones, reports work, and tracks ordering', async () => {
    const directory = directoryForTest();
    const { series, samples, index } = createIndexedSeries(
      directory,
      [100, 200, 300, 400],
    );
    const { context, checkTimeout, shouldYield, yieldForQueryWork } =
      createSelectionContext(directory, index, 255);
    shouldYield.mockReturnValueOnce(true);
    const prepared: number[] = [];
    const ranges: readonly PrometheusBlockTimeRange[] = [
      { minTime: 0, maxTime: 50 },
      { minTime: 200, maxTime: 300 },
      { minTime: 100, maxTime: 200 },
      { minTime: 900, maxTime: 1_000 },
    ];
    const deleted = [{ minTime: 200n, maxTime: 200n }];
    const asyncResult = await readSeriesSamplesInRanges(
      series,
      ranges,
      deleted,
      false,
      context,
      {} as AsyncChunkSegmentReadCache,
      (sample) => prepared.push(sample.timestamp),
    );
    expect(asyncResult.samples.map(({ timestamp }) => timestamp)).toEqual([
      300, 100,
    ]);
    expect(asyncResult.ordered).toBe(false);
    expect(prepared).toEqual([300, 100]);
    expect(checkTimeout).toHaveBeenCalledTimes(2);
    expect(yieldForQueryWork).toHaveBeenCalledOnce();

    const syncResult = readSeriesSamplesInRangesSync(
      directory,
      series,
      [
        { minTime: 0, maxTime: 50 },
        { minTime: 200, maxTime: 400 },
        { minTime: 100, maxTime: 100 },
        { minTime: 500, maxTime: 600 },
      ],
      deleted,
      {} as SyncChunkSegmentReadCache,
    );
    expect(syncResult.samples.map(({ timestamp }) => timestamp)).toEqual([
      300, 400, 100,
    ]);
    expect(syncResult.ordered).toBe(false);
    expect(samples).toHaveLength(4);
    expect(readSeriesSamplesInRangesSync(
      directory,
      series,
      [{ minTime: 500, maxTime: 600 }],
      [],
      {} as SyncChunkSegmentReadCache,
    )).toMatchObject({ ordered: true, samples: [] });
  });

  test('selects and reuses latest cached samples, including misses and tombstones', async () => {
    const directory = directoryForTest();
    const { series, index } = createIndexedSeries(
      directory,
      [100, 200, 300, 400],
    );
    const { context } = createSelectionContext(directory, index);
    const segmentFiles = {} as AsyncChunkSegmentReadCache;
    const allTime = [
      { minTime: 300, maxTime: 400 },
      { minTime: 100, maxTime: 200 },
      { minTime: 0, maxTime: 50 },
    ];

    const latest = await readSeriesSamplesInRanges(
      series,
      allTime,
      [],
      true,
      context,
      segmentFiles,
      undefined,
    );
    expect(latest.samples.map(({ timestamp }) => timestamp)).toEqual([400]);
    expect(latest.ordered).toBe(true);

    const cached = cachedSamplesInRanges(
      directory,
      series,
      [{ minTime: 200, maxTime: 500 }],
      [],
      context,
      true,
      undefined,
    );
    expect(cached).toMatchObject({
      cached: true,
      ordered: true,
      samples: [{ timestamp: 400 }],
    });
    expect(
      cachedSamplesInRanges(
        directory,
        series,
        [{ minTime: 401, maxTime: 500 }],
        [],
        context,
        true,
        undefined,
      ),
    ).toEqual({ cached: true, samples: [], ordered: true });
    expect(
      cachedSamplesInRanges(
        directory,
        series,
        [{ minTime: 100, maxTime: 250 }],
        [{ minTime: 200n, maxTime: 200n }],
        context,
        true,
        undefined,
      ),
    ).toMatchObject({ cached: true, samples: [{ timestamp: 100 }] });
    expect(cachedSamplesInRanges(directory, series, [
      { minTime: 100, maxTime: 200 }, { minTime: 300, maxTime: 400 },
    ], [{ minTime: 100n, maxTime: 400n }], context, true, undefined))
      .toEqual({ cached: true, samples: [], ordered: true });

    const freshDirectory = directoryForTest();
    const fresh = createIndexedSeries(freshDirectory, [100, 200]);
    expect(
      cachedSamplesInRanges(
        freshDirectory,
        fresh.series,
        [
          { minTime: 101, maxTime: 199 },
          { minTime: 201, maxTime: 300 },
        ],
        [],
        createSelectionContext(freshDirectory, fresh.index).context,
        true,
        undefined,
      ),
    ).toEqual({ cached: true, samples: [], ordered: true });
    expect(
      cachedSamplesInRanges(
        freshDirectory,
        fresh.series,
        [{ minTime: 100, maxTime: 300 }],
        [],
        createSelectionContext(freshDirectory, fresh.index).context,
        true,
        undefined,
      ),
    ).toMatchObject({ cached: true, samples: [{ timestamp: 200 }] });
    expect(
      cachedSamplesInRanges(
        freshDirectory,
        fresh.series,
        [{ minTime: 100, maxTime: 300 }],
        [{ minTime: 200n, maxTime: 200n }],
        createSelectionContext(freshDirectory, fresh.index).context,
        true,
        undefined,
      ),
    ).toMatchObject({ cached: true, samples: [{ timestamp: 100 }] });

    const advancingDirectory = directoryForTest();
    const advancing = createIndexedSeries(advancingDirectory, [100, 200]);
    expect(
      cachedSamplesInRanges(
        advancingDirectory,
        advancing.series,
        [
          { minTime: 100, maxTime: 100 },
          { minTime: 200, maxTime: 200 },
        ],
        [],
        createSelectionContext(advancingDirectory, advancing.index).context,
        true,
        undefined,
      ),
    ).toMatchObject({ cached: true, samples: [{ timestamp: 200 }] });

    const repeatedDirectory = directoryForTest();
    const repeated = createIndexedSeries(repeatedDirectory, [100, 200]);
    expect(
      cachedSamplesInRanges(
        repeatedDirectory,
        repeated.series,
        [
          { minTime: 200, maxTime: 200 },
          { minTime: 200, maxTime: 200 },
        ],
        [],
        createSelectionContext(repeatedDirectory, repeated.index).context,
        true,
        undefined,
      ),
    ).toMatchObject({ cached: true, samples: [{ timestamp: 200 }] });

    const latestAfterDeletion = await readSeriesSamplesInRanges(
      series,
      [{ minTime: 100, maxTime: 500 }],
      [{ minTime: 400n, maxTime: 400n }],
      true,
      context,
      segmentFiles,
      undefined,
    );
    expect(
      latestAfterDeletion.samples.map(({ timestamp }) => timestamp),
    ).toEqual([300]);
    const noLatest = await readSeriesSamplesInRanges(
      series,
      [{ minTime: 500, maxTime: 600 }],
      [],
      true,
      context,
      segmentFiles,
      undefined,
    );
    expect(noLatest.samples).toEqual([]);
  });

  test('uses cached float batches and filters when callbacks or tombstones are present', () => {
    const directory = directoryForTest();
    const timestamps = Array.from({ length: 70 }, (_, index) => index + 1);
    const { series, index } = createIndexedSeries(directory, timestamps);
    const { context, checkTimeout } = createSelectionContext(
      directory,
      index,
      255,
    );
    const reportedUnits: number[] = [];
    context.onSamplePreparedUnits = (units) => reportedUnits.push(units);
    const range = [{ minTime: 1, maxTime: 70 }];

    const cached = cachedSamplesInRanges(
      directory,
      series,
      range,
      [],
      context,
      false,
      undefined,
    );
    expect(cached).toMatchObject({ cached: true, ordered: true });
    if (cached.cached) {
      expect(cached.samples).toHaveLength(70);
      expect(cached.samples[0]?.timestamp).toBe(1);
      expect(cached.samples[69]?.timestamp).toBe(70);
    }
    expect(checkTimeout).toHaveBeenCalledTimes(2);
    expect(reportedUnits).toEqual([70]);

    const prepared: number[] = [];
    const filtered = cachedSamplesInRanges(
      directory,
      series,
      range,
      [{ minTime: 20n, maxTime: 30n }],
      context,
      false,
      (sample) => prepared.push(sample.timestamp),
    );
    expect(filtered).toMatchObject({ cached: true, ordered: true });
    if (filtered.cached) {
      expect(filtered.samples.map(({ timestamp }) => timestamp)).toHaveLength(
        59,
      );
    }
    expect(prepared).not.toContain(20);
    expect(prepared).not.toContain(30);
    expect(
      cachedSamplesInRanges(
        directory,
        series,
        [{ minTime: 80, maxTime: 90 }],
        [],
        context,
        false,
        undefined,
      ),
    ).toMatchObject({ cached: true, samples: [], ordered: true });
    expect(
      cachedSamplesInRanges(
        directory,
        series,
        [
          { minTime: 0, maxTime: 0 },
          { minTime: 1, maxTime: 10 },
          { minTime: 71, maxTime: 80 },
        ],
        [],
        context,
        false,
        undefined,
      ),
    ).toMatchObject({ cached: true, ordered: true });
  });

  test('rejects cached batch shortcuts for oversized and incomplete chunk caches', () => {
    const directory = directoryForTest();
    const timestamps = Array.from({ length: 16_385 }, (_, index) => index + 1);
    const { series, index } = createIndexedSeries(directory, timestamps);
    const { context } = createSelectionContext(directory, index);
    expect(
      cachedSamplesInRanges(
        directory,
        series,
        [{ minTime: 1, maxTime: 16_385 }],
        [],
        context,
        false,
        undefined,
      ),
    ).toEqual({ cached: false });

    const missingDirectory = directoryForTest();
    const missing = createIndexedSeries(missingDirectory, [1, 2, 3]);
    const missingSeries: PrometheusBlockIndexSeries = Object.freeze({
      ...missing.series,
      chunks: Object.freeze([{ chunkRef: '99', minTime: 1, maxTime: 3 }]),
    });
    expect(cachedSamplesInRanges(
      missingDirectory,
      missingSeries,
      [{ minTime: 1, maxTime: 3 }],
      [],
      createSelectionContext(missingDirectory, missing.index).context,
      false,
      undefined,
    )).toEqual({ cached: false });
    expect(cachedSamplesInRanges(
      missingDirectory,
      missingSeries,
      [{ minTime: 1, maxTime: 3 }],
      [],
      createSelectionContext(missingDirectory, missing.index).context,
      true,
      undefined,
    )).toEqual({ cached: false });
    expect(cachedSamplesInRanges(
      missingDirectory,
      missing.series,
      [{ minTime: 10, maxTime: 20 }],
      [],
      createSelectionContext(missingDirectory, missing.index).context,
      true,
      undefined,
    )).toMatchObject({ cached: true, samples: [], ordered: true });
  });

  test('checks chunk overlap and validates cached chunk boundaries', async () => {
    const chunk = { ref: 0n, minTime: 10, maxTime: 20 };
    expect(chunkOverlapsRanges(chunk, [])).toBe(false);
    expect(chunkOverlapsRanges(chunk, [{ minTime: 20, maxTime: 30 }])).toBe(
      true,
    );
    expect(chunkOverlapsRanges(chunk, [{ minTime: 21, maxTime: 30 }])).toBe(
      false,
    );

    const directory = directoryForTest();
    const { series } = createIndexedSeries(directory, [10, 20]);
    const malformedDirectory = directoryForTest();
    const malformed = createIndexedSeries(malformedDirectory, [10, 20]);
    rememberDecodedChunkSamples(
      `${malformedDirectory}\0${malformed.series.chunks[0]!.chunkRef}`,
      [
        samplesWithWrongFirstTimestamp(malformed.samples[0]!, 9),
        malformed.samples[1]!,
      ],
    );
    await expect(readSeriesSamplesInRanges(
      malformed.series,
      [{ minTime: 10, maxTime: 20 }],
      [],
      false,
      createSelectionContext(malformedDirectory, malformed.index).context,
      {} as AsyncChunkSegmentReadCache,
      undefined,
    )).rejects.toThrow('Chunk sample timestamps do not match the index');
    const malformedSyncDirectory = directoryForTest();
    const malformedSync = createIndexedSeries(malformedSyncDirectory, [10, 20]);
    rememberDecodedChunkSamples(
      `${malformedSyncDirectory}\0${malformedSync.series.chunks[0]!.chunkRef}`,
      [
        samplesWithWrongFirstTimestamp(malformedSync.samples[0]!, 9),
        malformedSync.samples[1]!,
      ],
    );
    expect(() => readSeriesSamplesInRangesSync(
      malformedSyncDirectory,
      malformedSync.series,
      [{ minTime: 10, maxTime: 20 }],
      [],
      {} as SyncChunkSegmentReadCache,
    )).toThrow('Chunk sample timestamps do not match the index');
    expect(
      readSeriesSamplesInRangesSync(
        directory,
        series,
        [
          { minTime: 0, maxTime: 5 },
          { minTime: 10, maxTime: 20 },
          { minTime: 30, maxTime: 40 },
        ],
        [],
        {} as SyncChunkSegmentReadCache,
      ),
    ).toMatchObject({
      ordered: true,
      samples: [{ timestamp: 10 }, { timestamp: 20 }],
    });
  });

  test('yields when async sample selection crosses a work checkpoint', async () => {
    const directory = directoryForTest();
    const timestamps = Array.from({ length: 16_384 }, (_, index) => index + 1);
    const { series, index } = createIndexedSeries(directory, timestamps);
    const { context, yieldForQueryWork } = createSelectionContext(
      directory,
      index,
    );
    const result = await readSeriesSamplesInRanges(
      series,
      [{ minTime: 1, maxTime: 16_384 }],
      [],
      false,
      context,
      {} as AsyncChunkSegmentReadCache,
      undefined,
    );
    expect(result.samples).toHaveLength(16_384);
    expect(yieldForQueryWork).toHaveBeenCalledOnce();
  });

  test('tracks ordering across cached float batches and filtered chunks', () => {
    const directory = directoryForTest();
    const initial = createIndexedSeries(directory, [10, 20]);
    const laterSamples = [1, 2].map((timestamp) => createSample({
      labels: initial.series.labels,
      timestamp,
      value: timestamp,
    }));
    rememberDecodedChunkSamples(`${directory}\0${1}`, laterSamples);
    const series: PrometheusBlockIndexSeries = Object.freeze({
      ...initial.series,
      minTime: 1,
      maxTime: 20,
      chunks: Object.freeze([
        initial.series.chunks[0]!,
        { chunkRef: '1', minTime: 1, maxTime: 2 },
      ]),
    });
    const range = [{ minTime: 1, maxTime: 20 }];
    const batched = cachedSamplesInRanges(
      directory,
      series,
      range,
      [],
      createSelectionContext(directory, initial.index).context,
      false,
      undefined,
    );
    expect(batched).toMatchObject({ cached: true, ordered: false });
    if (batched.cached) {
      expect(batched.samples.map(({ timestamp }) => timestamp)).toEqual([
        10, 20, 1, 2,
      ]);
    }

    const timeoutContext = createSelectionContext(
      directory,
      initial.index,
      255,
    );
    const prepared: number[] = [];
    const filtered = cachedSamplesInRanges(
      directory,
      series,
      range,
      [],
      timeoutContext.context,
      false,
      (sample) => prepared.push(sample.timestamp),
    );
    expect(filtered).toMatchObject({ cached: true, ordered: false });
    if (filtered.cached) {
      expect(filtered.samples.map(({ timestamp }) => timestamp)).toEqual([
        10, 20, 1, 2,
      ]);
    }
    expect(prepared).toEqual([10, 20, 1, 2]);
    expect(timeoutContext.checkTimeout).toHaveBeenCalledTimes(3);
  });

  test('decodes uncached chunks through both file readers', async () => {
    const parent = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-range-sample-selection-'),
    );
    let asyncSegments: AsyncChunkSegmentReadCache | undefined;
    let syncSegments: SyncChunkSegmentReadCache | undefined;
    try {
      const labels = normalizeLabels([
        { name: '__name__', value: 'uncached_range_selection' },
      ]);
      const seriesInput = [
        {
          labels,
          samples: [1, 2, 3].map((timestamp) =>
            createSample({ labels, timestamp, value: timestamp }),
          ),
        },
      ];
      const asyncBlock = await writePrometheusBlock(parent, seriesInput);
      const syncBlock = await writePrometheusBlock(parent, seriesInput);
      const asyncIndex = await readPrometheusBlockIndex(asyncBlock.directory);
      const syncIndex = await readPrometheusBlockIndex(syncBlock.directory);
      const ranges = [{ minTime: 1, maxTime: 2 }];

      asyncSegments = new AsyncChunkSegmentReadCache(asyncBlock.directory);
      const asyncResult = await readSeriesSamplesInRanges(
        asyncIndex.series[0]!,
        ranges,
        [],
        false,
        createSelectionContext(asyncBlock.directory, asyncIndex).context,
        asyncSegments,
        undefined,
      );
      expect(asyncResult.samples.map(({ timestamp }) => timestamp)).toEqual([
        1, 2,
      ]);
      await asyncSegments.close();
      asyncSegments = undefined;

      syncSegments = new SyncChunkSegmentReadCache(syncBlock.directory);
      const syncResult = readSeriesSamplesInRangesSync(
        syncBlock.directory,
        syncIndex.series[0]!,
        ranges,
        [],
        syncSegments,
      );
      expect(syncResult.samples.map(({ timestamp }) => timestamp)).toEqual([
        1, 2,
      ]);
      syncSegments.close();
      syncSegments = undefined;
    } finally {
      await asyncSegments?.close();
      syncSegments?.close();
      await rm(parent, { recursive: true, force: true });
    }
  });
});

function samplesWithWrongFirstTimestamp(
  sample: ReturnType<typeof createSample>,
  timestamp: number,
) {
  return createSample({
    labels: sample.labels,
    timestamp,
    value: sample.value,
  });
}
