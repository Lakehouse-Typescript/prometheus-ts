import type { IncomingMessage } from 'node:http';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  formatPrometheusFloat,
  isNativeHistogramSample,
  labelsToObject,
  nativeHistogramBucketsAsync,
  normalizeLabels,
  type LabelMatcher,
  type NativeHistogramSample,
  type TimeSeries,
} from '../model/index.js';
import type { Exemplar } from '../model/exemplar.js';
import type { QueryExecutionContext } from '../storage/interfaces.js';
import {
  type PromQLQueryEngine,
  type PromQLQueryEvaluationOptions,
  type PromQLQuerySampleStats,
} from '../promql/engine.js';
import type {
  Expression,
  PromQLMatrix,
  PromQLValue,
  PromQLVector,
} from '../promql/ast.js';
import { parsePromQL } from '../promql/parser.js';
import { parseRequestUrl } from './http-request-url.js';
import {
  badRequest,
  parseHttpDuration,
  parseHttpInput,
  parseHttpTimestamp,
} from './http-errors.js';

function startTimestampQueryOption(
  request: IncomingMessage,
): boolean | undefined {
  const raw = request.headers['x-prometheus-use-start-timestamps'];
  if (raw === undefined) {
    return undefined;
  }
  const value = (Array.isArray(raw) ? raw.join(',') : raw).trim().toLowerCase();
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  throw badRequest('X-Prometheus-Use-Start-Timestamps must be true or false');
}

export async function readForm(
  request: IncomingMessage,
): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  let exceedsLimit = false;
  for await (const part of request) {
    if (exceedsLimit) {
      continue;
    }
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > 1_048_576) {
      exceedsLimit = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (exceedsLimit) {
    throw badRequest('Request body exceeds 1 MiB');
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export async function parameters(
  request: IncomingMessage,
  url: URL,
  bodyBeforeUrl = false,
): Promise<URLSearchParams> {
  if (request.method === 'POST' || request.method === 'PUT') {
    const body = await readForm(request);
    const result = bodyBeforeUrl
      ? new URLSearchParams(body)
      : new URLSearchParams(url.searchParams);
    (bodyBeforeUrl ? url.searchParams : body).forEach((value, name) =>
      result.append(name, value),
    );
    return result;
  }
  return url.searchParams;
}

export function parseMatcherSets(
  parameters: URLSearchParams,
  allowUnquotedUTF8Names = false,
): readonly (readonly LabelMatcher[])[] {
  const selectors = parameters.getAll('match[]');
  if (selectors.length === 0) {
    return [[]];
  }
  const result: (readonly LabelMatcher[])[] = [];
  for (const selector of selectors) {
    const expression = parseHttpInput(() =>
      parsePromQL(selector, { allowUnquotedUTF8Names }),
    );
    if (
      expression.kind !== 'selector' ||
      expression.rangeMs !== undefined ||
      expression.offsetExpression !== undefined
    ) {
      throw badRequest(
        `Expected a label selector, received ${JSON.stringify(selector)}`,
      );
    }
    result.push(expression.matchers);
  }
  return result;
}

export function parseRequiredMatcherSets(
  parameters: URLSearchParams,
  allowUnquotedUTF8Names = false,
): readonly (readonly LabelMatcher[])[] {
  if (parameters.getAll('match[]').length === 0) {
    throw badRequest('At least one match[] parameter is required');
  }
  return parseMatcherSets(parameters, allowUnquotedUTF8Names);
}

export function parseRelabelLabels(
  value: string,
): ReturnType<typeof normalizeLabels> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    throw badRequest('The labels parameter must be a JSON object');
  }
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    Array.isArray(decoded)
  ) {
    throw badRequest('The labels parameter must be a JSON object');
  }
  const entries = Object.entries(decoded as Record<string, unknown>);
  if (entries.some(([, labelValue]) => typeof labelValue !== 'string')) {
    throw badRequest('The labels parameter must contain only string values');
  }
  return parseHttpInput(() =>
    normalizeLabels(
      entries.map(([name, labelValue]) => ({
        name,
        value: labelValue as string,
      })),
    ),
  );
}

