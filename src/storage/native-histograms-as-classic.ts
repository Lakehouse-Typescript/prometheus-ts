import { matchesLabels } from '../model/labels.js';
import type { Sample, TimeSeries } from '../model/sample.js';
import type { Queryable, QuerySelectorRange, TimeRange } from './interfaces.js';
import {
  classicHistogramSelector,
  checkpointCooperatively,
  projectedSamples,
  projectedSamplesCooperatively,
} from './native-histograms-as-classic-projection.js';
import {
  estimateSelectedRanges,
  estimateSelectedRangesCooperatively,
  mergeInstantSamples,
  mergeInstantSamplesCooperatively,
  mergeTimeSeries,
  mergeTimeSeriesCooperatively,
  recordRead,
  convertedSeries,
  convertedSeriesCooperatively,
  withReadCallbacks,
  withoutReadCallbacks,
} from './native-histograms-as-classic-operations.js';

function convertedSelectors(selectors: readonly QuerySelectorRange[]): readonly QuerySelectorRange[] {
  const converted = new Map<string, QuerySelectorRange>();
  const compareStrings = (left: string, right: string): number => {
    if (left < right) { return -1; }
    if (left > right) { return 1; }
    return 0;
  };
  const add = (selector: QuerySelectorRange): void => {
    const sortedMatchers = [...selector.matchers].sort((left, right) => {
      return compareStrings(left.name, right.name)
        || compareStrings(left.operator, right.operator)
        || compareStrings(left.value, right.value);
    });
    const key = JSON.stringify([
      selector.start,
      selector.end,
      sortedMatchers.map(({ name, operator, value }) => [name, operator, value]),
      selector.estimatedEvaluations ?? 'unset',
      selector.sampleWindowMs ?? 'unset',
      selector.instantSamplesPerEvaluation ?? 'unset',
    ]);
    if (!converted.has(key)) {converted.set(key, selector);}
  };

  for (const selector of selectors) {
    add(selector);
    const target = classicHistogramSelector(selector.matchers);
    if (target?.canConvert) {add({ ...selector, matchers: target.sourceMatchers });}
  }
  return Object.freeze([...converted.values()]);
}

function createInstantIterator(
  storage: Queryable,
  source: NonNullable<Queryable['iterateInstant']>,
): NonNullable<Queryable['iterateInstant']> {
  return async function* (matchers, timestamp, lookbackMs, context) {
    const target = classicHistogramSelector(matchers);
    if (!target?.canConvert) {
      for await (const sample of source.call(storage, matchers, timestamp, lookbackMs, context)) {yield sample;}
      return;
    }

    const selectionContext = withoutReadCallbacks(context);
    const classic: Sample[] = [];
    const native: Sample[] = [];
    let processed = 0;
    for await (const sample of source.call(storage, matchers, timestamp, lookbackMs, selectionContext)) {
      classic.push(sample);
      processed += 1;
      await checkpointCooperatively(context, processed);
    }
    for await (const sample of source.call(storage, target.sourceMatchers, timestamp, lookbackMs, selectionContext)) {
      native.push(sample);
      processed += 1;
      await checkpointCooperatively(context, processed);
    }

    const converted: Sample[] = [];
    for (const sample of native) {
      for await (const item of projectedSamplesCooperatively(sample, target, context)) {
        if (matchesLabels(item.labels, matchers)) {converted.push(item);}
        processed += 1;
        await checkpointCooperatively(context, processed);
      }
    }
    const result = await mergeInstantSamplesCooperatively(classic, converted, context);
    for (const sample of result) {
      context?.checkTimeout();
      context?.onSeriesRead?.(sample.labels);
      context?.onSampleRead?.(sample);
      yield sample;
    }
    context?.checkTimeout(true);
  };
}

function createRawRangeIterator(
  storage: Queryable,
  source: NonNullable<Queryable['iterateRawRange']>,
): NonNullable<Queryable['iterateRawRange']> {
  return async function* (matchers, range, context) {
    const target = classicHistogramSelector(matchers);
    if (!target?.canConvert) {
      for await (const series of source.call(storage, matchers, range, context)) {yield series;}
      return;
    }

    const selectionContext = withoutReadCallbacks(context);
    const classic: TimeSeries[] = [];
    const native: TimeSeries[] = [];
    let processed = 0;
    for await (const series of source.call(storage, matchers, range, selectionContext)) {
      classic.push(series);
      processed += 1;
      await checkpointCooperatively(context, processed);
    }
    for await (const series of source.call(storage, target.sourceMatchers, range, selectionContext)) {
      native.push(series);
      processed += 1;
      await checkpointCooperatively(context, processed);
    }

    const converted: TimeSeries[] = [];
    for (const series of native) {
      for (const item of await convertedSeriesCooperatively(series, target, context)) {
        if (matchesLabels(item.labels, matchers)) {converted.push(item);}
        processed += 1;
        await checkpointCooperatively(context, processed);
      }
    }
    const result = await mergeTimeSeriesCooperatively(classic, converted, context);
    for (const series of result) {
      context?.checkTimeout();
      context?.onSeriesRead?.(series.labels);
      for (const sample of series.samples) {
        context?.checkTimeout();
        context?.onSampleRead?.(sample);
        processed += 1;
        await checkpointCooperatively(context, processed);
      }
      yield series;
    }
    context?.checkTimeout(true);
  };
}

