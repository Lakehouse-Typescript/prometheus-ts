import type {
  Expression,
  PromQLVectorSample,
  SelectorExpression,
} from '../ast.js';
import type { PromQLQueryLogContext, PromQLQueryLogger } from '../query-log.js';
import type { PrometheusTracingManager } from '../../tracing/manager.js';
import type { QueryCostEstimate } from '../../storage/interfaces.js';
import { getHeapStatistics } from 'node:v8';
import { compareUtf8Strings as compareUtf8 } from '../../util/utf8.js';
import {
  sampleReadUnits,
  type Sample,
  type TimeSeries,
} from '../../model/sample.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import { removeMetricName } from './engine-label-matching.js';
import type { PromQLQueryCostMetrics } from './engine-query-cost.js';

export const dropMetricNameMarker = Symbol('promql.dropMetricName');

export type DropMetricNameMarker = { [dropMetricNameMarker]?: true };

export function hasDropMetricNameMarker(value: object): boolean {
  return (value as DropMetricNameMarker)[dropMetricNameMarker] === true;
}

export function withDropMetricNameMarker<T extends object>(
  value: T,
  drop: boolean,
): T {
  if (!drop && !hasDropMetricNameMarker(value)) {
    return value;
  }
  const copy = { ...value } as T & DropMetricNameMarker;
  if (drop) {
    copy[dropMetricNameMarker] = true;
  } else {
    delete copy[dropMetricNameMarker];
  }
  return copy;
}

export function finalizedVectorSample(
  sample: PromQLVectorSample,
  forceDrop = false,
  dropTypeAndUnitLabels = false,
): PromQLVectorSample {
  const markedForDrop = hasDropMetricNameMarker(sample);
  if (!forceDrop && !markedForDrop) {
    return sample;
  }
  const drop = forceDrop || markedForDrop;
  const labels = drop
    ? removeMetricName(sample.labels, dropTypeAndUnitLabels)
    : sample.labels;
  const copy = { ...sample, labels };
  return withDropMetricNameMarker(copy, false);
}

export type PromQLQueryEngineOptions = Readonly<{
  lookbackDeltaMs?: number;
  maxSamplesPerQuery?: number;
  queryTimeoutMs?: number;
  maxConcurrentQueries?: number;
  queryConcurrencyLimiter?: PromQLQueryConcurrencyLimiter;
  queryPreparationLimiter?: PromQLQueryPreparationLimiter;
  enableExperimentalFunctions?: boolean;
  enableUnquotedUTF8Names?: boolean;
  enablePromQLBinopFillModifiers?: boolean;
  enableDelayedNameRemoval?: boolean;
  enableTypeAndUnitLabels?: boolean;
  enableNativeHistogramsAsClassic?: boolean;
  enableQueryCost?: boolean;
  enablePerStepStats?: boolean;
  enableSearchApi?: boolean;
  queryMaxSeries?: number;
  queryMaxSamplesRead?: number;
  queryMaxDurationMs?: number;
  queryCostMetrics?: PromQLQueryCostMetrics;
  queryLogger?: PromQLQueryLogger;
  tracingManager?: PrometheusTracingManager;
  defaultSubqueryStepMs?: number;
  useStartTimestamps?: boolean;
}>;

export type PromQLQueryEvaluationOptions = Readonly<{
  timeoutMs?: number;
  signal?: AbortSignal;
  lookbackDeltaMs?: number;
  useStartTimestamps?: boolean;
  maxSeries?: number;
  maxSamplesRead?: number;
  maxQueryDurationMs?: number;
  deadlineReason?: 'timeout' | 'max_duration';
  includeQueryStats?: boolean;
  perStepQueryStats?: boolean;
  onCost?: (cost: PromQLQueryActualCost) => void;
  onQueryStats?: (stats: PromQLQuerySampleStats) => void;
  onAnnotation?: (annotation: PromQLQueryAnnotation) => void;
  onExecutionQueueTime?: (seconds: number) => void;
  /** For evaluateAsync, receives an idempotent release callback; call it when finished consuming the result. */
  onInstantResultLease?: (release: () => void) => void;
  /** For evaluateRangeAsync, receives an idempotent release callback; call it when finished consuming the result. */
  onRangeResultLease?: (release: () => void) => void;
  logQuery?: boolean;
  queryLogContext?: PromQLQueryLogContext;
}>;

export type PromQLQueryAnnotation = Readonly<{
  level: 'info' | 'warning';
  message: string;
}>;

