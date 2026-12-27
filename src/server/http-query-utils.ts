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
  PromQLValue,
  PromQLVector,
} from '../promql/ast.js';
import { parseMetricSelector } from '../promql/parser.js';
import { StreamedJson, streamJsonArray } from './http-response.js';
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
  return selectors.map((selector) =>
    parseHttpInput(() => parseMetricSelector(selector, {
      allowUnquotedUTF8Names,
    })),
  );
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
  const startText = parameters.get('start');
  const endText = parameters.get('end');
  if (!startText && !endText) {
    return undefined;
  }
  const start = parseOptionalTime(startText, Number.MIN_SAFE_INTEGER);
  const end = parseOptionalTime(endText, Number.MAX_SAFE_INTEGER);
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

function streamVector(
  samples: PromQLVector['samples'],
  timestamp: number,
  context: QueryExecutionContext,
): StreamedJson {
  return streamJsonArray(samples, (sample) => {
    const metric = labelsToObject(sample.labels);
    if (isNativeHistogramSample(sample)) {
      return histogramPairAsync(sample, timestamp, context.checkTimeout)
        .then((histogram) => ({ metric, histogram }));
    }
    return { metric, value: samplePair(timestamp, sample.value) };
  });
}

export function streamTimeSeries(
  series: readonly TimeSeries[],
  context: QueryExecutionContext,
): StreamedJson {
  return new StreamedJson(encodeTimeSeries(series, context));
}

async function* encodeTimeSeries(
  series: readonly TimeSeries[],
  context: QueryExecutionContext,
): AsyncGenerator<string> {
  let text = '[';
  for (let index = 0; index < series.length; index += 1) {
    const { labels, samples } = series[index]!;
    if (index > 0) {text += ',';}
    text += '{"metric":' + JSON.stringify(labelsToObject(labels));
    let hasValues = false;
    let firstHistogram = -1;
    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i]!;
      if (isNativeHistogramSample(sample)) {
        if (firstHistogram < 0) {firstHistogram = i;}
        if ((i + 1) % 4_096 === 0) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        continue;
      }
      text += hasValues ? ',' : ',"values":[';
      hasValues = true;
      // The timestamp and formatted float contain only numeric tokens,
      // signed infinities or NaN. Labels use the native JSON string encoder.
      text += '[' + sample.timestamp / 1_000 + ',"'
        + formatPrometheusFloat(sample.value) + '"]';
      if (text.length >= 32_768) {
        yield text;
        text = '';
      }
    }
    if (hasValues) {text += ']';}
    // Revisit only mixed or histogram series, keeping one histogram at a time.
    if (firstHistogram >= 0) {
      text += ',"histograms":[';
      for (let i = firstHistogram; i < samples.length; i += 1) {
        if ((i + 1) % 4_096 === 0) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const sample = samples[i]!;
        if (!isNativeHistogramSample(sample)) {continue;}
        if (i > firstHistogram) {text += ',';}
        text += JSON.stringify(await histogramPairAsync(
          sample, sample.timestamp, context.checkTimeout,
        ));
        if (text.length >= 32_768) {
          yield text;
          text = '';
        }
      }
      text += ']';
    }
    text += '}';
    if (text.length >= 32_768 || (index + 1) % 512 === 0) {
      yield text;
      text = '';
    }
  }
  yield text + ']';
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

export function serializeInstant(
  value: PromQLValue,
  timestamp: number,
  limit: number,
  context: QueryExecutionContext,
): Readonly<{
  data: Readonly<{ resultType: string; result: unknown }>;
  truncated: boolean;
}> {
  if (value.kind === 'vector') {
    const limited = truncateQueryResults(value.samples, limit);
    return Object.freeze({
      data: {
        resultType: 'vector',
        result: streamVector(limited.values, timestamp, context),
      },
      truncated: limited.truncated,
    });
  }
  if (value.kind === 'matrix') {
    const limited = truncateQueryResults(value.series, limit);
    return Object.freeze({
      data: {
        resultType: 'matrix',
        result: streamTimeSeries(limited.values, context),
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
    case 'subquery':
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

const secondsPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;

function positiveQueryDuration(value: string, name: string): number {
  // Prometheus converts numeric seconds to signed nanoseconds first.
  const nanoseconds = secondsPattern.test(value)
    ? Math.trunc(Number(value) * 1e9)
    : parseHttpDuration(value) * 1e6;
  if (nanoseconds >= 2 ** 63 || nanoseconds < 1e6) {
    throw badRequest(`Invalid ${name}: ${JSON.stringify(value)}`);
  }
  return Math.trunc(nanoseconds / 1e6);
}

export function parseStep(value: string): number {
  return positiveQueryDuration(value, 'query step');
}

export function parseQueryTimeout(value: string | null): number | undefined {
  if (value === null || value === '') {
    return undefined;
  }
  return positiveQueryDuration(value, 'query timeout');
}

export function parseQueryLookbackDelta(
  value: string | null,
): number | undefined {
  if (value === null || value === '') {
    return undefined;
  }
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
  start: number,
  step: number,
) {
  if (!stats) {
    return result;
  }
  const execQueueTime = Math.max(
    0,
    Math.min(executionQueueTimeSeconds, elapsedSeconds),
  );
  const points = (counts: readonly number[]) => counts.map(
    (count, index) => [(start + index * step) / 1_000, count] as const,
  );
  const {
    totalQueryableSamplesPerStep, samplesReadPerStep, ...totals
  } = stats;
  return {
    ...result,
    stats: Object.freeze({
      timings: Object.freeze({
        evalTotalTime: elapsedSeconds - execQueueTime,
        execQueueTime,
      }),
      samples: {
        ...totals,
        ...(totalQueryableSamplesPerStep && {
          totalQueryableSamplesPerStep: points(totalQueryableSamplesPerStep),
        }),
        ...(samplesReadPerStep && {
          samplesReadPerStep: points(samplesReadPerStep),
        }),
      },
    }),
  };
}
