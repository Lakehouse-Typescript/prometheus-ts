import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type {
  DatabaseCompactCommitContext, DatabaseCompactPlanningContext,
  DatabaseCompactWalContext,
} from '../src/tsdb/database/runtime.js';
import { DatabaseCompactCommitService } from
  '../src/tsdb/database/services/compact-commit.js';
import { DatabaseCompactPlanningService } from
  '../src/tsdb/database/services/compact-planning.js';
import { DatabaseCompactWalService } from
  '../src/tsdb/database/services/compact-wal.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import type { PrometheusBlock } from '../src/tsdb/prometheus-block.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

function sample(timestamp: number) {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: 'requests' }]),
    timestamp, value: timestamp,
  });
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-commit-'));
  directories.push(directory);
  const release = vi.fn();
  const wal = {
    prepareReplacement: vi.fn(async () => join(directory, 'stage')),
    discardPreparedReplacement: vi.fn(async () => undefined),
    appendPreparedReplacement: vi.fn(async () => undefined),
    commitPreparedReplacement: vi.fn(async () => undefined),
    read: vi.fn(async () => ({ samples: [sample(100)] })),
  };
  const state = {
    blockDirectory: directory, storageDirectory: directory, blocks: [],
    walSamples: new HeadSampleStore(), deletions: [],
    latestTimestamp: undefined,
    blockDurationMs: 1_000, outOfOrderTimeWindowMs: 0, wal,
    walCheckpointNeeded: false, exemplarCheckpointNeeded: false,
    compactionCommitRecoveryRequired: false, maintenanceNeeded: true,
    sizeRetentionsTotal: 0, nextCompactionBoundary: undefined,
  };
  const storageState = {
    holdAppendQueue: vi.fn(() => ({ preceding: Promise.resolve(), release })),
    isDeletedAt: () => false,
    readCompactionCommitJournal: vi.fn(async (): Promise<unknown> => undefined),
    writeCompactionCommitJournal: vi.fn(async () => undefined),
    clearCompactionCommitJournal: vi.fn(async () => undefined),
    cleanPendingCompactionOutputs: vi.fn(async () => undefined),
    cleanInterruptedBlockDirectories: vi.fn(async () => undefined),
    readBlocks: vi.fn(async () => []),
    setBlocks: vi.fn(async () => undefined),
    installBlockState: vi.fn(),
    removeObsoleteBlockPath: vi.fn(async () => undefined),
    writeDeletionJournal: vi.fn(async () => undefined),
    scheduleNextCompactionBoundary: vi.fn(),
  };
  const headState = {
    buildHeadState: vi.fn(async () => ({})), installHeadState: vi.fn(),
    rebuildFrom: vi.fn(async () => undefined),
  };
  const headRead = {
    allMetricMetadataRecords: () => [{ name: 'old' }, { name: 'new' }],
    exemplarValues: () => [],
    metricMetadataKey: (entry: { name: string }) => entry.name,
  };
  const runtime = { state, storageState, headState, headRead };
  const planning = new DatabaseCompactPlanningService(
    runtime as unknown as DatabaseCompactPlanningContext,
  );
  const snapshot = await planning.prepareCompactionSnapshot(false);
  release.mockClear();
  const compactWal = new DatabaseCompactWalService(
    runtime as unknown as DatabaseCompactWalContext,
  );
  const commit = new DatabaseCompactCommitService(
    { ...runtime, compactWal } as unknown as DatabaseCompactCommitContext,
  );
  return { commit, snapshot, state, storageState, headState, wal, release };
}

test('commits a no-op and clears completed deletions', async () => {
  const { commit, snapshot, state, storageState, headState, release } =
    await fixture();
  state.deletions.push({} as never);
  expect(await commit.commitCompactionState(snapshot)).toEqual([]);
  expect(headState.rebuildFrom).toHaveBeenCalled();
  expect(storageState.writeDeletionJournal).toHaveBeenCalledWith([]);
  expect(state.deletions).toEqual([]);
  snapshot.releaseCommitGate?.();
  expect(release).toHaveBeenCalled();
});

test('detects replaced WAL samples by series and timestamp', async () => {
  const { commit, snapshot, state } = await fixture();
  const original = sample(100);
  state.walSamples.push(original);
  snapshot.retainedWalSamples = [original];
  const replacement = new HeadSampleStore();
  replacement.push(original);
  expect(await commit.isWalReplacementNeeded(snapshot, replacement, false))
    .toBe(false);
  replacement.push(sample(200));
  snapshot.retainedWalSamples.push(sample(300));
  expect(await commit.isWalReplacementNeeded(snapshot, replacement, false))
    .toBe(true);
  snapshot.retainedWalSamples = [original, original];
  expect(await commit.isWalReplacementNeeded(snapshot, replacement, false))
    .toBe(true);
});

test('yields while checking a replaced WAL and recovers without a journal',
  async () => {
    const { commit, snapshot, state, wal, release } = await fixture();
    const samples = [sample(100), sample(200), sample(300)];
    state.walSamples.push(...samples);
    snapshot.retainedWalSamples = [...samples];
    snapshot.shouldYield = () => true;
    expect(await commit.retainCurrentWalSamples(
      snapshot, state.walSamples, 0,
    )).toEqual(samples);
    expect(await commit.hasWalKeyMismatch(snapshot, state.walSamples))
      .toBe(false);
    snapshot.retainedWalSamples[2] = sample(400);
    expect(await commit.hasWalKeyMismatch(snapshot, state.walSamples))
      .toBe(true);
    state.compactionCommitRecoveryRequired = true;
    await commit.recoverCompactionState(snapshot);
    expect(wal.read).toHaveBeenCalledOnce();
    expect(state.compactionCommitRecoveryRequired).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });

