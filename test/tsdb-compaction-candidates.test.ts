import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PrometheusBlockIntervalIndex } from
  '../src/tsdb/database/block-interval.js';
import type {
  DatabaseCompactCandidateContext, DatabaseCompactPlanningContext,
} from '../src/tsdb/database/runtime.js';
import { DatabaseCompactCandidateService } from
  '../src/tsdb/database/services/compact-candidates.js';
import { DatabaseCompactPlanningService } from
  '../src/tsdb/database/services/compact-planning.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import type { PrometheusBlock } from '../src/tsdb/prometheus-block.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

function block(
  ulid: string, minTime: number, maxTime: number, failed = false,
): PrometheusBlock {
  return {
    meta: { ulid, minTime, maxTime, compaction: { level: 1, failed },
      stats: { numSeries: 1 } },
  } as unknown as PrometheusBlock;
}

async function fixture(blocks: PrometheusBlock[], timestamps: number[]) {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-plan-'));
  directories.push(directory);
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const walSamples = new HeadSampleStore();
  for (const timestamp of timestamps) {
    walSamples.push(createSample({ labels, timestamp, value: timestamp }));
  }
  const state = {
    blockDirectory: directory, blockDurationMs: 1_000,
    outOfOrderTimeWindowMs: 1_000, blocks,
    blockIndexes: new Map(blocks.map((value) => [value.meta.ulid, {}])),
    walSamples, deletions: [], latestTimestamp: 10_000,
  };
  const runtime = {
    state,
    storageState: {
      holdAppendQueue: () => ({ preceding: Promise.resolve(), release() {} }),
      isDeletedAt: () => false,
    },
    headRead: { findPersistedHeadSamples: async () => new Map() },
  };
  const planning = new DatabaseCompactPlanningService(
    runtime as unknown as DatabaseCompactPlanningContext,
  );
  const candidates = new DatabaseCompactCandidateService(
    runtime as unknown as DatabaseCompactCandidateContext,
  );
  const plan = await planning.prepareCompactionSnapshot(true);
  return { planning, candidates, plan, runtime };
}

test('tracks persisted samples and expands rewrite windows cooperatively',
  async () => {
    const blocks = [block('a', 0, 1_000), block('b', 1_000, 2_000)];
    const { planning, candidates, plan, runtime } = await fixture(blocks,
      [100, 600, 700, 1_100, 2_100, 3_100, 4_100, 9_500]);
    const first = plan.walSamplesReference.sampleAt(0)!;
    runtime.headRead.findPersistedHeadSamples = async () => new Map([
      ['persisted', { sample: first, blockUlids: 'a' }],
    ]);
    plan.shouldYield = () => true;
    await planning.prepareBlockRewritePlan(plan);
    await candidates.collectHeadCompactionCandidates(plan);
    expect(plan.blockUlidsBySampleKey.size).toBe(1);
    expect(plan.blocksBeingRewritten).toEqual(new Set(['a', 'b']));
    expect([...plan.candidates.keys()]).toEqual([0, 2_000, 3_000, 4_000]);
    await candidates.expandBlockRewriteWindows(plan);
    plan.windowsToRewrite.add(2_000);
    plan.windowsToRewrite.add(3_000);
    await candidates.indexWalSamplesByRewriteWindow(plan);
    expect([...plan.walSampleIndexesByRewriteWindow!.keys()])
      .toEqual([0, 1_000, 2_000, 3_000]);
    expect([...plan.walSampleIndexesByRewriteWindow!.get(0)!.sampleIndexes])
      .toEqual([0, 1, 2]);
  });

test('reports missing candidate series information', async () => {
  const { candidates, plan } = await fixture([], [100]);
  plan.compactionSampleIndexes = [999];
  await expect(candidates.addUnpersistedHeadCandidates(plan))
    .rejects.toThrow('Missing TSDB head series ID');
  plan.compactionSampleIndexes = [0];
  const labels = vi.spyOn(plan.walSamplesReference, 'labelsForSeriesId')
    .mockReturnValueOnce(undefined);
  await expect(candidates.addUnpersistedHeadCandidates(plan))
    .rejects.toThrow('Missing TSDB head labels');
  labels.mockRestore();
});