export function metadataTimeRange(
  parameters: URLSearchParams,
): Readonly<{ start: number; end: number }> | undefined {
  const hasStart = parameters.has('start');
  const hasEnd = parameters.has('end');
  if (!hasStart && !hasEnd) {
    return undefined;
  }
  const start = hasStart
    ? parseHttpTimestamp(parameters.get('start')!)
    : Number.MIN_SAFE_INTEGER;
  const end = hasEnd
    ? parseHttpTimestamp(parameters.get('end')!)
    : Number.MAX_SAFE_INTEGER;
  if (start > end) {
    throw badRequest('The start time must not be later than the end time');
  }
  return Object.freeze({ start, end });
}

export function samplePair(
  timestamp: number,
  value: number,
): readonly [number, string] {
  return [timestamp / 1_000, formatPrometheusFloat(value)] as const;
}

export async function histogramPairAsync(
  sample: NativeHistogramSample,
  timestamp: number,
  checkTimeout: () => void,
): Promise<readonly [number, unknown]> {
  const histogram = sample.histogram;
  const inclusivityCodes = [2, 0, 1, 3] as const;
  const nativeBuckets = await nativeHistogramBucketsAsync(
    histogram,
    checkTimeout,
  );
  const buckets: unknown[][] = [];
  for (let index = 0; index < nativeBuckets.length; index += 1) {
    const bucket = nativeBuckets[index]!;
    let hasPopulation: boolean;
    if (typeof bucket.count === 'bigint') {
      hasPopulation =
        bucket.side === 'zero' ? bucket.count > 0n : bucket.count !== 0n;
    } else {
      hasPopulation =
        bucket.side === 'zero' ? bucket.count > 0 : bucket.count !== 0;
    }
    if (hasPopulation) {
      buckets.push([
        inclusivityCodes[
          Number(bucket.lowerInclusive) * 2 + Number(bucket.upperInclusive)
        ]!,
        formatPrometheusFloat(bucket.lower),
        formatPrometheusFloat(bucket.upper),
        typeof bucket.count === 'bigint'
          ? bucket.count.toString()
          : formatPrometheusFloat(bucket.count),
      ]);
    }
    if ((index + 1) % 4_096 === 0) {
      checkTimeout();
      await yieldToEventLoop();
      checkTimeout();
    }
  }
  return [
    timestamp / 1_000,
    {
      count:
        typeof histogram.count === 'bigint'
          ? histogram.count.toString()
          : formatPrometheusFloat(histogram.count),
      sum: formatPrometheusFloat(histogram.sum),
      buckets,
    },
  ];
}

