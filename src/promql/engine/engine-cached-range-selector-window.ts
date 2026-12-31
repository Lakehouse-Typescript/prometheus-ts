import type { PromQLCachedRangeSelectorWindowContext } from './engine-runtime.js';
import type {
  Expression, PromQLVector, PromQLVectorSample, SelectorExpression,
} from '../ast.js';
import type { CooperativeSteps } from '../../util/cooperative.js';
import { removeMetricName, vector } from './engine-label-matching.js';
import { withDropMetricNameMarker } from './engine-query-context.js';
import type { Queryable } from '../../storage/interfaces.js';
import { isNativeHistogramSample, type Sample, type TimeSeries } from '../../model/sample.js';
import { samePromQLFloatValue } from './engine-statistics.js';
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

const changesYieldInterval = 16_384;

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

cachedRangeSelectorWindow(
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
    consumeSamples = true,
  ): readonly TimeSeries[] | undefined {
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached) {return undefined;}
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(selector, timestamp, context);
    if (!bounds) {return undefined;}
    const selected: TimeSeries[] = [];
    let selectedCount = 0;
    for (const item of cached.series) {
      context.checkTimeout();
      while (item.endIndex < item.samples.length
        && item.samples[item.endIndex]!.timestamp <= bounds.end) {item.endIndex += 1;}
      if (selector.rangeModifier === undefined) {
        while (item.startIndex < item.endIndex
          && item.samples[item.startIndex]!.timestamp <= bounds.rangeStart) {item.startIndex += 1;}
      } else {
        while (item.startIndex < item.endIndex
          && item.samples[item.startIndex]!.timestamp <= bounds.start) {
          item.startIndex += 1;
        }
      }
      const count = item.endIndex - item.startIndex;
      if (count === 0) {continue;}
      selectedCount += count;
      selected.push({
        labels: item.labels,
        samples: item.samples.slice(item.startIndex, item.endIndex),
      });
    }
    if (consumeSamples) {this.runtime.subqueries.consumeSamples(context, selectedCount);}
    return selected;
  }

  cachedRangeSelectorWindowView(
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
    consumeSamples = true,
  ): readonly TimeSeries[] | undefined {
    if (selector.rangeModifier !== undefined) {return undefined;}
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached) {return undefined;}
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(
      selector,
      timestamp,
      context,
    );
    if (!bounds) {return undefined;}
    const selected: TimeSeries[] = [];
    let selectedCount = 0;
    for (const item of cached.series) {
      context.checkTimeout();
      while (
        item.endIndex < item.samples.length &&
        item.samples[item.endIndex]!.timestamp <= bounds.end
      ) {
        item.endIndex += 1;
      }
      while (
        item.startIndex < item.endIndex &&
        item.samples[item.startIndex]!.timestamp <= bounds.rangeStart
      ) {
        item.startIndex += 1;
      }
      const count = item.endIndex - item.startIndex;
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
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached) {return undefined;}
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(selector, timestamp, context);
    if (!bounds || selector.rangeModifier !== undefined) {return undefined;}
    const counts: CachedRangeSelectorCount[] = [];
    let selectedCount = 0;
    for (const item of cached.series) {
      context.checkTimeout();
      while (item.endIndex < item.samples.length
        && item.samples[item.endIndex]!.timestamp <= bounds.end) {item.endIndex += 1;}
      while (item.startIndex < item.endIndex
        && item.samples[item.startIndex]!.timestamp <= bounds.rangeStart) {item.startIndex += 1;}
      const count = item.endIndex - item.startIndex;
      selectedCount += count;
      if (count > 0) {counts.push({ labels: item.labels, count });}
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    return counts;
  }

  *cachedRangeSelectorChangesSteps(
    selector: Expression | undefined,
    timestamp: number,
    context: PromQLQueryContext,
  ): CooperativeSteps<PromQLVector | undefined> {
    if (
      selector?.kind !== 'selector' ||
      selector.rangeMs === undefined ||
      selector.rangeModifier !== undefined
    ) {
      return undefined;
    }
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached || cached.containsHistograms) {return undefined;}
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(
      selector,
      timestamp,
      context,
    );
    if (!bounds) {return undefined;}

    const delayed = this.runtime.state.enableDelayedNameRemoval;
    const result: PromQLVectorSample[] = [];
    let selectedCount = 0;
    let processed = 0;
    for (const item of cached.series) {
      if (++processed % changesYieldInterval === 0) {yield true;}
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
        if (++processed % changesYieldInterval === 0) {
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
        if (++processed % changesYieldInterval === 0) {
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
