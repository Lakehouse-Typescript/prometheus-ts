import type { PromQLQueryExecutionContext } from './engine-runtime.js';
import type { CallExpression, Expression, PromQLValue } from '../ast.js';
import type { Queryable } from '../../storage/interfaces.js';
import { sampleReadUnits, type Sample } from '../../model/sample.js';
import { formatPromQL } from '../format.js';
import {
  promQLExecutionError,
  queryLogTimestamp,
  PromQLQueryTimeoutError,
  type PromQLQueryEvaluationOptions,
  type PromQLQueryCostTracker,
} from './engine-query-context.js';
import { resolveExpressionDurations } from './engine-duration-hash.js';
import {
  type PromQLQueryContext,
  type PromQLRangeResult,
} from './engine-query-cost.js';
import { labelsForAbsent, vector } from './engine-label-matching.js';
import {
  withHistogramStatsSelectors,
} from './engine-histogram-stats-selectors.js';
import {
  extendedSelectorResult, extendedSelectorResultCooperatively,
} from './engine-extended-selector-result.js';

type ResolvedEvaluationOptions = ReturnType<
  PromQLQueryExecutionContext['options']['resolveEvaluationOptions']
>;

function createInstantExecutionContext(
  runtime: PromQLQueryExecutionContext,
  timestamp: number,
  options: PromQLQueryEvaluationOptions,
  storage: Queryable,
  resolved: ResolvedEvaluationOptions,
  checkTimeout: (force?: boolean) => void,
): Readonly<{
  context: PromQLQueryContext;
  tracker: PromQLQueryCostTracker | undefined;
}> {
  const tracker = runtime.options.createCostTracker(resolved, options);
  const queryStorage = tracker
    ? runtime.options.trackQueryable(storage, tracker)
    : storage;
  const context: PromQLQueryContext = {
    start: timestamp,
    end: timestamp,
    step: 0,
    queryStart: timestamp,
    queryEnd: timestamp,
    checkTimeout,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    storage: queryStorage,
    lookbackDeltaMs: runtime.options.resolveLookbackDeltaMs(options),
    useStartTimestamps:
      options.useStartTimestamps ?? runtime.state.useStartTimestamps,
    annotations: new Set(),
    ...(options.onAnnotation === undefined
      ? {}
      : { onAnnotation: options.onAnnotation }),
    budget: {
      samples: 0,
      peakSamples: 0,
      subqueryEvaluations: 0,
      subquerySamples: 0,
      resultSamples: 0,
      intermediateSampleLimit: runtime.state.maxSamplesPerQuery,
    },
  };
  return { context, tracker };
}

function recordInstantExecutionMetrics(
  runtime: PromQLQueryExecutionContext,
  tracker: PromQLQueryCostTracker | undefined,
  context: PromQLQueryContext,
  options: PromQLQueryEvaluationOptions,
  succeeded: boolean,
): void {
  tracker?.setPeakSamples(context.budget.peakSamples);
  if (!tracker) {
    return;
  }
  const cost = tracker.snapshot();
  if (runtime.state.enableQueryCost) {
    runtime.options.recordQueryCost(cost);
  }
  if (runtime.state.enablePerStepStats || options.includeQueryStats) {
    const stats = tracker.statisticsSnapshot();
    if (runtime.state.enablePerStepStats) {
      runtime.options.recordQuerySamples(
        stats.totalQueryableSamples,
        stats.samplesRead,
      );
    }
    if (succeeded && options.includeQueryStats) {
      options.onQueryStats?.(stats);
    }
  }
  if (succeeded) {
    options.onCost?.(cost);
  }
}

export class PromQLQueryExecutionService {
  constructor(private readonly runtime: PromQLQueryExecutionContext) {}