export type PromQLQueryActualCost = QueryCostEstimate &
  Readonly<{
    peakSamples: number;
  }>;

export type PromQLQuerySampleStats = Readonly<{
  totalQueryableSamples: number;
  samplesRead: number;
  seriesTouched: number;
  peakSamples: number;
  totalQueryableSamplesPerStep?: readonly number[];
  samplesReadPerStep?: readonly number[];
}>;

export type PromQLQueryCostEstimateResult = Readonly<{
  estimate: QueryCostEstimate;
  warnings: readonly string[];
}>;

export class PromQLQueryTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly reason: 'timeout' | 'max_duration' = 'timeout',
  ) {
    super(`Query timed out after ${timeoutMs}ms`);
    this.name = 'PromQLQueryTimeoutError';
  }
}

export function queryLogTimestamp(timestamp: number): string | number {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp / 1_000 : date.toISOString();
}

export type QueryConcurrencyWaiter = {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  deadline: number;
  timeout: ReturnType<typeof setTimeout> | undefined;
};

export class PromQLQueryConcurrencyLimiter {
  private activeQueries = 0;
  private readonly waiters: QueryConcurrencyWaiter[] = [];

  constructor(readonly maxConcurrentQueries: number) {
    if (
      !Number.isSafeInteger(maxConcurrentQueries) ||
      maxConcurrentQueries <= 0
    ) {
      throw new RangeError(
        'Maximum concurrent queries must be a positive safe integer',
      );
    }
  }

  acquire(
    waitTimeoutMs: number,
    queryTimeoutMs: number,
    timeoutReason: 'timeout' | 'max_duration',
    onTimeout: () => void,
  ): Promise<() => void> {
    if (this.activeQueries < this.maxConcurrentQueries) {
      this.activeQueries += 1;
      return Promise.resolve(this.createRelease());
    }
    if (!Number.isSafeInteger(waitTimeoutMs) || waitTimeoutMs <= 0) {
      onTimeout();
      return Promise.reject(
        new PromQLQueryTimeoutError(queryTimeoutMs, timeoutReason),
      );
    }
    const deadline = Date.now() + waitTimeoutMs;
    if (!Number.isSafeInteger(deadline)) {
      return Promise.reject(
        new RangeError('Query deadline exceeds the safe timestamp range'),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter: QueryConcurrencyWaiter = {
        resolve,
        reject,
        deadline,
        timeout: undefined,
      };
      const expire = () => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) {
          return;
        }
        const remainingMs = waiter.deadline - Date.now();
        if (remainingMs > 0) {
          waiter.timeout = setTimeout(
            expire,
            Math.min(remainingMs, 2_147_483_647),
          );
          return;
        }
        this.waiters.splice(index, 1);
        onTimeout();
        reject(new PromQLQueryTimeoutError(queryTimeoutMs, timeoutReason));
      };
      waiter.timeout = setTimeout(
        expire,
        Math.min(waitTimeoutMs, 2_147_483_647),
      );
      this.waiters.push(waiter);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timeout!);
        waiter.resolve(this.createRelease());
      } else {
        this.activeQueries -= 1;
      }
    };
  }
}

export class PromQLQueryCostLimitError extends Error {
  constructor(
    readonly limitName: 'max_series' | 'max_samples_read',
    readonly limit: number,
  ) {
    super(`Query exceeded the configured ${limitName} limit of ${limit}`);
    this.name = 'PromQLQueryCostLimitError';
  }
}

export class PromQLQueryResourceLimitError extends Error {
  constructor(readonly limit: number) {
    super(
      `Query exceeded the shared in-flight resource limit of ${limit} units`,
    );
    this.name = 'PromQLQueryResourceLimitError';
  }
}

export type PromQLQueryPreparationMetrics = Readonly<{
  inFlightUnits: number;
  unitsLimit: number;
  reservationFailures: number;
}>;

export class PromQLQueryPreparationLimiter {
  private inFlightUnits = 0;
  private reservationFailures = 0;
  readonly unitsLimit: number;

  constructor(unitsLimit: number, maxSamplesPerQuery: number) {
    if (!Number.isSafeInteger(unitsLimit) || unitsLimit < 0) {
      throw new RangeError(
        'Maximum in-flight query preparation ' +
          'units must be a non-negative safe ' +
          'integer',
      );
    }
    if (!Number.isSafeInteger(maxSamplesPerQuery) || maxSamplesPerQuery <= 0) {
      throw new RangeError(
        'Maximum samples per query must be a positive safe integer',
      );
    }
    const automaticLimit = Math.floor(
      getHeapStatistics().heap_size_limit / 2_048,
    );
    this.unitsLimit =
      unitsLimit === 0
        ? Math.max(1, Math.min(maxSamplesPerQuery, automaticLimit))
        : unitsLimit;
  }

