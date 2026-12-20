import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { BlockCompactionState } from
  '../src/tsdb/database/compaction-state.js';
import type { DatabaseCompactWriteContext } from
  '../src/tsdb/database/runtime.js';
import { DatabaseCompactWriteService } from
  '../src/tsdb/database/services/compact-write.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import type { PrometheusBlock, PrometheusBlockMeta } from
  '../src/tsdb/prometheus-block.js';

const directories: string[] = [];
const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const sample = (timestamp: number) =>
  createSample({ labels, timestamp, value: timestamp });
const parentId = '00000000000000000000000001';
const sourceId = '00000000000000000000000002';

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-write-'));
  directories.push(directory);
  const meta: PrometheusBlockMeta = {
    ulid: parentId, minTime: 0, maxTime: 1_000, version: 1,
    stats: { numSamples: 1, numFloatSamples: 1, numHistogramSamples: 0,
      numSeries: 1, numChunks: 1 },
    compaction: { level: 1, sources: [sourceId], hints: ['shared'] },
  };
  const block: PrometheusBlock = { directory: join(directory, parentId),
    meta, series: [] };
  const head = new HeadSampleStore();
  head.push(sample(20));
  const runtime = {
    state: { blockDirectory: directory, blockDurationMs: 1_000,
      retentionDurationMs: 0, blockIndexes: new Map(),
      blockSizeBytesByUlid: new Map() },
    storageState: { recordPendingCompactionOutputs: vi.fn(async () => {}) },
  };
  const state = {
    includeSeries: true, shouldYield: () => false, existingBlocks: [block],
    walSamplesReference: head, candidates: new Map(),
    windowsToRewrite: new Set(),
    blockedBlockUlids: new Set(), blockUlidsBySampleKey: new Map(),
    createdBlocks: [], compactionParentsByMinTime: new Map(),
    existingBlockMetadataByUlid: new Map(), replacedBlockUlids: new Set(),
    retentionCutoff: undefined as number | undefined,
  } as unknown as BlockCompactionState;
  const service = new DatabaseCompactWriteService(
    runtime as unknown as DatabaseCompactWriteContext,
  );
  return { service, state, runtime, meta };
}

test('writes head and rewritten parent windows with their provenance', async () => {
  const { service, state, runtime, meta } = await fixture();
  state.windowsToRewrite.add(0);
  service.prepareCompactionRetention(state);
  expect(state.replacedBlockUlids).toEqual(new Set([parentId]));
  expect(service.collectParentSources(state, [{
    ulid: parentId, minTime: 0, maxTime: 1_000,
  }])).toEqual(new Set([sourceId]));
  expect(service.sharedParentHints([meta], false)).toEqual(['shared']);
  expect(service.sharedParentHints([meta], true)).toEqual([]);
  const series = { labels, samplesByTimestamp: new Map([
    [10, { value: sample(10), sourceBlockUlids: parentId }],
    [20, { value: 0 }],
  ]) };
  state.candidates.set(0, new Map([['requests', series]]));
  state.candidates.set(1_000, new Map([['requests', {
    labels, samplesByTimestamp: new Map([[1_010, { value: sample(1_010) }]]),
  }]]));
  await service.writeCompactionCandidateBlocks(state);
  expect(state.createdBlocks).toHaveLength(2);
  const [rewritten, head] = state.createdBlocks;
  expect(rewritten!.meta.compaction).toMatchObject({
    level: 2, parents: [{ ulid: parentId, minTime: 0, maxTime: 1_000 }],
  });
  expect(rewritten!.meta.compaction.sources).toContain(sourceId);
  expect(rewritten!.meta.compaction.hints).toBeUndefined();
  expect(head!.meta.compaction.level).toBe(1);
  expect(rewritten!.series[0]!.samples.map(({ timestamp }) => timestamp))
    .toEqual([10, 20]);
  expect(runtime.storageState.recordPendingCompactionOutputs)
    .toHaveBeenCalledWith([head!.meta.ulid]);
  expect(runtime.state.blockIndexes.size).toBe(2);
  expect(state.candidates.size).toBe(0);
  expect(state.blockUlidsBySampleKey.size).toBe(3);
});

test('skips expired and empty windows and preserves shared parent hints', async () => {
  const { service, state, meta } = await fixture();
  state.retentionCutoff = 1_000;
  const expired = new Map([['requests', {
    labels, samplesByTimestamp: new Map([[10, { value: sample(10) }]]),
  }]]);
  state.candidates.set(0, expired);
  await service.writeCandidateWindow(state, 0, expired);
  expect(expired.size).toBe(0);
  const empty = new Map();
  state.candidates.set(1_000, empty);
  await service.writeCandidateWindow(state, 1_000, empty);
  expect(state.createdBlocks).toEqual([]);
  expect(service.sharedParentHints([], false)).toEqual([]);
  expect(service.sharedParentHints([meta, {
    ...meta, compaction: { ...meta.compaction, hints: [] },
  }], false)).toEqual([]);
  expect(service.collectParentSources(state, [{
    ulid: sourceId, minTime: 0, maxTime: 1_000,
  }])).toEqual(new Set([sourceId]));
});

test('yields during candidate iteration and sample provenance recording', async () => {
  const { service, state, meta } = await fixture();
  state.shouldYield = () => true;
  const series = { labels, samplesByTimestamp: new Map([
    [20, { value: 0 }], [10, { value: sample(10) }],
  ]) };
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const iterator = service.iterateCandidateTimeSeries(state, [series]);
  const result = await iterator.next();
  expect(yielded).toBe(true);
  expect(result.value?.samples.map(({ timestamp }) => timestamp))
    .toEqual([10, 20]);

  yielded = false;
  setImmediate(() => { yielded = true; });
  await service.recordCreatedBlockSamples(state, {
    directory: '', meta, series: [],
  }, new Map([['requests', series]]));
  expect(yielded).toBe(true);
  expect(state.blockUlidsBySampleKey.size).toBe(2);
});