  evaluateWithStorage(
    query: string | Expression,
    timestamp: number,
    options: PromQLQueryEvaluationOptions,
    storage: Queryable,
    timeoutReason?: 'timeout' | 'max_duration',
  ): PromQLValue {
    if (!Number.isSafeInteger(timestamp)) {
      throw new RangeError('Query timestamp must be safe integer milliseconds');
    }
    const resolved = this.runtime.options.resolveEvaluationOptions(options);
    const checkTimeout = this.runtime.queryCost.createTimeoutCheck(
      resolved.timeoutMs,
      timeoutReason ?? resolved.timeoutReason,
      options.signal,
    );
    checkTimeout(true);
    const parsedExpression = this.runtime.queryCost.parseQuery(query);
    const expression = resolveExpressionDurations(parsedExpression, {
      start: timestamp,
      end: timestamp,
      step: 0,
      enableExperimentalFunctions:
        this.runtime.state.enableExperimentalFunctions,
    });
    checkTimeout(true);
    const { context: baseContext, tracker } = createInstantExecutionContext(
      this.runtime,
      timestamp,
      options,
      storage,
      resolved,
      checkTimeout,
    );
    const context = withHistogramStatsSelectors(baseContext, expression);
    let succeeded = false;
    try {
      let value = this.runtime.metricNameFinalization.evaluateExpression(
        expression,
        timestamp,
        context,
      );
      if (expression.kind === 'selector' && expression.rangeModifier
        && expression.rangeMs !== undefined && value.kind === 'matrix') {
        const end = this.runtime.subqueries.resolveAtTimestamp(
          expression.at, timestamp, context,
        ) - expression.offsetMs;
        value = extendedSelectorResult(value, expression, end, context);
      }
      if (value.kind === 'vector') {
        this.runtime.subqueries.consumeSamples(context, value.samples.length);
      }
      if (value.kind === 'vector') {
        for (const sample of value.samples) {
          this.runtime.subqueries.reserveResultSamples(
            context,
            sampleReadUnits(sample),
          );
        }
      } else if (value.kind === 'scalar') {
        this.runtime.subqueries.reserveResultSamples(context, 1);
      } else if (value.kind === 'matrix') {
        for (const series of value.series) {
          for (const sample of series.samples) {
            this.runtime.subqueries.reserveResultSamples(
              context,
              sampleReadUnits(sample),
            );
          }
        }
      }
      checkTimeout(true);
      const result =
        this.runtime.metricNameFinalization.finalizeMetricNames(value);
      succeeded = true;
      return result;
    } catch (error) {
      throw promQLExecutionError(error);
    } finally {
      this.runtime.subqueries.releaseSubquerySamples(context);
      recordInstantExecutionMetrics(
        this.runtime,
        tracker,
        context,
        options,
        succeeded,
      );
    }
  }

  async evaluateWithStorageAsync(
    expression: Expression,
    timestamp: number,
    options: PromQLQueryEvaluationOptions,
    storage: Queryable,
    reserveQueryResultSample: (sample: Sample) => void,
    reserveQueryResultUnits: (units: number) => void,
    timeoutReason?: 'timeout' | 'max_duration',
  ): Promise<PromQLValue> {
    if (!Number.isSafeInteger(timestamp)) {
      throw new RangeError('Query timestamp must be safe integer milliseconds');
    }
    const resolved = this.runtime.options.resolveEvaluationOptions(options);
    const checkTimeout = this.runtime.queryCost.createTimeoutCheck(
      resolved.timeoutMs,
      timeoutReason ?? resolved.timeoutReason,
      options.signal,
    );
    checkTimeout(true);
    const { context: baseContext, tracker } = createInstantExecutionContext(
      this.runtime,
      timestamp,
      options,
      storage,
      resolved,
      checkTimeout,
    );
    const context = withHistogramStatsSelectors(baseContext, expression);
    let succeeded = false;
    try {
      let value =
        await this.runtime.metricNameFinalization.evaluateExpressionAsync(
          expression,
          timestamp,
          context,
        );
      if (expression.kind === 'selector' && expression.rangeModifier
        && expression.rangeMs !== undefined && value.kind === 'matrix') {
        const end = this.runtime.subqueries.resolveAtTimestamp(
          expression.at, timestamp, context,
        ) - expression.offsetMs;
        value = await extendedSelectorResultCooperatively(
          value, expression, end, context,
        );
      }
      if (value.kind === 'vector') {
        this.runtime.subqueries.consumeSamples(context, value.samples.length);
      }
      if (value.kind === 'scalar') {
        reserveQueryResultUnits(1);
      }
      checkTimeout(true);
      const result =
        await this.runtime.metricNameFinalization
          .finalizeMetricNamesCooperatively(
          value,
          context,
          reserveQueryResultSample,
        );
      succeeded = true;
      return result;
    } catch (error) {
      throw promQLExecutionError(error);
    } finally {
      this.runtime.subqueries.releaseSubquerySamples(context);
      recordInstantExecutionMetrics(
        this.runtime,
        tracker,
        context,
        options,
        succeeded,
      );
    }
  }