test('preserves failed overlaps and indexes all affected rewrite windows',
  async () => {
    const blocks = [block('wide', 4_000, 6_000),
      block('failed', 1_500, 3_500, true), block('overlap', 500, 2_500),
      block('base', 7_000, 8_000)];
    const { planning, candidates, plan } = await fixture(blocks,
      [100, 1_700, 3_200, 4_500, 6_500, 7_500, 8_500, 9_500]);
    await planning.prepareBlockRewritePlan(plan);
    await planning.applyCompactionDeletions(plan);
    expect([...plan.blockedBlockUlids].sort()).toEqual(['failed', 'overlap']);
    expect([...plan.blockedCompactionWindows].sort((a, b) => a - b))
      .toEqual([0, 1_000, 2_000, 3_000]);
    await candidates.collectHeadCompactionCandidates(plan);
    expect([...plan.candidates.keys()]).toEqual([4_000, 6_000, 8_000]);
    await candidates.expandBlockRewriteWindows(plan);
    expect([...plan.windowsToRewrite].sort((a, b) => a - b))
      .toEqual([4_000, 5_000, 7_000]);
    expect(plan.blocksBeingRewritten)
      .toEqual(new Set(['wide', 'failed', 'overlap', 'base']));
    plan.windowsToRewrite.add(6_000);
    await candidates.indexWalSamplesByRewriteWindow(plan);
    expect([...plan.walSampleIndexesByRewriteWindow!.keys()]
      .sort((a, b) => a - b))
      .toEqual([4_000, 6_000, 7_000]);
  });

test('follows overlapping blocks across newly added rewrite windows', async () => {
  const blocks = [block('a', 0, 1_500), block('b', 1_500, 3_500),
    block('c', 3_500, 5_000), block('outside', 5_000, 6_000)];
  const { planning, candidates, plan } = await fixture(blocks, []);
  await planning.prepareBlockRewritePlan(plan);
  plan.windowsToRewrite.add(0);

  await candidates.expandBlockRewriteWindows(plan);

  expect([...plan.windowsToRewrite].sort((a, b) => a - b))
    .toEqual([0, 1_000, 2_000, 3_000, 4_000]);
});

test('reuses and evicts timestamp entries as blocks change rewrite state',
  async () => {
    const blocks = [block('a', 0, 1_000), block('b', 1_000, 2_000)];
    const { planning, candidates, plan } = await fixture(blocks, []);
    await planning.prepareBlockRewritePlan(plan);
    const cache = { byTimestamp: new Map<number, readonly PrometheusBlock[]
      | null>(), references: 0 };
    expect(await candidates.coveringBlocksForCandidate(plan, cache, 100))
      .toEqual([blocks[0]]);
    plan.blocksBeingRewritten.add('a');
    expect(await candidates.coveringBlocksForCandidate(plan, cache, 100))
      .toEqual([]);
    for (let timestamp = 101; timestamp < 170; timestamp += 1) {
      await candidates.coveringBlocksForCandidate(plan, cache, timestamp);
    }
    expect(cache.byTimestamp.size).toBe(64);
    expect(cache.references).toBe(64);
    expect(cache.byTimestamp.has(100)).toBe(false);
  });

test('falls back to interval scans when overlapping blocks exceed the cache',
  async () => {
    const blocks = Array.from({ length: 16_385 }, (_, index) =>
      block(String(index), 0, 1_000));
    const { candidates, plan } = await fixture(blocks, []);
    plan.blockIntervalIndex = new PrometheusBlockIntervalIndex(
      blocks.map((value, order) => ({ block: value, order })),
    );
    const cache = { byTimestamp: new Map<number, readonly PrometheusBlock[]
      | null>(), references: 0 };
    expect(await candidates.coveringBlocksForCandidate(plan, cache, 100))
      .toHaveLength(blocks.length);
    expect(cache.byTimestamp.get(100)).toBeNull();
    plan.blocksBeingRewritten.add('0');
    expect(await candidates.coveringBlocksForCandidate(plan, cache, 100))
      .toHaveLength(blocks.length - 1);
  });

test('evicts cached block references when the reference budget is reached',
  async () => {
    const blocks = Array.from({ length: 8_193 }, (_, index) =>
      block(String(index), 0, 1_000));
    const { candidates, plan } = await fixture([], []);
    plan.blockIntervalIndex = new PrometheusBlockIntervalIndex(
      blocks.map((value, order) => ({ block: value, order })),
    );
    const cache = { byTimestamp: new Map<number, readonly PrometheusBlock[]
      | null>(), references: 0 };
    await candidates.coveringBlocksForCandidate(plan, cache, 100);
    await candidates.coveringBlocksForCandidate(plan, cache, 101);
    expect([...cache.byTimestamp.keys()]).toEqual([101]);
    expect(cache.references).toBe(blocks.length);
  });

test('skips timestamps outside representable block windows when indexing',
  async () => {
    const { candidates, plan } = await fixture(
      [], [100, Number.MAX_SAFE_INTEGER],
    );
    plan.windowsToRewrite = new Set([0, 1_000, 2_000, 3_000]);
    await candidates.indexWalSamplesByRewriteWindow(plan);
    expect([...plan.walSampleIndexesByRewriteWindow!.keys()]).toEqual([0]);
    expect([...plan.walSampleIndexesByRewriteWindow!.get(0)!.sampleIndexes])
      .toEqual([0]);
  });
