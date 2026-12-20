import type { DatabaseHeadInsertContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsFingerprint } from '../../../model/labels.js';
import { samplesEqual, type Sample } from '../../../model/sample.js';
import { HeadSampleIndex } from '../../head-sample-index.js';
import type { HeadSampleStore } from '../../head-sample-store.js';
import { subtractTimestampWindow } from '../bounded-set.js';
import { DuplicateSampleError, OutOfOrderSampleError } from '../options.js';
import {
  agentSampleFingerprint,
  withSharedSeriesLabels,
  agentBucketStart,
} from '../compaction-helpers.js';
import {
  type HeadSeries,
  type MutableHeadState,
  headSampleIndexesInlineCount,
  headSampleIndexAtInline,
  createInlineHeadSampleIndexes,
} from '../early.js';

type BatchValidationState = {
  accepted: Sample[];
  fingerprints: string[];
  latestBySeries: Map<string, number>;
  stagedBySeries: Map<string, Sample | Map<number, Sample>>;
  headMinimumValidTimestamp: number;
  oldestOutOfOrderTimestamp: number | undefined;
  latestTimestamp: number | undefined;
};

export class DatabaseHeadInsertService {
  constructor(private readonly runtime: DatabaseHeadInsertContext) {}
  async validateBatch(
    samples: readonly Readonly<{ sample: Sample; bestEffort: boolean }>[],
  ): Promise<Readonly<{ samples: Sample[]; fingerprints: string[] }>> {
    return this.validateBatchInto(samples, this.createBatchValidationState());
  }

  async validateBatchInto(
    samples: readonly Readonly<{ sample: Sample; bestEffort: boolean }>[],
    state: BatchValidationState,
  ): Promise<Readonly<{ samples: Sample[]; fingerprints: string[] }>> {
    const start = state.accepted.length;
    const previous = new Map<
      string,
      {
        latest: number | undefined;
        staged: Sample | Map<number, Sample> | undefined;
      }
    >();
    try {
      for (let index = 0; index < samples.length; index += 1) {
        if (index > 0 && index % 1_024 === 0) {
          await yieldToEventLoop();
        }
        const candidate = samples[index]!;
        const key = labelsFingerprint(candidate.sample.labels);
        if (!previous.has(key)) {
          const staged = state.stagedBySeries.get(key);
          previous.set(key, {
            latest: state.latestBySeries.get(key),
            staged: staged instanceof Map ? new Map(staged) : staged,
          });
        }
        this.validateBatchCandidate(candidate, state);
      }
      return Object.freeze({
        samples: state.accepted.slice(start),
        fingerprints: state.fingerprints.slice(start),
      });
    } catch (error) {
      state.accepted.length = start;
      state.fingerprints.length = start;
      for (const [key, { latest, staged }] of previous) {
        if (latest === undefined) {
          state.latestBySeries.delete(key);
        } else {
          state.latestBySeries.set(key, latest);
        }
        if (staged === undefined) {
          state.stagedBySeries.delete(key);
        } else {
          state.stagedBySeries.set(key, staged);
        }
      }
      throw error;
    }
  }

  createBatchValidationState(): BatchValidationState {
    const latestTimestamp = this.runtime.state.latestTimestamp;
    return {
      accepted: [],
      fingerprints: [],
      latestBySeries: new Map(),
      stagedBySeries: new Map(),
      headMinimumValidTimestamp:
        latestTimestamp === undefined
          ? this.runtime.state.minimumValidTimestamp
          : Math.max(
              this.runtime.state.minimumValidTimestamp,
              subtractTimestampWindow(
                latestTimestamp,
                Math.floor(this.runtime.state.blockDurationMs / 2),
              ),
            ),
      oldestOutOfOrderTimestamp:
        latestTimestamp === undefined ||
        this.runtime.state.outOfOrderTimeWindowMs === 0
          ? undefined
          : subtractTimestampWindow(
              latestTimestamp,
              this.runtime.state.outOfOrderTimeWindowMs,
            ),
      latestTimestamp,
    };
  }

