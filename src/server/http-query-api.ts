import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  labelsFingerprint,
  labelsToObject,
} from '../model/index.js';
import type { Exemplar } from '../model/exemplar.js';
import { sendJson, sendJsonAsync, statusResponse } from './http-response.js';
import type { QueryCostEstimate } from '../storage/interfaces.js';
import type { PrometheusHttpServerOptions } from './http.js';
import {
  type PromQLQueryEngine,
  PromQLQueryTimeoutError,
  type PromQLQueryActualCost,
  type PromQLQueryAnnotation,
  type PromQLQueryEvaluationOptions,
  type PromQLQuerySampleStats,
} from '../promql/engine.js';
import { parsePromQL } from '../promql/parser.js';
import {
  appendQueryStats,
  collectSelectorMatchers,
  parameters,
  parseOptionalTime,
  parseStep,
  queryEvaluationOptions,
  serializeExemplar,
  serializeInstant,
  streamTimeSeries,
  truncateQueryResults,
} from './http-query-utils.js';
import { requestQueryContext } from './http-secured-server.js';
import { formatPromQL } from '../promql/format.js';
import {
  translatePromQLAst,
  validatePromQLExpression,
} from '../promql/translate.js';
import {
  badRequest,
  parseHttpInput,
  parseHttpTimestamp,
} from './http-errors.js';

function appendCost<T extends object>(
  result: T,
  estimate: QueryCostEstimate | undefined,
  actual: PromQLQueryActualCost | undefined,
):
  | T
  | (T &
      Readonly<{
        cost: Readonly<{
          estimated: QueryCostEstimate;
          actual: PromQLQueryActualCost;
        }>;
      }>) {
  if (!estimate || !actual) {
    return result;
  }
  return {
    ...result,
    cost: Object.freeze({ estimated: estimate, actual }),
  };
}

async function estimateBeforeQuery(
  engine: PromQLQueryEngine,
  query: string,
  start: number,
  end: number,
  step: number,
  options: PromQLQueryEvaluationOptions,
  includeCost: boolean,
): Promise<
  Readonly<{
    options: PromQLQueryEvaluationOptions;
    estimate?: QueryCostEstimate;
    warnings: readonly string[];
  }>
> {
  if (!includeCost) {
    return Object.freeze({ options, warnings: Object.freeze([]) });
  }
  const deadlineMs = engine.getQueryDurationLimit(options);
  const deadlineReason = engine.getQueryDurationReason(options);
  const startedAt = Date.now();
  let estimate: QueryCostEstimate | undefined;
  const warnings: string[] = [];
  try {
    const result = await engine.estimateQueryCostAsync(
      query,
      start,
      end,
      step,
      {
        ...options,
        logQuery: false,
      },
    );
    estimate = result.estimate;
    warnings.push(...result.warnings);
  } catch (error) {
    if (error instanceof PromQLQueryTimeoutError || options.signal?.aborted) {
      throw error;
    }
    warnings.push(
      'Cost estimation could not be ' +
        'completed: ' +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const remainingMs = deadlineMs - (Date.now() - startedAt);
  if (remainingMs <= 0) {
    engine.recordQueryTimeout(deadlineReason);
    throw new PromQLQueryTimeoutError(deadlineMs, deadlineReason);
  }
  return Object.freeze({
    options: Object.freeze({
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? deadlineMs, remainingMs),
      deadlineReason,
    }),
    ...(estimate === undefined ? {} : { estimate }),
    warnings: Object.freeze(warnings),
  });
}

function queryText(params: URLSearchParams): string {
  const query = params.get('query');
  if (!query) {
    throw badRequest('The query parameter is required');
  }
  return query;
}

async function handleQueryCostRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  signal: AbortSignal,
): Promise<boolean> {
  const isInstantCost = url.pathname === '/api/v1/query_cost';
  const isRangeCost = url.pathname === '/api/v1/query_range_cost';
  if (!isInstantCost && !isRangeCost) {
    return false;
  }
  if (!options.queryEngine.enableQueryCost) {
    return false;
  }
  const params = await parameters(request, url, true);
  const query = queryText(params);
  const startText = params.get('start');
  const endText = params.get('end');
  const stepText = params.get('step');
  const start = isInstantCost
    ? parseOptionalTime(params.get('time'), Date.now())
    : requiredRangeTimestamp(startText, endText, stepText, 'start');
  const end = isInstantCost
    ? start
    : requiredRangeTimestamp(startText, endText, stepText, 'end');
  const step = isInstantCost ? 0 : parseStep(stepText!);
  parseHttpInput(() =>
    options.queryEngine.validateQuery(
      query, isInstantCost ? 'instant' : 'range',
    ),
  );
  const requestOptions = queryEvaluationOptions(
    params,
    request,
    options.queryEngine,
    signal,
  );
  const result = await options.queryEngine.estimateQueryCostAsync(
    query,
    start,
    end,
    step,
    requestOptions.options,
  );
  await sendJsonAsync(
    response,
    200,
    statusResponse({ estimate: result.estimate }, [
      ...result.warnings,
      ...requestOptions.warnings,
    ]),
    signal,
  );
  return true;
}

