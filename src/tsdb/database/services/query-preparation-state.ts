import type { DatabaseQueryPreparationStateContext } from '../runtime.js';
import { isDeletedAt } from '../deletion-scope.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  compareLabelSets,
  labelsFingerprint,
  matchesLabels,
  type LabelMatcher,
  type Label,
} from '../../../model/labels.js';
import {
  isNativeHistogramSample,
  sampleReadUnits,
  type Sample,
  type TimeSeries,
} from '../../../model/sample.js';
import type {
  QueryExecutionContext,
  QuerySelectorRange,
} from '../../../storage/interfaces.js';
import {
  readPrometheusBlockSelections,
  type PrometheusBlock,
  type PrometheusBlockIndex,
  type PrometheusBlockSelector,
} from '../../prometheus-block.js';
import { sortByTimestamp, sortCooperatively } from '../../../util/sort.js';
import { lowerBound, type DeletionRecord } from '../options.js';
import type { HeadSeries, MutableSeries } from '../early.js';
import { estimateLabelSetBytes } from '../../../storage/query-memory.js';

export type PreparedQueryState = {
  context: QueryExecutionContext;
  selectors: readonly PrometheusBlockSelector[];
  deletionsSnapshot: DeletionRecord[];
  preparedByFingerprint: Map<string, MutableSeries>;
  // A single block can supply an ordered result without a fingerprint map.
  singleBlockSeries?: readonly MutableSeries[];
  seriesNeedingNormalization: Set<MutableSeries>;
  preparedSeriesByMatcherKey: Map<string, readonly MutableSeries[]>;
  preparedSeriesAreLabelOrdered: boolean;
  instantSampleCursors: WeakMap<
    MutableSeries,
    Readonly<{ timestamp: number; index: number }>
  >;
  checkHeadOrdering: boolean;
  pendingPreparationReservationUnits: number;
  pendingPreparedSeries: number;
  pendingPreparedSeriesBytes: number;
  preparedSampleUnits: number;
  processedSamples: number;
  processedSeries: number;
  hasNativeHistograms: boolean;
};

type BlockSnapshot = Readonly<{
  block: PrometheusBlock;
  index: PrometheusBlockIndex;
  selectors: readonly PrometheusBlockSelector[];
}>;

export class DatabaseQueryPreparationStateService {
  constructor(private readonly runtime: DatabaseQueryPreparationStateContext) {}
  createPreparedQueryState(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): PreparedQueryState {
    const hasDeletions = this.runtime.state.deletions.length > 0;
    const preparedSelectors = selectors.map((selector) => {
      this.runtime.storageState.validateRange({
        start: selector.start,
        end: selector.end,
      });
      return Object.freeze({
        matchers: selector.matchers,
        ranges: Object.freeze([
          { minTime: selector.start, maxTime: selector.end },
        ]),
        ...(!hasDeletions && selector.latestSampleOnly
          ? { latestSampleOnly: true } : {}),
      });
    });
    return {
      context,
      selectors: preparedSelectors,
      deletionsSnapshot: this.runtime.state.deletions,
      preparedByFingerprint: new Map(),
      seriesNeedingNormalization: new Set(),
      preparedSeriesByMatcherKey: new Map(),
      preparedSeriesAreLabelOrdered: false,
      instantSampleCursors: new WeakMap(),
      checkHeadOrdering: preparedSelectors.length > 1,
      pendingPreparationReservationUnits: 0,
      pendingPreparedSeries: 0,
      pendingPreparedSeriesBytes: 0,
      preparedSampleUnits: 0,
      processedSamples: 0,
      processedSeries: 0,
      hasNativeHistograms: false,
    };
  }

