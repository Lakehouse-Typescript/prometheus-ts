import type { PromQLQueryCostContext } from './engine-runtime.js';
import type { Expression } from '../ast.js';
import type { QueryCostEstimate, QueryExecutionContext, QuerySelectorRange, Queryable } from '../../storage/interfaces.js';
import { sampleReadUnits } from '../../model/sample.js';
import { parsePromQL } from '../parser.js';
import { PromQLQueryTimeoutError, expressionUsesInfo, queryLogTimestamp, type PromQLQueryEvaluationOptions, type PromQLQueryCostEstimateResult } from './engine-query-context.js';
import { resolveExpressionDurations } from './engine-duration-hash.js';
import { collectSelectorRanges } from './engine-selector-range-collector.js';

function freezeParsedExpressionTree(expression: Expression): Expression {
  const visited = new WeakSet<object>();
  const freeze = (value: unknown): void => {
    if (value === null || typeof value !== 'object') {return;}
    const object = value as Record<string, unknown>;
    if (visited.has(object)) {return;}
    visited.add(object);
    for (const child of Object.values(object)) {freeze(child);}
    Object.freeze(object);
  };
  freeze(expression);
  return expression;
}

export class PromQLQueryCostService {
  private readonly parsedQueryCache = new Map<string, Readonly<{
    allowUnquotedUTF8Names: boolean;
    expression: Expression;
  }>>();
  private parsedQueryCacheTextLength = 0;

  constructor(private readonly runtime: PromQLQueryCostContext) {}

async estimateQueryCostAsync(
    query: string | Expression,
    start: number,
    end = start,
    step = 0,
    options: PromQLQueryEvaluationOptions = {},
  ): Promise<PromQLQueryCostEstimateResult> {
    if (!this.runtime.state.enableQueryCost) {throw new TypeError('Query cost estimation requires --enable-feature=query-cost');}
    const startedAt = Date.now();
    const logStartedAt = performance.now();
    let execQueueTime = 0;
    let queryPreparationTime = 0;
    let innerEvalTime = 0;
    let evaluationStartedAt: number | undefined;
    let releasePermit: (() => void) | undefined;
    let releasePreparedSamples: (() => void) | undefined;
    try {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
        throw new RangeError('Cost estimation requires safe timestamps with start <= end');
      }
      if (step !== 0 && (!Number.isSafeInteger(step) || step <= 0)) {
        throw new RangeError('Range query step must be a positive millisecond integer');
      }
      if (step !== 0 && Math.floor((end - start) / step) > 11_000) {
        throw new RangeError('Range query exceeds the 11000 step limit');
      }
      const resolved = this.runtime.options.resolveEvaluationOptions(options);
      const lookbackDeltaMs = this.runtime.options.resolveLookbackDeltaMs(options);
      const parsedExpression = this.parseQuery(query);
      const expression = resolveExpressionDurations(parsedExpression, {
        start,
        end,
        step,
        enableExperimentalFunctions: this.runtime.state.enableExperimentalFunctions,
      });
      releasePermit = await this.runtime.options.acquireQueryPermit(startedAt, resolved, (seconds) => {
        execQueueTime = seconds;
        options.onExecutionQueueTime?.(seconds);
      });
      const remainingTimeoutMs = resolved.timeoutMs - (Date.now() - startedAt);
      if (remainingTimeoutMs <= 0) {
        this.runtime.options.recordQueryTimeout(resolved.timeoutReason);
        throw new PromQLQueryTimeoutError(resolved.timeoutMs, resolved.timeoutReason);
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
      const checkTimeout = this.createTimeoutCheck(prepared.remainingTimeoutMs, resolved.timeoutReason, options.signal);
      const context: QueryExecutionContext = Object.freeze({
        checkTimeout,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      queryPreparationTime = Math.max(0, (performance.now() - logStartedAt) / 1_000 - execQueueTime);
      const estimatedEvaluations = step === 0 ? 1 : Math.floor((end - start) / step) + 1;
      const selectors = this.collectSelectorRanges(expression, start, end, {
        mergeDuplicateSelectors: false,
        estimatedEvaluations,
        lookbackDeltaMs,
      });
      evaluationStartedAt = performance.now();
      let estimate: QueryCostEstimate;
      if (prepared.storage.estimateQueryCostAsync) {
        estimate = await prepared.storage.estimateQueryCostAsync(selectors, context);
      } else if (prepared.storage.estimateQueryCost) {
        estimate = prepared.storage.estimateQueryCost(selectors, context);
      } else {
        estimate = this.estimateFromSelectedSamples(prepared.storage, selectors, context);
      }
      innerEvalTime = (performance.now() - evaluationStartedAt) / 1_000;
      checkTimeout(true);
      const result = Object.freeze({
        estimate,
        warnings: Object.freeze(expressionUsesInfo(expression)
          ? ['The estimate omits runtime-dependent reads performed by info().']
          : []),
      });
      this.writeEstimateQueryLog(query, start, end, step, options, execQueueTime, queryPreparationTime, innerEvalTime);
      return result;
    } catch (error) {
      if (evaluationStartedAt !== undefined) {innerEvalTime = (performance.now() - evaluationStartedAt) / 1_000;}
      else {queryPreparationTime = Math.max(0, (performance.now() - logStartedAt) / 1_000 - execQueueTime);}
      this.writeEstimateQueryLog(query, start, end, step, options, execQueueTime, queryPreparationTime, innerEvalTime, error);
      throw error;
    } finally {
      releasePreparedSamples?.();
      releasePermit?.();
    }
  }

writeEstimateQueryLog(
    query: string | Expression,
    start: number,
    end: number,
    step: number,
    options: PromQLQueryEvaluationOptions,
    execQueueTime: number,
    queryPreparationTime: number,
    innerEvalTime: number,
    error?: unknown,
  ): void {
    const evalTotalTime = queryPreparationTime + innerEvalTime;
    const range = step === 0
      ? { time: queryLogTimestamp(start) }
      : { start: queryLogTimestamp(start), end: queryLogTimestamp(end), step: step / 1_000 };
    this.runtime.options.writeQueryLog(query, range, {
      evalTotalTime,
      execQueueTime,
      execTotalTime: evalTotalTime + execQueueTime,
      queryPreparationTime,
      innerEvalTime,
    }, options.queryLogContext, error, options.logQuery !== false);
  }

estimateFromSelectedSamples(
    storage: Queryable,
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): QueryCostEstimate {
    let seriesTouched = 0;
    let samplesRead = 0;
    for (const selector of selectors) {
      context.checkTimeout();
      const series = storage.selectRange(selector.matchers, { start: selector.start, end: selector.end }, context);
      seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + series.length);
      const evaluations = selector.estimatedEvaluations ?? 1;
      if (selector.instantSamplesPerEvaluation !== undefined) {
        for (const item of series) {
          const sample = item.samples.at(-1);
          if (sample) {
            samplesRead = Math.min(
              Number.MAX_SAFE_INTEGER,
              samplesRead + sampleReadUnits(sample) * evaluations * selector.instantSamplesPerEvaluation,
            );
          }
        }
        continue;
      }
      let selectorSamplesRead = 0;
      for (const item of series) {
        context.checkTimeout();
        for (const sample of item.samples) {selectorSamplesRead += sampleReadUnits(sample);}
      }
      const coverageMs = Math.max(1, selector.end - selector.start + 1);
      const sampleWindowMs = selector.sampleWindowMs ?? coverageMs;
      const evaluationScale = evaluations * Math.min(1, sampleWindowMs / coverageMs);
      samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + Math.round(selectorSamplesRead * evaluationScale));
    }
    context.checkTimeout(true);
    return Object.freeze({ seriesTouched, samplesRead });
  }

createTimeoutCheck(
    requestedTimeoutMs: number,
    timeoutReason: 'timeout' | 'max_duration',
    signal?: AbortSignal,
  ): (force?: boolean) => void {
    if (requestedTimeoutMs !== undefined
      && (!Number.isSafeInteger(requestedTimeoutMs) || requestedTimeoutMs <= 0)) {
      throw new RangeError('Query timeout must be a positive safe integer in milliseconds');
    }
    const timeoutMs = Math.min(requestedTimeoutMs, this.runtime.options.effectiveDurationCeiling());
    const deadline = Date.now() + timeoutMs;
    if (!Number.isSafeInteger(deadline)) {throw new RangeError('Query deadline exceeds the safe timestamp range');}
    let checks = 0;
    let recorded = false;
    return (force = false) => {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Query was cancelled', 'AbortError');
      }
      if (!force && (checks++ & 0xff) !== 0) {return;}
      if (Date.now() >= deadline) {
        if (!recorded && timeoutReason === 'max_duration') {
          this.runtime.options.recordQueryTimeout(timeoutReason);
          recorded = true;
        }
        throw new PromQLQueryTimeoutError(timeoutMs, timeoutReason);
      }
    };
  }