function requiredRangeTimestamp(
  startText: string | null,
  endText: string | null,
  stepText: string | null,
  target: 'start' | 'end',
): number {
  if (!startText || !endText || !stepText) {
    throw badRequest('The query, start, end, and step parameters are required');
  }
  return parseHttpTimestamp(target === 'start' ? startText : endText);
}

async function handleFormatQueryRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<boolean> {
  if (
    url.pathname !== '/api/v1/format_query' &&
    url.pathname !== '/api/v1/parse_query'
  ) {
    return false;
  }
  const params = await parameters(request, url, true);
  const query = queryText(params);
  const parserOptions = {
    allowUnquotedUTF8Names: options.queryEngine.enableUnquotedUTF8Names,
  };
  const expression = parseHttpInput(() => parsePromQL(query, parserOptions));
  parseHttpInput(() =>
    validatePromQLExpression(expression, {
      enableExperimentalFunctions:
        options.queryEngine.enableExperimentalFunctions,
      enableBinopFillModifiers:
        options.queryEngine.enablePromQLBinopFillModifiers,
    }),
  );
  const data =
    url.pathname === '/api/v1/format_query'
      ? formatPromQL(expression, parserOptions)
      : translatePromQLAst(expression);
  sendJson(response, 200, statusResponse(data));
  return true;
}

async function handleInstantQueryRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  signal: AbortSignal,
): Promise<boolean> {
  if (url.pathname !== '/api/v1/query') {
    return false;
  }
  const params = await parameters(request, url, true);
  const query = queryText(params);
  const timestamp = parseOptionalTime(params.get('time'), Date.now());
  parseHttpInput(() =>
    options.queryEngine.validateQuery(query, 'instant'),
  );
  const requestOptions = queryEvaluationOptions(
    params,
    request,
    options.queryEngine,
    signal,
  );
  const comparison = await estimateBeforeQuery(
    options.queryEngine,
    query,
    timestamp,
    timestamp,
    0,
    requestOptions.options,
    requestOptions.includeCost,
  );
  const queryStartedAt = performance.now();
  const queryAnnotations: PromQLQueryAnnotation[] = [];
  let actualCost: PromQLQueryActualCost | undefined;
  let queryStats: PromQLQuerySampleStats | undefined;
  let executionQueueTimeSeconds = 0;
  let releaseInstantResultLease: (() => void) | undefined;
  try {
    const value = await options.queryEngine.query({
      kind: 'instant',
      query,
      timestampMs: timestamp,
      options: {
        ...comparison.options,
        onAnnotation: (annotation) => queryAnnotations.push(annotation),
        ...(requestOptions.includeCost
          ? {
              onCost: (cost) => {
                actualCost = cost;
              },
            }
          : {}),
        ...(requestOptions.includeQueryStats
          ? {
              onQueryStats: (stats) => {
                queryStats = stats;
              },
            }
          : {}),
        ...(requestOptions.includeQueryStats
          ? {
              onExecutionQueueTime: (seconds) => {
                executionQueueTimeSeconds = seconds;
              },
            }
          : {}),
        onInstantResultLease: (release) => {
          releaseInstantResultLease = release;
        },
      },
    });
    const serialized = serializeInstant(
      value,
      timestamp,
      requestOptions.resultLimit,
      requestQueryContext(signal),
    );
    const data = appendQueryStats(
      appendCost(serialized.data, comparison.estimate, actualCost),
      queryStats,
      (performance.now() - queryStartedAt) / 1_000,
      executionQueueTimeSeconds,
      timestamp,
      0,
    );
    await sendJsonAsync(
      response,
      200,
      statusResponse(
        data,
        [
          ...comparison.warnings,
          ...requestOptions.warnings,
          ...(serialized.truncated ? ['results truncated due to limit'] : []),
          ...queryAnnotations
            .filter(({ level }) => level === 'warning')
            .map(({ message }) => message),
        ],
        queryAnnotations
          .filter(({ level }) => level === 'info')
          .map(({ message }) => message),
      ),
      signal,
    );
  } finally {
    releaseInstantResultLease?.();
  }
  return true;
}