  async prepareHeadSamples(
    state: PreparedQueryState,
    orderedMatches?: readonly HeadSeries[],
  ): Promise<number> {
    let visitedSeries = 0;
    let nextYield = 4_096;
    let selectors = state.selectors;
    if (selectors.length > 1) {
      // Read full ranges by start time, then individual points by end time.
      // Keep the original selector order for block reads and matcher indexes.
      const ordered = [...selectors];
      await sortCooperatively(
        ordered, compareHeadSelectors, state.context.checkTimeout,
      );
      selectors = ordered;
    }
    for (const selector of selectors) {
      const range = selector.ranges[0]!;
      const matching = orderedMatches ??
        this.runtime.headRead.iterateMatchingSeries(
          selector.matchers,
          state.context,
        );
      for (const series of matching) {
        if (orderedMatches) {state.context.checkTimeout();}
        visitedSeries += 1;
        const pending = this.prepareHeadSeries(
          state,
          series,
          range.minTime,
          range.maxTime,
          selector.latestSampleOnly === true,
        );
        if (pending) {
          await pending;
        }
        if (state.processedSamples + visitedSeries >= nextYield) {
          state.context.checkTimeout();
          await yieldToEventLoop();
          state.context.checkTimeout();
          nextYield = state.processedSamples + visitedSeries + 4_096;
        }
      }
    }
    state.preparedSeriesAreLabelOrdered = orderedMatches !== undefined;
    return visitedSeries;
  }

  prepareHeadSeries(
    state: PreparedQueryState,
    series: HeadSeries,
    minTime: number,
    maxTime: number,
    latestSampleOnly = state.selectors[0]?.latestSampleOnly === true,
  ): Promise<void> | undefined {
    const count = this.runtime.headState.headSeriesSampleCount(series);
    if (count === 0) {return;}
    const key = labelsFingerprint(series.labels);
    const previous = state.selectors.length > 1
      ? state.preparedByFingerprint.get(key) : undefined;
    if (latestSampleOnly) {
      this.prepareLatestHeadSample(
        state, series, key, previous, count, minTime, maxTime,
      );
      return;
    }
    // Earlier ranges began at or before this one. Any overlap through
    // the last retained timestamp has already been read and reserved.
    const last = previous?.samples.at(-1);
    if (last && last.timestamp >= maxTime) {return;}
    const start = last ? Math.max(last.timestamp + 1, minTime) : minTime;
    const first = this.runtime.headState.lowerBoundHeadSeries(series, start);
    const finish = (selected: MutableSeries | undefined): void => {
      if (selected) {
        if (!state.preparedByFingerprint.has(key)) {
          this.recordPreparedSeries(state, series.labels);
        }
        state.preparedByFingerprint.set(key, selected);
      }
      state.processedSeries += 1;
    };
    if (count - first <= 256) {
      finish(
        this.collectSmallHeadSeriesSamples(
          state,
          series,
          key,
          first,
          count,
          maxTime,
        ),
      );
      return;
    }
    return this.collectHeadSeriesSamples(
      state,
      series,
      first,
      count,
      maxTime,
      undefined,
    ).then(finish);
  }

  private prepareLatestHeadSample(
    state: PreparedQueryState,
    series: HeadSeries,
    key: string,
    previous: MutableSeries | undefined,
    count: number,
    minTime: number,
    maxTime: number,
  ): void {
    const head = this.runtime.headState;
    let latest = count - 1;
    if (head.headSeriesTimestampAt(series, latest)! > maxTime) {
      latest = head.lowerBoundHeadSeries(series, maxTime + 1) - 1;
      if (latest < 0) {return;}
    }
    const sample = head.headSeriesSampleAt(series, latest, false)!;
    if (sample.timestamp < minTime || this.isQueryDeleted(state, sample)) {
      return;
    }
    if (!previous) {
      this.recordPreparedSeries(state, series.labels);
      this.recordPreparedSample(state, sample);
      state.preparedByFingerprint.set(key, {
        labels: series.labels,
        samples: [sample],
      });
    } else {
      const { samples } = previous;
      const last = samples.at(-1)!;
      if (last.timestamp === sample.timestamp) {return;}
      // An offset or @ modifier can fall inside or before a full range.
      const index = last.timestamp < sample.timestamp
        ? samples.length : lowerBound(samples, sample.timestamp);
      if (samples[index]?.timestamp === sample.timestamp) {return;}
      this.recordPreparedSample(state, sample);
      samples.splice(index, 0, sample);
    }
    state.processedSamples += 1;
    state.processedSeries += 1;
  }

