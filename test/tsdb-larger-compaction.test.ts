import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { DatabaseCompactLargerContext } from
  '../src/tsdb/database/runtime.js';
import { DatabaseCompactLargerService } from
  '../src/tsdb/database/services/compact-larger.js';
import {
  readPrometheusBlockIndex, writePrometheusBlock, type PrometheusBlock,
} from '../src/tsdb/prometheus-block.js';

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

function block(ulid: string, minTime: number, maxTime: number) {
  return {
    directory: `/blocks/${ulid}`,
    meta: {
      ulid, minTime, maxTime,
      compaction: { level: 1, sources: [], hints: ['shared', ulid] },
    },
  } as unknown as PrometheusBlock;
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-larger-'));
  directories.push(directory);
  const blocks = [block('a', 0, 1_000), block('b', 1_000, 2_000),
    block('c', 2_000, 3_000)];
  const state = {
    blockDirectory: directory, blockDurationMs: 1_000,
    maxBlockDurationMs: 8_000, outOfOrderTimeWindowMs: 0,
    retentionDurationMs: 0, latestTimestamp: 10_000 as number | undefined,
    blocks,
    blockIndexes: new Map(), blockSizeBytesByUlid: new Map<string, number>(),
    maintenanceNeeded: false,
    compactionCommitRecoveryRequired: false,
  };
  const release = vi.fn();
  const storageState = {
    acquireBlockReadLease: vi.fn(() => release),
    cleanInterruptedBlockDirectories: vi.fn(async () => undefined),
    readBlocks: vi.fn(async () => blocks),
    readCompactionCommitJournal: vi.fn(async (): Promise<unknown> => undefined),
    setBlocks: vi.fn(async () => undefined),
    removeObsoleteBlockPath: vi.fn(async () => undefined),
    writeCompactionCommitJournal: vi.fn(async () => undefined),
    prepareBlockState: vi.fn(async (
      value: readonly PrometheusBlock[],
    ) => value),
    installBlockState: vi.fn(),
    cleanPendingCompactionOutputs: vi.fn(async () => undefined),
    clearCompactionCommitJournal: vi.fn(async () => undefined),
    isDeleted: vi.fn((_sample: { timestamp: number }) => false),
  };
  const service = new DatabaseCompactLargerService(
    { state, storageState } as unknown as DatabaseCompactLargerContext,
  );
  return { service, state, blocks, storageState, release };
}

test('groups only aligned, healthy blocks and respects the safe frontier',
  async () => {
    const { service, state, blocks } = await fixture();
    const plan = service.createLargerCompactionState()!;
    const groups = new Map<number, PrometheusBlock[]>();
    service.addPromotionCandidate(plan, groups, blocks[0]!, 2_000);
    service.addPromotionCandidate(plan, groups, blocks[1]!, 2_000);
    service.addPromotionCandidate(
      plan, groups, block('wide', 1_500, 2_500), 2_000,
    );
    service.addPromotionCandidate(plan, groups, block('empty', 0, 0), 2_000);
    expect([...groups]).toEqual([[0, blocks.slice(0, 2)]]);
    const candidates = await service.groupPromotionCandidates(plan, 2_000);
    expect(candidates.highTime).toBe(1_000);
    const range = await service.promotionRange(0, 2_000, blocks.slice(0, 2));
    expect(range).toEqual({ minTime: 0, maxTime: 2_000 });
    expect(service.isPromotionEligible(plan, range!, 0, 2_000, blocks, 1_000))
      .toBe(true);
    expect(service.isPromotionEligible(
      { ...plan, safeFrontier: 1_999 }, range!, 0, 2_000, blocks, 1_000,
    )).toBe(false);
    expect(service.isPromotionEligible(
      { ...plan, retentionCutoff: 2_000 }, range!, 0, 2_000, blocks, 1_000,
    )).toBe(false);
    expect(await service.promotionRange(0, 2_000, [blocks[0]!]))
      .toBeUndefined();
    expect(service.promotionSources(blocks.slice(0, 2)))
      .toEqual(new Set(['a', 'b']));
    expect(service.sharedPromotionHints(blocks)).toEqual(['shared']);
    state.latestTimestamp = undefined;
    expect(service.createLargerCompactionState()).toBeUndefined();
  });

