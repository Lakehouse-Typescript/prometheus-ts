import type { PromQLQueryOptionsContext } from './engine-runtime.js';
import type { PromQLQueryLogContext } from '../query-log.js';
import type { QueryExecutionContext, Queryable } from '../../storage/interfaces.js';
import { nativeHistogramsAsClassicQueryable } from '../../storage/native-histograms-as-classic.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sampleReadUnits } from '../../model/sample.js';
import type { Expression } from '../ast.js';
import { formatPromQL } from '../format.js';
import { PromQLQueryCostMetrics } from './engine-query-cost.js';
import { PromQLQueryConcurrencyLimiter, PromQLQueryPreparationLimiter, PromQLQueryCostTracker, PromQLQueryTimeoutError, type PromQLQueryEngineOptions, type PromQLQueryPreparationMetrics, type PromQLQueryEvaluationOptions, type PromQLResolvedEvaluationOptions, type PromQLQueryCostLimits, type PromQLQueryActualCost } from './engine-query-context.js';

function resolveEngineBaseOptions(options: PromQLQueryEngineOptions) {
  const maxSamplesPerQuery = options.maxSamplesPerQuery ?? 50_000_000;
  if (!Number.isSafeInteger(maxSamplesPerQuery) || maxSamplesPerQuery <= 0) {
    throw new RangeError('Maximum samples per query must be a positive safe integer');
  }
  const maxConcurrentQueries = options.queryConcurrencyLimiter?.maxConcurrentQueries
    ?? options.maxConcurrentQueries
    ?? 20;
  if (options.queryConcurrencyLimiter && options.maxConcurrentQueries !== undefined
    && options.queryConcurrencyLimiter.maxConcurrentQueries !== options.maxConcurrentQueries) {
    throw new RangeError('Query concurrency limiter does not match maxConcurrentQueries');
  }
  return {
    lookbackDeltaMs: options.lookbackDeltaMs ?? 5 * 60_000,
    maxSamplesPerQuery,
    queryTimeoutMs: options.queryTimeoutMs ?? 2 * 60_000,
    maxConcurrentQueries,
    queryConcurrencyLimiter: options.queryConcurrencyLimiter
      ?? new PromQLQueryConcurrencyLimiter(maxConcurrentQueries),
    queryPreparationLimiter: options.queryPreparationLimiter
      ?? new PromQLQueryPreparationLimiter(0, maxSamplesPerQuery),
  };
}

function resolveEngineFeatureOptions(options: PromQLQueryEngineOptions) {
  return {
    enableExperimentalFunctions: options.enableExperimentalFunctions ?? false,
    enableUnquotedUTF8Names: options.enableUnquotedUTF8Names ?? false,
    enablePromQLBinopFillModifiers: options.enablePromQLBinopFillModifiers ?? false,
    enableDelayedNameRemoval: options.enableDelayedNameRemoval ?? false,
    enableTypeAndUnitLabels: options.enableTypeAndUnitLabels ?? false,
    enableNativeHistogramsAsClassic: options.enableNativeHistogramsAsClassic ?? false,
    enableQueryCost: options.enableQueryCost ?? false,
    enablePerStepStats: options.enablePerStepStats ?? false,
    enableSearchApi: options.enableSearchApi ?? false,
    queryMaxSeries: options.queryMaxSeries ?? 0,
    queryMaxSamplesRead: options.queryMaxSamplesRead ?? 0,
    queryMaxDurationMs: options.queryMaxDurationMs ?? 0,
    queryCostMetrics: options.queryCostMetrics ?? new PromQLQueryCostMetrics(),
    queryLogger: options.queryLogger,
    tracingManager: options.tracingManager,
    defaultSubqueryStepMs: options.defaultSubqueryStepMs ?? 60_000,
    useStartTimestamps: options.useStartTimestamps ?? false,
  };
}

