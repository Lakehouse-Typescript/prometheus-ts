import type { PromQLCachedRangeSelectorWindowContext } from './engine-runtime.js';
import type {
  Expression, PromQLVector, PromQLVectorSample, SelectorExpression,
} from '../ast.js';
import type { CooperativeSteps } from '../../util/cooperative.js';
import { removeMetricName, vector } from './engine-label-matching.js';
import {
  hasDropMetricNameMarker, withDropMetricNameMarker,
} from './engine-query-context.js';
import {
  rangeEndpointSample, type RangeEndpointName,
} from './engine-range-function-basic.js';
import type { Queryable } from '../../storage/interfaces.js';
import { isNativeHistogramSample, type Sample, type TimeSeries } from '../../model/sample.js';
import { samePromQLFloatValue } from './engine-statistics.js';
import { sampleIndexAtOrBefore } from './engine-histogram-interpolation.js';
import {
  advanceCachedSimpleRangeSeries,
} from './engine-cached-range-series.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type PromQLQueryContext, type CachedRangeSelector, type CachedRangeSelectorSeries, type CachedRangeSelectorCount } from './engine-query-cost.js';

type CachedRangeSelectorWindowBounds = Readonly<{ start: number; end: number }>;
const cachedRangeSelectorWindowBounds = new WeakMap<
  TimeSeries,
  CachedRangeSelectorWindowBounds
>();

export function rangeSelectorWindowBounds(
  series: TimeSeries,
): CachedRangeSelectorWindowBounds | undefined {
  return cachedRangeSelectorWindowBounds.get(series);
}

function nonStaleSamples(
  input: readonly Sample[],
  containsHistograms: boolean,
): Readonly<{ samples: readonly Sample[]; containsHistograms: boolean }> {
  let samples: Sample[] | undefined;
  for (let index = 0; index < input.length; index += 1) {
    const sample = input[index]!;
    if (sample.stale) {
      samples ??= input.slice(0, index);
      continue;
    }
    if (!containsHistograms && isNativeHistogramSample(sample)) {containsHistograms = true;}
    if (samples) {samples.push(sample);}
  }
  return { samples: samples ?? input, containsHistograms };
}

const windowYieldInterval = 16_384;

function changeAt(
  samples: readonly Sample[], index: number,
): number | undefined {
  const previous = samples[index - 1]!;
  const current = samples[index]!;
  if (isNativeHistogramSample(previous) || isNativeHistogramSample(current)) {
    return undefined;
  }
  return Number(!samePromQLFloatValue(previous.value, current.value));
}

export class PromQLCachedRangeSelectorWindowService {
  constructor(private readonly runtime: PromQLCachedRangeSelectorWindowContext) {}

async createCachedRangeSelectorsCooperatively(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    storage: Queryable,
    skipSelectors?: ReadonlySet<SelectorExpression>,
  ): Promise<WeakMap<SelectorExpression, CachedRangeSelector> | undefined> {
    const selectors = this.runtime.rangeCachePreparation.collectRangeSelectors(expression).filter((selector) => !skipSelectors?.has(selector));
    if (selectors.length === 0) {return undefined;}
    const evaluationEnd = start + Math.floor((end - start) / step) * step;
    const cache = new WeakMap<SelectorExpression, CachedRangeSelector>();
    for (const selector of selectors) {
      context.checkTimeout();
      const range = this.runtime.cachedRateBounds.rangeSelectorReadRange(selector, start, evaluationEnd, context);
      if (!range) {continue;}
      const series: CachedRangeSelectorSeries[] = [];
      let sampleCount = 0;
      let overLimit = false;
      let containsHistograms = false;
      if (storage.iterateRawRange) {
        let processedSeries = 0;
        for await (const item of storage.iterateRawRange(selector.matchers, range, context)) {
          context.checkTimeout();
          const selection = nonStaleSamples(item.samples, containsHistograms);
          containsHistograms = selection.containsHistograms;
          const selectedSamples = selection.samples;
          sampleCount += selectedSamples.length;
          if (sampleCount > this.runtime.state.maxSamplesPerQuery) {
            overLimit = true;
            break;
          }
          if (selectedSamples.length > 0) {
            series.push({ labels: item.labels, samples: selectedSamples, startIndex: 0, endIndex: 0 });
          }
          processedSeries += 1;
          if (processedSeries % 4_096 === 0) {
            await yieldToEventLoop();
            context.checkTimeout();
          }
        }
      } else {
        const selected = storage.selectRange(selector.matchers, range, context);
        for (let index = 0; index < selected.length; index += 1) {
          if (index > 0 && index % 128 === 0) {
            context.checkTimeout();
            await yieldToEventLoop();
            context.checkTimeout();
          }
          const item = selected[index]!;
          sampleCount += item.samples.length;
          if (sampleCount > this.runtime.state.maxSamplesPerQuery) {
            overLimit = true;
            break;
          }
          containsHistograms ||= item.samples.some(isNativeHistogramSample);
          series.push({ labels: item.labels, samples: item.samples, startIndex: 0, endIndex: 0 });
        }
      }
      if (!overLimit) {
        cache.set(selector, {
          expression: selector,
          series,
          containsHistograms,
        });
      }
    }
    this.runtime.rangeCachePreparation.createAggregateLabelPlans(expression, context, cache);
    this.runtime.rangeCachePreparation.createCachedRegressionRangeCalls(expression, context, cache);
    context.checkTimeout(true);
    return cache;
  }

