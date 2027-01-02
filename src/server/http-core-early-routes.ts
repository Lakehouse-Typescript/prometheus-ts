import { readFile } from 'node:fs/promises';
import { errorResponse, sendJson, sendText, statusResponse } from './http-response.js';
import { agentEndpoints } from './http-state.js';
import { parameters, parseBooleanParameter, parseRequiredMatcherSets } from './http-query-utils.js';
import { badRequest, parseHttpTimestamp } from './http-errors.js';
import type { HttpCoreRequest } from './http-core-types.js';

export async function handleCoreRequestGate(context: HttpCoreRequest): Promise<boolean> {
  if (await handleLiveness(context)) {return true;}
  const { options, request, response, url } = context;
  if (options.isDatabaseInitialized && !options.isDatabaseInitialized()) {
    sendJson(response, 503, errorResponse('TSDB is still replaying its write-ahead log', 'unavailable'));
    return true;
  }
  if (await handleLifecycle(context)) {return true;}
  if (options.agentMode && !agentEndpoints.has(url.pathname)) {
    sendJson(response, 404, errorResponse(`Unknown endpoint ${url.pathname}`, 'not_found'));
    return true;
  }
  const adminEndpoint = isAdminTsdbEndpoint(url.pathname);
  if (adminEndpoint && !options.enableAdminApi) {
    sendJson(response, 404, errorResponse(`Unknown endpoint ${url.pathname}`, 'not_found'));
    return true;
  }
  if (adminEndpoint && request.method !== 'POST' && request.method !== 'PUT') {
    sendText(response, 405, 'Method not allowed');
    return true;
  }
  if (!allowedCoreMethod(request.method, adminEndpoint, url.pathname)) {
    sendText(response, 405, 'Method not allowed');
    return true;
  }
  if (await handleOpenApi(context)) {return true;}
  return handleAdminTsdb(context, adminEndpoint);
}

function allowedCoreMethod(method: string | undefined, adminEndpoint: boolean, path: string): boolean {
  return method === 'GET' || method === 'HEAD' || method === 'POST'
    || (method === 'PUT' && adminEndpoint)
    || path === '/api/v1/otlp/v1/metrics';
}

function isAdminTsdbEndpoint(path: string): boolean {
  return path === '/api/v1/admin/tsdb/snapshot'
    || path === '/api/v1/admin/tsdb/delete_series'
    || path === '/api/v1/admin/tsdb/clean_tombstones';
}

async function handleLiveness(context: HttpCoreRequest): Promise<boolean> {
  const { request, response, url, options } = context;
  if (url.pathname === '/api/v1/status/walreplay') {
    if (request.method !== 'GET') {sendText(response, 405, 'Method not allowed'); return true;}
    sendJson(response, 200, statusResponse(options.walReplayStatus?.snapshot() ?? { min: 0, max: 0, current: 0 }));
    return true;
  }
  if (!isHealthPath(url.pathname) || (request.method !== 'GET' && request.method !== 'HEAD')) {return false;}
  const ready = url.pathname !== '/-/ready' || (options.isReady?.() ?? true);
  const body = healthBody(url.pathname, ready);
  response.writeHead(ready ? 200 : 503, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(request.method === 'HEAD' ? undefined : body);
  return true;
}

function isHealthPath(path: string): boolean {
  return path === '/-/healthy' || path === '/-/ready';
}

function healthBody(path: string, ready: boolean): string {
  if (path === '/-/healthy') {return 'Prometheus is Healthy.\n';}
  return ready ? 'Prometheus is Ready.\n' : 'Prometheus is not Ready.\n';
}

async function handleLifecycle(context: HttpCoreRequest): Promise<boolean> {
  const { options, request, response, url } = context;
  if (!options.enableLifecycle || (url.pathname !== '/-/reload' && url.pathname !== '/-/quit')
    || (request.method !== 'POST' && request.method !== 'PUT')) {return false;}
  if (url.pathname === '/-/reload') {
    try {
      await options.reloadConfig?.();
      sendText(response, 200, 'Prometheus configuration reloaded.\n');
    } catch (error) {
      sendJson(response, 500, errorResponse(error, 'execution'));
    }
    return true;
  }
  sendText(response, 200, 'Prometheus is quitting.\n');
  setImmediate(() => options.requestShutdown?.());
  return true;
}

async function handleOpenApi(context: HttpCoreRequest): Promise<boolean> {
  const { request, response, url, options, routePrefix } = context;
  if (url.pathname !== '/api/v1/openapi.yaml') {return false;}
  if (request.method !== 'GET') {sendText(response, 405, 'Method not allowed'); return true;}
  const versions = url.searchParams.getAll('openapi_version');
  if (versions.length > 1) {throw badRequest('The openapi_version parameter may only be specified once');}
  const version = versions[0];
  if (version !== undefined && version !== '3.1' && version !== '3.2') {
    throw badRequest('The openapi_version parameter must be 3.1 or 3.2');
  }
  const specification = await readFile(new URL('../../docs/openapi.yaml', import.meta.url), 'utf8');
  const document = (version === '3.2'
    ? specification.replace('openapi: 3.1.0', 'openapi: 3.2.0')
    : specification).replace(
    '  - url: /',
    `  - url: ${JSON.stringify(options.externalUrl ?? routePrefix)}`,
  );
  sendText(response, 200, document, 'application/yaml; charset=utf-8');
  return true;
}

async function handleAdminTsdb(context: HttpCoreRequest, adminEndpoint: boolean): Promise<boolean> {
  const { options, request, response, url } = context;
  if (!adminEndpoint || (request.method !== 'POST' && request.method !== 'PUT')) {return false;}
  const params = await parameters(request, url);
  if (url.pathname === '/api/v1/admin/tsdb/snapshot') {
    const values = params.getAll('skip_head');
    if (values.length > 1) {throw badRequest('skip_head may only be specified once');}
    const value = values[0];
    if ([...params.keys()].some((name) => name !== 'skip_head')) {throw badRequest('Unknown snapshot parameter');}
    const snapshot = await options.database.snapshot({
      skipHead: value === undefined ? false : parseBooleanParameter(value, 'skip_head'),
    });
    sendJson(response, 200, statusResponse(snapshot));
    return true;
  }
  if (url.pathname === '/api/v1/admin/tsdb/delete_series') {
    await deleteSeries(context, params);
    return true;
  }
  if (params.size > 0) {throw badRequest('clean_tombstones does not accept parameters');}
  await options.database.cleanTombstones();
  response.writeHead(204, { 'cache-control': 'no-store' });
  response.end();
  return true;
}

async function deleteSeries(context: HttpCoreRequest, params: URLSearchParams): Promise<void> {
  const { options, response } = context;
  const matchers = parseRequiredMatcherSets(params, options.queryEngine.enableUnquotedUTF8Names);
  const start = params.has('start') ? parseHttpTimestamp(params.get('start')!) : Number.MIN_SAFE_INTEGER;
  const end = params.has('end') ? parseHttpTimestamp(params.get('end')!) : Number.MAX_SAFE_INTEGER;
  if ([...params.keys()].some((name) => name !== 'match[]' && name !== 'start' && name !== 'end')) {
    throw badRequest('Unknown delete_series parameter');
  }
  await options.database.deleteSeries({ matchers, start, end });
  response.writeHead(204, { 'cache-control': 'no-store' });
  response.end();
}