  advanceBatchValidation(
    state: BatchValidationState,
    samples: readonly Sample[],
  ): void {
    for (const sample of samples) {
      if (
        state.latestTimestamp === undefined ||
        sample.timestamp > state.latestTimestamp
      ) {
        state.latestTimestamp = sample.timestamp;
      }
    }
    if (state.latestTimestamp === undefined) {
      return;
    }
    state.headMinimumValidTimestamp = Math.max(
      this.runtime.state.minimumValidTimestamp,
      subtractTimestampWindow(
        state.latestTimestamp,
        Math.floor(this.runtime.state.blockDurationMs / 2),
      ),
    );
    state.oldestOutOfOrderTimestamp =
      this.runtime.state.outOfOrderTimeWindowMs === 0
        ? undefined
        : subtractTimestampWindow(
            state.latestTimestamp,
            this.runtime.state.outOfOrderTimeWindowMs,
          );
  }

  validateBatchCandidate(
    candidate: Readonly<{ sample: Sample; bestEffort: boolean }>,
    state: BatchValidationState,
  ): void {
    const { sample } = candidate;
    if (this.runtime.storageState.isDeleted(sample)) {
      return;
    }
    const key = labelsFingerprint(sample.labels);
    const series = this.runtime.state.series.get(key);
    const latest =
      state.latestBySeries.get(key) ??
      (series
        ? this.runtime.headState.latestHeadSeriesTimestamp(series)
        : undefined);
    const staged = state.stagedBySeries.get(key);
    const existing = this.existingSampleAtTime(
      series,
      staged,
      sample.timestamp,
    );
    if (
      existing &&
      this.skipOrThrowDuplicate(sample, existing, candidate.bestEffort)
    ) {
      return;
    }
    const knownFingerprint = this.runtime.state.agentMode
      ? this.runtime.state.agentSampleHashesBySeries
          .get(key)
          ?.get(sample.timestamp)
      : undefined;
    if (
      knownFingerprint !== undefined &&
      this.skipOrThrowDuplicateFingerprint(
        sample,
        knownFingerprint,
        candidate.bestEffort,
      )
    ) {
      return;
    }
    if (
      !this.validateBatchTimestamp(sample, latest, state, candidate.bestEffort)
    ) {
      return;
    }
    if (latest === undefined || sample.timestamp >= latest) {
      state.latestBySeries.set(key, sample.timestamp);
    }
    if (staged instanceof Map) {
      staged.set(sample.timestamp, sample);
    } else if (staged) {
      state.stagedBySeries.set(
        key,
        new Map([
          [staged.timestamp, staged],
          [sample.timestamp, sample],
        ]),
      );
    } else {
      state.stagedBySeries.set(key, sample);
    }
    state.accepted.push(sample);
    state.fingerprints.push(key);
  }

  existingSampleAtTime(
    series: HeadSeries | undefined,
    staged: Sample | Map<number, Sample> | undefined,
    timestamp: number,
  ): Sample | undefined {
    let stagedSample: Sample | undefined;
    if (staged instanceof Map) {
      stagedSample = staged.get(timestamp);
    } else if (staged?.timestamp === timestamp) {
      stagedSample = staged;
    }
    if (stagedSample || !series || this.runtime.state.agentMode) {
      return stagedSample;
    }
    const index = this.runtime.headState.lowerBoundHeadSeries(
      series,
      timestamp,
    );
    return this.runtime.headState.headSeriesTimestampAt(series, index) ===
      timestamp
      ? this.runtime.headState.headSeriesSampleAt(series, index, false)
      : undefined;
  }

  skipOrThrowDuplicate(
    sample: Sample,
    existing: Sample,
    bestEffort: boolean,
  ): boolean {
    if (samplesEqual(existing, sample) || bestEffort) {
      return true;
    }
    throw new DuplicateSampleError(sample);
  }