async function handleExemplarsQueryRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  signal: AbortSignal,
): Promise<boolean> {
  if (url.pathname !== '/api/v1/query_exemplars') {
    return false;
  }
  const params = await parameters(request, url, true);
  const query = queryText(params);
  const start = parseOptionalTime(params.get('start'), Number.MIN_SAFE_INTEGER);
  const end = parseOptionalTime(params.get('end'), Date.now());
  if (start > end) {
    throw badRequest('The start time must not be later than the end time');
  }
  const selectors = collectSelectorMatchers(
    parseHttpInput(() =>
      parsePromQL(query, {
        allowUnquotedUTF8Names: options.queryEngine.enableUnquotedUTF8Names,
      }),
    ),
  );
  const context = requestQueryContext(signal);
  const exemplars = await options.database.selectExemplarsForMatchersAsync(
    selectors, { start, end }, context,
  );
  const result = await serializeExemplarGroups(exemplars, context);
  await sendJsonAsync(response, 200, statusResponse(result), signal);
  return true;
}

async function serializeExemplarGroups(
  exemplars: readonly Exemplar[],
  context: ReturnType<typeof requestQueryContext>,
): Promise<
  Array<
    Readonly<{
      seriesLabels: Record<string, string>;
      exemplars: readonly ReturnType<typeof serializeExemplar>[];
    }>
  >
