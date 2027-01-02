import { handleQueryApiRoute } from './http-query-api.js';
import {
  handleMetadataAndRulesApiRoute,
  handleSeriesSelectionApiRoute,
} from './http-metadata-api.js';
import { handleStatusApiRoute } from './http-status-api.js';
import {
  PromQLQueryCostLimitError,
  PromQLQueryExecutionError,
  PromQLQueryResourceLimitError,
  PromQLQueryTimeoutError,
  PromQLQuerySampleLimitError,
} from '../promql/engine.js';
import { errorResponse, sendJson } from './http-response.js';
import { log } from '../util/logger.js';
import { handleCoreRequestGate } from './http-core-early-routes.js';
import { handleIORoutes } from './http-core-io-routes.js';
import { handleFederationRoute } from './http-core-federation-route.js';
import { handleWebRoutes } from './http-core-web-routes.js';
import { handleScrapeRoutes } from './http-core-scrape-routes.js';
import { HttpBadRequestError } from './http-errors.js';
import { parseRequestUrl } from './http-request-url.js';
import { PromQLParseError } from '../promql/parser.js';
import type { CoreHttpHandler } from './http-secured-server.js';
import type {
  HttpCoreDependencies,
  HttpCoreRequest,
  HttpCoreRoute,
} from './http-core-types.js';

const coreRoutes: readonly HttpCoreRoute[] = [
  handleIORoutes,
  handleFederationRoute,
  handleWebRoutes,
  (context) =>
    handleQueryApiRoute(
      context.options,
      context.request,
      context.response,
      context.url,
      context.requestSignal,
    ),
  (context) =>
    handleSeriesSelectionApiRoute(
      context.options,
      context.request,
      context.response,
      context.url,
      context.requestSignal,
    ),
  handleScrapeRoutes,
  (context) =>
    handleStatusApiRoute(
      context.options,
      context.request,
      context.response,
      context.url,
      context.requestSignal,
    ),
  (context) =>
    handleMetadataAndRulesApiRoute(
      context.options,
      context.request,
      context.response,
      context.url,
      context.requestSignal,
    ),
];

export function createHttpCoreHandler(
  dependencies: HttpCoreDependencies,
): CoreHttpHandler {
  return (request, response, requestSignal) =>
    handleCoreRequest({
      ...dependencies,
      request,
      response,
      url: parseRequestUrl(request.url),
      requestSignal,
    });
}

async function handleCoreRequest(context: HttpCoreRequest): Promise<void> {
  try {
    if (await handleCoreRequestGate(context)) {
      return;
    }
    if (await dispatchCoreRoutes(context)) {
      return;
    }
    sendJson(
      context.response,
      404,
      errorResponse(`Unknown endpoint ${context.url.pathname}`, 'not_found'),
    );
  } catch (error) {
    if (context.requestSignal.aborted || context.response.destroyed) {
      return;
    }
    const failure = queryFailureResponse(error);
    if (failure.status === 500) {
      const errorName = error instanceof Error ? error.name : typeof error;
      log(
        'error',
        `Unhandled HTTP API failure: ${context.request.method ?? 'UNKNOWN'} ` +
          `${context.url.pathname} (${errorName})`,
      );
    }
    if (context.response.headersSent) {
      context.response.destroy(
        error instanceof Error ? error : new Error(String(error)),
      );
      return;
    }
    const responseError =
      failure.status === 500 ? new Error('Internal server error') : error;
    sendJson(
      context.response,
      failure.status,
      errorResponse(responseError, failure.errorType),
    );
  }
}

async function dispatchCoreRoutes(context: HttpCoreRequest): Promise<boolean> {
  for (const route of coreRoutes) {
    if (await route(context)) {
      return true;
    }
  }
  return false;
}

function queryFailureResponse(
  error: unknown,
): Readonly<{ status: number; errorType: string }> {
  if (error instanceof PromQLQuerySampleLimitError) {
    return { status: 422, errorType: 'execution' };
  }
  if (error instanceof PromQLQueryCostLimitError) {
    return { status: 422, errorType: 'cost_limit' };
  }
  if (error instanceof PromQLQueryResourceLimitError) {
    return { status: 503, errorType: 'resource_limit' };
  }
  if (error instanceof PromQLQueryExecutionError) {
    return { status: 422, errorType: 'execution' };
  }
  if (error instanceof PromQLQueryTimeoutError) {
    return { status: 503, errorType: 'timeout' };
  }
  if (
    error instanceof PromQLParseError ||
    error instanceof HttpBadRequestError ||
    error instanceof SyntaxError
  ) {
    return { status: 400, errorType: 'bad_data' };
  }
  return { status: 500, errorType: 'internal' };
}
