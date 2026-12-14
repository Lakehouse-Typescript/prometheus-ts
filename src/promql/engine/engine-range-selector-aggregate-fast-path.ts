import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type {
  Expression,
  PromQLValue,
  PromQLVectorSample,
  SelectorExpression,
} from '../ast.js';
import type { Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PromQLQueryContext } from './engine-query-cost.js';
import { evaluateAggregate } from './engine-aggregation.js';
import { vector } from './engine-label-matching.js';
import {
  type RangeSeriesMap,
  summarizePreparedRangeSamples,
  loadPreparedSelectorSeries,
} from './engine-range-storage-common.js';
import {
  appendDirectSelectorAggregateGroupsCooperatively,
} from './engine-range-selector-aggregate-groups.js';

type RangeValueAppender = (
  value: PromQLValue,
  timestamp: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultSample: (sample: Sample) => void,
) => void | Promise<void>;

export class PromQLRangeSelectorAggregateFastPathService {
  constructor(
    private readonly runtime: PromQLRangeEvaluationContext,
    private readonly appendRangeValue: RangeValueAppender,
  ) {}

  private async appendGroupsIfPossible(
    expression: Extract<Expression, { kind: 'aggregate' }>,
    preparedSeries: NonNullable<
      Awaited<ReturnType<typeof loadPreparedSelectorSeries>>
    >,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
  ): Promise<boolean> {
    if (
      !['sum', 'avg', 'min', 'max', 'count', 'group'].includes(
        expression.operator,
      )
    ) {
      return false;
    }
    for (const item of preparedSeries) {
      if (
        (await summarizePreparedRangeSamples(item.samples, context))
          .containsHistograms
      ) {
        return false;
      }
    }
    await appendDirectSelectorAggregateGroupsCooperatively(
      this.runtime,
      expression,
      preparedSeries,
      start,
      end,
      step,
      context,
      series,
      reserveRangeResultSample,
    );
    return true;
  }

  async appendDirectSelectorAggregateRangeCooperatively(
    expression: Extract<Expression, { kind: 'aggregate' }>,
    selector: SelectorExpression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
  ): Promise<boolean> {
    if (
      ![
        'sum',
        'avg',
        'min',
        'max',
        'count',
        'group',
        'stddev',
        'stdvar',
      ].includes(expression.operator)
    ) {
      return false;
    }
    const preparedSeries = await loadPreparedSelectorSeries(
      selector,
      start,
      end,
      step,
      context,
    );
    if (!preparedSeries) {return false;}

    if (
      await this.appendGroupsIfPossible(
        expression,
        preparedSeries,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultSample,
      )
    ) {
      return true;
    }

    const cursors = new Array<number>(preparedSeries.length).fill(-1);
    const selectedSamples: Sample[] = [];
    const lookbackDeltaMs = context.lookbackDeltaMs;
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
      selectedSamples.length = 0;
      for (
        let seriesIndex = 0;
        seriesIndex < preparedSeries.length;
        seriesIndex += 1
      ) {
        if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const samples = preparedSeries[seriesIndex]!.samples;
        let sampleIndex = cursors[seriesIndex]!;
        while (
          sampleIndex + 1 < samples.length &&
          samples[sampleIndex + 1]!.timestamp <= timestamp
        ) {
          sampleIndex += 1;
        }
        cursors[seriesIndex] = sampleIndex;
        const sample = samples[sampleIndex];
        if (
          !sample ||
          sample.timestamp > timestamp ||
          sample.stale ||
          timestamp - sample.timestamp >= lookbackDeltaMs
        ) {
          continue;
        }
        selectedSamples.push(sample);
      }
      this.runtime.subqueries.consumeSamples(context, selectedSamples.length);
      const value = evaluateAggregate(
        expression,
        vector(selectedSamples as PromQLVectorSample[]),
        undefined,
        timestamp,
        context,
        this.runtime.state.enableTypeAndUnitLabels,
      );
      const appendResult = this.appendRangeValue(
        value,
        timestamp,
        context,
        series,
        reserveRangeResultSample,
      );
      if (appendResult instanceof Promise) {
        await appendResult;
      }
    }
    return true;
  }

}