export async function serializeVectorAsync(
  value: PromQLVector,
  timestamp: number,
  context: QueryExecutionContext,
): Promise<readonly unknown[]> {
  const result: unknown[] = [];
  for (let index = 0; index < value.samples.length; index += 1) {
    const sample = value.samples[index]!;
    result.push(
      isNativeHistogramSample(sample)
        ? {
            metric: labelsToObject(sample.labels),
            histogram: await histogramPairAsync(
              sample,
              timestamp,
              context.checkTimeout,
            ),
          }
        : {
            metric: labelsToObject(sample.labels),
            value: samplePair(timestamp, sample.value),
          },
    );
    if ((index + 1) % 512 === 0) {
      context.checkTimeout();
      if ((index + 1) % 2_048 === 0) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
  }
  return Object.freeze(result);
}

export async function serializeTimeSeriesAsync(
  series: readonly TimeSeries[],
  context: QueryExecutionContext,
): Promise<readonly unknown[]> {
  const result: unknown[] = [];
  let processedSamples = 0;
  for (let seriesIndex = 0; seriesIndex < series.length; seriesIndex += 1) {
    const item = series[seriesIndex]!;
    const values: (readonly [number, string])[] = [];
    const histograms: (readonly [number, unknown])[] = [];
    for (const sample of item.samples) {
      if (isNativeHistogramSample(sample)) {
        histograms.push(
          await histogramPairAsync(
            sample,
            sample.timestamp,
            context.checkTimeout,
          ),
        );
      } else {
        values.push(samplePair(sample.timestamp, sample.value));
      }
      processedSamples += 1;
      if (processedSamples % 4_096 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    result.push({
      metric: labelsToObject(item.labels),
      ...(values.length > 0 ? { values } : {}),
      ...(histograms.length > 0 ? { histograms } : {}),
    });
    if ((seriesIndex + 1) % 512 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
  return Object.freeze(result);
}

export async function serializeMatrixAsync(
  value: PromQLMatrix,
  context: QueryExecutionContext,
): Promise<readonly unknown[]> {
  return serializeTimeSeriesAsync(value.series, context);
}

export function truncateQueryResults<T>(
  values: readonly T[],
  limit: number,
): Readonly<{ values: readonly T[]; truncated: boolean }> {
  if (limit === 0 || values.length <= limit) {
    return Object.freeze({ values, truncated: false });
  }
  return Object.freeze({ values: values.slice(0, limit), truncated: true });
}

export async function serializeInstantAsync(
  value: PromQLValue,
  timestamp: number,
  limit: number,
  context: QueryExecutionContext,
): Promise<
  Readonly<{
    data: Readonly<{ resultType: string; result: unknown }>;
    truncated: boolean;
  }>
> {
  if (value.kind === 'vector') {
    const limited = truncateQueryResults(value.samples, limit);
    return Object.freeze({
      data: {
        resultType: 'vector',
        result: await serializeVectorAsync(
          { ...value, samples: limited.values },
          timestamp,
          context,
        ),
      },
      truncated: limited.truncated,
    });
  }
  if (value.kind === 'matrix') {
    const limited = truncateQueryResults(value.series, limit);
    return Object.freeze({
      data: {
        resultType: 'matrix',
        result: await serializeMatrixAsync(
          { ...value, series: limited.values },
          context,
        ),
      },
      truncated: limited.truncated,
    });
  }
  if (value.kind === 'scalar') {
    return Object.freeze({
      data: {
        resultType: 'scalar',
        result: samplePair(timestamp, value.value),
      },
      truncated: false,
    });
  }
  return Object.freeze({
    data: { resultType: 'string', result: [timestamp / 1_000, value.value] },
    truncated: false,
  });
}

export function parseOptionalTime(
  value: string | null,
  fallback: number,
): number {
  return value === null ? fallback : parseHttpTimestamp(value, fallback);
}

export function parseBooleanParameter(value: string, name: string): boolean {
  switch (value.toLowerCase()) {
    case '1':
    case 't':
    case 'true':
      return true;
    case '0':
    case 'f':
    case 'false':
      return false;
    default:
      throw badRequest(`${name} must be a boolean`);
  }
}

export function collectSelectorMatchers(
  expression: Expression,
  selectors: LabelMatcher[][] = [],
): readonly LabelMatcher[][] {
  switch (expression.kind) {
    case 'selector':
      selectors.push([...expression.matchers]);
      break;
    case 'unary':
      collectSelectorMatchers(expression.expression, selectors);
      break;
    case 'binary':
      collectSelectorMatchers(expression.left, selectors);
      collectSelectorMatchers(expression.right, selectors);
      break;
    case 'aggregate':
      if (expression.parameter) {
        collectSelectorMatchers(expression.parameter, selectors);
      }
      collectSelectorMatchers(expression.expression, selectors);
      break;
    case 'call':
      for (const argument of expression.arguments) {
        collectSelectorMatchers(argument, selectors);
      }
      break;
    case 'number':
    case 'string':
      break;
  }
  return selectors;
}

export function serializeExemplar(exemplar: Exemplar): Readonly<{
  labels: Record<string, string>;
  value: string;
  timestamp: number;
}> {
  return {
    labels: labelsToObject(exemplar.labels),
    value: formatPrometheusFloat(exemplar.value),
    timestamp: exemplar.timestamp / 1_000,
  };
}

export function parseStep(value: string): number {
  if (/\d+(?:\.\d+)?(?:ms|s|m|h|d|w|y)/u.test(value)) {
    const duration = parseHttpDuration(value);
    if (duration <= 0) {
      throw badRequest('Query step must be positive');
    }
    return duration;
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw badRequest(`Invalid query step ${JSON.stringify(value)}`);
  }
  const milliseconds = Math.round(seconds * 1_000);
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    throw badRequest('Query step must be at least one millisecond');
  }
  return milliseconds;
}

export function parseQueryTimeout(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const timeoutMs = parseHttpDuration(value);
  if (timeoutMs <= 0) {
    throw badRequest('The timeout parameter must be positive');
  }
  return timeoutMs;
}

export function parseQueryLookbackDelta(
  value: string | null,
): number | undefined {
  if (value === null || value === '') {
    return undefined;
  }
  const secondsPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
  let milliseconds: number;
  if (secondsPattern.test(value)) {
    milliseconds = Number(value) * 1_000;
  } else {
    const negative = value.startsWith('-');
    const unsignedDuration = value.replace(/^[+-]/u, '');
    const duration = parseHttpDuration(unsignedDuration);
    milliseconds = negative ? -duration : duration;
  }
  if (
    !Number.isFinite(milliseconds) ||
    Math.abs(milliseconds) > Number.MAX_SAFE_INTEGER
  ) {
    throw badRequest('lookback_delta exceeds the supported duration range');
  }
  if (milliseconds <= 0) {
    return undefined;
  }
  const rounded = Math.max(1, Math.round(milliseconds));
  return rounded;
}

export function parseQueryCostLimit(
  value: string | null,
  name: string,
): number | undefined {
  if (value === null) {
    return undefined;
  }
  if (value.trim() === '') {
    throw badRequest(`${name} must be a non-negative safe integer`);
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw badRequest(`${name} must be a non-negative safe integer`);
  }
  return limit;
}

export function parseQueryResultLimit(value: string | null): number {
  if (value === null || value === '') {
    return 0;
  }
  if (!/^[+-]?\d+$/u.test(value)) {
    throw badRequest('limit must be a number');
  }
  const negative = value.startsWith('-');
  const digits = value.replace(/^[+-]/u, '').replace(/^0+(?=\d)/u, '');
  if (digits.length > 19) {
    throw badRequest('limit exceeds the supported integer range');
  }
  const parsed = BigInt(`${negative ? '-' : ''}${digits}`);
  if (parsed < 0n) {
    throw badRequest('limit must be non-negative');
  }
  if (parsed > 9_223_372_036_854_775_807n) {
    throw badRequest('limit exceeds the supported integer range');
  }
  return parsed > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(parsed);
}

export function metadataResultSelectionLimit(
  resultLimit: number,
): number | undefined {
  return resultLimit === 0 || resultLimit === Number.MAX_SAFE_INTEGER
    ? undefined
    : resultLimit + 1;
}

export function parseQueryStatsMode(value: string | null): Readonly<{
  requested: boolean;
  all: boolean;
  warnings: readonly string[];
}> {
  if (value === null || value === '') {
    return Object.freeze({
      requested: false,
      all: false,
      warnings: Object.freeze([]),
    });
  }
  if (value === 'true') {
    return Object.freeze({
      requested: true,
      all: false,
      warnings: Object.freeze([]),
    });
  }
  if (value === 'all') {
    return Object.freeze({
      requested: true,
      all: true,
      warnings: Object.freeze([]),
    });
  }
  return Object.freeze({
    requested: true,
    all: false,
    warnings: Object.freeze([
      'The stats parameter value is deprecated; use stats=true or stats=all.',
    ]),
  });
}

export function queryEvaluationOptions(
  params: URLSearchParams,
  request: IncomingMessage,
  engine: PromQLQueryEngine,
  signal: AbortSignal,
): Readonly<{
  options: PromQLQueryEvaluationOptions;
  includeCost: boolean;
  includeQueryStats: boolean;
  resultLimit: number;
  warnings: readonly string[];
}> {
  const useStartTimestamps = startTimestampQueryOption(request);
  const timeoutMs = parseQueryTimeout(params.get('timeout'));
  const lookbackDeltaMs = parseQueryLookbackDelta(params.get('lookback_delta'));
  const resultLimit = parseQueryResultLimit(params.get('limit'));
  const stats = parseQueryStatsMode(params.get('stats'));
  const statsOptions: PromQLQueryEvaluationOptions = {
    signal,
    queryLogContext: {
      httpRequest: {
        clientIP: request.socket.remoteAddress ?? '',
        method: request.method!,
        path: parseRequestUrl(request.url).pathname,
      },
    },
    ...(lookbackDeltaMs === undefined ? {} : { lookbackDeltaMs }),
    ...(stats.requested ? { includeQueryStats: true } : {}),
    ...(stats.all && engine.enablePerStepStats
      ? { perStepQueryStats: true }
      : {}),
  };
  if (!engine.enableQueryCost) {
    return Object.freeze({
      options: Object.freeze({
        ...statsOptions,
        ...(useStartTimestamps === undefined ? {} : { useStartTimestamps }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }),
      includeCost: false,
      includeQueryStats: stats.requested,
      resultLimit,
      warnings: stats.warnings,
    });
  }
  const includeCost = params.has('cost')
    ? parseBooleanParameter(params.get('cost')!, 'cost')
    : false;
  const maxSeries = parseQueryCostLimit(params.get('max_series'), 'max_series');
  const maxSamplesRead = parseQueryCostLimit(
    params.get('max_samples_read'),
    'max_samples_read',
  );
  const maxQueryDurationMs = params.has('max_query_duration')
    ? parseHttpDuration(params.get('max_query_duration')!)
    : undefined;
  if (maxQueryDurationMs !== undefined && maxQueryDurationMs <= 0) {
    throw badRequest('max_query_duration must be positive');
  }
  return Object.freeze({
    options: Object.freeze({
      ...statsOptions,
      ...(useStartTimestamps === undefined ? {} : { useStartTimestamps }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(maxSeries === undefined ? {} : { maxSeries }),
      ...(maxSamplesRead === undefined ? {} : { maxSamplesRead }),
      ...(maxQueryDurationMs === undefined ? {} : { maxQueryDurationMs }),
    }),
    includeCost,
    includeQueryStats: stats.requested,
    resultLimit,
    warnings: stats.warnings,
  });
}

export function appendQueryStats<T extends object>(
  result: T,
  stats: PromQLQuerySampleStats | undefined,
  elapsedSeconds: number,
  executionQueueTimeSeconds: number,
):
  | T
  | (T &
      Readonly<{
        stats: Readonly<{
          timings: Readonly<{ evalTotalTime: number; execQueueTime: number }>;
          samples: PromQLQuerySampleStats;
        }>;
      }>) {
  if (!stats) {
    return result;
  }
  const execQueueTime = Math.max(
    0,
    Math.min(executionQueueTimeSeconds, elapsedSeconds),
  );
  return {
    ...result,
    stats: Object.freeze({
      timings: Object.freeze({
        evalTotalTime: elapsedSeconds - execQueueTime,
        execQueueTime,
      }),
      samples: stats,
    }),
  };
}
