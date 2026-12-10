import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { matchesLabels, type Label, type LabelMatcher } from "../model/labels.js";
import { sampleReadUnits, type Sample, type TimeSeries } from "../model/sample.js";
import type { QueryCostEstimate, QueryExecutionContext, QuerySelectorRange, Queryable, TimeRange } from "../storage/interfaces.js";
import { sortCooperatively } from "../util/sort.js";
import { compareUtf8Strings } from "../util/utf8.js";
import { seriesKey, mergeSeries, inRange, withoutCostCallbacks, selectedRemoteSeries, yieldRemoteRead, mergeSeriesCooperatively } from './read-manager-utils.js';

export class RemoteReadSnapshot implements Queryable {
  constructor(
    private readonly local: Queryable,
    private readonly remoteSeries: readonly TimeSeries[],
  ) {}

  estimateQueryCost(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): QueryCostEstimate {
    let seriesTouched = 0;
    let samplesRead = 0;
    for (const selector of selectors) {
      context.checkTimeout();
      const series = this.selectRange(selector.matchers, { start: selector.start, end: selector.end }, context);
      seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + series.length);
      const evaluations = selector.estimatedEvaluations ?? 1;
      if (selector.instantSamplesPerEvaluation !== undefined) {
        for (const item of series) {
          context.checkTimeout();
          const sample = item.samples.at(-1)!;
          samplesRead = Math.min(
            Number.MAX_SAFE_INTEGER,
            samplesRead + sampleReadUnits(sample) * evaluations * selector.instantSamplesPerEvaluation,
          );
        }
        continue;
      }
      let selectorSamplesRead = 0;
      for (const item of series) {
        context.checkTimeout();
        for (const sample of item.samples) {
          selectorSamplesRead += sampleReadUnits(sample);
        }
      }
      const coverageMs = Math.max(1, selector.end - selector.start + 1);
      const sampleWindowMs = selector.sampleWindowMs ?? coverageMs;
      const evaluationScale = evaluations * Math.min(1, sampleWindowMs / coverageMs);
      samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + Math.round(selectorSamplesRead * evaluationScale));
    }
    context.checkTimeout(true);
    return Object.freeze({ seriesTouched, samplesRead });
  }

  private async *iterateLocalSeriesForEstimate(
    selector: QuerySelectorRange,
    range: TimeRange,
    context: QueryExecutionContext,
  ): AsyncGenerator<TimeSeries> {
    const readContext = withoutCostCallbacks(context);
    if (this.local.iterateRawRange) {
      for await (const item of this.local.iterateRawRange(selector.matchers, range, readContext)) {yield item;}
      return;
    }
    const localSeries = this.local.selectRawRange?.(selector.matchers, range, readContext)
      ?? this.local.selectRange(selector.matchers, range, readContext);
    for (const item of localSeries) {yield item;}
  }

  async estimateQueryCostAsync(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): Promise<QueryCostEstimate> {
    let seriesTouched = 0;
    let samplesRead = 0;
    let processedSeries = 0;
    let processedSamples = 0;
    const yieldIfNeeded = async (): Promise<void> => {
      if (processedSeries >= 512 || processedSamples >= 4_096) {
        processedSeries = 0;
        processedSamples = 0;
        await yieldToEventLoop();
        context.checkTimeout();
      }
    };

    for (const selector of selectors) {
      context.checkTimeout();
      const range = { start: selector.start, end: selector.end };
      const groups = new Map<string, { labels: readonly Label[]; samples: Map<number, Sample> }>();
      const addSeries = async (item: TimeSeries): Promise<void> => {
        context.checkTimeout();
        const key = seriesKey(item.labels);
        for (const sample of item.samples) {
          context.checkTimeout();
          processedSamples += 1;
          if (processedSamples >= 4_096) {await yieldIfNeeded();}
          if (!inRange(sample, range)) {continue;}
          const group = groups.get(key) ?? { labels: item.labels, samples: new Map<number, Sample>() };
          group.labels = item.labels;
          group.samples.set(sample.timestamp, sample);
          groups.set(key, group);
        }
      };

      // `mergeSeries(local, remote)` gives local samples precedence at equal timestamps.
      for (const item of this.remoteSeries) {
        context.checkTimeout();
        if (matchesLabels(item.labels, selector.matchers)) {await addSeries(item);}
        processedSeries += 1;
        if (processedSeries >= 512) {await yieldIfNeeded();}
      }

      for await (const item of this.iterateLocalSeriesForEstimate(selector, range, context)) {
        await addSeries(item);
        processedSeries += 1;
        if (processedSeries >= 512) {await yieldIfNeeded();}
      }

      const evaluations = selector.estimatedEvaluations ?? 1;
      let selectorSamplesRead = 0;
      for (const group of groups.values()) {
        context.checkTimeout();
        processedSeries += 1;
        if (processedSeries >= 512) {await yieldIfNeeded();}
        const series: Sample[] = [];
        for (const sample of group.samples.values()) {
          context.checkTimeout();
          if (!sample.stale) {series.push(sample);}
          processedSamples += 1;
          if (processedSamples >= 4_096) {await yieldIfNeeded();}
        }
        await sortCooperatively(series, (left, right) => left.timestamp - right.timestamp, context.checkTimeout);
        if (series.length === 0) {continue;}
        seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + 1);
        context.onSeriesRead?.(group.labels);
        for (const sample of series) {
          context.checkTimeout();
          context.onSampleRead?.(sample);
          if (selector.instantSamplesPerEvaluation === undefined) {
            selectorSamplesRead += sampleReadUnits(sample);
          }
          processedSamples += 1;
          if (processedSamples >= 4_096) {await yieldIfNeeded();}
        }
        if (selector.instantSamplesPerEvaluation !== undefined) {
          const sample = series.at(-1)!;
          samplesRead = Math.min(
            Number.MAX_SAFE_INTEGER,
            samplesRead + sampleReadUnits(sample) * evaluations * selector.instantSamplesPerEvaluation,
          );
        }
      }

      if (selector.instantSamplesPerEvaluation === undefined) {
        const coverageMs = Math.max(1, selector.end - selector.start + 1);
        const sampleWindowMs = selector.sampleWindowMs ?? coverageMs;
        const evaluationScale = evaluations * Math.min(1, sampleWindowMs / coverageMs);
        samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + Math.round(selectorSamplesRead * evaluationScale));
      }
    }

    context.checkTimeout(true);
    return Object.freeze({ seriesTouched, samplesRead });
  }

  async *iterateInstant(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context?: QueryExecutionContext,
  ): AsyncGenerator<Sample> {
    if (!Number.isSafeInteger(timestamp)) {throw new RangeError('Query timestamp must be safe integer milliseconds');}
    if (!Number.isSafeInteger(lookbackMs) || lookbackMs < 0) {throw new RangeError('lookbackMs must be non-negative');}
    const range = { start: Math.max(Number.MIN_SAFE_INTEGER, timestamp - lookbackMs), end: timestamp };
    const readContext = withoutCostCallbacks(context);
    let processed = 0;
    for await (const series of this.iterateRawRange(matchers, range, readContext)) {
      context?.checkTimeout();
      const sample = series.samples.at(-1);
      if (sample && !sample.stale && timestamp - sample.timestamp < lookbackMs) {
        context?.onSeriesRead?.(sample.labels);
        context?.onSampleRead?.(sample);
        yield sample;
      }
      processed += 1;
      if (processed % 512 === 0) {
        context?.checkTimeout();
        await yieldToEventLoop();
        context?.checkTimeout();
      }
    }
    context?.checkTimeout(true);
  }

  async *iterateRawRange(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): AsyncGenerator<TimeSeries> {
    context?.checkTimeout();
    const readContext = withoutCostCallbacks(context);
    const localSeries = async function* (local: Queryable): AsyncGenerator<TimeSeries> {
      if (local.iterateRawRange) {
        for await (const item of local.iterateRawRange(matchers, range, readContext)) {yield item;}
        return;
      }
      const selected = local.selectRawRange?.(matchers, range, readContext)
        ?? local.selectRange(matchers, range, readContext);
      let processedSeries = 0;
      for (const item of selected) {
        yield item;
        processedSeries += 1;
        if (processedSeries % 512 === 0) {await yieldRemoteRead(context);}
      }
    };
    const merged = await mergeSeriesCooperatively(localSeries(this.local), this.remoteSeries, matchers, range, context);
    for (const item of merged) {
      context?.checkTimeout();
      yield item;
    }
    context?.checkTimeout(true);
  }

  selectInstant(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context?: QueryExecutionContext,
  ): readonly Sample[] {
    if (!Number.isSafeInteger(timestamp)) {throw new RangeError('Query timestamp must be safe integer milliseconds');}
    if (!Number.isSafeInteger(lookbackMs) || lookbackMs < 0) {throw new RangeError('lookbackMs must be non-negative');}
    context?.checkTimeout();
    const range = { start: Math.max(Number.MIN_SAFE_INTEGER, timestamp - lookbackMs), end: timestamp };
    const readContext = withoutCostCallbacks(context);
    const localSeries = this.local.selectRawRange?.(matchers, range, readContext)
      ?? this.local.selectRange(matchers, range, readContext);
    const remoteSeries = selectedRemoteSeries(this.remoteSeries, matchers, range, readContext);
    const merged = mergeSeries(localSeries, remoteSeries, readContext);
    const selected: Sample[] = [];
    for (const series of merged) {
      context?.checkTimeout();
      const sample = series.samples.at(-1)!;
      if (sample.stale || timestamp - sample.timestamp >= lookbackMs) {continue;}
      context?.onSeriesRead?.(sample.labels);
      context?.onSampleRead?.(sample);
      selected.push(sample);
    }
    return Object.freeze(selected.sort((left, right) => seriesKey(left.labels).localeCompare(seriesKey(right.labels))));
  }

  selectRange(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): readonly TimeSeries[] {
    context?.checkTimeout();
    const readContext = withoutCostCallbacks(context);
    const localSeries = this.local.selectRawRange?.(matchers, range, readContext)
      ?? this.local.selectRange(matchers, range, readContext);
    const remoteSeries = selectedRemoteSeries(this.remoteSeries, matchers, range, readContext);
    const merged = mergeSeries(localSeries, remoteSeries, readContext);
    const result: TimeSeries[] = [];
    for (const item of merged) {
      context?.checkTimeout();
      const samples = item.samples.filter((sample) => !sample.stale);
      if (samples.length === 0) {continue;}
      context?.onSeriesRead?.(item.labels);
      for (const sample of samples) {context?.onSampleRead?.(sample);}
      result.push(Object.freeze({ labels: item.labels, samples: Object.freeze(samples) }));
    }
    return Object.freeze(result);
  }

  selectSeries(matchers: readonly LabelMatcher[], range?: TimeRange): readonly TimeSeries[] {
    const local = range
      ? this.local.selectRawRange?.(matchers, range) ?? this.local.selectRange(matchers, range)
      : this.local.selectSeries(matchers);
    const remote = selectedRemoteSeries(this.remoteSeries, matchers, range);
    return mergeSeries(local, remote);
  }

  labelNames(matchers: readonly LabelMatcher[] = []): readonly string[] {
    return [...new Set([
      ...this.local.labelNames(matchers),
      ...selectedRemoteSeries(this.remoteSeries, matchers).flatMap((item) => item.labels.map((label) => label.name)),
    ])].sort(compareUtf8Strings);
  }

  labelValues(name: string, matchers: readonly LabelMatcher[] = []): readonly string[] {
    const values = new Set(this.local.labelValues(name, matchers));
    for (const series of selectedRemoteSeries(this.remoteSeries, matchers)) {
      const value = series.labels.find((label) => label.name === name)?.value;
      if (value !== undefined) {values.add(value);}
    }
    return [...values].sort(compareUtf8Strings);
  }
}