test('restages a replaced WAL or appends only new metadata to a stage',
  async () => {
    const { commit, snapshot, wal } = await fixture();
    snapshot.preparedWalReplacement = '/old/stage';
    await commit.prepareWalReplacementForCommit(snapshot, [], false);
    expect(wal.discardPreparedReplacement).toHaveBeenCalledWith('/old/stage');
    expect(wal.prepareReplacement).toHaveBeenCalled();
    expect(snapshot.preparedWalMetadataKeys).toEqual(new Set(['old', 'new']));
    snapshot.preparedWalMetadataKeys = new Set(['old']);
    const catchup = [sample(200)];
    await commit.prepareWalReplacementForCommit(snapshot, catchup, true);
    expect(wal.appendPreparedReplacement).toHaveBeenLastCalledWith(
      snapshot.preparedWalReplacement, catchup, [], [{ name: 'new' }],
    );
  });

test('journals replacement before installing blocks and removing parents',
  async () => {
    const { commit, snapshot, state, storageState, headState, wal, release } =
      await fixture();
    const parent = '00000000000000000000000001';
    const child = '00000000000000000000000002';
    const block = {
      meta: { ulid: child, compaction: { parents: [{ ulid: parent }] } },
    } as unknown as PrometheusBlock;
    snapshot.createdBlocks = [block];
    snapshot.retainedBlockUlids.add(child);
    snapshot.preparedHeadState =
      {} as NonNullable<typeof snapshot.preparedHeadState>;
    snapshot.preparedBlockState =
      {} as NonNullable<typeof snapshot.preparedBlockState>;
    snapshot.preparedWalReplacement = join(state.storageDirectory, 'stage');
    snapshot.walSnapshotReplacementNeeded = true;
    expect(await commit.commitCompactionState(snapshot)).toEqual([block]);
    expect(storageState.writeCompactionCommitJournal).toHaveBeenCalledWith(
      [child], [parent], [parent], snapshot.preparedWalReplacement ??
        join(state.storageDirectory, 'stage'),
    );
    expect(wal.commitPreparedReplacement).toHaveBeenCalled();
    expect(headState.installHeadState).toHaveBeenCalled();
    expect(snapshot.stateCommitted).toBe(true);
    expect(release).toHaveBeenCalled();
    expect(storageState.removeObsoleteBlockPath).toHaveBeenCalledWith(
      join(state.blockDirectory, parent),
    );
    const order = (mock: ReturnType<typeof vi.fn>) =>
      mock.mock.invocationCallOrder[0]!;
    expect(order(storageState.writeCompactionCommitJournal))
      .toBeLessThan(order(wal.commitPreparedReplacement));
    expect(order(wal.commitPreparedReplacement))
      .toBeLessThan(order(storageState.installBlockState));
    expect(order(storageState.removeObsoleteBlockPath))
      .toBeLessThan(order(storageState.clearCompactionCommitJournal));
    expect(state.walCheckpointNeeded).toBe(false);
  });

test('recovers a committed WAL stage and restores the head', async () => {
  const { commit, snapshot, state, storageState, headState, wal, release } =
    await fixture();
  storageState.readCompactionCommitJournal.mockResolvedValue({
    walReplacementStage: 'stage',
  });
  snapshot.preparedWalReplacement = join(state.storageDirectory, 'stage');
  await commit.recoverCompactionState(snapshot);
  expect(wal.commitPreparedReplacement).toHaveBeenCalledWith(
    join(state.storageDirectory, 'stage'), { preserveStageOnFailure: true },
  );
  expect(headState.buildHeadState).toHaveBeenCalledWith([], [sample(100)]);
  expect(headState.installHeadState).toHaveBeenCalled();
  expect(state.compactionCommitRecoveryRequired).toBe(false);
  expect(release).toHaveBeenCalled();
});

test('preserves recovery state when journals or cleanup fail', async () => {
  const { commit, snapshot, state, storageState, release } = await fixture();
  const failure = new Error('journal unavailable');
  storageState.readCompactionCommitJournal.mockRejectedValueOnce(failure);
  await expect(commit.recoverCompactionState(snapshot)).rejects.toBe(failure);
  expect(state.compactionCommitRecoveryRequired).toBe(true);
  expect(release).toHaveBeenCalledTimes(1);
  storageState.readCompactionCommitJournal.mockResolvedValueOnce({
    walReplacementStage: 'stage',
  });
  snapshot.preparedWalReplacement = '/other/stage';
  await expect(commit.recoverCompactionState(snapshot))
    .rejects.toThrow('WAL replacement is unavailable');
  storageState.removeObsoleteBlockPath.mockRejectedValueOnce(failure);
  snapshot.directoriesToRemove = [join(state.blockDirectory, 'temporary')];
  await expect(commit.removeObsoleteDirectories(snapshot))
    .rejects.toThrow('Unable to remove obsolete TSDB blocks');
  await expect(commit.commitWalReplacement(
    { ...snapshot, preparedWalReplacement: undefined }, true,
  )).rejects.toThrow('Missing prepared WAL replacement');
  await expect(commit.installCompactionState(snapshot))
    .rejects.toThrow('Missing prepared TSDB state');
});