  reserve(units: number): void {
    if (!Number.isSafeInteger(units) || units <= 0) {
      throw new RangeError(
        'Prepared query resource units must be a positive safe integer',
      );
    }
    if (units > this.unitsLimit - this.inFlightUnits) {
      this.reservationFailures += 1;
      throw new PromQLQueryResourceLimitError(this.unitsLimit);
    }
    this.inFlightUnits += units;
  }

  release(units: number): void {
    if (
      !Number.isSafeInteger(units) ||
      units < 0 ||
      units > this.inFlightUnits
    ) {
      throw new RangeError(
        'Released query preparation units exceed the in-flight reservation',
      );
    }
    this.inFlightUnits -= units;
  }

  metrics(): PromQLQueryPreparationMetrics {
    return Object.freeze({
      inFlightUnits: this.inFlightUnits,
      unitsLimit: this.unitsLimit,
      reservationFailures: this.reservationFailures,
    });
  }
}

export class PromQLQueryExecutionError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = 'PromQLQueryExecutionError';
  }
}

export class PromQLQuerySampleLimitError extends Error {
  constructor() {
    super('Query exceeded the configured sample limit');
    this.name = 'PromQLQuerySampleLimitError';
  }
}

export function promQLExecutionError(error: unknown): unknown {
  if (
    error instanceof PromQLQueryExecutionError ||
    error instanceof PromQLQuerySampleLimitError ||
    error instanceof PromQLQueryCostLimitError ||
    error instanceof PromQLQueryTimeoutError
  ) {
    return error;
  }
  return error instanceof TypeError || error instanceof RangeError
    ? new PromQLQueryExecutionError(error)
    : error;
}

export type PromQLQueryCostLimits = Readonly<{
  maxSeries?: number;
  maxSamplesRead?: number;
}>;

export type PromQLResolvedEvaluationOptions = PromQLQueryCostLimits &
  Readonly<{
    timeoutMs: number;
    timeoutReason: 'timeout' | 'max_duration';
  }>;

export function selectorMatchersKey(
  matchers: SelectorExpression['matchers'],
): string {
  return JSON.stringify(
    [...matchers]
      .sort(
        (left, right) =>
          compareUtf8(left.name, right.name) ||
          compareUtf8(left.operator, right.operator) ||
          compareUtf8(left.value, right.value),
      )
      .map(({ name, operator, value }) => [name, operator, value]),
  );
}

export function expressionUsesInfo(expression: Expression): boolean {
  switch (expression.kind) {
    case 'selector':
    case 'number':
    case 'string':
      return false;
    case 'unary':
      return expressionUsesInfo(expression.expression);
    case 'binary':
      return (
        expressionUsesInfo(expression.left) ||
        expressionUsesInfo(expression.right)
      );
    case 'aggregate':
      return (
        expressionUsesInfo(expression.expression) ||
        (expression.parameter !== undefined &&
          expressionUsesInfo(expression.parameter))
      );
    case 'subquery':
      return expressionUsesInfo(expression.expression);
    case 'call':
      return (
        expression.name === 'info' ||
        expression.arguments.some(expressionUsesInfo)
      );
  }
}

export class PromQLQueryCostTracker {
  private readonly seriesBySelector = new Map<string, Set<string>>();
  private readonly seenSamples = new Map<string, number>();
  private seriesTouched = 0;
  private samplesRead = 0;
  private statsSamplesRead = 0;
  private totalQueryableSamples = 0;
  private peakSamples = 0;
  private currentStep = 0;
  private readonly totalQueryableSamplesPerStep: number[] = [];
  private readonly samplesReadPerStep: number[] = [];

  constructor(
    private readonly limits: PromQLQueryCostLimits,
    private readonly onReject: (
      reason: 'max_series' | 'max_samples_read',
    ) => void,
    private readonly collectQueryStats: boolean,
    private readonly collectPerStepStats: boolean,
  ) {
    if (collectPerStepStats) {
      this.setStep(0);
    }
  }

  setStep(index: number): void {
    this.currentStep = index;
    if (this.collectPerStepStats) {
      this.totalQueryableSamplesPerStep[index] ??= 0;
      this.samplesReadPerStep[index] ??= 0;
    }
  }