  private collectSmallHeadSeriesSamples(
    state: PreparedQueryState,
    series: HeadSeries,
    key: string,
    first: number,
    count: number,
    maxTime: number,
  ): MutableSeries | undefined {
    let selected: MutableSeries | undefined;
    for (let index = first; index < count; index += 1) {
      const sample = this.runtime.headState.headSeriesSampleAt(
        series,
        index,
        false,
      )!;
      if (sample.timestamp > maxTime) {
        break;
      }
      state.processedSamples += 1;
      if (this.isQueryDeleted(state, sample)) {
        continue;
      }
      selected ??= state.preparedByFingerprint.get(key) ?? {
        labels: series.labels,
        samples: [],
      };
      this.recordPreparedSample(state, sample);
      this.markHeadSeriesOrdering(state, selected, sample);
      selected.samples.push(sample);
    }
    return selected;
  }

  async collectHeadSeriesSamples(
    state: PreparedQueryState,
    series: HeadSeries,
    firstIndex: number,
    sampleCount: number,
    maxTime: number,
    selected: MutableSeries | undefined,
  ): Promise<MutableSeries | undefined> {
    for (let index = firstIndex; index < sampleCount; index += 1) {
      if (state.processedSamples % 1_024 === 0) {
        state.context.checkTimeout();
      }
      const sample = this.runtime.headState.headSeriesSampleAt(
        series,
        index,
        false,
      )!;
      if (sample.timestamp > maxTime) {
        break;
      }
      state.processedSamples += 1;
      if (!this.isQueryDeleted(state, sample)) {
        selected ??= state.preparedByFingerprint.get(
          labelsFingerprint(series.labels),
        ) ?? { labels: series.labels, samples: [] };
        this.recordPreparedSample(state, sample);
        this.markHeadSeriesOrdering(state, selected, sample);
        selected.samples.push(sample);
      }
      if (state.processedSamples % 4_096 === 0) {
        state.context.checkTimeout();
        await yieldToEventLoop();
        state.context.checkTimeout();
      }
    }
    return selected;
  }

  isQueryDeleted(state: PreparedQueryState, sample: Sample): boolean {
    if (state.deletionsSnapshot.length === 0) {
      return false;
    }
    return isDeletedAt(
      state.deletionsSnapshot, sample.timestamp, sample.labels,
    );
  }

  recordPreparedSample(state: PreparedQueryState, sample: Sample): void {
    if (isNativeHistogramSample(sample)) {
      state.hasNativeHistograms = true;
    }
    const { context } = state;
    if (!context.onPreparedSampleUnits) {
      state.preparedSampleUnits += sampleReadUnits(sample);
      context.onSamplePrepared?.(sample);
      return;
    }
    this.recordPreparedSampleUnits(state, sampleReadUnits(sample));
  }

  recordPreparedSampleUnits(state: PreparedQueryState, units: number): void {
    state.pendingPreparationReservationUnits += units;
    if (state.pendingPreparationReservationUnits >= 64) {
      this.flushPreparedSampleReservations(state);
    }
  }

  recordPreparedSeries(state: PreparedQueryState,
    labels: readonly Label[]): void {
    if (!state.context.onPreparedSeries) {return;}
    state.pendingPreparedSeries += 1;
    state.pendingPreparedSeriesBytes += estimateLabelSetBytes(labels);
    if (state.pendingPreparedSeries >= 64) {this.flushPreparedSeries(state);}
  }

  flushPreparedSeries(state: PreparedQueryState): void {
    const count = state.pendingPreparedSeries;
    const bytes = state.pendingPreparedSeriesBytes;
    state.pendingPreparedSeries = 0;
    state.pendingPreparedSeriesBytes = 0;
    if (count > 0) {state.context.onPreparedSeries?.(count, bytes);}
  }

  flushPreparedSampleReservations(state: PreparedQueryState): void {
    const units = state.pendingPreparationReservationUnits;
    state.pendingPreparationReservationUnits = 0;
    if (units > 0) {
      state.preparedSampleUnits += units;
      state.context.onPreparedSampleUnits?.(units);
    }
  }

  markHeadSeriesOrdering(
    state: PreparedQueryState,
    selected: MutableSeries,
    sample: Sample,
  ): void {
    if (!state.checkHeadOrdering) {
      return;
    }
    this.markSeriesOrdering(state, selected, sample);
  }

  markSeriesOrdering(
    state: PreparedQueryState,
    selected: MutableSeries,
    sample: Sample,
  ): void {
    const previous = selected.samples.at(-1);
    if (previous && sample.timestamp <= previous.timestamp) {
      state.seriesNeedingNormalization.add(selected);
    }
  }

