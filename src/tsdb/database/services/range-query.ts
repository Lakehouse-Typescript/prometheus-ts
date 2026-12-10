import type { DatabaseRangeQueryContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareLabelSets, labelsFingerprint, matchesLabels, type Label, type LabelMatcher } from '../../../model/labels.js';
import { type Exemplar } from '../../../model/exemplar.js';
import { type Sample, type TimeSeries } from '../../../model/sample.js';
import type { QueryExecutionContext, TimeRange } from '../../../storage/interfaces.js';
import { sortCooperatively } from '../../../util/sort.js';
import { lowerBound } from '../options.js';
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

async selectExemplarsAsync(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): Promise<readonly Exemplar[]> {
    this.runtime.storageState.validateRange(range);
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
        && matchesLabels(exemplar.seriesLabels, matchers)) {
        result.push(exemplar);
      }
      processed += 1;
      if (processed % 1_024 === 0) {context?.checkTimeout();}
      if (processed % 4_096 === 0) {
        await yieldToEventLoop();
        context?.checkTimeout();
      }
    }
    await sortCooperatively(result, (left, right) =>
      compareLabelSets(left.seriesLabels, right.seriesLabels)
      || left.timestamp - right.timestamp, context?.checkTimeout);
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
    const labelsByFingerprint = new Map<string, readonly Label[]>();
    await this.runtime.labelQuery.visitMatchingSeriesLabels(matcherSets, range, signal, (labels) => {
      labelsByFingerprint.set(labelsFingerprint(labels), labels);
      return maxSeries !== undefined && labelsByFingerprint.size >= maxSeries;
    });
    const sorted = [...labelsByFingerprint.entries()];
    await sortCooperatively(sorted, ([, left], [, right]) => compareLabelSets(left, right), () =>
      checkAbortSignal(signal, 'Series selection'));
    checkAbortSignal(signal, 'Series selection');
    return Object.freeze(sorted.map(([, labels]) => labels));
  }
}