parseQuery(query: string | Expression): Expression {
    if (typeof query !== 'string') {return query;}

    const allowUnquotedUTF8Names = this.runtime.state.enableUnquotedUTF8Names;
    const cached = this.parsedQueryCache.get(query);
    if (cached?.allowUnquotedUTF8Names === allowUnquotedUTF8Names) {
      this.parsedQueryCache.delete(query);
      this.parsedQueryCache.set(query, cached);
      return cached.expression;
    }
    if (cached) {
      this.parsedQueryCache.delete(query);
      this.parsedQueryCacheTextLength -= query.length;
    }

    const expression = parsePromQL(query, { allowUnquotedUTF8Names });
    if (query.length === 0 || query.length > 64 * 1_024) {return expression;}

    while (this.parsedQueryCache.size >= 128
      || this.parsedQueryCacheTextLength + query.length > 1_024 * 1_024) {
      const oldestQuery = this.parsedQueryCache.keys().next().value;
      if (oldestQuery === undefined) {break;}
      this.parsedQueryCache.delete(oldestQuery);
      this.parsedQueryCacheTextLength -= oldestQuery.length;
    }
    this.parsedQueryCache.set(query, {
      allowUnquotedUTF8Names,
      expression: freezeParsedExpressionTree(expression),
    });
    this.parsedQueryCacheTextLength += query.length;
    return expression;
  }

collectSelectorRanges(
    expression: Expression,
    start: number,
    end: number,
    options: Readonly<{
      mergeDuplicateSelectors?: boolean;
      estimatedEvaluations?: number;
      lookbackDeltaMs?: number;
    }> = {},
  ): readonly QuerySelectorRange[] {
    return collectSelectorRanges(expression, start, end, options, this.runtime.state.defaultSubqueryStepMs, this.runtime.state.lookbackDeltaMs);
  }
}