  async evaluateAbsentWithoutSeriesAsync(
    expression: Expression,
    timestamp: number,
    options: PromQLQueryEvaluationOptions,
    storage: Queryable,
    reserveQueryResultSample: (sample: Sample) => void,
    timeoutReason?: 'timeout' | 'max_duration',
  ): Promise<PromQLValue> {
    if (!Number.isSafeInteger(timestamp)) {
      throw new RangeError('Query timestamp must be safe integer milliseconds');
    }
    if (
      expression.kind !== 'call' ||
      expression.name !== 'absent' ||
      expression.arguments.length !== 1 ||
      expression.arguments[0]?.kind !== 'selector'
    ) {
      throw new TypeError('Empty absent evaluation requires a simple selector');
    }
    const selector = expression.arguments[0];
    const resolved = this.runtime.options.resolveEvaluationOptions(options);
    const checkTimeout = this.runtime.queryCost.createTimeoutCheck(
      resolved.timeoutMs,
      timeoutReason ?? resolved.timeoutReason,
      options.signal,
    );
    checkTimeout(true);
    const { context, tracker } = createInstantExecutionContext(
      this.runtime,
      timestamp,
      options,
      storage,
      resolved,
      checkTimeout,
    );
    let succeeded = false;
    try {
      const selected = (context.storage ?? storage).selectInstant(
        selector.matchers,
        timestamp,
        context.lookbackDeltaMs,
        context,
      );
      const value =
        selected.length === 0
          ? vector([
              {
                labels: labelsForAbsent(
                  selector,
                  this.runtime.state.enableTypeAndUnitLabels,
                ),
                timestamp,
                value: 1,
              },
            ])
          : await this.runtime.metricNameFinalization.evaluateExpressionAsync(
              expression,
              timestamp,
              context,
            );
      if (value.kind === 'vector') {
        this.runtime.subqueries.consumeSamples(context, value.samples.length);
      }
      if (value.kind === 'scalar') {
        throw new TypeError('absent selector evaluation returned a scalar');
      }
      checkTimeout(true);
      const result =
        this.runtime.metricNameFinalization.finalizeMetricNames(value);
      if (result.kind === 'vector') {
        for (const sample of result.samples) {
          reserveQueryResultSample(sample);
        }
      }
      checkTimeout(true);
      succeeded = true;
      return result;
    } catch (error) {
      throw promQLExecutionError(error);
    } finally {
      this.runtime.subqueries.releaseSubquerySamples(context);
      recordInstantExecutionMetrics(
        this.runtime,
        tracker,
        context,
        options,
        succeeded,
      );
    }
  }

  evaluateRange(
    query: string | Expression,
    start: number,
    end: number,
    step: number,
    options: PromQLQueryEvaluationOptions = {},
  ): PromQLRangeResult {
    if (!this.runtime.state.tracingManager?.enabled) {
      return this.evaluateRangeWithoutTracing(query, start, end, step, options);
    }
    const queryText =
      typeof query === 'string'
        ? query
        : formatPromQL(query, {
            allowUnquotedUTF8Names: this.runtime.state.enableUnquotedUTF8Names,
          });
    return this.runtime.state.tracingManager.withSpanSync(
      'prometheus.query_range',
      {
        attributes: {
          'db.system': 'prometheus',
          'db.operation.name': 'query_range',
          'promql.query': queryText.slice(0, 4_096),
        },
      },
      () => this.evaluateRangeWithoutTracing(query, start, end, step, options),
    );
  }

