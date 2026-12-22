import { expect, test } from 'vitest';
import { labelsFingerprint, normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import {
  DatabaseHeadReadService,
} from '../src/tsdb/database/services/head-read.js';
import type { DatabaseHeadReadContext } from '../src/tsdb/database/runtime.js';
import type {
  CompactionSampleKey,
} from '../src/tsdb/database/compaction-helpers.js';
import type { PersistedSampleLocation } from '../src/tsdb/database/early.js';
import type {
  PrometheusBlock, PrometheusBlockIndexSeries,
} from '../src/tsdb/prometheus-block.js';

function sample(name: string, timestamp: number, value = timestamp) {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: name }]),
    timestamp, value,
  });
}

function fixture(samples: readonly Sample[] = []) {
  const labels = samples[0]?.labels ?? sample('m', 0).labels;
  const series = { labels, samples: [...samples] };
  const key = labelsFingerprint(labels);
  const state = {
    series: new Map([[key, series]]),
    labelIndex: new Map([['__name__', new Map([[labels[0]!.value,
      new Set([key])]])]]),
    blocks: [] as PrometheusBlock[],
    deletions: [{}],
    blockIndexes: new Map<string, { series: PrometheusBlockIndexSeries[] }>(),
  };
  const runtime = {
    state, storageState: {
      validateRange: () => undefined,
      isDeleted: (item: Sample) => item.timestamp === 5,
    },
    headState: {
      headSeriesSampleCount: () => series.samples.length,
      headSeriesSampleAt: (_series: unknown, index: number) =>
        series.samples[index],
      lowerBoundHeadSeries: (_series: unknown, timestamp: number) => {
        const index = series.samples.findIndex((item) =>
          item.timestamp >= timestamp);
        return index < 0 ? series.samples.length : index;
      },
    },
  };
  const service = new DatabaseHeadReadService(
    runtime as unknown as DatabaseHeadReadContext,
  );
  return { service, state, series };
}

test('filters head samples by time, deletion and staleness', () => {
  const stale = createSample({
    ...sample('m', 3), value: NaN, stale: true,
  });
  const { service, series } = fixture([
    sample('m', 1), stale, sample('m', 5), sample('m', 7),
  ]);
  expect(service.hasSampleInRange(series, { start: 2, end: 5 })).toBe(false);
  expect(service.hasSampleInRange(series, { start: 2, end: 7 })).toBe(true);
  expect(service.hasSampleInRange(series, { start: 9, end: 10 })).toBe(false);
  expect(service.querySeries([], { start: 4, end: 7 })[0]?.samples)
    .toEqual([sample('m', 7)]);
  expect(service.matchingSeries([
    { name: '__name__', operator: '=', value: 'missing' },
  ])).toEqual([]);
});

test('merges indexed block labels and reports missing indexes', () => {
  const { service, state, series } = fixture([sample('m', 1)]);
  const block = { meta: { ulid: 'block' } } as PrometheusBlock;
  const other = sample('other', 1).labels;
  state.blocks.push(block);
  expect(() => [...service.iterateSeriesLabels([])])
    .toThrow('Missing query index');
  state.blockIndexes.set('block', { series: [
    { labels: series.labels }, { labels: other },
  ] as PrometheusBlockIndexSeries[] });
  expect([...service.iterateSeriesLabels([])]).toEqual([series.labels, other]);
  expect([...service.iterateSeriesLabels([
    { name: '__name__', operator: '=', value: 'm' },
  ])]).toEqual([series.labels]);
});

test('merges ordered samples and keeps the first duplicate', () => {
  const { service } = fixture();
  const selected = new Map();
  const labels = sample('m', 1).labels;
  service.appendQuerySamples(selected, labels, [
    sample('m', 7), sample('m', 5), sample('m', 2), sample('m', 2),
    sample('m', 12),
  ], { start: 1, end: 10 });
  expect(service.finishQuerySeries(selected)[0]?.samples).toEqual([
    sample('m', 2), sample('m', 7),
  ]);
  service.appendQuerySamples(selected, labels, [sample('m', 2, 99)],
    { start: 1, end: 10 });
  expect(service.finishQuerySeries(selected)[0]?.samples).toEqual([
    sample('m', 2), sample('m', 7),
  ]);
});

test('groups persisted samples and checks conflicting block records', async () => {
  const { service } = fixture();
  const store = new HeadSampleStore();
  store.push(sample('m', 50), sample('m', 110), sample('m', 200),
    sample('m', 350), sample('m', 500), sample('m', 600));
  expect(await service.groupPersistedHeadSamples([0, 1, 2], store,
    (timestamp) => timestamp > 100)).toEqual(new Map([[0, [1, 2]]]));
  await expect(service.groupPersistedHeadSamples([99], store, undefined))
    .rejects.toThrow('Missing TSDB head series ID');
  const state = { selectorsByBlock: new Map(), processedSamples: 0 };
  const block = { meta: { ulid: 'block', minTime: 100,
    maxTime: 500 } } as PrometheusBlock;
  const series = {
    seriesRef: 1, labels: sample('m', 0).labels,
    chunks: [{ minTime: 100, maxTime: 150 }, { minTime: 300, maxTime: 400 }],
  } as PrometheusBlockIndexSeries;
  await service.indexPersistedBlockSeries(state, block, series,
    new Map([[0, [0, 1, 2, 3, 4, 5]]]), store);
  expect(state.selectorsByBlock.get('block')?.get(1)?.ranges).toEqual([
    { minTime: 110, maxTime: 110 }, { minTime: 350, maxTime: 350 },
  ]);
  const persisted = new Map<CompactionSampleKey, PersistedSampleLocation>();
  service.recordPersistedSample(persisted, sample('m', 110), store, 'one');
  service.recordPersistedSample(persisted, sample('m', 110), store, 'two');
  expect([...persisted.values()][0]?.blockUlids)
    .toEqual(new Set(['one', 'two']));
  service.recordPersistedSample(persisted, sample('m', 110, 99), store,
    'three');
  expect([...persisted.values()][0]).toEqual({
    sample: sample('m', 110), blockUlids: new Set(['one', 'two', 'three']),
  });
});

test('yields while grouping and indexing large persisted heads', async () => {
  const { service } = fixture();
  const store = new HeadSampleStore();
  const indexes = Array.from({ length: 4_097 }, (_, index) => {
    store.push(sample('m', index + 1));
    return index;
  });
  let yielded = false;
  setImmediate(() => {yielded = true;});
  const grouped = await service.groupPersistedHeadSamples(
    indexes, store, (timestamp) => timestamp <= 4_096,
  );
  expect(grouped.get(0)).toEqual(indexes.slice(0, 4_096));
  expect(yielded).toBe(true);

  const state = { selectorsByBlock: new Map(), processedSamples: 4_095 };
  const block = { meta: { ulid: 'block' } } as PrometheusBlock;
  const series = {
    seriesRef: 1, labels: sample('m', 1).labels,
  } as PrometheusBlockIndexSeries;
  yielded = false;
  setImmediate(() => {yielded = true;});
  await service.indexPersistedBlockSeries(
    state, block, series, new Map(), store,
  );
  expect(state.processedSamples).toBe(4_096);
  expect(yielded).toBe(true);
  expect(await service.readPersistedBlockSamples(
    new Map([['removed', new Map()]]), store,
  )).toEqual(new Map());
});
