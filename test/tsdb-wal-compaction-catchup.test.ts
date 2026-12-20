import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import type {
  DatabaseCompactBlocksContext, DatabaseCompactPlanningContext,
  DatabaseCompactWalContext,
} from '../src/tsdb/database/runtime.js';
import {
  DatabaseCompactBlocksService,
} from '../src/tsdb/database/services/compact-blocks.js';
import {
  DatabaseCompactPlanningService,
} from '../src/tsdb/database/services/compact-planning.js';
import {
  DatabaseCompactWalService,
} from '../src/tsdb/database/services/compact-wal.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const sample = (timestamp: number) =>
  createSample({ labels, timestamp, value: timestamp });

async function fixture() {
  const store = new HeadSampleStore();
  for (const timestamp of [100, 1_100, 2_100]) {store.push(sample(timestamp));}
  const state = {
    walSamples: store, blocks: [], deletions: [], latestTimestamp: 2_100,
    blockDurationMs: 1_000, walCheckpointNeeded: false,
    exemplarCheckpointNeeded: false,
    wal: {
      prepareReplacement: vi.fn(async () => '/wal/stage'),
      appendPreparedReplacement: vi.fn(async () => undefined),
    },
  };
  const release = vi.fn();
  const runtime = {
    state,
    storageState: {
      holdAppendQueue: () => ({ preceding: Promise.resolve(), release }),
      isDeletedAt: () => false,
    },
    headRead: {
      allMetricMetadataRecords: () => [], metricMetadataKey: () => '',
    },
    headInsert: { insert: vi.fn() },
  };
  const planning = new DatabaseCompactPlanningService(
    runtime as unknown as DatabaseCompactPlanningContext,
  );
  const snapshot = await planning.prepareCompactionSnapshot(false);
  snapshot.retainedSnapshotSlots = new Uint8Array(
    snapshot.compactionSampleIndexes.length,
  );
  const compact = new DatabaseCompactWalService(
    runtime as unknown as DatabaseCompactWalContext,
  );
  return { store, state, runtime, snapshot, compact, release };
}

test('retains the eligible snapshot and stages concurrent appends', async () => {
  const { store, state, runtime, snapshot, compact, release } = await fixture();
  snapshot.effectiveRetentionCutoff = 1_000;
  await compact.collectRetainedSnapshotWalSamples(snapshot);
  expect(snapshot.retainedWalSamples).toEqual([sample(1_100), sample(2_100)]);
  expect([...snapshot.retainedSnapshotSlots]).toEqual([0, 1, 1]);
  expect(await compact.needsWalSnapshotReplacement(snapshot)).toBe(true);
  await compact.prepareWalReplacement(snapshot);
  snapshot.preparedHeadState = {} as never;
  store.push(sample(2_100));
  store.push(sample(3_100));
  await compact.stageAppendQueueCatchup(snapshot);
  expect(snapshot.retainedWalSamples).toEqual([
    sample(1_100), sample(2_100), sample(3_100),
  ]);
  expect(state.wal.appendPreparedReplacement).toHaveBeenCalledWith(
    '/wal/stage', [sample(3_100)], [], [],
  );
  expect(runtime.headInsert.insert).toHaveBeenCalledOnce();
  expect(snapshot.catchupPreservesSnapshot).toBe(true);
  expect(snapshot.walSamplesStagedThroughLength).toBe(5);
  expect(release).toHaveBeenCalled();
});

test('reconciles a replaced head store and prepares a missing WAL stage',
  async () => {
    const { state, snapshot, compact } = await fixture();
    await compact.collectRetainedSnapshotWalSamples(snapshot);
    expect(await compact.needsWalSnapshotReplacement(snapshot)).toBe(false);
    const replacement = new HeadSampleStore();
    for (const timestamp of [100, 1_100, 2_100, 3_100]) {
      replacement.push(sample(timestamp));
    }
    state.walSamples = replacement;
    await compact.stageAppendQueueCatchup(snapshot);
    expect(snapshot.catchupPreservesSnapshot).toBe(false);
    expect(snapshot.retainedWalSamples).toHaveLength(4);
    state.walCheckpointNeeded = true;
    await compact.prepareWalReplacementIfStillNeeded(snapshot);
    expect(state.wal.prepareReplacement).toHaveBeenCalledWith(
      snapshot.retainedWalSamples, [],
    );
    await compact.prepareWalReplacementIfStillNeeded(snapshot);
    expect(state.wal.prepareReplacement).toHaveBeenCalledOnce();
  });

test.each(['absent', 'committed', 'unreadable'] as const)(
  'preserves staged WALs for the %s commit journal', async (journal) => {
    const failure = new Error('commit failed');
    const releaseCommitGate = vi.fn();
    const discardPreparedReplacement = vi.fn(async () => {
      throw new Error('cleanup failed');
    });
    const recoverCompactionState = vi.fn(async () => undefined);
    const state = { preparedWalReplacement: '/wal/stage',
      stateCommitted: false, releaseCommitGate };
    const step = async () => undefined;
    const runtime = {
      state: { maintenanceNeeded: true, wal: { discardPreparedReplacement } },
      compactPlanning: {
        prepareCompactionSnapshot: async () => state,
        prepareBlockRewritePlan: step, applyCompactionDeletions: step,
      },
      compactCandidates: {
        collectHeadCompactionCandidates: step, expandBlockRewriteWindows: step,
      },
      compactWindowSamples: { collectRewrittenWindowSamples: step },
      compactWrite: { prepareCompactionRetention: () => undefined,
        writeCompactionCandidateBlocks: step },
      compactRetention: { selectRetainedCompactionBlocks: step },
      compactWal: { prepareWalRetentionState: step },
      compactCommit: { recoverCompactionState,
        commitCompactionState: async () => {throw failure;} },
      storageState: { readCompactionCommitJournal: async () => {
        if (journal === 'unreadable') {throw new Error('journal failed');}
        return journal === 'committed' ? { walReplacementStage: 'stage' }
          : undefined;
      } },
    };
    const service = new DatabaseCompactBlocksService(
      runtime as unknown as DatabaseCompactBlocksContext,
    );
    await expect(service.compactBlocks(true)).rejects.toBe(failure);
    expect(recoverCompactionState).toHaveBeenCalledWith(state);
    expect(releaseCommitGate).toHaveBeenCalledOnce();
    expect(discardPreparedReplacement).toHaveBeenCalledTimes(
      journal === 'absent' ? 1 : 0,
    );
  },
);