  async prepareBlockSamples(state: PreparedQueryState): Promise<void> {
    const { snapshots, releases } = this.blockSnapshots(state);
    const canReuseBlockSamples =
      snapshots.length === 1 &&
      state.deletionsSnapshot.length === 0 &&
      state.preparedByFingerprint.size === 0;
    if (snapshots.length > 0) {
      state.preparedSeriesAreLabelOrdered = canReuseBlockSamples;
    }
    try {
      for (const snapshot of snapshots) {
        await this.readPreparedBlock(state, snapshot, canReuseBlockSamples);
      }
    } finally {
      for (const release of releases) {
        release();
      }
    }
  }

  blockSnapshots(state: PreparedQueryState): {
    snapshots: BlockSnapshot[];
    releases: Array<() => void>;
  } {
    const snapshots: BlockSnapshot[] = [];
    const releases: Array<() => void> = [];
    try {
      for (const block of this.runtime.state.blocks) {
        state.context.checkTimeout();
        const selectors = state.selectors.filter((selector) =>
          selector.ranges.some(
            (range) =>
              range.maxTime >= block.meta.minTime &&
              range.minTime < block.meta.maxTime,
          ),
        );
        if (selectors.length === 0) {
          continue;
        }
        const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
        if (!index) {
          throw new Error(
            `Missing query index for TSDB block ${block.meta.ulid}`,
          );
        }
        releases.push(
          this.runtime.storageState.acquireBlockReadLease(block.meta.ulid),
        );
        snapshots.push(
          Object.freeze({ block, index, selectors: Object.freeze(selectors) }),
        );
      }
    } catch (error) {
      for (const release of releases) {
        release();
      }
      throw error;
    }
    return { snapshots, releases };
  }

  async readPreparedBlock(
    state: PreparedQueryState,
    snapshot: BlockSnapshot,
    canReuseBlockSamples: boolean,
  ): Promise<void> {
    const hasDeletions = state.deletionsSnapshot.length > 0;
    const batchSampleUnits =
      !hasDeletions && state.context.onPreparedSampleUnits !== undefined
        ? (units: number) => this.recordPreparedSampleUnits(state, units)
        : undefined;
    const series = await readPrometheusBlockSelections(
      snapshot.block.directory,
      snapshot.index,
      snapshot.selectors,
      () => state.context.checkTimeout(),
      batchSampleUnits
        ? undefined
        : (sample) => {
            if (!hasDeletions || !this.isQueryDeleted(state, sample)) {
              this.recordPreparedSample(state, sample);
            }
          },
      batchSampleUnits,
      state.context.onPreparedSeries
        ? (labels) => this.recordPreparedSeries(state, labels) : undefined,
    );
    const selector =
      snapshot.selectors.length === 1 ? snapshot.selectors[0] : undefined;
    if (canReuseBlockSamples && selector && state.selectors.length === 1) {
      state.singleBlockSeries = series as unknown as readonly MutableSeries[];
      state.preparedSeriesByMatcherKey.set(
        matcherKey(selector.matchers), state.singleBlockSeries,
      );
      for (const item of series) {
        state.processedSamples += item.samples.length;
        state.processedSeries += 1;
        if (state.processedSeries % 4_096 === 0) {
          await yieldToEventLoop();
          state.context.checkTimeout();
        }
      }
      return;
    }
    for (const item of series) {
      if (!canReuseBlockSamples) {
        await this.mergePreparedBlockSeries(state, item);
        continue;
      }
      state.context.checkTimeout();
      const key = labelsFingerprint(item.labels);
      state.preparedByFingerprint.set(key, {
        labels: item.labels,
        samples: item.samples as unknown as Sample[],
      });
      state.processedSamples += item.samples.length;
      state.processedSeries += 1;
      if (state.processedSeries % 4_096 === 0) {
        await yieldToEventLoop();
        state.context.checkTimeout();
      }
    }
  }

