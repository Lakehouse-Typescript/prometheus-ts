import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import type { BlockCompactionState } from
  '../src/tsdb/database/compaction-state.js';
import type { DatabaseCompactWindowSamplesContext } from
  '../src/tsdb/database/runtime.js';
import { DatabaseCompactWindowSamplesService } from
  '../src/tsdb/database/services/compact-window-samples.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const sample = (timestamp: number) =>
  createSample({ labels, timestamp, value: timestamp });

function fixture() {
  const store = new HeadSampleStore();
  for (const timestamp of [10, 20, 30, 1_010]) {store.push(sample(timestamp));}
  const runtime = {
    state: { blockDurationMs: 1_000, blockIndexes: new Map() },
    storageState: {
      isDeletedAt: (timestamp: number) => timestamp === 20,
      isDeleted: (value: { timestamp: number }) => value.timestamp === 20,
    },
  };
  const state = {
    shouldYield: vi.fn(() => true),
    walSamplesReference: store, walSamplesSnapshotLength: store.length,
    windowsToRewrite: new Set([0]), candidates: new Map(),
    walSampleIndexesByRewriteWindow: undefined,
    blockIntervalIndex: { forEachOverlappingRange: async () => undefined },
  };
  const service = new DatabaseCompactWindowSamplesService(
    runtime as unknown as DatabaseCompactWindowSamplesContext,
  );
  return {
    store, state: state as unknown as BlockCompactionState, raw: state,
    runtime, service,
  };
}

test('collects rewritten windows with indexed and scanned head samples', async () => {
  for (const indexed of [false, true]) {
    const { state, raw, service } = fixture();
    if (indexed) {
      raw.walSampleIndexesByRewriteWindow = new Map([
        [0, { sampleIndexes: new Float64Array([0, 1, 2]), nextIndex: 3 }],
      ]) as never;
    }
    await service.collectRewrittenWindowSamples(state);
    const group = state.candidates.get(0)!;
    const entries = [...group.values()][0]!.samplesByTimestamp;
    expect([...entries.keys()]).toEqual([10, 30]);
    expect([...entries.values()].map(({ value }) => value)).toEqual([0, 2]);
    expect(state.walSampleIndexesByRewriteWindow?.size ?? 0).toBe(0);
    expect(raw.shouldYield).toHaveBeenCalled();
  }
});

test('merges persisted samples and preserves their source blocks', async () => {
  const { state, service } = fixture();
  const candidates = new Map();
  const block = { meta: { ulid: 'block-one' } } as never;
  await service.recordRewrittenBlockSeries(state, block, {
    labels, samples: [sample(10), sample(20), sample(30)],
  }, candidates);
  const series = [...candidates.values()][0]!;
  expect([...series.samplesByTimestamp.keys()]).toEqual([10, 30]);
  await service.recordRewrittenBlockSeries(state, {
    meta: { ulid: 'block-two' },
  } as never, { labels, samples: [sample(10)] }, candidates);
  const first = service.addCandidateSample(candidates, labels, 10, 99);
  expect(first.value).toBe(99);
  expect(first.sourceBlockUlids).toEqual(new Set(['block-one', 'block-two']));
});

test('reports missing head references and block indexes', async () => {
  const { state, store, service, runtime } = fixture();
  const candidates = new Map();
  expect(() => service.addHeadWindowSample(state, 99, candidates))
    .toThrow('Missing TSDB head series ID');
  const labelsForSeriesId = vi.spyOn(store, 'labelsForSeriesId')
    .mockReturnValue(undefined);
  expect(() => service.addHeadWindowSample(state, 0, candidates))
    .toThrow('Missing TSDB head labels');
  await expect(service.addScannedHeadWindowSamples(state, {
    minTime: 0, maxTime: 1_000,
  }, candidates)).rejects.toThrow('Missing TSDB head labels');
  labelsForSeriesId.mockRestore();
  const seriesIdAt = vi.spyOn(store, 'seriesIdAt').mockReturnValue(undefined);
  await expect(service.addScannedHeadWindowSamples(state, {
    minTime: 0, maxTime: 1_000,
  }, candidates)).rejects.toThrow('Missing TSDB head series ID');
  seriesIdAt.mockRestore();
  runtime.state.blockIndexes.clear();
  state.blockIntervalIndex = {
    forEachOverlappingRange: async (
      _start: number, _end: number, visit: (entry: unknown) => void,
    ) => {visit({ block: { meta: { ulid: 'missing' } }, order: 0 });},
  } as never;
  await expect(service.collectPersistedWindowSamples(
    state, { minTime: 0, maxTime: 1_000 }, candidates,
  )).rejects.toThrow('Missing query index for TSDB block missing');
});