  skipOrThrowDuplicateFingerprint(
    sample: Sample,
    knownFingerprint: string,
    bestEffort: boolean,
  ): boolean {
    if (knownFingerprint === agentSampleFingerprint(sample) || bestEffort) {
      return true;
    }
    throw new DuplicateSampleError(sample);
  }

  validateBatchTimestamp(
    sample: Sample,
    latest: number | undefined,
    state: BatchValidationState,
    bestEffort: boolean,
  ): boolean {
    const withinWindow =
      state.oldestOutOfOrderTimestamp !== undefined &&
      sample.timestamp >= state.oldestOutOfOrderTimestamp;
    if (sample.timestamp < state.headMinimumValidTimestamp && !withinWindow) {
      if (bestEffort) {
        return false;
      }
      throw new OutOfOrderSampleError(
        sample,
        Math.max(
          latest ?? Number.MIN_SAFE_INTEGER,
          this.runtime.state.latestTimestamp ?? Number.MIN_SAFE_INTEGER,
          this.runtime.state.minimumValidTimestamp,
        ),
      );
    }
    if (latest === undefined || sample.timestamp >= latest) {
      return true;
    }
    if (
      this.runtime.state.outOfOrderTimeWindowMs > 0 &&
      latest - sample.timestamp <= this.runtime.state.outOfOrderTimeWindowMs
    ) {
      return true;
    }
    if (bestEffort) {
      return false;
    }
    throw new OutOfOrderSampleError(sample, latest);
  }

  shareSeriesLabels(
    sample: Sample,
    key = labelsFingerprint(sample.labels),
  ): Sample {
    const labels = this.runtime.state.series.get(key)?.labels ?? sample.labels;
    return withSharedSeriesLabels(sample, labels);
  }

  insert(
    sample: Sample,
    state?: MutableHeadState,
    preloadedSampleIndex?: number,
    fingerprint?: string,
    validated = false,
  ): Sample {
    if (!validated && this.runtime.storageState.isDeleted(sample)) {
      return sample;
    }
    const key = fingerprint ?? labelsFingerprint(sample.labels);
    const headSeries = state?.series ?? this.runtime.state.series;
    const headLabelIndex = state?.labelIndex ?? this.runtime.state.labelIndex;
    const headWalSamples = state?.walSamples ?? this.runtime.state.walSamples;
    const series = this.getOrCreateHeadSeries(
      sample,
      key,
      headSeries,
      headLabelIndex,
      headWalSamples,
    );
    const storedSample = withSharedSeriesLabels(sample, series.labels);
    if (this.runtime.state.agentMode) {
      return this.insertAgentSample(storedSample, key, series, state);
    }
    return this.insertIndexedSample(
      storedSample,
      key,
      series,
      headWalSamples,
      state,
      preloadedSampleIndex,
    );
  }

  getOrCreateHeadSeries(
    sample: Sample,
    key: string,
    seriesByKey: Map<string, HeadSeries>,
    labelIndex: Map<string, Map<string, Set<string>>>,
    store: HeadSampleStore,
  ): HeadSeries {
    let series = seriesByKey.get(key);
    if (series) {
      return series;
    }
    series = { labels: sample.labels, sampleIndexes: undefined, store };
    seriesByKey.set(key, series);
    this.addHeadSeriesToLabelIndex(sample, key, labelIndex);
    return series;
  }

  addHeadSeriesToLabelIndex(
    sample: Sample,
    key: string,
    labelIndex: Map<string, Map<string, Set<string>>>,
  ): void {
    for (const { name, value } of sample.labels) {
      const byValue = labelIndex.get(name) ?? new Map<string, Set<string>>();
      const keys = byValue.get(value) ?? new Set<string>();
      keys.add(key);
      byValue.set(value, keys);
      labelIndex.set(name, byValue);
    }
  }

