import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { CallExpression, Expression, SelectorExpression } from '../ast.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import type { Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type {
  CachedRateRangeCall,
  PromQLQueryContext,
} from './engine-query-cost.js';
import { type RangeSeriesMap } from './engine-range-storage-common.js';
import {
  advanceAlignedRateWindow,
} from './engine-cached-rate-range-bounds-utils.js';

type CachedRateCallSelection = Readonly<{
  call: CallExpression;
  selector: SelectorExpression;
  expectAggregate: boolean;
}>;

type CachedRateOutputIndexes = Readonly<{
  labels: readonly (readonly Label[])[];
  keys: readonly string[];
  byLabels: ReadonlyMap<readonly Label[], number>;
  byKey: ReadonlyMap<string, number>;
}>;

function selectCachedRateCall(
  expression: Expression,
): CachedRateCallSelection | undefined {
  let call: CallExpression | undefined;
  let expectAggregate = false;
  if (expression.kind === 'call' && isRateName(expression.name)) {
    call = expression;
  } else if (
    expression.kind === 'aggregate' &&
    expression.operator === 'sum' &&
    expression.parameter === undefined &&
    expression.expression.kind === 'call' &&
    isRateName(expression.expression.name)
  ) {
    call = expression.expression;
    expectAggregate = true;
  }
  if (!call) {
    return undefined;
  }
  const selector = call.arguments[0];
  if (
    call.arguments.length !== 1 ||
    selector?.kind !== 'selector' ||
    selector.rangeMs === undefined ||
    selector.rangeModifier !== undefined
  ) {
    return undefined;
  }
  return { call, selector, expectAggregate };
}

function isRateName(name: string): boolean {
  return name === 'rate' || name === 'irate' || name === 'increase';
}

function createCachedRateOutputIndexes(
  cached: CachedRateRangeCall,
): CachedRateOutputIndexes | undefined {
  const labels = cached.aggregate
    ? cached.aggregate.groups.map((group) => group.labels)
    : cached.series.map((item) => item.outputLabels);
  const keys = labels.map(labelsFingerprint);
  const byLabels = new Map<readonly Label[], number>();
  const byKey = new Map<string, number>();
  const seenKeys = new Set<string>();
  for (let index = 0; index < labels.length; index += 1) {
    const labelSet = labels[index]!;
    const key = keys[index]!;
    if (seenKeys.has(key)) {
      return undefined;
    }
    seenKeys.add(key);
    byLabels.set(labelSet, index);
    byKey.set(key, index);
  }
  return { labels, keys, byLabels, byKey };
}

export class PromQLCachedRateRangeFastPathService {
  constructor(private readonly runtime: PromQLRangeEvaluationContext) {}

  async appendDirectCachedRateRangeCooperatively(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultUnits: (units: number) => void,
  ): Promise<boolean> {
    if (this.runtime.state.enableDelayedNameRemoval) {return false;}
    const selection = selectCachedRateCall(expression);
    if (!selection) {return false;}
    const cached = context.rangeEvaluation?.rateCalls?.get(selection.call);
    if (
      !cached ||
      cached.selector !== selection.selector ||
      cached.name === 'resets' ||
      Boolean(cached.aggregate) !== selection.expectAggregate
    ) {
      return false;
    }
    if (!selection.expectAggregate && !cached.aggregate
      && cached.series.every((item) => item.resetIndexes.length <= 1_024)
      && await this.appendDirectUnaggregatedCachedRateRangeCooperatively(
        cached,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultUnits,
      )) {return true;}
    const outputIndexes = createCachedRateOutputIndexes(cached);
    if (!outputIndexes) {return false;}
    await this.appendCachedRateRangeResults(
      cached,
      start,
      end,
      step,
      context,
      series,
      reserveRangeResultUnits,
      outputIndexes,
    );
    return true;
  }