test('deduplicates equal samples and rejects conflicting promotions', async () => {
  const { service } = await fixture();
  const plan = service.createLargerCompactionState()!;
  const labels = normalizeLabels([{ name: '__name__', value: 'metric' }]);
  const sample = (timestamp: number, value: number) =>
    createSample({ labels, timestamp, value });
  const samples = [sample(1, 1), sample(1, 1), sample(2, 2)];
  await service.removeDuplicatePromotedSamples(plan, samples);
  expect(samples).toEqual([sample(1, 1), sample(2, 2)]);
  await expect(service.removeDuplicatePromotedSamples(
    plan, [sample(1, 1), sample(1, 2)],
  )).rejects.toThrow();
});

test.each([true, false])('commits promoted blocks with includeSeries=%s',
  async (includeSeries) => {
    const { service, state, storageState } = await fixture();
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    const blocks = [];
    for (let index = 0; index < 4; index += 1) {
      const timestamp = index * 1_000 + 100;
      const block = await writePrometheusBlock(state.blockDirectory, [{
        labels, samples: [createSample({ labels, timestamp, value: index })],
      }], {
        timeRange: { minTime: index * 1_000, maxTime: (index + 1) * 1_000 },
      });
      blocks.push(block);
      state.blockIndexes.set(block.meta.ulid,
        await readPrometheusBlockIndex(block.directory, { lazySeries: true }));
    }
    state.blocks = blocks;
    state.latestTimestamp = 4_000;
    const plan = service.createLargerCompactionState()!;
    storageState.isDeleted.mockReturnValue(true);
    expect(await service.promoteTargetGroup(
      plan, 0, 3_000, blocks.slice(0, 3), 2_000, includeSeries,
    )).toBeUndefined();
    storageState.isDeleted.mockReturnValue(false);
    expect(await service.promoteTargetGroup(
      { ...plan, safeFrontier: 1_000 }, 0, 3_000,
      blocks.slice(0, 3), 2_000, includeSeries,
    )).toBeUndefined();
    const promoted = await service.compactLargerBlocks(includeSeries);
    expect(promoted).toHaveLength(1);
    const result = promoted[0]!;
    expect(result.meta).toMatchObject({ minTime: 0, maxTime: 3_000 });
    expect(result.series).toHaveLength(includeSeries ? 1 : 0);
    expect(result.meta.compaction.parents).toHaveLength(3);
    expect(state.blockSizeBytesByUlid.get(result.meta.ulid)).toBeGreaterThan(0);
    expect(storageState.writeCompactionCommitJournal).toHaveBeenCalledOnce();
    expect(storageState.installBlockState).toHaveBeenCalledOnce();
    expect(storageState.removeObsoleteBlockPath).toHaveBeenCalledTimes(3);
    expect(storageState.clearCompactionCommitJournal).toHaveBeenCalledOnce();
  });

test('handles empty plans, extreme timestamps, and partial ranges', async () => {
  const { service, state, blocks, storageState } = await fixture();
  state.latestTimestamp = Number.MIN_SAFE_INTEGER;
  state.outOfOrderTimeWindowMs = 1;
  const plan = service.createLargerCompactionState()!;
  expect(plan.safeFrontier).toBe(Number.MIN_SAFE_INTEGER);
  expect(await service.finishLargerCompaction(plan)).toEqual([]);
  expect(storageState.writeCompactionCommitJournal).not.toHaveBeenCalled();
  expect(service.isPromotionEligible(
    { ...plan, safeFrontier: 10_000 }, { minTime: 1_000, maxTime: 2_000 },
    0, 3_000, blocks, 2_000,
  )).toBe(true);
  expect(service.isPromotionEligible(
    { ...plan, safeFrontier: 10_000 }, { minTime: 1_000, maxTime: 2_000 },
    0, 3_000, blocks, undefined,
  )).toBe(false);
  const yieldCheck = vi.fn(() => true);
  const candidates = await service.groupPromotionCandidates(
    { ...plan, shouldYield: yieldCheck }, 3_000,
  );
  expect(candidates.groups.get(0)).toEqual(blocks.slice(0, 2));
  expect(yieldCheck).toHaveBeenCalledTimes(2);
  expect(await service.promotionRange(Number.MAX_SAFE_INTEGER, 3_000, blocks))
    .toBeUndefined();
  const withoutHints = { ...blocks[0]!, meta: { ...blocks[0]!.meta,
    compaction: { ...blocks[0]!.meta.compaction, hints: undefined } } };
  expect(service.sharedPromotionHints([blocks[1]!, withoutHints]))
    .toEqual([]);
});

