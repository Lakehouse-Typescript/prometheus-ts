import type { PromQLInfoFunctionContext } from './engine-runtime.js';
import type { CallExpression, Expression, PromQLVector, PromQLVectorSample } from '../ast.js';
import { isNativeHistogramSample, type Sample } from '../../model/sample.js';
import { getLabel, labelsFingerprint, matchesLabelValue, matchesLabels, normalizeLabels } from '../../model/index.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sortCooperatively } from '../../util/sort.js';
import { compareUtf8Strings as compareUtf8 } from '../../util/utf8.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { asVector, vector } from './engine-label-matching.js';
import { infoSeriesMatchers } from './engine-duration-hash.js';
import { interpolateNativeHistogram, type SelectorRangeModifier } from './engine-histogram-interpolation.js';
import { type RangeFunctionArguments, type RangeFunctionResume } from './engine-range-types.js';
import { mean, quantile, populationVarianceCompensated, linearRegression } from './engine-statistics.js';
import { nativeHistogramsEqual, combineNativeHistograms, reconcileNativeHistograms, scaleNativeHistogram } from './engine-histogram-operations.js';
import { nativeHistogramHasReset, nativeHistogramDifference, nativeHistogramCounterIncrease } from './engine-histogram-counter.js';

type InfoSeriesMap = Map<string, Map<string, Sample>>;

type InfoMergeProgress = { processed: number };

function addInfoSampleToMap(infoSeries: InfoSeriesMap, sample: Sample, matchers: ReturnType<typeof infoSeriesMatchers>): boolean {
  if (!matchesLabels(sample.labels, matchers)) {return false;}
  if (isNativeHistogramSample(sample)) {throw new TypeError('info series must contain float samples');}
  const name = getLabel(sample.labels, '__name__');
  if (!name) {return true;}
  const job = getLabel(sample.labels, 'job') ?? '';
  const instance = getLabel(sample.labels, 'instance') ?? '';
  if (job.length === 0 && instance.length === 0) {return true;}
  const identity = JSON.stringify([job, instance]);
  const seriesByIdentity = infoSeries.get(name) ?? new Map<string, Sample>();
  const previous = seriesByIdentity.get(identity);
  if (!previous || sample.timestamp > previous.timestamp) {
    seriesByIdentity.set(identity, sample);
  } else if (sample.timestamp === previous.timestamp
    && labelsFingerprint(sample.labels) !== labelsFingerprint(previous.labels)) {
    throw new TypeError(`info found conflicting ${name} series for job=${JSON.stringify(job)} and instance=${JSON.stringify(instance)}`);
  }
  infoSeries.set(name, seriesByIdentity);
  return true;
}

function matchingInfoSeries(
  names: readonly string[],
  infoSeries: InfoSeriesMap,
  job: string,
  instance: string,
): Sample[] {
  if (job.length === 0 && instance.length === 0) {return [];}
  const identity = JSON.stringify([job, instance]);
  return names.flatMap((name) => {
    const matching = infoSeries.get(name)?.get(identity);
    return matching ? [matching] : [];
  });
}

function collectInfoLabelAdditions(
  sample: PromQLVectorSample,
  matchingSeries: readonly Sample[],
  dataMatchers: ReturnType<typeof infoSeriesMatchers>,
  dataMatcherNames: ReadonlySet<string>,
  context: PromQLQueryContext,
): Map<string, string> {
  const additions = new Map<string, string>();
  for (const infoSample of matchingSeries) {
    for (const label of infoSample.labels) {
      context.checkTimeout();
      if (isInternalInfoLabel(label.name)) {continue;}
      if (dataMatchers.length > 0 && !dataMatcherNames.has(label.name)) {continue;}
      if (getLabel(sample.labels, label.name) !== undefined) {continue;}
      addInfoLabel(additions, label.name, label.value);
    }
  }
  return additions;
}