  private async appendCachedRateRangeResults(
    cached: CachedRateRangeCall,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultUnits: (units: number) => void,
    outputIndexes: CachedRateOutputIndexes,
  ): Promise<void> {
    const outputTargets = new Array<
      | { labels: readonly Label[]; samples: Sample[]; lastTimestamp: number }
      | undefined
    >(outputIndexes.labels.length);
    for (
      let stepIndex = 0, timestamp = start;
      timestamp <= end;
      stepIndex += 1, timestamp += step
    ) {
      if (stepIndex > 0 && stepIndex % 32 === 0) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      context.checkTimeout();
      const result =
        await this.runtime.cachedRateCalls.evaluateCachedRateRangeCooperatively(
          cached,
          timestamp,
          context,
        );
      this.runtime.subqueries.consumeSamples(context, result.samples.length);
      if (result.samples.length > 0) {
        reserveRangeResultUnits(result.samples.length);
      }
      for (
        let sampleIndex = 0;
        sampleIndex < result.samples.length;
        sampleIndex += 1
      ) {
        if (sampleIndex > 0 && sampleIndex % 1_024 === 0) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const sample = result.samples[sampleIndex]!;
        const outputIndex =
          outputIndexes.byLabels.get(sample.labels) ??
          outputIndexes.byKey.get(labelsFingerprint(sample.labels));
        if (outputIndex === undefined || !('value' in sample)) {
          throw new TypeError(
            'Cached rate output did not match its prepared series',
          );
        }
        const key = outputIndexes.keys[outputIndex]!;
        let target = outputTargets[outputIndex];
        if (!target) {
          target = series.get(key);
          if (target?.lastTimestamp === timestamp) {
            throw new TypeError(
              'vector cannot contain metrics with the same labelset',
            );
          }
          if (!target) {
            target = {
              labels: outputIndexes.labels[outputIndex]!,
              samples: [],
              lastTimestamp: Number.NaN,
            };
            series.set(key, target);
          }
          outputTargets[outputIndex] = target;
        } else if (target.lastTimestamp === timestamp) {
          throw new TypeError(
            'vector cannot contain metrics with the same labelset',
          );
        }
        const outputSample: Sample = {
          labels: target.labels,
          timestamp,
          value: sample.value,
        };
        target.samples.push(outputSample);
        target.lastTimestamp = timestamp;
      }
    }
  }

  async appendDirectUnaggregatedCachedRateRangeCooperatively(
    cached: CachedRateRangeCall,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultUnits: (units: number) => void,
  ): Promise<boolean> {
    const outputLabels = cached.series.map((item) => item.outputLabels);
    const outputKeys = outputLabels.map(labelsFingerprint);
    const seenOutputKeys = new Set<string>();
    for (const key of outputKeys) {
      if (seenOutputKeys.has(key)) {return false;}
      seenOutputKeys.add(key);
    }

    const outputTargets = new Array<
      | { labels: readonly Label[]; samples: Sample[]; lastTimestamp: number }
      | undefined
    >(cached.series.length);
    const activeSeriesIndexes: number[] = [];
    const outputValues = new Float64Array(cached.series.length);
    for (
      let stepIndex = 0, timestamp = start;
      timestamp <= end;
      stepIndex += 1, timestamp += step
    ) {
      if (stepIndex > 0 && stepIndex % 32 === 0) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      context.checkTimeout();
      activeSeriesIndexes.length = 0;
      let samplesRead = 0;
      const rangeEnd =
        cached.selector.at === undefined
          ? timestamp - cached.selector.offsetMs
          : this.runtime.subqueries.resolveAtTimestamp(
              cached.selector.at,
              timestamp,
              context,
            ) - cached.selector.offsetMs;
      const rangeStart = rangeEnd - cached.rangeMs;
      const alignedWindow = cached.alignedWindow
        ? advanceAlignedRateWindow(cached.alignedWindow, rangeStart, rangeEnd)
        : undefined;
      for (
        let seriesIndex = 0;
        seriesIndex < cached.series.length;
        seriesIndex += 1
      ) {
        if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const item = cached.series[seriesIndex]!;
        const value =
          this.runtime.cachedRateCalls.evaluateCachedRateSeriesValueFast(
            cached,
            item,
            rangeStart,
            rangeEnd,
            context,
            alignedWindow,
          );
        samplesRead += item.endIndex - item.startIndex;
        if (value !== undefined) {
          activeSeriesIndexes.push(seriesIndex);
          outputValues[seriesIndex] = value;
        }
      }
      this.runtime.subqueries.consumeSamples(context, samplesRead);
      this.runtime.subqueries.consumeSamples(
        context,
        activeSeriesIndexes.length,
      );
      if (activeSeriesIndexes.length > 0) {
        reserveRangeResultUnits(activeSeriesIndexes.length);
      }
      for (let index = 0; index < activeSeriesIndexes.length; index += 1) {
        if (index > 0 && index % 1_024 === 0) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const seriesIndex = activeSeriesIndexes[index]!;
        let target = outputTargets[seriesIndex];
        if (!target) {
          const key = outputKeys[seriesIndex]!;
          target = series.get(key);
          if (target?.lastTimestamp === timestamp) {
            throw new TypeError(
              'vector cannot contain metrics with the same labelset',
            );
          }
          if (!target) {
            target = {
              labels: outputLabels[seriesIndex]!,
              samples: [],
              lastTimestamp: Number.NaN,
            };
            series.set(key, target);
          }
          outputTargets[seriesIndex] = target;
        } else if (target.lastTimestamp === timestamp) {
          throw new TypeError(
            'vector cannot contain metrics with the same labelset',
          );
        }
        const outputSample: Sample = {
          labels: target.labels,
          timestamp,
          value: outputValues[seriesIndex]!,
        };
        target.samples.push(outputSample);
        target.lastTimestamp = timestamp;
      }
      context.checkTimeout(true);
    }
    return true;
  }
}