  recordInstant(
    matchers: SelectorExpression['matchers'],
    samples: readonly Sample[],
  ): void {
    for (const sample of samples) {
      this.recordSeries(matchers, sample.labels);
      this.recordSampleForSelector(matchers, sample);
    }
  }

  recordRange(
    matchers: SelectorExpression['matchers'],
    series: readonly TimeSeries[],
  ): void {
    for (const item of series) {
      if (item.samples.length > 0) {
        this.recordSeries(matchers, item.labels);
      }
      for (const sample of item.samples) {
        this.recordSampleForSelector(matchers, sample);
      }
    }
  }

  recordOptimizedRangeWindow(
    matchers: SelectorExpression['matchers'],
    labels: readonly Label[],
    samplesRead: number,
    uniqueSamplesRead: number,
  ): void {
    if (samplesRead === 0) {
      return;
    }
    this.recordSeries(matchers, labels);
    this.commitSamplesRead(samplesRead);
    if (!this.collectQueryStats) {
      return;
    }
    this.totalQueryableSamples += samplesRead;
    if (this.collectPerStepStats) {
      this.totalQueryableSamplesPerStep[this.currentStep] =
        this.totalQueryableSamplesPerStep[this.currentStep]! + samplesRead;
      this.samplesReadPerStep[this.currentStep] =
        this.samplesReadPerStep[this.currentStep]! + uniqueSamplesRead;
    }
    this.statsSamplesRead += uniqueSamplesRead;
  }

  recordSeries(
    matchers: SelectorExpression['matchers'],
    labels: readonly Label[],
  ): void {
    const selectorKey = selectorMatchersKey(matchers);
    const seen = this.seriesBySelector.get(selectorKey) ?? new Set<string>();
    const previousCount = seen.size;
    seen.add(labelsFingerprint(labels));
    this.seriesBySelector.set(selectorKey, seen);
    this.seriesTouched += seen.size - previousCount;
    this.checkSeriesLimit();
  }

  recordSampleForSelector(
    matchers: SelectorExpression['matchers'],
    sample: Sample,
  ): void {
    const units = sampleReadUnits(sample);
    this.commitSamplesRead(units);
    if (!this.collectQueryStats) {
      return;
    }
    this.totalQueryableSamples += units;
    if (this.collectPerStepStats) {
      this.totalQueryableSamplesPerStep[this.currentStep] =
        this.totalQueryableSamplesPerStep[this.currentStep]! + units;
    }

    const sampleKey = JSON.stringify([
      selectorMatchersKey(matchers),
      labelsFingerprint(sample.labels),
      sample.timestamp,
    ]);
    const previousStep = this.seenSamples.get(sampleKey);
    if (previousStep === undefined) {
      this.statsSamplesRead += units;
      if (this.collectPerStepStats) {
        this.samplesReadPerStep[this.currentStep] =
          this.samplesReadPerStep[this.currentStep]! + units;
      }
      this.seenSamples.set(sampleKey, this.currentStep);
    }
  }

  setPeakSamples(count: number): void {
    this.peakSamples = Math.max(this.peakSamples, count);
  }

  snapshot(): PromQLQueryActualCost {
    return Object.freeze({
      seriesTouched: this.seriesTouched,
      samplesRead: this.samplesRead,
      peakSamples: this.peakSamples,
    });
  }

  statisticsSnapshot(): PromQLQuerySampleStats {
    return Object.freeze({
      totalQueryableSamples: this.totalQueryableSamples,
      samplesRead: this.statsSamplesRead,
      seriesTouched: this.seriesTouched,
      peakSamples: this.peakSamples,
      ...(this.collectPerStepStats
        ? {
            totalQueryableSamplesPerStep: Object.freeze([
              ...this.totalQueryableSamplesPerStep,
            ]),
            samplesReadPerStep: Object.freeze([...this.samplesReadPerStep]),
          }
        : {}),
    });
  }

  private commitSamplesRead(samplesRead: number): void {
    this.samplesRead += samplesRead;
    if (
      this.limits.maxSamplesRead !== undefined &&
      this.samplesRead > this.limits.maxSamplesRead
    ) {
      this.onReject('max_samples_read');
      throw new PromQLQueryCostLimitError(
        'max_samples_read',
        this.limits.maxSamplesRead,
      );
    }
  }

  private checkSeriesLimit(): void {
    if (
      this.limits.maxSeries !== undefined &&
      this.seriesTouched > this.limits.maxSeries
    ) {
      this.onReject('max_series');
      throw new PromQLQueryCostLimitError('max_series', this.limits.maxSeries);
    }
  }
}
