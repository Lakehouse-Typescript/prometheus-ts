import type { DatabaseCompactCommitContext } from '../runtime.js';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Sample } from '../../../model/sample.js';
import { compactionSampleKey, type CompactionSampleKey } from '../compaction-helpers.js';
import type { BlockCompactionState } from '../compaction-state.js';
import type { PrometheusBlock } from '../../prometheus-block.js';

export class DatabaseCompactCommitService {
  constructor(private readonly runtime: DatabaseCompactCommitContext) {}
  async commitCompactionState(state: BlockCompactionState): Promise<readonly PrometheusBlock[]> {
    const gate = this.runtime.storageState.holdAppendQueue();
    state.releaseCommitGate = gate.release;
    await gate.preceding;
    const currentWalSamples = this.runtime.state.walSamples;
    const currentWalPreservesSnapshot = currentWalSamples === state.walSamplesReference
      && currentWalSamples.length >= state.walSamplesStagedThroughLength;
    const firstUnseenIndex = currentWalPreservesSnapshot ? state.walSamplesStagedThroughLength : 0;
    const catchupSamples = await this.retainCurrentWalSamples(state, currentWalSamples, firstUnseenIndex);
    state.walSampleIndexByKeyAtSnapshot.clear();
    state.retainedCatchupKeys.clear();
    const replacementNeeded = await this.isWalReplacementNeeded(state, currentWalSamples, currentWalPreservesSnapshot);
    if (!replacementNeeded && state.createdBlocks.length === 0 && state.directoriesToRemove.length === 0) {
      await this.finishNoopCompaction(state);
      return Object.freeze([]);
    }
    if (replacementNeeded) {await this.commitWalReplacement(state, catchupSamples);}
    await this.installCompactionState(state);
    await this.removeObsoleteDirectories(state);
    if (state.sizeExpiredBlocks.length > 0) {this.runtime.state.sizeRetentionsTotal += 1;}
    await this.clearDeletionJournal(state);
    this.scheduleCompactionAfterCommit(state);
    return Object.freeze(state.createdBlocks);
  }

