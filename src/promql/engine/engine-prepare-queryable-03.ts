import type { PromQLQueryPreparationContext } from './engine-runtime.js';
import type { Expression, PromQLValue } from '../ast.js';
import type { QueryExecutionContext, Queryable } from '../../storage/interfaces.js';
import { sampleReadUnits, type Sample } from '../../model/sample.js';
import { formatPromQL } from '../format.js';
import { PromQLQueryTimeoutError, PromQLQueryExecutionError, queryLogTimestamp, type PromQLQueryPreparationLimiter, type PromQLQueryEvaluationOptions } from './engine-query-context.js';
import { resolveExpressionDurations } from './engine-duration-hash.js';

class QueryPreparationResourceManager {
  private preparedSampleUnits = 0;

  private reservedQueryUnits = 0;

  private queryReservationReleased = false;

  private reservedQueryResultUnits = 0;

  private queryResultLeaseTransferred = false;

  private queryResultUnitsReleased = false;

  constructor(
    private readonly limiter: PromQLQueryPreparationLimiter,
    private readonly maxSamplesPerQuery: number,
  ) {}

  releaseQueryResultUnits = (): void => {
    if (this.queryResultUnitsReleased) {return;}
    this.queryResultUnitsReleased = true;
    this.limiter.release(this.reservedQueryResultUnits);
    this.reservedQueryResultUnits = 0;
  };

  reserveQueryResultUnits = (units: number): void => {
    if (this.queryReservationReleased) {
      throw new DOMException('Query execution is already finished', 'AbortError');
    }
    this.limiter.reserve(units);
    this.reservedQueryResultUnits += units;
  };

  reserveQueryResultSample = (sample: Sample): void => {
    this.reserveQueryResultUnits(sampleReadUnits(sample));
  };

  recordPreparedSampleUnits = (units: number): void => {
    if (!Number.isSafeInteger(units) || units <= 0) {
      throw new RangeError('Prepared query sample units must be a positive safe integer');
    }
    if (units > this.maxSamplesPerQuery - this.preparedSampleUnits) {
      throw new PromQLQueryExecutionError(
        new RangeError(`Query exceeded the configured sample limit of ${this.maxSamplesPerQuery}`),
      );
    }
    this.reserveQueryUnits(units);
    this.preparedSampleUnits += units;
  };

  transferQueryResultLease = (): (() => void) => {
    if (this.queryReservationReleased || this.queryResultLeaseTransferred) {
      throw new Error('Query result resource lease is unavailable');
    }
    this.queryResultLeaseTransferred = true;
    return this.releaseQueryResultUnits;
  };

  reserveQueryUnits = (units: number): (() => void) => {
    if (this.queryReservationReleased) {
      throw new DOMException('Query preparation is already finished', 'AbortError');
    }
    this.limiter.reserve(units);
    this.reservedQueryUnits += units;
    let released = false;
    return () => {
      if (released) {return;}
      released = true;
      if (this.queryReservationReleased) {return;}
      this.reservedQueryUnits -= units;
      this.limiter.release(units);
    };
  };

  releasePreparedSamples = (): void => {
    if (this.queryReservationReleased) {return;}
    this.queryReservationReleased = true;
    this.limiter.release(this.reservedQueryUnits);
    this.reservedQueryUnits = 0;
    if (!this.queryResultLeaseTransferred) {this.releaseQueryResultUnits();}
  };

  createContext(
    controller: AbortController,
    deadline: number,
    checkTimeout: (force?: boolean) => void,
  ): QueryExecutionContext {
    let timeoutChecks = 0;
    return Object.freeze({
      signal: controller.signal,
      checkTimeout: () => {
        if (controller.signal.aborted) {
          checkTimeout(true);
          throw controller.signal.reason;
        }
        if ((timeoutChecks++ & 0xff) === 0 && Date.now() >= deadline) {checkTimeout(true);}
        checkTimeout();
      },
      onSamplePrepared: (sample: Sample) => this.recordPreparedSampleUnits(sampleReadUnits(sample)),
      onPreparedSampleUnits: this.recordPreparedSampleUnits,
      reservePreparedQueryBytes: (byteLength: number) => this.reservePreparedQueryBytes(byteLength),
      createPreparedQueryByteLease: () => this.createPreparedQueryByteLease(),
    });
  }