  *hasCachedRangeSamplesSteps(
    selector: SelectorExpression,
    rangeStart: number,
    rangeEnd: number,
    context: PromQLQueryContext,
  ): CooperativeSteps<boolean | undefined> {
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached) {return undefined;}
    let processed = 0;
    for (const { samples } of cached.series) {
      if (++processed % 4_096 === 0) {yield true;}
      context.checkTimeout();
      // The newest sample at or before the right edge is sufficient.
      // Leave both cursors untouched for other calls sharing the selector.
      const last = sampleIndexAtOrBefore(samples, rangeEnd);
      if (last >= 0 && samples[last]!.timestamp > rangeStart) {return true;}
    }
    return false;
  }

  cachedRangeSelectorWindow(
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): readonly TimeSeries[] | undefined {
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached) {return undefined;}
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(
      selector, timestamp, context,
    );
    if (!bounds) {return undefined;}
    const start = selector.rangeModifier === undefined
      ? bounds.rangeStart : bounds.start;
    const selected: TimeSeries[] = [];
    let selectedCount = 0;
    for (const item of cached.series) {
      context.checkTimeout();
      const count = advanceCachedSimpleRangeSeries(item, start, bounds.end);
      if (count === 0) {continue;}
      selectedCount += count;
      selected.push({
        labels: item.labels,
        samples: item.samples.slice(item.startIndex, item.endIndex),
      });
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    return selected;
  }

  private cachedPlainWindow(
    selector: Expression | undefined,
    timestamp: number,
    context: PromQLQueryContext,
  ) {
    if (
      selector?.kind !== 'selector' ||
      selector.rangeMs === undefined ||
      selector.rangeModifier !== undefined
    ) {return undefined;}
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached) {return undefined;}
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(
      selector, timestamp, context,
    );
    return bounds && { cached, bounds };
  }

  cachedRangeSelectorWindowView(
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
    consumeSamples = true,
  ): readonly TimeSeries[] | undefined {
    const plan = this.cachedPlainWindow(selector, timestamp, context);
    if (!plan) {return undefined;}
    const { cached, bounds } = plan;
    const selected: TimeSeries[] = [];
    let selectedCount = 0;
    for (const item of cached.series) {
      context.checkTimeout();
      const count = advanceCachedSimpleRangeSeries(
        item, bounds.rangeStart, bounds.end,
      );
      if (count === 0) {continue;}
      selectedCount += count;
      const view: TimeSeries = { labels: item.labels, samples: item.samples };
      cachedRangeSelectorWindowBounds.set(view, {
        start: item.startIndex,
        end: item.endIndex,
      });
      selected.push(view);
    }
    if (consumeSamples) {
      this.runtime.subqueries.consumeSamples(context, selectedCount);
    }
    return selected;
  }

  cachedRangeSelectorCounts(
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): readonly CachedRangeSelectorCount[] | undefined {
    const plan = this.cachedPlainWindow(selector, timestamp, context);
    if (!plan) {return undefined;}
    const { cached, bounds } = plan;
    const counts: CachedRangeSelectorCount[] = [];
    let selectedCount = 0;
    for (const item of cached.series) {
      context.checkTimeout();
      const count = advanceCachedSimpleRangeSeries(
        item, bounds.rangeStart, bounds.end,
      );
      selectedCount += count;
      if (count > 0) {counts.push({ labels: item.labels, count });}
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    return counts;
  }

  *cachedRangeEndpointSteps(
    name: RangeEndpointName,
    selector: Expression | undefined,
    timestamp: number,
    context: PromQLQueryContext,
  ): CooperativeSteps<PromQLVector | undefined> {
    const plan = this.cachedPlainWindow(selector, timestamp, context);
    if (!plan) {return undefined;}
    const { cached, bounds } = plan;

    const delayed = this.runtime.state.enableDelayedNameRemoval;
    const timestampOnly =
      name === 'ts_of_first_over_time' || name === 'ts_of_last_over_time';
    const result: PromQLVectorSample[] = [];
    let selectedCount = 0;
    let processed = 0;
    for (const item of cached.series) {
      if (++processed % windowYieldInterval === 0) {yield true;}
      context.checkTimeout();
      const { samples } = item;
      // Other functions can advance the selector before this call. Keep
      // the marker position and the cursors that produced it together.
      const window = item.endpointWindow ??= {
        startIndex: 0, endIndex: 0, lastDropIndex: -1,
      };
      while (
        window.startIndex < samples.length &&
        samples[window.startIndex]!.timestamp <= bounds.rangeStart
      ) {
        window.startIndex += 1;
        if (++processed % windowYieldInterval === 0) {
          yield true;
          context.checkTimeout(true);
        }
      }
      window.endIndex = Math.max(window.startIndex, window.endIndex);
      while (
        window.endIndex < samples.length &&
        samples[window.endIndex]!.timestamp <= bounds.rangeEnd
      ) {
        if (hasDropMetricNameMarker(samples[window.endIndex]!)) {
          window.lastDropIndex = window.endIndex;
        }
        window.endIndex += 1;
        if (++processed % windowYieldInterval === 0) {
          yield true;
          context.checkTimeout(true);
        }
      }
      const { startIndex, endIndex, lastDropIndex } = window;
      if (startIndex === endIndex) {continue;}
      selectedCount += endIndex - startIndex;
      const drop = timestampOnly || lastDropIndex >= startIndex;
      const labels = drop && !delayed
        ? removeMetricName(item.labels) : item.labels;
      const sample = rangeEndpointSample(
        name, item, startIndex, endIndex, timestamp, labels,
      );
      if (sample) {
        result.push(withDropMetricNameMarker(sample, drop && delayed));
      }
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    return vector(result);
  }

  *cachedRangeSelectorChangesSteps(
    selector: Expression | undefined,
    timestamp: number,
    context: PromQLQueryContext,
  ): CooperativeSteps<PromQLVector | undefined> {
    const plan = this.cachedPlainWindow(selector, timestamp, context);
    if (!plan || plan.cached.containsHistograms) {return undefined;}
    const { cached, bounds } = plan;

    const delayed = this.runtime.state.enableDelayedNameRemoval;
    const result: PromQLVectorSample[] = [];
    let selectedCount = 0;
    let processed = 0;
    for (const item of cached.series) {
      if (++processed % windowYieldInterval === 0) {yield true;}
      context.checkTimeout();
      const { samples } = item;
      // Other functions may advance the same selector in a shared AST.
      const window = item.changesWindow ??= {
        startIndex: 0, endIndex: 0, count: 0,
      };
      let { startIndex, endIndex, count } = window;

      // Count only pairs whose two samples are in (rangeStart, rangeEnd].
      // Expiring the left sample removes its pair with the next sample.
      while (
        startIndex < samples.length &&
        samples[startIndex]!.timestamp <= bounds.rangeStart
      ) {
        startIndex += 1;
        if (startIndex < endIndex) {
          const expired = changeAt(samples, startIndex);
          if (expired === undefined) {return undefined;}
          count -= expired;
        }
        if (++processed % windowYieldInterval === 0) {
          yield true;
          context.checkTimeout(true);
        }
      }

      // A step wider than the range can skip samples between windows.
      endIndex = Math.max(endIndex, startIndex);
      while (
        endIndex < samples.length &&
        samples[endIndex]!.timestamp <= bounds.rangeEnd
      ) {
        if (endIndex > startIndex) {
          const added = changeAt(samples, endIndex);
          if (added === undefined) {return undefined;}
          count += added;
        }
        endIndex += 1;
        if (++processed % windowYieldInterval === 0) {
          yield true;
          context.checkTimeout(true);
        }
      }
      window.startIndex = startIndex;
      window.endIndex = endIndex;
      window.count = count;
      if (startIndex === endIndex) {continue;}
      selectedCount += endIndex - startIndex;
      result.push(withDropMetricNameMarker({
        labels: delayed ? item.labels : removeMetricName(item.labels),
        timestamp,
        value: count,
      }, delayed));
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    return vector(result);
  }
}