> {
  type Group = {
    seriesLabels: Record<string, string>;
    exemplars: ReturnType<typeof serializeExemplar>[];
  };
  const result: Group[] = [];
  let previousSeries: string | undefined;
  let previousTimestamp: number | undefined;
  const seenAtTimestamp = new Set<string>();
  for (let index = 0; index < exemplars.length; index += 1) {
    const exemplar = exemplars[index]!;
    // The storage scan returns the union in series and timestamp order.
    const key = labelsFingerprint(exemplar.seriesLabels);
    if (key !== previousSeries) {
      result.push({
        seriesLabels: labelsToObject(exemplar.seriesLabels), exemplars: [],
      });
      previousSeries = key;
      previousTimestamp = undefined;
    }
    if (previousTimestamp !== exemplar.timestamp) {
      seenAtTimestamp.clear();
      previousTimestamp = exemplar.timestamp;
    }
    const value = serializeExemplar(exemplar);
    const identity = labelsFingerprint(exemplar.labels) + ':' + value.value;
    if (!seenAtTimestamp.has(identity)) {
      result.at(-1)!.exemplars.push(value);
      seenAtTimestamp.add(identity);
    }
    if ((index + 1) % 4_096 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
  context.checkTimeout();
  return result;
}

async function handleRangeQueryRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  signal: AbortSignal,
): Promise<boolean> {
  if (url.pathname !== '/api/v1/query_range') {
    return false;
  }
  const params = await parameters(request, url, true);
  const query = queryText(params);
  const startText = params.get('start');
  const endText = params.get('end');
  const stepText = params.get('step');
  const start = requiredRangeTimestamp(startText, endText, stepText, 'start');
  const end = requiredRangeTimestamp(startText, endText, stepText, 'end');
  const step = parseStep(stepText!);
  if (start > end) {
    throw badRequest('The start time must not be later than the end time');
  }
  if (Math.floor((end - start) / step) > 11_000) {
    throw badRequest('Range query exceeds the 11000 step limit');
  }
  parseHttpInput(() =>
    options.queryEngine.validateQuery(query, 'range'),
  );
  const requestOptions = queryEvaluationOptions(
    params,
    request,
    options.queryEngine,
    signal,
  );
  const comparison = await estimateBeforeQuery(
    options.queryEngine,
    query,
    start,
    end,
    step,
    requestOptions.options,
    requestOptions.includeCost,
  );
  const queryStartedAt = performance.now();
  const queryAnnotations: PromQLQueryAnnotation[] = [];
  let actualCost: PromQLQueryActualCost | undefined;
  let queryStats: PromQLQuerySampleStats | undefined;
  let executionQueueTimeSeconds = 0;
  let releaseRangeResultLease: (() => void) | undefined;
  try {
    const result = await options.queryEngine.query({
      kind: 'range',
      query,
      startMs: start,
      endMs: end,
      stepMs: step,
      options: {
        ...comparison.options,
        onAnnotation: (annotation) => queryAnnotations.push(annotation),
        ...(requestOptions.includeCost
          ? {
              onCost: (cost) => {
                actualCost = cost;
              },
            }
          : {}),
        ...(requestOptions.includeQueryStats
          ? {
              onQueryStats: (stats) => {
                queryStats = stats;
              },
            }
          : {}),
        ...(requestOptions.includeQueryStats
          ? {
              onExecutionQueueTime: (seconds) => {
                executionQueueTimeSeconds = seconds;
              },
            }
          : {}),
        onRangeResultLease: (release) => {
          releaseRangeResultLease = release;
        },
      },
    });
    const limitedSeries = truncateQueryResults(
      result.series,
      requestOptions.resultLimit,
    );
    const serializedSeries = streamTimeSeries(
      limitedSeries.values,
      requestQueryContext(signal),
    );
    const data = appendQueryStats(
      appendCost(
        { resultType: 'matrix', result: serializedSeries },
        comparison.estimate,
        actualCost,
      ),
      queryStats,
      (performance.now() - queryStartedAt) / 1_000,
      executionQueueTimeSeconds,
      start,
      step,
    );
    await sendJsonAsync(
      response,
      200,
      statusResponse(
        data,
        [
          ...comparison.warnings,
          ...requestOptions.warnings,
          ...(limitedSeries.truncated
            ? ['results truncated due to limit']
            : []),
          ...queryAnnotations
            .filter(({ level }) => level === 'warning')
            .map(({ message }) => message),
        ],
        queryAnnotations
          .filter(({ level }) => level === 'info')
          .map(({ message }) => message),
      ),
      signal,
    );
  } finally {
    releaseRangeResultLease?.();
  }
  return true;
}

export async function handleQueryApiRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  requestSignal: AbortSignal,
): Promise<boolean> {
  if (
    await handleQueryCostRoute(options, request, response, url, requestSignal)
  ) {
    return true;
  }
  if (await handleFormatQueryRoute(options, request, response, url)) {
    return true;
  }
  if (
    await handleInstantQueryRoute(
      options,
      request,
      response,
      url,
      requestSignal,
    )
  ) {
    return true;
  }
  if (
    await handleExemplarsQueryRoute(
      options,
      request,
      response,
      url,
      requestSignal,
    )
  ) {
    return true;
  }
  return handleRangeQueryRoute(options, request, response, url, requestSignal);
}
