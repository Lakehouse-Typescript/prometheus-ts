import type { DatabaseRangeQueryContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareLabelSets, labelsFingerprint, matchesLabels, type Label, type LabelMatcher } from '../../../model/labels.js';
import { type Exemplar } from '../../../model/exemplar.js';
import { type Sample, type TimeSeries } from '../../../model/sample.js';
import type { QueryExecutionContext, TimeRange } from '../../../storage/interfaces.js';
import { sortByTimestamp, sortCooperatively } from '../../../util/sort.js';
import { lowerBound } from '../options.js';
import { BoundedSet } from '../bounded-set.js';
import { checkAbortSignal } from '../early.js';

export class DatabaseRangeQueryService {
  constructor(private readonly runtime: DatabaseRangeQueryContext) {}
selectRange(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): readonly TimeSeries[] {
    this.runtime.storageState.validateRange(range);
    const results: TimeSeries[] = [];
    for (const series of this.runtime.headRead.querySeries(matchers, range, context)) {
      context?.checkTimeout();
      const first = lowerBound(series.samples, range.start);
      const selected: Sample[] = [];
      for (let index = first; index < series.samples.length; index += 1) {
        context?.checkTimeout();
        const sample = series.samples[index]!;
        if (sample.timestamp > range.end) {break;}
        if (!sample.stale) {
          if (selected.length === 0) {context?.onSeriesRead?.(series.labels);}
          context?.onSampleRead?.(sample);
          selected.push(sample);
        }
      }
      if (selected.length > 0) {results.push(Object.freeze({ labels: series.labels, samples: Object.freeze(selected) }));}
    }
    context?.checkTimeout();
    return results.sort((left, right) => compareLabelSets(left.labels, right.labels));
  }

selectRawRange(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): readonly TimeSeries[] {
    this.runtime.storageState.validateRange(range);
    const results: TimeSeries[] = [];
    for (const series of this.runtime.headRead.querySeries(matchers, range, context)) {
      context?.checkTimeout();
      const first = lowerBound(series.samples, range.start);
      const selected: Sample[] = [];
      for (let index = first; index < series.samples.length; index += 1) {
        context?.checkTimeout();
        const sample = series.samples[index]!;
        if (sample.timestamp > range.end) {break;}
        selected.push(sample);
      }
      if (selected.length > 0) {results.push(Object.freeze({ labels: series.labels, samples: Object.freeze(selected) }));}
    }
    context?.checkTimeout();
    return results.sort((left, right) => compareLabelSets(left.labels, right.labels));
  }

selectSeries(matchers: readonly LabelMatcher[], range?: TimeRange): readonly TimeSeries[] {
    if (range) {return this.selectRange(matchers, range);}
    return this.runtime.headRead.querySeries(matchers, { start: Number.MIN_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER })
      .map((series) => Object.freeze({ labels: series.labels, samples: Object.freeze([...series.samples]) }))
      .sort((left, right) => compareLabelSets(left.labels, right.labels));
  }

selectExemplars(matchers: readonly LabelMatcher[], range: TimeRange): readonly Exemplar[] {
    this.runtime.storageState.validateRange(range);
    return this.runtime.headRead.exemplarValues()
      .filter((exemplar) => exemplar.timestamp >= range.start
        && exemplar.timestamp <= range.end
        && !this.runtime.storageState.isDeletedExemplar(exemplar)
        && matchesLabels(exemplar.seriesLabels, matchers))
      .sort((left, right) => compareLabelSets(left.seriesLabels, right.seriesLabels)
        || left.timestamp - right.timestamp);
  }

  selectExemplarsAsync(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): Promise<readonly Exemplar[]> {
    return this.selectExemplarsForMatchersAsync([matchers], range, context);
  }