test('releases read leases if a promotion index is missing', async () => {
  const { service, blocks, release } = await fixture();
  const plan = service.createLargerCompactionState()!;
  const iterator = service.iteratePromotedSeries(
    plan, blocks.slice(0, 1), { minTime: 0, maxTime: 1_000 },
  );
  await expect(iterator.next()).rejects.toThrow('Missing query index');
  expect(release).toHaveBeenCalledOnce();
});

test('recovers after a failed promotion and preserves recovery failures',
  async () => {
    const { service, state, storageState } = await fixture();
    const failure = new Error('promotion failed');
    vi.spyOn(service, 'promoteTargetDuration').mockRejectedValue(failure);
    await expect(service.compactLargerBlocks(false)).rejects.toBe(failure);
    expect(state.maintenanceNeeded).toBe(true);
    expect(storageState.setBlocks).toHaveBeenCalled();
    const recoveryFailure = new Error('recovery failed');
    storageState.cleanInterruptedBlockDirectories
      .mockRejectedValue(recoveryFailure);
    await expect(service.compactLargerBlocks(false)).rejects.toMatchObject({
      errors: [failure, recoveryFailure],
    });
    expect(state.compactionCommitRecoveryRequired).toBe(false);
    storageState.readCompactionCommitJournal.mockRejectedValueOnce(failure);
    await expect(service.recoverLargerCompaction())
      .rejects.toBe(recoveryFailure);
    expect(state.compactionCommitRecoveryRequired).toBe(true);
  });

test('reports failed parent cleanup and synchronizes successful cleanup',
  async () => {
    const { service, storageState } = await fixture();
    await service.removePromotedParentDirectories(new Set(['a']));
    storageState.removeObsoleteBlockPath
      .mockRejectedValueOnce(new Error('busy'));
    await expect(service.removePromotedParentDirectories(new Set(['b'])))
      .rejects.toThrow('Unable to remove compacted TSDB blocks');
  });

test('merges overlapping blocks, filters deletions and releases readers',
  async () => {
    const { service, state, storageState, release } = await fixture();
    const labels = (instance: string) => normalizeLabels([
      { name: '__name__', value: 'requests' },
      { name: 'instance', value: instance },
    ]);
    const series = (instance: string, times: number[], value?: number) => {
      const names = labels(instance);
      return {
        labels: names,
        samples: times.map((timestamp) => createSample({
          labels: names, timestamp, value: value ?? timestamp,
        })),
      };
    };
    const blocks = await Promise.all([
      writePrometheusBlock(state.blockDirectory, [
        series('a', [100, 1_100]), series('b', [200]), series('deleted', [300]),
      ], { timeRange: { minTime: 0, maxTime: 2_000 } }),
      writePrometheusBlock(state.blockDirectory, [
        series('a', [1_100, 2_100]), series('b', [1_200]), series('c', [1_300]),
      ], { timeRange: { minTime: 1_000, maxTime: 3_000 } }),
      writePrometheusBlock(state.blockDirectory, [series('a', [1_100], -1)], {
        timeRange: { minTime: 1_000, maxTime: 3_000 },
      }),
    ]);
    for (const block of blocks) {
      state.blockIndexes.set(block.meta.ulid,
        await readPrometheusBlockIndex(block.directory, { lazySeries: true }));
    }
    storageState.isDeleted.mockImplementation(({ timestamp }) =>
      timestamp === 300);
    const plan = { ...service.createLargerCompactionState()!,
      shouldYield: () => true };
    const range = { minTime: 0, maxTime: 3_000 };
    const output = [];
    for await (const item of service.iteratePromotedSeries(
      plan, blocks.slice(0, 2), range,
    )) {output.push(item);}
    expect(output).toEqual([
      series('a', [100, 1_100, 2_100]), series('b', [200, 1_200]),
      series('c', [1_300]),
    ]);
    expect(release).toHaveBeenCalledTimes(2);
    const early = service.iteratePromotedSeries(
      plan, blocks.slice(0, 2), range,
    );
    await early.next();
    await early.return(undefined);
    expect(release).toHaveBeenCalledTimes(4);
    const conflict = service.iteratePromotedSeries(
      plan, [blocks[0]!, blocks[2]!], range,
    );
    await expect(conflict.next()).rejects.toThrow();
    expect(release).toHaveBeenCalledTimes(6);
  });