  insertAgentSample(
    sample: Sample,
    key: string,
    series: HeadSeries,
    state: MutableHeadState | undefined,
  ): Sample {
    if (state) {
      throw new Error('Agent head state cannot be rebuilt from WAL samples');
    }
    const newestSample = series.agentLatestSample;
    const oldestTrackedTimestamp =
      newestSample === undefined
        ? Number.MIN_SAFE_INTEGER
        : newestSample.timestamp - this.runtime.state.outOfOrderTimeWindowMs;
    const trackFingerprint =
      newestSample === undefined ||
      !Number.isSafeInteger(oldestTrackedTimestamp) ||
      sample.timestamp >= oldestTrackedTimestamp;
    const fingerprint = trackFingerprint
      ? agentSampleFingerprint(sample)
      : undefined;
    const knownSamples = this.runtime.state.agentSampleHashesBySeries.get(key);
    const existingFingerprint = trackFingerprint
      ? knownSamples?.get(sample.timestamp)
      : undefined;
    if (existingFingerprint !== undefined) {
      if (existingFingerprint !== fingerprint) {
        throw new DuplicateSampleError(sample);
      }
      return sample;
    }
    const trackedSamples = this.trackAgentFingerprint(
      key,
      knownSamples,
      trackFingerprint,
      sample,
      fingerprint,
    );
    this.recordAgentSample(sample, series);
    this.pruneAgentFingerprints(
      trackedSamples,
      series.agentLatestSample!.timestamp,
    );
    return sample;
  }

  trackAgentFingerprint(
    key: string,
    existing: Map<number, string> | undefined,
    shouldTrack: boolean,
    sample: Sample,
    fingerprint: string | undefined,
  ): Map<number, string> | undefined {
    let tracked = existing;
    if (!tracked && shouldTrack) {
      tracked = new Map();
      this.runtime.state.agentSampleHashesBySeries.set(key, tracked);
    }
    if (fingerprint !== undefined) {
      tracked?.set(sample.timestamp, fingerprint);
    }
    return tracked;
  }

  recordAgentSample(sample: Sample, series: HeadSeries): void {
    if (
      !series.agentLatestSample ||
      sample.timestamp > series.agentLatestSample.timestamp
    ) {
      series.agentLatestSample = sample;
    }
    this.runtime.state.agentSampleCount += 1;
    this.runtime.state.sampleCount = this.runtime.state.agentSampleCount;
    const bucketStart = agentBucketStart(sample.timestamp);
    const bucket = this.runtime.state.agentBucketStats.get(bucketStart) ?? {
      samples: 0,
      minTime: sample.timestamp,
      maxTime: sample.timestamp,
    };
    bucket.samples += 1;
    bucket.minTime = Math.min(bucket.minTime, sample.timestamp);
    bucket.maxTime = Math.max(bucket.maxTime, sample.timestamp);
    this.runtime.state.agentBucketStats.set(bucketStart, bucket);
    this.runtime.state.agentMinTimestamp =
      this.runtime.state.agentMinTimestamp === undefined
        ? sample.timestamp
        : Math.min(this.runtime.state.agentMinTimestamp, sample.timestamp);
    this.runtime.state.agentMaxTimestamp =
      this.runtime.state.agentMaxTimestamp === undefined
        ? sample.timestamp
        : Math.max(this.runtime.state.agentMaxTimestamp, sample.timestamp);
  }

  pruneAgentFingerprints(
    tracked: Map<number, string> | undefined,
    newestTimestamp: number,
  ): void {
    const oldestTimestamp =
      newestTimestamp - this.runtime.state.outOfOrderTimeWindowMs;
    if (!Number.isSafeInteger(oldestTimestamp) || !tracked) {
      return;
    }
    for (const timestamp of tracked.keys()) {
      if (timestamp < oldestTimestamp) {
        tracked.delete(timestamp);
      }
    }
  }