  private reservePreparedQueryBytes(byteLength: number): () => void {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new RangeError('Prepared query buffer size must be a non-negative safe integer');
    }
    if (byteLength === 0) {return () => undefined;}
    return this.reserveQueryUnits(Math.ceil(byteLength / 1_024));
  }

  private createPreparedQueryByteLease() {
    let reservedBytes = 0;
    let reservedUnits = 0;
    let released = false;
    const releaseUnits: (() => void)[] = [];
    return Object.freeze({
      reserve: (byteLength: number): void => {
        if (released || this.queryReservationReleased) {
          throw new DOMException('Query preparation is already finished', 'AbortError');
        }
        if (!Number.isSafeInteger(byteLength) || byteLength < 0
          || byteLength > Number.MAX_SAFE_INTEGER - reservedBytes) {
          throw new RangeError('Prepared query byte lease size must be a non-negative safe integer');
        }
        if (byteLength === 0) {return;}
        const nextBytes = reservedBytes + byteLength;
        const nextUnits = Math.ceil(nextBytes / 1_024);
        const additionalUnits = nextUnits - reservedUnits;
        if (additionalUnits > 0) {
          releaseUnits.push(this.reserveQueryUnits(additionalUnits));
          reservedUnits = nextUnits;
        }
        reservedBytes = nextBytes;
      },
      release: (): void => {
        if (released) {return;}
        released = true;
        for (const release of releaseUnits) {release();}
        reservedUnits = 0;
      },
    });
  }
}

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
  ): Promise<Readonly<{
    storage: Queryable;
    remainingTimeoutMs: number;
    releasePreparedSamples: () => void;
    reserveQueryResultSample: (sample: Sample) => void;
    reserveQueryResultUnits: (units: number) => void;
    transferQueryResultLease: () => () => void;
  }>> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError('Query timeout must be a positive safe integer in milliseconds');
    }
    const effectiveTimeoutMs = Math.min(timeoutMs, this.runtime.options.effectiveDurationCeiling());
    const startedAt = Date.now();
    const deadline = startedAt + effectiveTimeoutMs;
    if (!Number.isSafeInteger(deadline)) {throw new RangeError('Query deadline exceeds the safe timestamp range');}
    const checkTimeout = this.runtime.queryCost.createTimeoutCheck(effectiveTimeoutMs, timeoutReason);
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort(
      signal?.reason ?? new DOMException('Query was cancelled', 'AbortError'),
    );
    if (signal?.aborted) {abortFromCaller();}
    else {signal?.addEventListener('abort', abortFromCaller, { once: true });}
    const timer = setTimeout(() => controller.abort(new PromQLQueryTimeoutError(effectiveTimeoutMs, timeoutReason)), effectiveTimeoutMs);
    const resources = new QueryPreparationResourceManager(this.runtime.state.queryPreparationLimiter, this.runtime.state.maxSamplesPerQuery);
    let reservationTransferred = false;
    const context = resources.createContext(controller, deadline, checkTimeout);
    try {
      context.checkTimeout();
      const selectors = this.runtime.queryCost.collectSelectorRanges(expression, start, end, { lookbackDeltaMs });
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
      if (!reservationTransferred) {resources.releasePreparedSamples();}
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromCaller);
    }
  }

evaluate(
    query: string | Expression,
    timestamp = Date.now(),
    options: PromQLQueryEvaluationOptions = {},
  ): PromQLValue {
    if (!this.runtime.state.tracingManager?.enabled) {return this.evaluateWithoutTracing(query, timestamp, options);}
    const queryText = typeof query === 'string'
      ? query
      : formatPromQL(query, { allowUnquotedUTF8Names: this.runtime.state.enableUnquotedUTF8Names });
    return this.runtime.state.tracingManager.withSpanSync('prometheus.query', {
      attributes: {
        'db.system': 'prometheus',
        'db.operation.name': 'query',
        'promql.query': queryText.slice(0, 4_096),
      },
    }, () => this.evaluateWithoutTracing(query, timestamp, options));
  }

evaluateWithoutTracing(
    query: string | Expression,
    timestamp: number,
    options: PromQLQueryEvaluationOptions,
  ): PromQLValue {
    const startedAt = performance.now();
    try {
      const value = this.runtime.queryExecution.evaluateWithStorage(query, timestamp, options, this.runtime.state.storage);
      const innerEvalTime = (performance.now() - startedAt) / 1_000;
      this.runtime.options.writeQueryLog(query, { time: queryLogTimestamp(timestamp) }, {
        evalTotalTime: innerEvalTime,
        execQueueTime: 0,
        execTotalTime: innerEvalTime,
        queryPreparationTime: 0,
        innerEvalTime,
      }, options.queryLogContext, undefined, options.logQuery !== false);
      return value;
    } catch (error) {
      const innerEvalTime = (performance.now() - startedAt) / 1_000;
      this.runtime.options.writeQueryLog(query, { time: queryLogTimestamp(timestamp) }, {
        evalTotalTime: innerEvalTime,
        execQueueTime: 0,
        execTotalTime: innerEvalTime,
        queryPreparationTime: 0,
        innerEvalTime,
      }, options.queryLogContext, error, options.logQuery !== false);
      throw error;
    }
  }