  async retainCurrentWalSamples(
    state: BlockCompactionState,
    currentWalSamples: typeof this.runtime.state.walSamples,
    firstUnseenIndex: number,
  ): Promise<Sample[]> {
    const retainedAfterSnapshot: Sample[] = [];
    for (let index = firstUnseenIndex; index < currentWalSamples.length; index += 1) {
      this.runtime.compactWal.retainNewWalSample(state, currentWalSamples.sampleAt(index)!, retainedAfterSnapshot);
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    return retainedAfterSnapshot;
  }

  async isWalReplacementNeeded(
    state: BlockCompactionState,
    currentWalSamples: typeof this.runtime.state.walSamples,
    currentWalPreservesSnapshot: boolean,
  ): Promise<boolean> {
    let needed = this.runtime.state.exemplarCheckpointNeeded
      || this.runtime.state.walCheckpointNeeded
      || state.walSnapshotReplacementNeeded
      || currentWalSamples.length !== state.retainedWalSamples.length;
    if (needed || currentWalPreservesSnapshot) {return needed;}
    needed = await this.hasWalKeyMismatch(state, currentWalSamples);
    return needed;
  }

  async hasWalKeyMismatch(
    state: BlockCompactionState,
    currentWalSamples: typeof this.runtime.state.walSamples,
  ): Promise<boolean> {
    const retainedKeys = new Set<CompactionSampleKey>();
    for (const sample of state.retainedWalSamples) {
      retainedKeys.add(compactionSampleKey(sample, state.walSamplesReference));
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    const currentKeys = new Set<CompactionSampleKey>();
    for (const sample of currentWalSamples) {
      currentKeys.add(compactionSampleKey(sample, state.walSamplesReference));
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    if (currentKeys.size !== retainedKeys.size) {return true;}
    for (const key of currentKeys) {
      if (state.shouldYield()) {await yieldToEventLoop();}
      if (!retainedKeys.has(key)) {return true;}
    }
    return false;
  }

  async finishNoopCompaction(state: BlockCompactionState): Promise<void> {
    if (this.runtime.state.deletions.length > 0 && !state.hasRetainedBlockedBlocks) {
      await this.runtime.headState.rebuildFrom(this.runtime.state.blocks, this.runtime.state.walSamples, true);
      await this.runtime.storageState.writeDeletionJournal([]);
      this.runtime.state.deletions = [];
    }
    this.scheduleCompactionAfterCommit(state);
  }

  async commitWalReplacement(state: BlockCompactionState, catchupSamples: readonly Sample[]): Promise<void> {
    if (state.preparedWalReplacement !== undefined) {
      const metadataDelta = this.runtime.headRead.allMetricMetadataRecords().filter((entry) =>
        !state.preparedWalMetadataKeys.has(this.runtime.headRead.metricMetadataKey(entry)));
      const replacement = state.preparedWalReplacement;
      await this.runtime.state.wal.appendPreparedReplacement(
        replacement,
        catchupSamples,
        this.runtime.headRead.exemplarValues(),
        metadataDelta,
      );
      await this.runtime.state.wal.commitPreparedReplacement(replacement);
      state.preparedWalReplacement = undefined;
    } else {
      await this.runtime.state.wal.replace(state.retainedWalSamples, this.runtime.headRead.exemplarValues(), this.runtime.headRead.allMetricMetadataRecords());
    }
    this.runtime.state.exemplarCheckpointNeeded = false;
    this.runtime.state.walCheckpointNeeded = false;
  }

  async installCompactionState(state: BlockCompactionState): Promise<void> {
    if (!state.preparedHeadState || !state.preparedBlockState) {
      throw new Error('Missing prepared TSDB state during compaction');
    }
    this.runtime.storageState.installBlockState(state.preparedBlockState);
    this.runtime.headState.installHeadState(state.preparedHeadState);
    state.stateCommitted = true;
    state.releaseCommitGate?.();
    state.releaseCommitGate = undefined;
  }

  async removeObsoleteDirectories(state: BlockCompactionState): Promise<void> {
    const cleanup = await Promise.allSettled(state.directoriesToRemove.map((directory) =>
      this.runtime.storageState.removeObsoleteBlockPath(directory)));
    const errors = cleanup.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length > 0) {throw new AggregateError(errors, 'Unable to remove obsolete TSDB blocks');}
    const hasDataDirectories = state.directoriesToRemove.some((directory) =>
      /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(basename(directory)));
    if (!hasDataDirectories) {return;}
    const directory = await open(this.runtime.state.blockDirectory, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  async clearDeletionJournal(state: BlockCompactionState): Promise<void> {
    if (this.runtime.state.deletions.length === 0 || state.hasRetainedBlockedBlocks) {return;}
    const gate = this.runtime.storageState.holdAppendQueue();
    try {
      await gate.preceding;
      await this.runtime.storageState.writeDeletionJournal([]);
      this.runtime.state.deletions = [];
    } finally {
      gate.release();
    }
  }

  scheduleCompactionAfterCommit(state: BlockCompactionState): void {
    this.runtime.state.maintenanceNeeded = false;
    const latestTimestamp = this.runtime.state.latestTimestamp ?? state.latestTimestamp;
    if (latestTimestamp === undefined) {
      this.runtime.state.nextCompactionBoundary = undefined;
      return;
    }
    this.runtime.storageState.scheduleNextCompactionBoundary(latestTimestamp);
    const safeTimestamp = latestTimestamp - this.runtime.state.outOfOrderTimeWindowMs;
    this.runtime.state.maintenanceNeeded = Number.isSafeInteger(safeTimestamp)
      && state.earliestRetainedWalBlockEnd !== undefined
      && state.earliestRetainedWalBlockEnd <= safeTimestamp;
  }

  async recoverCompactionState(state: BlockCompactionState): Promise<void> {
    const recoveryGate = state.releaseCommitGate ? undefined : this.runtime.storageState.holdAppendQueue();
    try {
      if (recoveryGate) {await recoveryGate.preceding;}
      const blocks = await this.runtime.storageState.readBlocks();
      const head = await this.runtime.headState.buildHeadState(blocks, this.runtime.state.walSamples, this.runtime.state.walSamples.length);
      await this.runtime.storageState.setBlocks(blocks, { rebuildBlockSeriesFingerprints: true });
      this.runtime.headState.installHeadState(head);
    } catch {
      return;
    } finally {
      recoveryGate?.release();
    }
  }
}