  insertIndexedSample(
    sample: Sample,
    key: string,
    series: HeadSeries,
    store: HeadSampleStore,
    state: MutableHeadState | undefined,
    preloadedSampleIndex: number | undefined,
  ): Sample {
    const count = this.runtime.headState.headSeriesSampleCount(series);
    const latest = this.runtime.headState.headSeriesTimestampAt(
      series, count - 1,
    );
    const position =
      latest !== undefined && sample.timestamp > latest
        ? count
        : this.runtime.headState.lowerBoundHeadSeries(series, sample.timestamp);
    if (
      position < count &&
      this.runtime.headState.headSeriesTimestampAt(series, position) ===
        sample.timestamp
    ) {
      const existing = this.runtime.headState.headSeriesSampleAt(
        series, position,
      )!;
      return this.keepExistingSample(
        existing,
        sample,
        key,
        store,
        preloadedSampleIndex,
      );
    }
    const bytesBefore =
      series.sampleIndexes instanceof HeadSampleIndex
        ? series.sampleIndexes.packedBackingBytes
        : 0;
    const sampleIndex = preloadedSampleIndex ?? store.append(sample, key);
    this.insertHeadSampleIndex(series, sampleIndex, position, sample.timestamp);
    const bytesAfter =
      series.sampleIndexes instanceof HeadSampleIndex
        ? series.sampleIndexes.packedBackingBytes
        : 0;
    if (state) {
      state.indexPackedBackingBytes += bytesAfter - bytesBefore;
      state.sampleCount += 1;
    } else {
      this.runtime.state.headIndexPackedBackingBytes +=
        bytesAfter - bytesBefore;
      this.runtime.state.sampleCount += 1;
    }
    return sample;
  }

  keepExistingSample(
    existing: Sample,
    sample: Sample,
    key: string,
    store: HeadSampleStore,
    preloadedSampleIndex: number | undefined,
  ): Sample {
    if (!samplesEqual(existing, sample)) {
      throw new DuplicateSampleError(sample);
    }
    if (preloadedSampleIndex === undefined) {
      store.append(existing, key);
    }
    return existing;
  }

  insertHeadSampleIndex(
    series: HeadSeries,
    sampleIndex: number,
    position: number,
    timestamp: number,
  ): void {
    const indexes = series.sampleIndexes;
    if (indexes === undefined) {
      series.sampleIndexes = sampleIndex;
      return;
    }
    if (typeof indexes === 'number') {
      series.sampleIndexes = Object.freeze(
        position === 0
          ? { first: sampleIndex, second: indexes }
          : { first: indexes, second: sampleIndex },
      );
      return;
    }
    if (indexes instanceof HeadSampleIndex) {
      indexes.insert(position, sampleIndex, timestamp);
      return;
    }
    if (!Array.isArray(indexes)) {
      series.sampleIndexes = this.insertInlineSampleIndex(
        indexes,
        sampleIndex,
        position,
      );
      return;
    }
    if (indexes.length < HeadSampleIndex.pageSize) {
      indexes.splice(position, 0, sampleIndex);
      return;
    }
    const compressed = new HeadSampleIndex(series.store, indexes);
    series.sampleIndexes = compressed;
    compressed.insert(position, sampleIndex, timestamp);
  }

  insertInlineSampleIndex(
    indexes: Exclude<
      NonNullable<HeadSeries['sampleIndexes']>,
      number | number[] | HeadSampleIndex
    >,
    sampleIndex: number,
    position: number,
  ): HeadSeries['sampleIndexes'] {
    const count = headSampleIndexesInlineCount(indexes);
    const values = new Array<number>(count + 1);
    for (
      let nextIndex = 0, previousIndex = 0;
      nextIndex < values.length;
      nextIndex += 1
    ) {
      values[nextIndex] =
        nextIndex === position
          ? sampleIndex
          : headSampleIndexAtInline(indexes, previousIndex++)!;
    }
    return createInlineHeadSampleIndexes(values);
  }
}
