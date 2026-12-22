import type { DatabaseHeadStateContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type Sample } from '../../../model/sample.js';
import { HeadSampleStore } from '../../head-sample-store.js';
import { HeadSampleIndex } from '../../head-sample-index.js';
import { type PrometheusBlock } from '../../prometheus-block.js';
import { type MutableHeadState, type HeadSeries, headSampleIndexAtInline, headSampleIndexesInlineCount } from '../early.js';

export class DatabaseHeadStateService {
  constructor(private readonly runtime: DatabaseHeadStateContext) {}
  async snapshotWalSamples(
    store = this.runtime.state.walSamples,
    length = store.length,
    include: (sample: Sample) => boolean = () => true,
  ): Promise<Sample[]> {
    const samples: Sample[] = [];
    for (let index = 0; index < length; index += 1) {
      const sample = store.sampleAt(index)!;
      if (include(sample)) {
        samples.push(sample);
      }
      if ((index + 1) % 1_024 === 0) {
        await yieldToEventLoop();
      }
    }
    return samples;
  }

  async buildHeadState(
    blocks: readonly PrometheusBlock[],
    walSamples: Iterable<Sample>,
    snapshotLength?: number,
  ): Promise<MutableHeadState> {
    if (this.runtime.state.agentMode) {
      throw new Error('Agent head state cannot be rebuilt from block storage');
    }
    const state: MutableHeadState = {
      series: new Map(),
      labelIndex: new Map(),
      walSamples: new HeadSampleStore(),
      sampleCount: blocks.reduce(
        (total, block) => total + block.meta.stats.numSamples,
        0,
      ),
      indexPackedBackingBytes: 0,
    };
    let processedSamples = 0;
    if (walSamples instanceof HeadSampleStore) {
      const length = snapshotLength ?? walSamples.length;
      for (let index = 0; index < length; index += 1) {
        this.runtime.headInsert.insert(walSamples.sampleAt(index)!, state);
        processedSamples += 1;
        if (processedSamples % 1_024 === 0) {
          await yieldToEventLoop();
        }
      }
    } else {
      for (const sample of walSamples) {
        this.runtime.headInsert.insert(sample, state);
        processedSamples += 1;
        if (processedSamples % 1_024 === 0) {
          await yieldToEventLoop();
        }
      }
    }
    return state;
  }

  installHeadState(state: MutableHeadState): void {
    this.runtime.state.earliestTimestampValid = false;
    this.runtime.state.series = state.series;
    this.runtime.state.labelIndex = state.labelIndex;
    this.runtime.state.walSamples = state.walSamples;
    this.runtime.state.sampleCount = state.sampleCount;
    this.runtime.state.headIndexPackedBackingBytes =
      state.indexPackedBackingBytes;
    this.runtime.stats.invalidateTsdbStatus();
  }

  async rebuildFrom(
    blocks: readonly PrometheusBlock[],
    walSamples: Iterable<Sample>,
    appendGateHeld = false,
  ): Promise<void> {
    const sourceStore =
      walSamples instanceof HeadSampleStore ? walSamples : undefined;
    const sourceLength = sourceStore?.length;
    let state = await this.buildHeadState(blocks, walSamples, sourceLength);
    if (sourceStore && !appendGateHeld) {
      const appendGate = this.runtime.storageState.holdAppendQueue();
      try {
        await appendGate.preceding;
        if (this.runtime.state.walSamples !== sourceStore) {
          state = await this.buildHeadState(
            blocks,
            this.runtime.state.walSamples,
            this.runtime.state.walSamples.length,
          );
        } else {
          await this.appendNewHeadSamples(sourceStore, sourceLength!, state);
        }
        this.installHeadState(state);
      } finally {
        appendGate.release();
      }
      return;
    }
    this.installHeadState(state);
  }

  async appendNewHeadSamples(
    source: HeadSampleStore,
    start: number,
    state: MutableHeadState,
  ): Promise<void> {
    let processed = 0;
    for (let index = start; index < source.length; index += 1) {
      this.runtime.headInsert.insert(source.sampleAt(index)!, state);
      processed += 1;
      if (processed % 1_024 === 0) {
        await yieldToEventLoop();
      }
    }
  }

