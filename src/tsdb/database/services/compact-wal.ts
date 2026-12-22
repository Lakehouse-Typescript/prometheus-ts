import type { DatabaseCompactWalContext } from '../runtime.js';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Sample } from '../../../model/sample.js';
import { blockTimeRange, compactionSampleKey, seriesTimestampKey, type CompactionSampleKey } from '../compaction-helpers.js';
import { hasBlockUlidIn, isInterruptedBlockDirectory } from '../early.js';
import type { BlockCompactionState } from '../compaction-state.js';

export class DatabaseCompactWalService {
  constructor(private readonly runtime: DatabaseCompactWalContext) {}
  async prepareWalRetentionState(state: BlockCompactionState): Promise<void> {
    await this.collectRetainedSnapshotWalSamples(state);
    state.walSnapshotReplacementNeeded = await this.needsWalSnapshotReplacement(state);
    await this.prepareWalReplacementAndHeadStates(state);
  }

  async collectRetainedSnapshotWalSamples(state: BlockCompactionState): Promise<void> {
    for (let slot = 0; slot < state.compactionSampleIndexes.length; slot += 1) {
      const sampleIndex = state.compactionSampleIndexes[slot]!;
      const seriesId = state.walSamplesReference.seriesIdAt(sampleIndex);
      if (seriesId === undefined) {throw new Error(`Missing TSDB head series ID for sample ${sampleIndex}`);}
      const timestamp = state.walSamplesReference.timestampAt(sampleIndex)!;
      if (state.shouldYield()) {await yieldToEventLoop();}
      const range = blockTimeRange(timestamp, this.runtime.state.blockDurationMs);
      if (this.isBeforeRetentionCutoff(state, range)) {continue;}
      const createdHeadBlock = range
        && state.createdHeadSamples?.[sampleIndex] === 1
        ? state.createdHeadBlocksByMinTime.get(range.minTime)
        : undefined;
      if (createdHeadBlock && (state.retainedBlockUlids.has(createdHeadBlock)
        || state.sizeExpiredBlockUlids.has(createdHeadBlock))) {continue;}
      const key = seriesTimestampKey(seriesId, timestamp);
      if (state.sizeExpiredBlockUlids.size > 0 && this.isInSizeExpiredBlock(state, key)) {continue;}
      if (this.isInRetainedBlock(state, key)) {continue;}
      state.retainedSnapshotSlots[slot] = 1;
      state.retainedSnapshotSampleCount += 1;
      this.retainWalSample(state, state.walSamplesReference.sampleAt(sampleIndex)!, range);
    }
    state.blockUlidsBySampleKey.clear();
  }

  isInRetainedBlock(state: BlockCompactionState, key: CompactionSampleKey): boolean {
    return this.hasBlockInSet(state, key, state.retainedBlockUlids);
  }

  isInSizeExpiredBlock(state: BlockCompactionState, key: CompactionSampleKey): boolean {
    return this.hasBlockInSet(state, key, state.sizeExpiredBlockUlids);
  }

  hasBlockInSet(state: BlockCompactionState, key: CompactionSampleKey, ulids: ReadonlySet<string>): boolean {
    return hasBlockUlidIn(state.blockUlidsBySampleKey.get(key), ulids);
  }

  isBeforeRetentionCutoff(
    state: BlockCompactionState,
    range: Readonly<{ minTime: number; maxTime: number }> | undefined,
  ): boolean {
    return state.effectiveRetentionCutoff !== undefined
      && range !== undefined
      && range.maxTime <= state.effectiveRetentionCutoff;
  }

  retainWalSample(
    state: BlockCompactionState,
    sample: Sample,
    range: Readonly<{ minTime: number; maxTime: number }> | undefined,
  ): void {
    state.retainedWalSamples.push(sample);
    if (range && !state.blockedRetainedWindows.has(range.minTime)
      && (state.earliestRetainedWalBlockEnd === undefined || range.maxTime < state.earliestRetainedWalBlockEnd)) {
      state.earliestRetainedWalBlockEnd = range.maxTime;
    }
  }

  async needsWalSnapshotReplacement(state: BlockCompactionState): Promise<boolean> {
    let needed = state.walSamplesSnapshotLength !== state.retainedWalSamples.length
      || state.walSampleIndexByKeyAtSnapshot.size !== state.retainedSnapshotSampleCount;
    if (needed) {return true;}
    for (const slot of state.walSampleIndexByKeyAtSnapshot.scanValues()) {
      if (state.shouldYield()) {await yieldToEventLoop();}
      if (slot === null) {continue;}
      if (slot !== undefined && state.retainedSnapshotSlots[slot] === 1) {continue;}
      needed = true;
      break;
    }
    return needed;
  }