  async mergePreparedBlockSeries(
    state: PreparedQueryState,
    item: TimeSeries,
  ): Promise<void> {
    state.context.checkTimeout();
    const key = labelsFingerprint(item.labels);
    const selected = state.preparedByFingerprint.get(key) ?? {
      labels: item.labels,
      samples: [],
    };
    const hasDeletions = state.deletionsSnapshot.length > 0;
    let previousTimestamp = selected.samples.at(-1)?.timestamp;
    for (const sample of item.samples) {
      state.processedSamples += 1;
      if (state.processedSamples % 1_024 === 0) {
        state.context.checkTimeout();
        if (state.processedSamples % 16_384 === 0) {
          await yieldToEventLoop();
          state.context.checkTimeout();
        }
      }
      if (!hasDeletions || !this.isQueryDeleted(state, sample)) {
        if (
          previousTimestamp !== undefined &&
          sample.timestamp <= previousTimestamp
        ) {
          state.seriesNeedingNormalization.add(selected);
        }
        previousTimestamp = sample.timestamp;
        selected.samples.push(sample);
      }
    }
    state.preparedByFingerprint.set(key, selected);
    state.processedSeries += 1;
    if (state.processedSeries % 4_096 === 0) {
      await yieldToEventLoop();
      state.context.checkTimeout();
    }
  }

  async normalizePreparedSeries(state: PreparedQueryState): Promise<void> {
    let normalized = 0;
    for (const series of state.seriesNeedingNormalization) {
      state.context.checkTimeout();
      await this.normalizeSeries(state, series);
      normalized += 1;
      if (normalized % 4_096 === 0) {
        await yieldToEventLoop();
        state.context.checkTimeout();
      }
    }
  }

  async normalizeSeries(
    state: PreparedQueryState,
    series: MutableSeries,
  ): Promise<void> {
    await yieldToEventLoop();
    state.context.checkTimeout();
    await sortByTimestamp(series.samples, state.context.checkTimeout);
    const unique: Sample[] = [];
    for (const sample of series.samples) {
      state.processedSamples += 1;
      if (state.processedSamples % 1_024 === 0) {
        state.context.checkTimeout();
      }
      const previous = unique.at(-1);
      if (previous?.timestamp !== sample.timestamp) {
        unique.push(sample);
      }
      if (state.processedSamples % 4_096 === 0) {
        state.context.checkTimeout();
        await yieldToEventLoop();
        state.context.checkTimeout();
      }
    }
    series.samples = unique;
  }

  async indexPreparedSeriesByMatcher(state: PreparedQueryState): Promise<void> {
    const matcherSets = this.matcherSetsForPreparedSelectors(state.selectors);
    const singleMatcherSet = matcherSets.size === 1;
    let scannedSeries = 0;
    for (const [key, matchers] of matcherSets) {
      if (state.preparedSeriesByMatcherKey.has(key)) {
        continue;
      }
      const matching: MutableSeries[] = [];
      for (const series of state.preparedByFingerprint.values()) {
        scannedSeries += 1;
        if (scannedSeries % 1_024 === 0) {
          state.context.checkTimeout();
        }
        // All prepared series already matched the only selector's matchers.
        if (singleMatcherSet || matchesLabels(series.labels, matchers)) {
          matching.push(series);
        }
        if (scannedSeries % 4_096 === 0) {
          await yieldToEventLoop();
          state.context.checkTimeout();
        }
      }
      state.context.checkTimeout();
      if (!state.preparedSeriesAreLabelOrdered) {
        await sortCooperatively(
          matching,
          (left, right) => compareLabelSets(left.labels, right.labels),
          state.context.checkTimeout,
        );
      }
      state.preparedSeriesByMatcherKey.set(key, Object.freeze(matching));
    }
  }

  matcherSetsForPreparedSelectors(
    selectors: readonly PrometheusBlockSelector[],
  ): Map<string, readonly LabelMatcher[]> {
    const result = new Map<string, readonly LabelMatcher[]>();
    for (const selector of selectors) {
      result.set(matcherKey(selector.matchers), selector.matchers);
    }
    return result;
  }
}

function compareHeadSelectors(
  left: PrometheusBlockSelector,
  right: PrometheusBlockSelector,
): number {
  if (left.latestSampleOnly !== right.latestSampleOnly) {
    return left.latestSampleOnly ? 1 : -1;
  }
  const a = left.ranges[0]!;
  const b = right.ranges[0]!;
  return left.latestSampleOnly ? a.maxTime - b.maxTime : a.minTime - b.minTime;
}

export function matcherKey(matchers: readonly LabelMatcher[]): string {
  return JSON.stringify(
    matchers.map(({ name, operator, value }) => [name, operator, value]),
  );
}