  enqueueBlockOperation<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.runtime.state.blockQueue.then(operation);
    this.runtime.state.blockQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  enqueueBlockOperationWithAppendGate<T>(
    operation: () => Promise<T> | T,
  ): Promise<T> {
    return this.enqueueBlockOperation(async () => {
      const appendGate = this.runtime.storageState.holdAppendQueue();
      try {
        await appendGate.preceding;
        if (this.runtime.state.compactionCommitRecoveryRequired) {
          throw new Error('TSDB compaction recovery is required before changing stored data');
        }
        return await operation();
      } finally {
        appendGate.release();
      }
    });
  }

  headSeriesSampleAt(
    series: HeadSeries,
    index: number,
    freezeSample = true,
  ): Sample | undefined {
    if (this.runtime.state.agentMode) {
      return index === 0 ? series.agentLatestSample : undefined;
    }
    const indexes = series.sampleIndexes;
    if (typeof indexes === 'number') {
      if (index !== 0) {
        return undefined;
      }
      return freezeSample
        ? series.store.sampleAt(indexes)
        : series.store.sampleAtForQuery(indexes);
    }
    if (indexes === undefined) {
      return undefined;
    }
    let sampleIndex: number | undefined;
    if (Array.isArray(indexes)) {
      sampleIndex = indexes[index];
    } else if (indexes instanceof HeadSampleIndex) {
      sampleIndex = indexes.sampleIndexAt(index);
    } else {
      sampleIndex = headSampleIndexAtInline(indexes, index);
    }
    if (sampleIndex === undefined) {
      return undefined;
    }
    return freezeSample
      ? series.store.sampleAt(sampleIndex)
      : series.store.sampleAtForQuery(sampleIndex);
  }

  headSeriesTimestampAt(series: HeadSeries, index: number): number | undefined {
    if (this.runtime.state.agentMode) {
      return index === 0 ? series.agentLatestSample?.timestamp : undefined;
    }
    const indexes = series.sampleIndexes;
    if (typeof indexes === 'number') {
      return index === 0 ? series.store.timestampAt(indexes) : undefined;
    }
    if (indexes === undefined) {
      return;
    }
    let sampleIndex: number | undefined;
    if (Array.isArray(indexes)) {
      sampleIndex = indexes[index];
    } else if (indexes instanceof HeadSampleIndex) {
      sampleIndex = indexes.sampleIndexAt(index);
    } else {
      sampleIndex = headSampleIndexAtInline(indexes, index);
    }
    return sampleIndex === undefined
      ? undefined
      : series.store.timestampAt(sampleIndex);
  }

  headSeriesSampleCount(series: HeadSeries): number {
    if (this.runtime.state.agentMode) {
      return Number(series.agentLatestSample !== undefined);
    }
    const indexes = series.sampleIndexes;
    if (typeof indexes === 'number') {
      return 1;
    }
    if (indexes === undefined) {
      return 0;
    }
    if (Array.isArray(indexes) || indexes instanceof HeadSampleIndex) {
      return indexes.length;
    }
    return headSampleIndexesInlineCount(indexes);
  }

  lowerBoundHeadSeries(series: HeadSeries, timestamp: number): number {
    if (this.runtime.state.agentMode) {
      return series.agentLatestSample &&
        series.agentLatestSample.timestamp >= timestamp
        ? 0
        : this.headSeriesSampleCount(series);
    }
    const indexes = series.sampleIndexes;
    if (indexes === undefined) {
      return 0;
    }
    if (typeof indexes === 'number') {
      return series.store.timestampAt(indexes)! < timestamp ? 1 : 0;
    }
    if (indexes instanceof HeadSampleIndex) {
      return indexes.lowerBound(timestamp);
    }
    if (!Array.isArray(indexes)) {
      const count = headSampleIndexesInlineCount(indexes);
      for (let index = 0; index < count; index += 1) {
        const sampleIndex = headSampleIndexAtInline(indexes, index)!;
        if (series.store.timestampAt(sampleIndex)! >= timestamp) {
          return index;
        }
      }
      return count;
    }
    let low = 0;
    let high = indexes.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const sampleIndex = indexes[middle]!;
      const sampleTimestamp = series.store.timestampAt(sampleIndex)!;
      if (sampleTimestamp < timestamp) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low;
  }

  latestHeadSeriesTimestamp(series: HeadSeries): number | undefined {
    return this.headSeriesTimestampAt(
      series,
      this.headSeriesSampleCount(series) - 1,
    );
  }
}