export function nativeHistogramsAsClassicQueryable(storage: Queryable): Queryable {
  const sourceIterateInstant = storage.iterateInstant;
  const sourceIterateRawRange = storage.iterateRawRange;
  const queryable: Queryable = {
    ...(storage.prepareQuery === undefined ? {} : {
      prepareQuery: async (selectors, context) => {
        const prepared = await storage.prepareQuery!(convertedSelectors(selectors), context);
        return nativeHistogramsAsClassicQueryable(prepared);
      },
    }),
    ...(sourceIterateInstant === undefined ? {} : {
      iterateInstant: createInstantIterator(storage, sourceIterateInstant),
    }),
    ...(sourceIterateRawRange === undefined ? {} : {
      iterateRawRange: createRawRangeIterator(storage, sourceIterateRawRange),
    }),
    estimateQueryCost: (selectors, context) => {
      const converted = selectors.filter((selector) => classicHistogramSelector(selector.matchers)?.canConvert);
      const untouched = selectors.filter((selector) => !classicHistogramSelector(selector.matchers)?.canConvert);
      let seriesTouched = 0;
      let samplesRead = 0;
      if (untouched.length > 0) {
        const estimate = storage.estimateQueryCost?.(untouched, context)
          ?? estimateSelectedRanges(queryable, untouched, context);
        seriesTouched = estimate.seriesTouched;
        samplesRead = estimate.samplesRead;
      }
      for (const selector of converted) {
        context.checkTimeout();
        const estimate = estimateSelectedRanges(queryable, [selector], context);
        seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + estimate.seriesTouched);
        samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + estimate.samplesRead);
      }
      return Object.freeze({ seriesTouched, samplesRead });
    },
    estimateQueryCostAsync: async (selectors, context) => {
      const converted = selectors.filter((selector) => classicHistogramSelector(selector.matchers)?.canConvert);
      const untouched = selectors.filter((selector) => !classicHistogramSelector(selector.matchers)?.canConvert);
      let seriesTouched = 0;
      let samplesRead = 0;
      if (untouched.length > 0) {
        const estimate = storage.estimateQueryCostAsync
          ? await storage.estimateQueryCostAsync(untouched, context)
          : storage.estimateQueryCost?.(untouched, context)
            ?? estimateSelectedRanges(queryable, untouched, context);
        seriesTouched = estimate.seriesTouched;
        samplesRead = estimate.samplesRead;
      }
      for (const selector of converted) {
        context.checkTimeout();
        const estimate = await estimateSelectedRangesCooperatively(queryable, [selector], context);
        seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + estimate.seriesTouched);
        samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + estimate.samplesRead);
      }
      return Object.freeze({ seriesTouched, samplesRead });
    },
    selectInstant: (matchers, timestamp, lookbackMs, context) => {
      const target = classicHistogramSelector(matchers);
      if (!target?.canConvert) {return storage.selectInstant(matchers, timestamp, lookbackMs, context);}

      const selectionContext = withoutReadCallbacks(context);
      const classic = storage.selectInstant(matchers, timestamp, lookbackMs, selectionContext);
      const native = storage.selectInstant(target.sourceMatchers, timestamp, lookbackMs, selectionContext);
      const converted = native.flatMap((sample) => projectedSamples(sample, target, () => context?.checkTimeout()))
        .filter((sample) => matchesLabels(sample.labels, matchers));
      const result = mergeInstantSamples(classic, converted, context);
      withReadCallbacks(context, result);
      return result;
    },
    selectRange: (matchers, range: TimeRange, context) => {
      const target = classicHistogramSelector(matchers);
      if (!target?.canConvert) {return storage.selectRange(matchers, range, context);}

      const selectionContext = withoutReadCallbacks(context);
      const classic = storage.selectRange(matchers, range, selectionContext);
      const native = storage.selectRange(target.sourceMatchers, range, selectionContext);
      const converted = native.flatMap((item) => convertedSeries(item, target, context))
        .filter((item) => matchesLabels(item.labels, matchers));
      const result = mergeTimeSeries(classic, converted, context);
      recordRead(context, result);
      return result;
    },
    selectSeries: (matchers, range) => storage.selectSeries(matchers, range),
    labelNames: (matchers) => storage.labelNames(matchers),
    labelValues: (name, matchers) => storage.labelValues(name, matchers),
  };
  return queryable;
}