  evaluateRangeWithoutTracing(
    query: string | Expression,
    start: number,
    end: number,
    step: number,
    options: PromQLQueryEvaluationOptions,
  ): PromQLRangeResult {
    const startedAt = performance.now();
    const params = {
      start: queryLogTimestamp(start),
      end: queryLogTimestamp(end),
      step: step / 1_000,
    };
    try {
      const result = this.runtime.rangeEvaluation.evaluateRangeWithStorage(
        query,
        start,
        end,
        step,
        options,
        this.runtime.state.storage,
      );
      const innerEvalTime = (performance.now() - startedAt) / 1_000;
      this.runtime.options.writeQueryLog(
        query,
        params,
        {
          evalTotalTime: innerEvalTime,
          execQueueTime: 0,
          execTotalTime: innerEvalTime,
          queryPreparationTime: 0,
          innerEvalTime,
        },
        options.queryLogContext,
        undefined,
        options.logQuery !== false,
      );
      return result;
    } catch (error) {
      const innerEvalTime = (performance.now() - startedAt) / 1_000;
      this.runtime.options.writeQueryLog(
        query,
        params,
        {
          evalTotalTime: innerEvalTime,
          execQueueTime: 0,
          execTotalTime: innerEvalTime,
          queryPreparationTime: 0,
          innerEvalTime,
        },
        options.queryLogContext,
        error,
        options.logQuery !== false,
      );
      throw error;
    }
  }

  async evaluateRangeAsync(
    query: string | Expression,
    start: number,
    end: number,
    step: number,
    options: PromQLQueryEvaluationOptions = {},
  ): Promise<PromQLRangeResult> {
    if (!this.runtime.state.tracingManager?.enabled) {
      return this.evaluateRangeAsyncWithoutTracing(
        query,
        start,
        end,
        step,
        options,
      );
    }
    const queryText =
      typeof query === 'string'
        ? query
        : formatPromQL(query, {
            allowUnquotedUTF8Names: this.runtime.state.enableUnquotedUTF8Names,
          });
    return this.runtime.state.tracingManager.withSpan(
      'prometheus.query_range',
      {
        attributes: {
          'db.system': 'prometheus',
          'db.operation.name': 'query_range',
          'promql.query': queryText.slice(0, 4_096),
        },
      },
      () =>
        this.evaluateRangeAsyncWithoutTracing(query, start, end, step, options),
    );
  }