async evaluateAsync(
    query: string | Expression,
    timestamp = Date.now(),
    options: PromQLQueryEvaluationOptions = {},
  ): Promise<PromQLValue> {
    if (!this.runtime.state.tracingManager?.enabled) {return this.evaluateAsyncWithoutTracing(query, timestamp, options);}
    const queryText = typeof query === 'string'
      ? query
      : formatPromQL(query, { allowUnquotedUTF8Names: this.runtime.state.enableUnquotedUTF8Names });
    return this.runtime.state.tracingManager.withSpan('prometheus.query', {
      attributes: {
        'db.system': 'prometheus',
        'db.operation.name': 'query',
        'promql.query': queryText.slice(0, 4_096),
      },
    }, () => this.evaluateAsyncWithoutTracing(query, timestamp, options));
  }

async evaluateAsyncWithoutTracing(
    query: string | Expression,
    timestamp: number,
    options: PromQLQueryEvaluationOptions,
  ): Promise<PromQLValue> {
    const startedAt = Date.now();
    const logStartedAt = performance.now();
    let execQueueTime = 0;
    let queryPreparationTime = 0;
    let innerEvalTime = 0;
    let evaluationStartedAt: number | undefined;
    let releasePermit: (() => void) | undefined;
    let releasePreparedSamples: (() => void) | undefined;
    try {
      if (!Number.isSafeInteger(timestamp)) {throw new RangeError('Query timestamp must be safe integer milliseconds');}
      const resolved = this.runtime.options.resolveEvaluationOptions(options);
      const lookbackDeltaMs = this.runtime.options.resolveLookbackDeltaMs(options);
      const parsedExpression = this.runtime.queryCost.parseQuery(query);
      const expression = resolveExpressionDurations(parsedExpression, {
        start: timestamp,
        end: timestamp,
        step: 0,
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
      const prepared = await this.prepareQueryable(
        expression,
        timestamp,
        timestamp,
        remainingTimeoutMs,
        resolved.timeoutReason,
        lookbackDeltaMs,
        options.signal,
      );
      releasePreparedSamples = prepared.releasePreparedSamples;
      queryPreparationTime = Math.max(0, (performance.now() - logStartedAt) / 1_000 - execQueueTime);
      evaluationStartedAt = performance.now();
      const result = await this.runtime.queryExecution.evaluateWithStorageAsync(expression, timestamp, {
        ...options,
        timeoutMs: prepared.remainingTimeoutMs,
      }, prepared.storage, prepared.reserveQueryResultSample, prepared.reserveQueryResultUnits, resolved.timeoutReason);
      innerEvalTime = (performance.now() - evaluationStartedAt) / 1_000;
      const evalTotalTime = queryPreparationTime + innerEvalTime;
      this.runtime.options.writeQueryLog(query, { time: queryLogTimestamp(timestamp) }, {
        evalTotalTime,
        execQueueTime,
        execTotalTime: evalTotalTime + execQueueTime,
        queryPreparationTime,
        innerEvalTime,
      }, options.queryLogContext, undefined, options.logQuery !== false);
      const releaseQueryResultUnits = prepared.transferQueryResultLease();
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
      return result;
    } catch (error) {
      if (evaluationStartedAt !== undefined) {innerEvalTime = (performance.now() - evaluationStartedAt) / 1_000;}
      else {queryPreparationTime = Math.max(0, (performance.now() - logStartedAt) / 1_000 - execQueueTime);}
      const evalTotalTime = queryPreparationTime + innerEvalTime;
      this.runtime.options.writeQueryLog(query, { time: queryLogTimestamp(timestamp) }, {
        evalTotalTime,
        execQueueTime,
        execTotalTime: evalTotalTime + execQueueTime,
        queryPreparationTime,
        innerEvalTime,
      }, options.queryLogContext, error, options.logQuery !== false);
      throw error;
    } finally {
      releasePreparedSamples?.();
      releasePermit?.();
    }
  }
}