  async prepareWalReplacementAndHeadStates(state: BlockCompactionState): Promise<void> {
    await this.findDirectoriesToRemove(state);
    if (state.walSnapshotReplacementNeeded || this.runtime.state.walCheckpointNeeded || this.runtime.state.exemplarCheckpointNeeded) {
      await this.prepareWalReplacement(state);
    }
    await this.stageAppendQueueCatchup(state);
    await this.prepareWalReplacementIfStillNeeded(state);
    state.preparedHeadState = await this.runtime.headState.buildHeadState(state.retainedBlocks, state.retainedWalSamples);
    state.preparedBlockState = await this.runtime.storageState.prepareBlockState(state.retainedBlocks);
  }

  async findDirectoriesToRemove(state: BlockCompactionState): Promise<void> {
    const entries = await readdir(this.runtime.state.blockDirectory, { withFileTypes: true });
    const knownObsoleteBlocks = state.existingBlocks
      .filter((block) => !state.retainedBlockUlids.has(block.meta.ulid))
      .map((block) => block.directory);
    const unretainedCreatedBlocks = state.createdBlocks
      .filter((block) => !state.retainedBlockUlids.has(block.meta.ulid))
      .map((block) => block.directory);
    const interruptedDirectories = entries
      .filter((entry) => entry.isDirectory() && isInterruptedBlockDirectory(entry.name))
      .map((entry) => join(this.runtime.state.blockDirectory, entry.name));
    state.directoriesToRemove = [...new Set([
      ...knownObsoleteBlocks,
      ...unretainedCreatedBlocks,
      ...interruptedDirectories,
    ])];
  }

  async prepareWalReplacement(state: BlockCompactionState): Promise<void> {
    const metadata = this.runtime.headRead.allMetricMetadataRecords();
    state.preparedWalMetadataKeys = new Set(metadata.map((entry) => this.runtime.headRead.metricMetadataKey(entry)));
    state.preparedWalReplacement = await this.runtime.state.wal.prepareReplacement(state.retainedWalSamples, metadata);
  }

  async stageAppendQueueCatchup(state: BlockCompactionState): Promise<void> {
    const gate = this.runtime.storageState.holdAppendQueue();
    let catchupWalSamples = state.walSamplesReference;
    let catchupWalSampleCount = state.walSamplesSnapshotLength;
    try {
      await gate.preceding;
      catchupWalSamples = this.runtime.state.walSamples;
      catchupWalSampleCount = catchupWalSamples.length;
    } finally {
      gate.release();
    }
    const preservesSnapshot = catchupWalSamples === state.walSamplesReference
      && catchupWalSampleCount >= state.walSamplesSnapshotLength;
    state.catchupPreservesSnapshot = preservesSnapshot;
    state.catchupWalSampleCount = catchupWalSampleCount;
    const startIndex = preservesSnapshot ? state.walSamplesSnapshotLength : 0;
    const stagedSamples = state.preparedWalReplacement === undefined ? undefined : [];
    for (let sampleIndex = startIndex; sampleIndex < catchupWalSampleCount; sampleIndex += 1) {
      this.retainNewWalSample(state, catchupWalSamples.sampleAt(sampleIndex)!, stagedSamples);
      if (state.shouldYield()) {await yieldToEventLoop();}
    }
    if (state.preparedWalReplacement !== undefined) {
      await this.runtime.state.wal.appendPreparedReplacement(state.preparedWalReplacement, stagedSamples!, [], []);
    }
    if (preservesSnapshot) {state.walSamplesStagedThroughLength = catchupWalSampleCount;}
  }

  retainNewWalSample(state: BlockCompactionState, sample: Sample, stagedSamples?: Sample[]): void {
    const key = compactionSampleKey(sample, state.walSamplesReference);
    if (
      (typeof key === 'bigint'
        && state.walSampleIndexByKeyAtSnapshot.has(
          key, state.compactionSampleIndexes,
        ))
      || state.retainedCatchupKeys.has(key)
    ) {return;}
    const range = blockTimeRange(sample.timestamp, this.runtime.state.blockDurationMs);
    if (this.isBeforeRetentionCutoff(state, range)) {return;}
    state.retainedCatchupKeys.add(key);
    this.retainWalSample(state, sample, range);
    if (state.preparedHeadState) {this.runtime.headInsert.insert(sample, state.preparedHeadState);}
    stagedSamples?.push(sample);
  }

  async prepareWalReplacementIfStillNeeded(state: BlockCompactionState): Promise<void> {
    const sampleCountChanged = state.catchupWalSampleCount !== state.retainedWalSamples.length;
    if (state.preparedWalReplacement !== undefined
      || (!state.walSnapshotReplacementNeeded && !this.runtime.state.walCheckpointNeeded && !this.runtime.state.exemplarCheckpointNeeded && !sampleCountChanged)) {
      return;
    }
    await this.prepareWalReplacement(state);
    if (state.catchupPreservesSnapshot) {state.walSamplesStagedThroughLength = state.catchupWalSampleCount;}
  }
}
