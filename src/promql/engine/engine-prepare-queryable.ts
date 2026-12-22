import type { PromQLQueryPreparationContext } from './engine-runtime.js';
import type { Expression, PromQLValue, SelectorExpression } from '../ast.js';
import {
  createAsyncQueryEvaluationTiming,
  findAbsentSelector,
  type AbsentSelectorFastPathResult,
  type AsyncQueryEvaluationTiming,
} from './engine-query-preparation-helpers.js';

import type { Queryable } from '../../storage/interfaces.js';
import type { Sample } from '../../model/sample.js';
import { formatPromQL } from '../format.js';
import {
  PromQLQueryTimeoutError,
  queryLogTimestamp,
  type PromQLQueryEvaluationOptions,
} from './engine-query-context.js';
import {
  QueryPreparationResourceManager,
} from './engine-query-preparation-resources.js';
import { resolveExpressionDurations } from './engine-duration-hash.js';


export class PromQLQueryPreparationService {
  constructor(private readonly runtime: PromQLQueryPreparationContext) {}

  async prepareQueryable(
    expression: Expression,
    start: number,
    end: number,
    timeoutMs: number,
    timeoutReason: 'timeout' | 'max_duration',
    lookbackDeltaMs: number,
    signal?: AbortSignal,
    onAnnotation?: PromQLQueryEvaluationOptions['onAnnotation'],
  ): Promise<
    Readonly<{
      storage: Queryable;
      remainingTimeoutMs: number;
      releasePreparedSamples: () => void;
      reserveQueryResultSample: (sample: Sample) => void;
      reserveQueryResultUnits: (units: number) => void;
      transferQueryResultLease: () => () => void;
    }>
  > {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(
        'Query timeout must be a positive safe integer in milliseconds',
      );
    }
    const effectiveTimeoutMs = Math.min(
      timeoutMs,
      this.runtime.options.effectiveDurationCeiling(),
    );
    const startedAt = Date.now();
    const deadline = startedAt + effectiveTimeoutMs;
    if (!Number.isSafeInteger(deadline)) {
      throw new RangeError('Query deadline exceeds the safe timestamp range');
    }
    const checkTimeout = this.runtime.queryCost.createTimeoutCheck(
      effectiveTimeoutMs,
      timeoutReason,
    );
    const controller = new AbortController();
    const abortFromCaller = (): void =>
      controller.abort(
        signal?.reason ?? new DOMException('Query was cancelled', 'AbortError'),
      );
    if (signal?.aborted) {
      abortFromCaller();
    } else {
      signal?.addEventListener('abort', abortFromCaller, { once: true });
    }
    const timer = setTimeout(
      () =>
        controller.abort(
          new PromQLQueryTimeoutError(effectiveTimeoutMs, timeoutReason),
        ),
      effectiveTimeoutMs,
    );
    const resources = new QueryPreparationResourceManager(
      this.runtime.state.queryPreparationLimiter,
      this.runtime.state.maxSamplesPerQuery,
      Math.max(100_000, this.runtime.state.queryMaxSeries ?? 0),
    );
    let reservationTransferred = false;
    const context = resources.createContext(
      controller, deadline, checkTimeout,
      (message) => onAnnotation?.({ level: 'warning', message }),
    );
    try {
      context.checkTimeout();
      const selectors = this.runtime.queryCost.collectSelectorRanges(
        expression,
        start,
        end,
        { lookbackDeltaMs },
      );
      const storage = this.runtime.state.storage.prepareQuery
        ? await this.runtime.state.storage.prepareQuery(selectors, context)
        : this.runtime.state.storage;
      context.checkTimeout(true);
      const remainingTimeoutMs = effectiveTimeoutMs - (Date.now() - startedAt);
      if (remainingTimeoutMs <= 0) {
        checkTimeout(true);
        throw new PromQLQueryTimeoutError(effectiveTimeoutMs, timeoutReason);
      }
      reservationTransferred = true;
      return Object.freeze({
        storage,
        remainingTimeoutMs,
        releasePreparedSamples: resources.releasePreparedSamples,
        reserveQueryResultSample: resources.reserveQueryResultSample,
        reserveQueryResultUnits: resources.reserveQueryResultUnits,
        transferQueryResultLease: resources.transferQueryResultLease,
      });
    } catch (error) {
      if (Date.now() >= deadline) {
        checkTimeout(true);
        throw new PromQLQueryTimeoutError(effectiveTimeoutMs, timeoutReason);
      }
      throw error;
    } finally {
      if (!reservationTransferred) {
        resources.releasePreparedSamples();
      }
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  evaluate(
    query: string | Expression,
    timestamp = Date.now(),
    options: PromQLQueryEvaluationOptions = {},
  ): PromQLValue {
    if (!this.runtime.state.tracingManager?.enabled) {
      return this.evaluateWithoutTracing(query, timestamp, options);
    }
    const queryText =
      typeof query === 'string'
        ? query
        : formatPromQL(query, {
            allowUnquotedUTF8Names: this.runtime.state.enableUnquotedUTF8Names,
          });
    return this.runtime.state.tracingManager.withSpanSync(
      'prometheus.query',
      {
        attributes: {
          'db.system': 'prometheus',
          'db.operation.name': 'query',
          'promql.query': queryText.slice(0, 4_096),
        },
      },
      () => this.evaluateWithoutTracing(query, timestamp, options),
    );
  }

  evaluateWithoutTracing(
    query: string | Expression,
    timestamp: number,
    options: PromQLQueryEvaluationOptions,
  ): PromQLValue {
    const startedAt = performance.now();
    try {
      const value = this.runtime.queryExecution.evaluateWithStorage(
        query,
        timestamp,
        options,
        this.runtime.state.storage,
      );
      const innerEvalTime = (performance.now() - startedAt) / 1_000;
      this.runtime.options.writeQueryLog(
        query,
        { time: queryLogTimestamp(timestamp) },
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
      return value;
    } catch (error) {
      const innerEvalTime = (performance.now() - startedAt) / 1_000;
      this.runtime.options.writeQueryLog(
        query,
        { time: queryLogTimestamp(timestamp) },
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

  async evaluateAsync(
    query: string | Expression,
    timestamp = Date.now(),
    options: PromQLQueryEvaluationOptions = {},
  ): Promise<PromQLValue> {
    if (!this.runtime.state.tracingManager?.enabled) {
      return this.evaluateAsyncWithoutTracing(query, timestamp, options);
    }
    const queryText =
      typeof query === 'string'
        ? query
        : formatPromQL(query, {
            allowUnquotedUTF8Names: this.runtime.state.enableUnquotedUTF8Names,
          });
    return this.runtime.state.tracingManager.withSpan(
      'prometheus.query',
      {
        attributes: {
          'db.system': 'prometheus',
          'db.operation.name': 'query',
          'promql.query': queryText.slice(0, 4_096),
        },
      },
      () => this.evaluateAsyncWithoutTracing(query, timestamp, options),
    );
  }

  private async tryEvaluateAbsentWithoutSeries(
    query: string | Expression,
    expression: Expression,
    absentSelector: SelectorExpression | undefined,
    timestamp: number,
    options: PromQLQueryEvaluationOptions,
    timeoutReason: 'timeout' | 'max_duration',
    lookbackDeltaMs: number,
    remainingTimeoutMs: number,
    logStartedAt: number,
    timing: AsyncQueryEvaluationTiming,
  ): Promise<AbsentSelectorFastPathResult | undefined> {
    const storage = this.runtime.state.storage;
    if (!absentSelector || storage.iterateInstant || storage.prepareQuery) {
      return undefined;
    }
    const probeStartedAt = Date.now();
    const probeTimeoutCheck = this.runtime.queryCost.createTimeoutCheck(
      remainingTimeoutMs,
      timeoutReason,
      options.signal,
    );
    const selected = storage.selectInstant(
      absentSelector.matchers,
      timestamp,
      lookbackDeltaMs,
      Object.freeze({ checkTimeout: probeTimeoutCheck }),
    );
    probeTimeoutCheck(true);
    remainingTimeoutMs -= Date.now() - probeStartedAt;
    if (remainingTimeoutMs <= 0) {
      probeTimeoutCheck(true);
    }
    if (selected.length > 0) {
      return { remainingTimeoutMs };
    }

    const resources = new QueryPreparationResourceManager(
      this.runtime.state.queryPreparationLimiter,
      this.runtime.state.maxSamplesPerQuery,
      this.runtime.state.queryMaxSeries || 100_000,
    );
    const storageWithEmptyInstantSelection = Object.create(
      storage,
    ) as Queryable;
    storageWithEmptyInstantSelection.selectInstant = (
      matchers,
      selectorTimestamp,
      selectorLookback,
      context,
    ) =>
      matchers === absentSelector.matchers &&
      selectorTimestamp === timestamp &&
      selectorLookback === lookbackDeltaMs
        ? selected
        : storage.selectInstant(
            matchers,
            selectorTimestamp,
            selectorLookback,
            context,
          );
    timing.queryPreparationTime = Math.max(
      0,
      (performance.now() - logStartedAt) / 1_000 - timing.execQueueTime,
    );
    timing.evaluationStartedAt = performance.now();
    try {
      const result =
        await this.runtime.queryExecution.evaluateAbsentWithoutSeriesAsync(
          expression,
          timestamp,
          {
            ...options,
            timeoutMs: remainingTimeoutMs,
          },
          storageWithEmptyInstantSelection,
          resources.reserveQueryResultSample,
          timeoutReason,
        );
      timing.innerEvalTime =
        (performance.now() - timing.evaluationStartedAt) / 1_000;
      this.writeAsyncQueryLog(query, timestamp, timing, options);
      this.transferInstantResultLease(
        resources.transferQueryResultLease(),
        options,
      );
      return {
        remainingTimeoutMs,
        result,
        releasePreparedSamples: resources.releasePreparedSamples,
      };
    } catch (error) {
      resources.releasePreparedSamples();
      throw error;
    }
  }

  async evaluateAsyncWithoutTracing(
    query: string | Expression,
    timestamp: number,
    options: PromQLQueryEvaluationOptions,
  ): Promise<PromQLValue> {
    const { startedAt, logStartedAt, timing } =
      createAsyncQueryEvaluationTiming();
    let releasePermit: (() => void) | undefined;
    let releasePreparedSamples: (() => void) | undefined;
    try {
      if (!Number.isSafeInteger(timestamp)) {
        throw new RangeError(
          'Query timestamp must be safe integer milliseconds',
        );
      }
      const resolved = this.runtime.options.resolveEvaluationOptions(options);
      const lookbackDeltaMs =
        this.runtime.options.resolveLookbackDeltaMs(options);
      const parsedExpression = this.runtime.queryCost.parseQuery(query);
      const expression = resolveExpressionDurations(parsedExpression, {
        start: timestamp,
        end: timestamp,
        step: 0,
        enableExperimentalFunctions:
          this.runtime.state.enableExperimentalFunctions,
      });
      releasePermit = await this.runtime.options.acquireQueryPermit(
        startedAt,
        resolved,
        (seconds) => {
          timing.execQueueTime = seconds;
          options.onExecutionQueueTime?.(seconds);
        },
      );
      let remainingTimeoutMs = resolved.timeoutMs - (Date.now() - startedAt);
      if (remainingTimeoutMs <= 0) {
        this.runtime.options.recordQueryTimeout(resolved.timeoutReason);
        throw new PromQLQueryTimeoutError(
          resolved.timeoutMs,
          resolved.timeoutReason,
        );
      }

      const absentEvaluation = await this.tryEvaluateAbsentWithoutSeries(
        query,
        expression,
        findAbsentSelector(expression),
        timestamp,
        options,
        resolved.timeoutReason,
        lookbackDeltaMs,
        remainingTimeoutMs,
        logStartedAt,
        timing,
      );
      if (absentEvaluation) {
        remainingTimeoutMs = absentEvaluation.remainingTimeoutMs;
        if (absentEvaluation.result !== undefined) {
          releasePreparedSamples = absentEvaluation.releasePreparedSamples;
          return absentEvaluation.result;
        }
      }

      const prepared = await this.prepareQueryable(
        expression,
        timestamp,
        timestamp,
        remainingTimeoutMs,
        resolved.timeoutReason,
        lookbackDeltaMs,
        options.signal,
        options.onAnnotation,
      );
      releasePreparedSamples = prepared.releasePreparedSamples;
      timing.queryPreparationTime = Math.max(
        0,
        (performance.now() - logStartedAt) / 1_000 - timing.execQueueTime,
      );
      timing.evaluationStartedAt = performance.now();
      const result = await this.runtime.queryExecution.evaluateWithStorageAsync(
        expression,
        timestamp,
        {
          ...options,
          timeoutMs: prepared.remainingTimeoutMs,
        },
        prepared.storage,
        prepared.reserveQueryResultSample,
        prepared.reserveQueryResultUnits,
        resolved.timeoutReason,
      );
      timing.innerEvalTime =
        (performance.now() - timing.evaluationStartedAt) / 1_000;
      this.writeAsyncQueryLog(query, timestamp, timing, options);
      this.transferInstantResultLease(
        prepared.transferQueryResultLease(),
        options,
      );
      return result;
    } catch (error) {
      if (timing.evaluationStartedAt !== undefined) {
        timing.innerEvalTime =
          (performance.now() - timing.evaluationStartedAt) / 1_000;
      } else {
        timing.queryPreparationTime = Math.max(
          0,
          (performance.now() - logStartedAt) / 1_000 - timing.execQueueTime,
        );
      }
      this.writeAsyncQueryLog(query, timestamp, timing, options, error);
      throw error;
    } finally {
      releasePreparedSamples?.();
      releasePermit?.();
    }
  }
  private writeAsyncQueryLog(
    query: string | Expression,
    timestamp: number,
    timing: AsyncQueryEvaluationTiming,
    options: PromQLQueryEvaluationOptions,
    error?: unknown,
  ): void {
    const evalTotalTime = timing.queryPreparationTime + timing.innerEvalTime;
    this.runtime.options.writeQueryLog(
      query,
      { time: queryLogTimestamp(timestamp) },
      {
        evalTotalTime,
        execQueueTime: timing.execQueueTime,
        execTotalTime: evalTotalTime + timing.execQueueTime,
        queryPreparationTime: timing.queryPreparationTime,
        innerEvalTime: timing.innerEvalTime,
      },
      options.queryLogContext,
      error,
      options.logQuery !== false,
    );
  }
  private transferInstantResultLease(
    releaseQueryResultUnits: () => void,
    options: PromQLQueryEvaluationOptions,
  ): void {
    if (options.onInstantResultLease) {
      try {
        options.onInstantResultLease(releaseQueryResultUnits);
      } catch (error) {
        releaseQueryResultUnits();
        throw error;
      }
    } else {
      releaseQueryResultUnits();
    }
  }

}