  async selectExemplarsForMatchersAsync(
    matcherSets: readonly (readonly LabelMatcher[])[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): Promise<readonly Exemplar[]> {
    this.runtime.storageState.validateRange(range);
    context?.checkTimeout();
    if (!matcherSets.length) {return [];}
    // Sort each series name just once. Telemetry streams frequently interleave
    // thousands of already ordered traces from the same handful of series.
    type Group = { items: Exemplar[]; ordered: boolean };
    // For a sparse ring, sorting directly avoids a separate array per trace.
    const { state } = this.runtime;
    const series = state.exemplarIndex.seriesCount * 2 <= state.exemplars.length
      ? new Map<string, Group>() : undefined;
    const result: Exemplar[] = [];
    let processed = 0;
    const rotate = this.runtime.state.exemplars.length >= this.runtime.state.maxExemplars && this.runtime.state.exemplarCursor !== 0;
    for (let index = 0; index < this.runtime.state.exemplars.length; index += 1) {
      const position = rotate ? (this.runtime.state.exemplarCursor + index) % this.runtime.state.exemplars.length : index;
      const exemplar = this.runtime.state.exemplars[position];
      if (exemplar
        && exemplar.timestamp >= range.start
        && exemplar.timestamp <= range.end
        && !this.runtime.storageState.isDeletedExemplar(exemplar)
        && matcherSets.some((set) => matchesLabels(exemplar.seriesLabels, set))
      ) {
        if (!series) {
          result.push(exemplar);
        } else {
          const key = labelsFingerprint(exemplar.seriesLabels);
          const group = series.get(key);
          if (group) {
            if (group.items.at(-1)!.timestamp > exemplar.timestamp) {
              group.ordered = false;
            }
            group.items.push(exemplar);
          } else {
            series.set(key, { items: [exemplar], ordered: true });
          }
        }
      }
      processed += 1;
      if (processed % 1_024 === 0) {context?.checkTimeout();}
      if (processed % 4_096 === 0) {
        await yieldToEventLoop();
        context?.checkTimeout();
      }
    }
    if (!series) {
      await sortCooperatively(result, (left, right) =>
        compareLabelSets(left.seriesLabels, right.seriesLabels)
        || left.timestamp - right.timestamp, context?.checkTimeout);
      context?.checkTimeout(true);
      return Object.freeze(result);
    }
    const groups = [...series.values()];
    await sortCooperatively(groups, (left, right) =>
      compareLabelSets(left.items[0]!.seriesLabels, right.items[0]!.seriesLabels),
      context?.checkTimeout);
    for (const group of groups) {
      if (!group.ordered) {
        await sortByTimestamp(group.items, context?.checkTimeout);
      }
      for (const item of group.items) {
        result.push(item);
        if (result.length % 4_096 === 0) {
          await yieldToEventLoop();
          context?.checkTimeout();
        }
      }
    }
    context?.checkTimeout(true);
    return Object.freeze(result);
  }

async selectSeriesLabels(
    matcherSets: readonly (readonly LabelMatcher[])[],
    range?: TimeRange,
    signal?: AbortSignal,
    maxSeries?: number,
  ): Promise<readonly (readonly Label[])[]> {
    if (range) {this.runtime.storageState.validateRange(range);}
    if (maxSeries !== undefined && (!Number.isSafeInteger(maxSeries) || maxSeries <= 0)) {
      throw new RangeError('The series selection limit must be a positive safe integer');
    }
    if (matcherSets.length === 0) {return Object.freeze([]);}
    // Multiple selectors merge in label order before applying the limit.
    const bounded = maxSeries !== undefined && matcherSets.length > 1
      ? new BoundedSet(maxSeries, labelsFingerprint, compareLabelSets)
      : undefined;
    const distinct = new Map<string, readonly Label[]>();
    await this.runtime.labelQuery.visitMatchingSeriesLabels(
      matcherSets, range, signal, (labels) => {
        if (bounded) {
          bounded.add(labels);
          return false;
        }
        distinct.set(labelsFingerprint(labels), labels);
        return maxSeries !== undefined && distinct.size >= maxSeries;
      },
    );
    const sorted = bounded?.toArray() ?? [...distinct.values()];
    await sortCooperatively(sorted, compareLabelSets,
      () => checkAbortSignal(signal, 'Series selection'));
    checkAbortSignal(signal, 'Series selection');
    return Object.freeze(sorted);
  }
}