  async evaluateRangeAsyncWithoutTracing(
    query: string | Expression,
    start: number,
    end: number,
    step: number,
    options: PromQLQueryEvaluationOptions,
  ): Promise<PromQLRangeResult> {
    const startedAt = Date.now();
    const logStartedAt = performance.now();
    let execQueueTime = 0;
    let queryPreparationTime = 0;
    let innerEvalTime = 0;
    let evaluationStartedAt: number | undefined;
    let releasePermit: (() => void) | undefined;
    let releasePreparedSamples: (() => void) | undefined;
    try {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start > end
      ) {
        throw new RangeError(
          'Range query requires safe timestamps with start <= end',
        );
      }
      if (!Number.isSafeInteger(step) || step <= 0) {
        throw new RangeError(
          'Range query step must be a positive millisecond integer',
        );
      }
      const stepCount = Math.floor((end - start) / step);
      if (stepCount > 11_000) {
        throw new RangeError('Range query exceeds the 11000 step limit');
      }
      const resolved = this.runtime.options.resolveEvaluationOptions(options);
      const lookbackDeltaMs =
        this.runtime.options.resolveLookbackDeltaMs(options);
      const parsedExpression = this.runtime.queryCost.parseQuery(query);
      const expression = resolveExpressionDurations(parsedExpression, {
        start,
        end,
        step,
        enableExperimentalFunctions:
          this.runtime.state.enableExperimentalFunctions,
      });
      releasePermit = await this.runtime.options.acquireQueryPermit(
        startedAt,
        resolved,
        (seconds) => {
          execQueueTime = seconds;
          options.onExecutionQueueTime?.(seconds);
        },
      );
      const remainingTimeoutMs = resolved.timeoutMs - (Date.now() - startedAt);
      if (remainingTimeoutMs <= 0) {
        this.runtime.options.recordQueryTimeout(resolved.timeoutReason);
        throw new PromQLQueryTimeoutError(
          resolved.timeoutMs,
          resolved.timeoutReason,
        );
      }
      const prepared = await this.runtime.queryPreparation.prepareQueryable(
        expression,
        start,
        end,
        remainingTimeoutMs,
        resolved.timeoutReason,
        lookbackDeltaMs,
        options.signal,
        options.onAnnotation,
      );
      releasePreparedSamples = prepared.releasePreparedSamples;
      queryPreparationTime = Math.max(
        0,
        (performance.now() - logStartedAt) / 1_000 - execQueueTime,
      );
      evaluationStartedAt = performance.now();
      const result =
        await this.runtime.rangeEvaluation.evaluateRangeWithStorageAsync(
          expression,
          start,
          end,
          step,
          {
            ...options,
            timeoutMs: prepared.remainingTimeoutMs,
          },
          prepared.storage,
          prepared.reserveQueryResultSample,
          prepared.reserveQueryResultUnits,
          resolved.timeoutReason,
        );
      innerEvalTime = (performance.now() - evaluationStartedAt) / 1_000;
      const evalTotalTime = queryPreparationTime + innerEvalTime;
      this.runtime.options.writeQueryLog(
        query,
        {
          start: queryLogTimestamp(start),
          end: queryLogTimestamp(end),
          step: step / 1_000,
        },
        {
          evalTotalTime,
          execQueueTime,
          execTotalTime: evalTotalTime + execQueueTime,
          queryPreparationTime,
          innerEvalTime,
        },
        options.queryLogContext,
        undefined,
        options.logQuery !== false,
      );
      const releaseRangeResultUnits = prepared.transferQueryResultLease();
      if (options.onRangeResultLease) {
        try {
          options.onRangeResultLease(releaseRangeResultUnits);
        } catch (error) {
          releaseRangeResultUnits();
          throw error;
        }
      } else {
        releaseRangeResultUnits();
      }
      return result;
    } catch (error) {
      if (evaluationStartedAt !== undefined) {
        innerEvalTime = (performance.now() - evaluationStartedAt) / 1_000;
      } else {
        queryPreparationTime = Math.max(
          0,
          (performance.now() - logStartedAt) / 1_000 - execQueueTime,
        );
      }
      const evalTotalTime = queryPreparationTime + innerEvalTime;
      this.runtime.options.writeQueryLog(
        query,
        {
          start: queryLogTimestamp(start),
          end: queryLogTimestamp(end),
          step: step / 1_000,
        },
        {
          evalTotalTime,
          execQueueTime,
          execTotalTime: evalTotalTime + execQueueTime,
          queryPreparationTime,
          innerEvalTime,
        },
        options.queryLogContext,
        error,
        options.logQuery !== false,
      );
      throw error;
    } finally {
      releasePreparedSamples?.();
      releasePermit?.();
    }
  }

  cacheableRangeRateCalls(expression: Expression): readonly CallExpression[] {
    const cachedRateFunctions = new Set([
      'rate',
      'increase',
      'irate',
      'resets',
    ]);
    const candidates: CallExpression[] = [];
    const visit = (node: Expression): void => {
      switch (node.kind) {
        case 'selector':
          return;
        case 'subquery':
          return;
        case 'unary':
          visit(node.expression);
          return;
        case 'binary':
          visit(node.left);
          visit(node.right);
          return;
        case 'aggregate':
          visit(node.expression);
          if (node.parameter) {
            visit(node.parameter);
          }
          return;
        case 'call':
          if (
            cachedRateFunctions.has(node.name) &&
            node.arguments.length === 1
          ) {
            const selector = node.arguments[0];
            if (
              selector?.kind === 'selector' &&
              selector.rangeMs !== undefined &&
              selector.rangeModifier === undefined
            ) {
              candidates.push(node);
            }
          }
          for (const argument of node.arguments) {
            visit(argument);
          }
          return;
        case 'number':
        case 'string':
          return;
      }
    };
    visit(expression);
    return candidates;
  }
}