function validateResolvedEngineOptions(
  defaultSubqueryStepMs: number,
  queryTimeoutMs: number,
  queryMaxSeries: number,
  queryMaxSamplesRead: number,
  queryMaxDurationMs: number,
): void {
  if (!Number.isSafeInteger(defaultSubqueryStepMs) || defaultSubqueryStepMs <= 0) {
    throw new RangeError('Default subquery resolution must be a positive millisecond integer');
  }
  if (!Number.isSafeInteger(queryTimeoutMs) || queryTimeoutMs <= 0) {
    throw new RangeError('Query timeout must be a positive safe integer in milliseconds');
  }
  for (const [name, value] of [
    ['query_max_series', queryMaxSeries],
    ['query_max_samples_read', queryMaxSamplesRead],
    ['query_max_duration', queryMaxDurationMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative safe integer`);
    }
  }
}

function validateRequestedCostLimit(name: string, requested: number | undefined, serverLimit: number): void {
  if (requested !== undefined && serverLimit > 0 && requested > serverLimit) {
    throw new TypeError(`${name} cannot exceed the server limit of ${serverLimit}`);
  }
}

function applyServerCostLimit(requested: number | undefined, serverLimit: number): number | undefined {
  if (requested === undefined) {return serverLimit > 0 ? serverLimit : undefined;}
  return serverLimit > 0 ? Math.min(requested, serverLimit) : requested;
}

function resolveCostOptions(
  options: PromQLQueryEvaluationOptions,
  durationCeiling: number,
  queryMaxSeries: number,
  queryMaxSamplesRead: number,
): Readonly<{ maxQueryDurationMs?: number; maxSeries?: number; maxSamplesRead?: number }> {
  const maxQueryDurationMs = options.maxQueryDurationMs;
  for (const [name, value] of [
    ['max_series', options.maxSeries],
    ['max_samples_read', options.maxSamplesRead],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError(`${name} must be a non-negative safe integer`);
    }
  }
  const requestedMaxSeries = options.maxSeries === 0 ? undefined : options.maxSeries;
  const requestedMaxSamplesRead = options.maxSamplesRead === 0 ? undefined : options.maxSamplesRead;
  if (maxQueryDurationMs !== undefined
    && (!Number.isSafeInteger(maxQueryDurationMs) || maxQueryDurationMs <= 0)) {
    throw new RangeError('max_query_duration must be a positive safe integer in milliseconds');
  }
  if (maxQueryDurationMs !== undefined && maxQueryDurationMs > durationCeiling) {
    throw new TypeError(`max_query_duration cannot exceed the server limit of ${durationCeiling}ms`);
  }
  validateRequestedCostLimit('max_series', requestedMaxSeries, queryMaxSeries);
  validateRequestedCostLimit('max_samples_read', requestedMaxSamplesRead, queryMaxSamplesRead);
  const maxSeries = applyServerCostLimit(requestedMaxSeries, queryMaxSeries);
  const maxSamplesRead = applyServerCostLimit(requestedMaxSamplesRead, queryMaxSamplesRead);
  return {
    ...(maxQueryDurationMs === undefined ? {} : { maxQueryDurationMs }),
    ...(maxSeries === undefined ? {} : { maxSeries }),
    ...(maxSamplesRead === undefined ? {} : { maxSamplesRead }),
  };
}

export function createPromQLQueryEngineState(storage: Queryable, options: PromQLQueryEngineOptions = {}) {
  const base = resolveEngineBaseOptions(options);
  const features = resolveEngineFeatureOptions(options);
  const state = {
    ...base,
    ...features,
    storage: features.enableNativeHistogramsAsClassic
      ? nativeHistogramsAsClassicQueryable(storage)
      : storage,
  };
  validateResolvedEngineOptions(
    state.defaultSubqueryStepMs,
    state.queryTimeoutMs,
    state.queryMaxSeries,
    state.queryMaxSamplesRead,
    state.queryMaxDurationMs,
  );
  return Object.freeze(state);
}

export type PromQLQueryEngineState = ReturnType<typeof createPromQLQueryEngineState>;

export class PromQLQueryOptionsService {
  constructor(private readonly runtime: PromQLQueryOptionsContext) {}


getQueryCostMetrics(): Readonly<{
    rejected: Readonly<{ max_series: number; max_samples_read: number; max_duration: number }>;
    seriesTouched: Readonly<{ count: number; sum: number; buckets: readonly number[] }>;
    samplesRead: Readonly<{ count: number; sum: number; buckets: readonly number[] }>;
    querySamples: Readonly<{ total: number; samplesRead: number }>;
  }> {
    return this.runtime.state.queryCostMetrics.snapshot();
  }

getQueryPreparationMetrics(): PromQLQueryPreparationMetrics {
    return this.runtime.state.queryPreparationLimiter.metrics();
  }

effectiveDurationCeiling(): number {
    return this.runtime.state.enableQueryCost && this.runtime.state.queryMaxDurationMs > 0
      ? this.runtime.state.queryMaxDurationMs
      : this.runtime.state.queryTimeoutMs;
  }

resolveEvaluationOptions(options: PromQLQueryEvaluationOptions): PromQLResolvedEvaluationOptions {
    const durationCeiling = this.effectiveDurationCeiling();
    if (options.timeoutMs !== undefined
      && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)) {
      throw new RangeError('Query timeout must be a positive safe integer in milliseconds');
    }
    const costOptions = this.runtime.state.enableQueryCost
      ? resolveCostOptions(options, durationCeiling, this.runtime.state.queryMaxSeries, this.runtime.state.queryMaxSamplesRead)
      : {};

    const timeoutMs = Math.min(
      options.timeoutMs ?? durationCeiling,
      costOptions.maxQueryDurationMs ?? durationCeiling,
      durationCeiling,
    );
    const maxDurationIsLimit = (costOptions.maxQueryDurationMs !== undefined && timeoutMs === costOptions.maxQueryDurationMs)
      || (this.runtime.state.enableQueryCost && this.runtime.state.queryMaxDurationMs > 0 && timeoutMs === durationCeiling
        && (options.timeoutMs === undefined || options.timeoutMs >= durationCeiling));
    return Object.freeze({
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      timeoutReason: options.deadlineReason ?? (maxDurationIsLimit ? 'max_duration' : 'timeout'),
      ...('maxSeries' in costOptions ? { maxSeries: costOptions.maxSeries } : {}),
      ...('maxSamplesRead' in costOptions ? { maxSamplesRead: costOptions.maxSamplesRead } : {}),
    });
  }

resolveLookbackDeltaMs(options: PromQLQueryEvaluationOptions): number {
    const requested = options.lookbackDeltaMs;
    if (requested === undefined || requested <= 0) {return this.runtime.state.lookbackDeltaMs;}
    if (!Number.isSafeInteger(requested)) {
      throw new RangeError('lookback_delta must be a positive safe integer in milliseconds');
    }
    return requested;
  }

createCostTracker(
    limits: PromQLQueryCostLimits,
    options: PromQLQueryEvaluationOptions,
  ): PromQLQueryCostTracker | undefined {
    if (!this.runtime.state.enableQueryCost && !this.runtime.state.enablePerStepStats && !options.includeQueryStats) {return undefined;}
    return new PromQLQueryCostTracker(limits, (reason) => {
      this.runtime.state.queryCostMetrics.reject(reason);
    }, options.includeQueryStats === true || this.runtime.state.enablePerStepStats,
    options.perStepQueryStats === true && this.runtime.state.enablePerStepStats);
  }

recordQueryCost(cost: PromQLQueryActualCost): void {
    this.runtime.state.queryCostMetrics.observe(cost);
  }

recordQuerySamples(totalQueryableSamples: number, samplesRead: number): void {
    this.runtime.state.queryCostMetrics.observeQuerySamples(totalQueryableSamples, samplesRead);
  }

trackQueryable(storage: Queryable, tracker: PromQLQueryCostTracker): Queryable {
    const iterateInstant = storage.iterateInstant;
    const iterateRawRange = storage.iterateRawRange;
    return {
      ...(storage.instantSeriesAreLabelOrdered === true ? { instantSeriesAreLabelOrdered: true } : {}),
      ...(iterateInstant === undefined ? {} : {
        iterateInstant: async function* (matchers, timestamp, lookbackMs, context) {
          const iteratorContext: QueryExecutionContext = {
            ...(context ?? { checkTimeout: () => undefined }),
            onSeriesRead: () => undefined,
            onSampleRead: () => undefined,
          };
          for await (const sample of iterateInstant(matchers, timestamp, lookbackMs, iteratorContext)) {
            context?.onSeriesRead?.(sample.labels);
            tracker.recordSeries(matchers, sample.labels);
            context?.onSampleRead?.(sample);
            tracker.recordSampleForSelector(matchers, sample);
            yield sample;
          }
        },
      }),
      ...(iterateRawRange === undefined ? {} : {
        iterateRawRange: async function* (matchers, range, context) {
          const iteratorContext: QueryExecutionContext = {
            ...(context ?? { checkTimeout: () => undefined }),
            onSeriesRead: () => undefined,
            onSampleRead: () => undefined,
          };
          let processed = 0;
          for await (const series of iterateRawRange(matchers, range, iteratorContext)) {
            let hasSamples = false;
            for (const sample of series.samples) {
              if (!sample.stale) {
                if (!hasSamples) {
                  context?.onSeriesRead?.(series.labels);
                  tracker.recordSeries(matchers, series.labels);
                  hasSamples = true;
                }
                context?.onSampleRead?.(sample);
                tracker.recordSampleForSelector(matchers, sample);
              }
              processed += 1;
              if (processed % 1_024 === 0) {
                context?.checkTimeout();
                await yieldToEventLoop();
                context?.checkTimeout();
              }
            }
            yield series;
          }
        },
      }),
      selectInstant: (matchers, timestamp, lookbackMs, context) => {
        const observed = { samples: 0 };
        const trackedContext: QueryExecutionContext = {
          ...(context ?? { checkTimeout: () => undefined }),
          onSeriesRead: (labels) => tracker.recordSeries(matchers, labels),
          onSampleRead: (sample) => {
            observed.samples += sampleReadUnits(sample);
          tracker.recordSampleForSelector(matchers, sample);
          },
        };
        const samples = storage.selectInstant(matchers, timestamp, lookbackMs, trackedContext);
        if (observed.samples === 0) {tracker.recordInstant(matchers, samples);}
        return samples;
      },
      selectRange: (matchers, range, context) => {
        const observed = { samples: 0 };
        const trackedContext: QueryExecutionContext = {
          ...(context ?? { checkTimeout: () => undefined }),
          onSeriesRead: (labels) => tracker.recordSeries(matchers, labels),
          onSampleRead: (sample) => {
            observed.samples += sampleReadUnits(sample);
          tracker.recordSampleForSelector(matchers, sample);
          },
        };
        const series = storage.selectRange(matchers, range, trackedContext);
        if (observed.samples === 0) {tracker.recordRange(matchers, series);}
        return series;
      },
      selectSeries: (matchers, range) => storage.selectSeries(matchers, range),
      labelNames: (matchers) => storage.labelNames(matchers),
      labelValues: (name, matchers) => storage.labelValues(name, matchers),
    };
  }

getQueryDurationLimit(options: PromQLQueryEvaluationOptions = {}): number {
    return this.resolveEvaluationOptions(options).timeoutMs;
  }

getQueryDurationReason(options: PromQLQueryEvaluationOptions = {}): 'timeout' | 'max_duration' {
    return this.resolveEvaluationOptions(options).timeoutReason;
  }

recordQueryTimeout(reason: 'timeout' | 'max_duration'): void {
    if (reason === 'max_duration') {this.runtime.state.queryCostMetrics.reject('max_duration');}
  }

writeQueryLog(
    query: string | Expression,
    params: Readonly<Record<string, string | number>>,
    timings: Readonly<Record<string, number>>,
    context: PromQLQueryLogContext | undefined,
    error?: unknown,
    enabled = true,
  ): void {
    if (!this.runtime.state.queryLogger || !enabled) {return;}
    try {
      const queryText = typeof query === 'string'
        ? query
        : formatPromQL(query, { allowUnquotedUTF8Names: this.runtime.state.enableUnquotedUTF8Names });
      this.runtime.state.queryLogger.log({
        ...context,
        ...this.runtime.state.tracingManager?.getActiveSpanContext(),
        params: Object.freeze({ query: queryText, ...params }),
        stats: Object.freeze({ timings: Object.freeze({ ...timings }) }),
        ts: new Date().toISOString(),
        ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
      });
    } catch {
      return;
    }
  }

async acquireQueryPermit(
    startedAt: number,
    resolved: PromQLResolvedEvaluationOptions,
    onExecutionQueueTime?: (seconds: number) => void,
  ): Promise<() => void> {
    const remainingTimeoutMs = resolved.timeoutMs - (Date.now() - startedAt);
    if (remainingTimeoutMs <= 0) {
      this.recordQueryTimeout(resolved.timeoutReason);
      throw new PromQLQueryTimeoutError(resolved.timeoutMs, resolved.timeoutReason);
    }
    const queueStartedAt = performance.now();
    let release: () => void;
    try {
      release = await this.runtime.state.queryConcurrencyLimiter.acquire(
        remainingTimeoutMs,
        resolved.timeoutMs,
        resolved.timeoutReason,
        () => this.recordQueryTimeout(resolved.timeoutReason),
        resolved.signal,
      );
    } catch (error) {
      onExecutionQueueTime?.((performance.now() - queueStartedAt) / 1_000);
      throw error;
    }
    try {
      onExecutionQueueTime?.((performance.now() - queueStartedAt) / 1_000);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }
}
