import type { DatabaseLabelQueryContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { matchesLabels, type Label, type LabelMatcher } from '../../../model/labels.js';
import { type Sample } from '../../../model/sample.js';
import type { TimeRange } from '../../../storage/interfaces.js';
import { visitPrometheusBlockSeriesByMatchers } from '../../prometheus-block.js';
import { sortCooperatively } from '../../../util/sort.js';
import { compareUtf8Strings } from '../../../util/utf8.js';
import { BoundedStringSet } from '../bounded-set.js';
import { checkAbortSignal } from '../early.js';

export class DatabaseLabelQueryService {
  constructor(private readonly runtime: DatabaseLabelQueryContext) {}
async labelNamesAsync(
    matcherSets: readonly (readonly LabelMatcher[])[],
    range?: TimeRange,
    signal?: AbortSignal,
    maxResults?: number,
  ): Promise<readonly string[]> {
    const names = maxResults === undefined ? new Set<string>() : new BoundedStringSet(maxResults);
    await this.visitMatchingSeriesLabels(matcherSets, range, signal, (labels) => {
      for (const label of labels) {names.add(label.name);}
      return false;
    });
    const result = names instanceof BoundedStringSet ? names.toArray() : [...names];
    await sortCooperatively(result, compareUtf8Strings, () => checkAbortSignal(signal, 'Label names query'));
    checkAbortSignal(signal, 'Label names query');
    return Object.freeze(result);
  }

async labelValuesAsync(
    name: string,
    matcherSets: readonly (readonly LabelMatcher[])[],
    range?: TimeRange,
    signal?: AbortSignal,
    maxResults?: number,
  ): Promise<readonly string[]> {
    const values = maxResults === undefined ? new Set<string>() : new BoundedStringSet(maxResults);
    await this.visitMatchingSeriesLabels(matcherSets, range, signal, (labels) => {
      const value = labels.find((label) => label.name === name)?.value;
      if (value !== undefined) {values.add(value);}
      return false;
    });
    const result = values instanceof BoundedStringSet ? values.toArray() : [...values];
    await sortCooperatively(result, compareUtf8Strings, () => checkAbortSignal(signal, 'Label values query'));
    checkAbortSignal(signal, 'Label values query');
    return Object.freeze(result);
  }

async visitMatchingSeriesLabels(
    matcherSets: readonly (readonly LabelMatcher[])[],
    range: TimeRange | undefined,
    signal: AbortSignal | undefined,
    visit: (labels: readonly Label[]) => boolean,
  ): Promise<void> {
    if (range) {this.runtime.storageState.validateRange(range);}
    const progress = { processed: 0 };
    for (const matchers of matcherSets) {
      checkAbortSignal(signal, 'Series metadata query');
      if (await this.visitHeadSeriesLabels(matchers, range, signal, visit, progress)) {return;}
      if (await this.visitBlockSeriesLabels(matchers, range, signal, visit)) {return;}
    }
  }

candidateHeadSeriesKeys(matchers: readonly LabelMatcher[]): Iterable<string> {
    let candidates: Set<string> | undefined;
    for (const matcher of matchers) {
      if (matcher.operator !== '=' || matcher.value === '') {continue;}
      const indexed = this.runtime.state.labelIndex.get(matcher.name)?.get(matcher.value);
      if (!indexed) {return [];}
      if (!candidates || indexed.size < candidates.size) {candidates = indexed;}
    }
    return candidates ?? this.runtime.state.series.keys();
  }

async visitHeadSeriesLabels(
    matchers: readonly LabelMatcher[],
    range: TimeRange | undefined,
    signal: AbortSignal | undefined,
    visit: (labels: readonly Label[]) => boolean,
    progress: { processed: number },
  ): Promise<boolean> {
    for (const key of this.candidateHeadSeriesKeys(matchers)) {
      const yieldAfter = this.shouldYieldSeriesMetadata(progress);
      const series = this.runtime.state.series.get(key);
      if (!series || !matchesLabels(series.labels, matchers)) {
        if (yieldAfter) {await this.yieldSeriesMetadata(signal);}
        continue;
      }
      if (range && !this.headSeriesOverlapsRange(series, range)) {
        if (yieldAfter) {await this.yieldSeriesMetadata(signal);}
        continue;
      }
      if (visit(series.labels)) {return true;}
      if (yieldAfter) {await this.yieldSeriesMetadata(signal);}
    }
    return false;
  }

headSeriesOverlapsRange(series: import('../early.js').HeadSeries, range: TimeRange): boolean {
    const head = this.runtime.headState;
    const last = head.latestHeadSeriesTimestamp(series);
    if (last === undefined || last < range.start) {return false;}
    if (last <= range.end) {return true;}
    const index = head.lowerBoundHeadSeries(series, range.start);
    const timestamp = head.headSeriesTimestampAt(series, index);
    return timestamp !== undefined && timestamp <= range.end;
  }

async visitBlockSeriesLabels(
    matchers: readonly LabelMatcher[],
    range: TimeRange | undefined,
    signal: AbortSignal | undefined,
    visit: (labels: readonly Label[]) => boolean,
  ): Promise<boolean> {
    for (const block of this.runtime.state.blocks) {
      if (range && (block.meta.maxTime <= range.start || block.meta.minTime > range.end)) {continue;}
      const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      const found = await visitPrometheusBlockSeriesByMatchers(
        block.directory,
        index,
        matchers,
        (series) => (!range || (series.maxTime >= range.start && series.minTime <= range.end))
          && visit(series.labels),
        () => checkAbortSignal(signal, 'Series metadata query'),
      );
      if (found) {return true;}
    }
    return false;
  }

shouldYieldSeriesMetadata(progress: { processed: number }): boolean {
    progress.processed += 1;
    return progress.processed % 4_096 === 0;
  }

async yieldSeriesMetadata(signal: AbortSignal | undefined): Promise<void> {
    checkAbortSignal(signal, 'Series metadata query');
    await yieldToEventLoop();
    checkAbortSignal(signal, 'Series metadata query');
  }

labelNames(matchers: readonly LabelMatcher[] = []): readonly string[] {
    const names = new Set<string>();
    for (const labels of this.runtime.headRead.iterateSeriesLabels(matchers)) {
      for (const label of labels) {names.add(label.name);}
    }
    return [...names].sort(compareUtf8Strings);
  }

labelValues(name: string, matchers: readonly LabelMatcher[] = []): readonly string[] {
    const values = new Set<string>();
    for (const labels of this.runtime.headRead.iterateSeriesLabels(matchers)) {
      const value = labels.find((label) => label.name === name)?.value;
      if (value !== undefined) {values.add(value);}
    }
    return [...values].sort(compareUtf8Strings);
  }

searchLabelNames(matchers: readonly LabelMatcher[] = [], range?: TimeRange): readonly string[] {
    return [...this.iterateSearchLabelNames([matchers], range)].sort(compareUtf8Strings);
  }

searchLabelValues(name: string, matchers: readonly LabelMatcher[] = [], range?: TimeRange): readonly string[] {
    return [...this.iterateSearchLabelValues(name, [matchers], range)].sort(compareUtf8Strings);
  }

*iterateSearchLabelNames(
    matcherSets: readonly (readonly LabelMatcher[])[],
    range?: TimeRange,
  ): IterableIterator<string> {
    if (range) {this.runtime.storageState.validateRange(range);}
    const names = new Set<string>();
    for (const matchers of matcherSets) {
      const series = range
        ? this.runtime.headRead.querySeries(matchers, range).filter((item) => item.samples.some((sample) => !sample.stale))
        : [...this.runtime.headRead.iterateSeriesLabels(matchers)].map((labels) => ({ labels, samples: [] as Sample[] }));
      for (const item of series) {
        for (const label of item.labels) {
          if (names.has(label.name)) {continue;}
          names.add(label.name);
          yield label.name;
        }
      }
    }
  }

*iterateSearchLabelValues(
    name: string,
    matcherSets: readonly (readonly LabelMatcher[])[],
    range?: TimeRange,
  ): IterableIterator<string> {
    if (range) {this.runtime.storageState.validateRange(range);}
    const seen = new Set<string>();
    for (const matchers of matcherSets) {
      const series = range
        ? this.runtime.headRead.querySeries(matchers, range).filter((item) => item.samples.some((sample) => !sample.stale))
        : [...this.runtime.headRead.iterateSeriesLabels(matchers)].map((labels) => ({ labels, samples: [] as Sample[] }));
      for (const item of series) {
        const value = item.labels.find((label) => label.name === name)?.value;
        if (value === undefined || seen.has(value)) {continue;}
        seen.add(value);
        yield value;
      }
    }
  }
}