async function collectInfoLabelAdditionsCooperatively(
  sample: PromQLVectorSample,
  matchingSeries: readonly Sample[],
  dataMatchers: ReturnType<typeof infoSeriesMatchers>,
  dataMatcherNames: ReadonlySet<string>,
  context: PromQLQueryContext,
  progress: InfoMergeProgress,
): Promise<Map<string, string>> {
  const additions = new Map<string, string>();
  for (const infoSample of matchingSeries) {
    for (const label of infoSample.labels) {
      if (isInternalInfoLabel(label.name)) {continue;}
      if (dataMatchers.length > 0 && !dataMatcherNames.has(label.name)) {continue;}
      if (getLabel(sample.labels, label.name) !== undefined) {continue;}
      addInfoLabel(additions, label.name, label.value);
      progress.processed += 1;
      if (progress.processed % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
  }
  return additions;
}

function isInternalInfoLabel(name: string): boolean {
  return name === '__name__' || name === '__type__' || name === '__unit__' || name === 'job' || name === 'instance';
}

function addInfoLabel(additions: Map<string, string>, name: string, value: string): void {
  const existing = additions.get(name);
  if (existing !== undefined && existing !== value) {
    throw new TypeError(`info found conflicting values for data label ${JSON.stringify(name)}`);
  }
  additions.set(name, value);
}

function mergedInfoSample(sample: PromQLVectorSample, additions: ReadonlyMap<string, string>): PromQLVectorSample {
  if (additions.size === 0) {return sample;}
  const labels = normalizeLabels([
    ...sample.labels,
    ...[...additions].map(([name, value]) => ({ name, value })),
  ]);
  return { ...sample, labels };
}

export class PromQLInfoFunctionService {
  constructor(private readonly runtime: PromQLInfoFunctionContext) {}

evaluateInfo(expression: CallExpression, timestamp: number, context: PromQLQueryContext): PromQLVector {
    const inputExpression = expression.arguments[0]!;
    const selectorExpression = expression.arguments[1];
    if (selectorExpression !== undefined
      && (selectorExpression.kind !== 'selector' || selectorExpression.rangeMs !== undefined
        || selectorExpression.offsetMs !== 0 || selectorExpression.at !== undefined)) {
      throw new TypeError('info expects an unmodified label selector as its second argument');
    }
    const selector = selectorExpression?.kind === 'selector' ? selectorExpression : undefined;
    const dataMatchers = selector?.matchers.filter(({ name }) => name !== '__name__') ?? [];
    const dataMatcherNames = new Set(dataMatchers.map(({ name }) => name));
    const matchers = infoSeriesMatchers(selector);
    const input = asVector(this.runtime.metricNameFinalization.evaluateExpression(inputExpression, timestamp, context), 'info');
    const infoTimestamp = inputExpression.kind === 'selector' || inputExpression.kind === 'subquery'
      ? this.runtime.subqueries.resolveAtTimestamp(inputExpression.at, timestamp, context) - inputExpression.offsetMs
      : timestamp;
    const infoSamples = (context.storage ?? this.runtime.state.storage).selectInstant(
      matchers,
      infoTimestamp,
      context.lookbackDeltaMs,
      context,
    );
    this.runtime.subqueries.consumeSamples(context, infoSamples.length);

    const infoSeries: InfoSeriesMap = new Map();
    for (const sample of infoSamples) {
      context.checkTimeout();
      addInfoSampleToMap(infoSeries, sample, matchers);
    }

    const infoNames = [...infoSeries.keys()].sort();
    const nameMatchers = matchers.filter(({ name }) => name === '__name__');
    const dataMatchersRequireMatch = dataMatchers.some((matcher) => !matchesLabelValue('', matcher));
    const results: PromQLVectorSample[] = [];
    for (const sample of input.samples) {
      context.checkTimeout();
      if (matchesLabels(sample.labels, nameMatchers)) {
        results.push(sample);
        continue;
      }
      const job = getLabel(sample.labels, 'job') ?? '';
      const instance = getLabel(sample.labels, 'instance') ?? '';
      const matchingSeries = matchingInfoSeries(infoNames, infoSeries, job, instance);
      if (matchingSeries.length === 0 && dataMatchersRequireMatch) {continue;}
      const additions = collectInfoLabelAdditions(sample, matchingSeries, dataMatchers, dataMatcherNames, context);
      results.push(mergedInfoSample(sample, additions));
    }
    context.checkTimeout(true);
    return vector(results);
  }

async evaluateInfoCooperatively(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLVector> {
    const inputExpression = expression.arguments[0]!;
    const selectorExpression = expression.arguments[1];
    if (selectorExpression !== undefined
      && (selectorExpression.kind !== 'selector' || selectorExpression.rangeMs !== undefined
        || selectorExpression.offsetMs !== 0 || selectorExpression.at !== undefined)) {
      throw new TypeError('info expects an unmodified label selector as its second argument');
    }
    const selector = selectorExpression?.kind === 'selector' ? selectorExpression : undefined;
    const dataMatchers = selector?.matchers.filter(({ name }) => name !== '__name__') ?? [];
    const dataMatcherNames = new Set(dataMatchers.map(({ name }) => name));
    const matchers = infoSeriesMatchers(selector);
    const input = asVector(await this.runtime.metricNameFinalization.evaluateExpressionAsync(inputExpression, timestamp, context), 'info');
    const infoTimestamp = inputExpression.kind === 'selector' || inputExpression.kind === 'subquery'
      ? this.runtime.subqueries.resolveAtTimestamp(inputExpression.at, timestamp, context) - inputExpression.offsetMs
      : timestamp;
    const infoSamples = await this.runtime.subqueries.selectInstantCooperatively(
      context.storage ?? this.runtime.state.storage,
      matchers,
      infoTimestamp,
      context.lookbackDeltaMs,
      context,
    );
    this.runtime.subqueries.consumeSamples(context, infoSamples.length);

    const infoSeries: InfoSeriesMap = new Map();
    const progress: InfoMergeProgress = { processed: 0 };
    for (const sample of infoSamples) {
      if (!addInfoSampleToMap(infoSeries, sample, matchers)) {continue;}
      progress.processed += 1;
      if (progress.processed % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }

    const infoNames = [...infoSeries.keys()];
    await sortCooperatively(infoNames, compareUtf8, context.checkTimeout);
    const nameMatchers = matchers.filter(({ name }) => name === '__name__');
    const dataMatchersRequireMatch = dataMatchers.some((matcher) => !matchesLabelValue('', matcher));
    const results: PromQLVectorSample[] = [];
    for (const sample of input.samples) {
      if (matchesLabels(sample.labels, nameMatchers)) {
        results.push(sample);
      } else {
        const job = getLabel(sample.labels, 'job') ?? '';
        const instance = getLabel(sample.labels, 'instance') ?? '';
        const matchingSeries = matchingInfoSeries(infoNames, infoSeries, job, instance);
        if (!(matchingSeries.length === 0 && dataMatchersRequireMatch)) {
          const additions = await collectInfoLabelAdditionsCooperatively(
            sample,
            matchingSeries,
            dataMatchers,
            dataMatcherNames,
            context,
            progress,
          );
          results.push(mergedInfoSample(sample, additions));
        }
      }
      progress.processed += 1;
      if (progress.processed % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    context.checkTimeout(true);
    return vector(results);
  }

async classicHistogramFractionCooperatively(
    lower: number,
    upper: number,
    bucketsInput: readonly { upperBound: number; count: number }[],
    context: PromQLQueryContext,
  ): Promise<number> {
    if (Number.isNaN(lower) || Number.isNaN(upper)) {return Number.NaN;}
    const sorted = [...bucketsInput];
    await sortCooperatively(sorted, (left, right) => {
      const comparison = left.upperBound - right.upperBound;
      return Number.isNaN(comparison) ? 0 : comparison;
    }, context.checkTimeout);
    const buckets: { upperBound: number; count: number }[] = [];
    let processed = 0;
    for (const bucket of sorted) {
      const previous = buckets.at(-1);
      if (previous?.upperBound === bucket.upperBound) {previous.count += bucket.count;}
      else {buckets.push({ ...bucket });}
      processed += 1;
      if (processed % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    if (buckets.length === 0 || buckets.at(-1)?.upperBound !== Infinity) {return Number.NaN;}
    const total = buckets.at(-1)!.count;
    if (total === 0 || Number.isNaN(total)) {return Number.NaN;}
    if (lower >= upper) {return 0;}

    const cumulativeAt = async (value: number): Promise<number> => {
      if (value === -Infinity) {return 0;}
      if (value === Infinity) {return total;}
      let bucketIndex = 0;
      while (bucketIndex < buckets.length && value > buckets[bucketIndex]!.upperBound) {
        bucketIndex += 1;
        processed += 1;
        if (processed % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
      const bucket = buckets[bucketIndex]!;
      const previous = buckets[bucketIndex - 1];
      if (!previous) {
        if (bucket.upperBound <= 0) {return bucket.count;}
        return bucket.count * (value / bucket.upperBound);
      }
      if (bucket.upperBound === Infinity) {return previous.count;}
      const fraction = (value - previous.upperBound) / (bucket.upperBound - previous.upperBound);
      return previous.count + (bucket.count - previous.count) * fraction;
    };

    const lowerCount = await cumulativeAt(lower);
    const upperCount = await cumulativeAt(upper);
    context.checkTimeout(true);
    return (upperCount - lowerCount) / total;
  }

rangeExpressionMetadata(
    expression: Expression,
    timestamp: number,
    context: PromQLQueryContext,
  ): { rangeMs: number; rangeEnd: number; rangeModifier?: SelectorRangeModifier } | undefined {
    if (expression.kind === 'selector' && expression.rangeMs !== undefined) {
      return {
        rangeMs: expression.rangeMs,
        rangeEnd: this.runtime.subqueries.resolveAtTimestamp(expression.at, timestamp, context) - expression.offsetMs,
        ...(expression.rangeModifier === undefined ? {} : { rangeModifier: expression.rangeModifier }),
      };
    }
    if (expression.kind === 'subquery') {
      return {
        rangeMs: expression.rangeMs,
        rangeEnd: this.runtime.subqueries.resolveAtTimestamp(expression.at, timestamp, context) - expression.offsetMs,
      };
    }
    return undefined;
  }

evaluateRangeFunction(...args: RangeFunctionArguments): PromQLVector {
    const steps = this.runtime.rangeFunction.evaluateRangeFunctionSteps(...args);
    let step = steps.next();
    while (!step.done) {
      const request = step.value;
      if (request.kind === 'checkpoint') {
        args[8]?.();
        step = steps.next();
        continue;
      }
      let result: RangeFunctionResume;
      switch (request.kind) {
        case 'mean': result = mean(request.values); break;
        case 'quantile': result = quantile(request.q, request.values); break;
        case 'variance': result = populationVarianceCompensated(request.values); break;
        case 'regression': result = linearRegression(request.samples, request.interceptTimestamp); break;
        case 'histogram-equal': result = nativeHistogramsEqual(request.left, request.right); break;
        case 'histogram-reset': result = nativeHistogramHasReset(request.previous, request.current, request.useStartTimestamps); break;
        case 'histogram-combine': result = combineNativeHistograms(request.histograms, request.average); break;
        case 'histogram-reconcile': result = reconcileNativeHistograms(request.histograms); break;
        case 'histogram-difference': result = nativeHistogramDifference(request.previous, request.current); break;
        case 'histogram-counter-increase':
          result = nativeHistogramCounterIncrease(request.samples, request.useStartTimestamps, request.rangeStart, args[8]);
          break;
        case 'histogram-scale': result = scaleNativeHistogram(request.histogram, request.factor); break;
        case 'histogram-interpolate':
          result = interpolateNativeHistogram(request.left, request.right, request.fraction, request.isCounter, request.useStartTimestamps);
          break;
      }
      step = steps.next(result);
    }
    return step.value;
  }
}
