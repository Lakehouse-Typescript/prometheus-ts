import {
  handleOtlpMetrics,
  handleRemoteRead,
  handleRemoteWrite,
} from './http-remote-handlers.js';
import { sendJson, sendJsonAsync, sendText, serveNotificationStream, statusResponse } from './http-response.js';
import { renderRuntimeMetrics } from './http-runtime-metrics.js';
import { parseSelfMetricFamilies } from './self-metrics.js';
import { requestQueryContext } from './http-secured-server.js';
import type { HttpCoreRequest } from './http-core-types.js';
import { badRequest } from './http-errors.js';

export async function handleIORoutes(
  context: HttpCoreRequest,
): Promise<boolean> {
  if (await handleRuntimeMetrics(context)) {return true;}
  if (await handleNotifications(context)) {return true;}
  return handleRemoteProtocol(context);
}

async function handleRuntimeMetrics(context: HttpCoreRequest): Promise<boolean> {
  const { options, response, url, statusNotifications, eventLoopMetrics, httpRequestCounters, httpRequestDurationCounters, requestSignal } = context;
  if (url.pathname === '/metrics') {
    const body = await renderRuntimeMetrics(
      options.database,
      options.notifier,
      options.remoteWriteManager,
      options.remoteReadManager,
      options.otlpReceiver,
      options.scrapeManager,
      options.queryEngine,
      statusNotifications,
      options.queryLogMetrics,
      options.ruleManager,
      options.walReplayStatus,
      httpRequestCounters,
      httpRequestDurationCounters,
      options.version,
      eventLoopMetrics,
      requestQueryContext(requestSignal),
    );
    sendText(response, 200, body, 'text/plain; version=0.0.4; charset=utf-8');
    return true;
  }
  if (url.pathname !== '/api/v1/status/self_metrics') {return false;}
  if (context.request.method !== 'GET') {sendText(response, 405, 'Method not allowed'); return true;}
  const patterns = url.searchParams.getAll('metric_name_pattern');
  if (patterns.length > 1) {throw badRequest('metric_name_pattern may only be specified once');}
  const metricFamilies = parseSelfMetrics(await renderRuntimeMetrics(
    options.database,
    options.notifier,
    options.remoteWriteManager,
    options.remoteReadManager,
    options.otlpReceiver,
    options.scrapeManager,
    options.queryEngine,
    statusNotifications,
    options.queryLogMetrics,
    options.ruleManager,
    options.walReplayStatus,
    httpRequestCounters,
    httpRequestDurationCounters,
    options.version,
    eventLoopMetrics,
    requestQueryContext(requestSignal),
  ), patterns[0]);
  await sendJsonAsync(response, 200, statusResponse(metricFamilies), requestSignal);
  return true;
}

function parseSelfMetrics(text: string, pattern: string | undefined): unknown {
  return parseSelfMetricFamilies(text, Date.now(), pattern);
}

async function handleNotifications(context: HttpCoreRequest): Promise<boolean> {
  const { request, response, url, statusNotifications } = context;
  if (url.pathname !== '/api/v1/notifications' && url.pathname !== '/api/v1/notifications/live') {return false;}
  if (request.method !== 'GET') {sendText(response, 405, 'Method not allowed'); return true;}
  if (url.pathname.endsWith('/live')) {
    await serveNotificationStream(request, response, statusNotifications);
  } else {
    sendJson(response, 200, statusResponse(statusNotifications.get()));
  }
  return true;
}

async function handleRemoteProtocol(context: HttpCoreRequest): Promise<boolean> {
  const { options, request, response, url, requestSignal } = context;
  if (url.pathname === '/api/v1/otlp/v1/metrics') {
    await handleOtlpMetrics(request, response, options.otlpReceiver, options.enableOtlpReceiver ?? false, options.config);
    return true;
  }
  if (url.pathname === '/api/v1/write') {
    await handleRemoteWrite(
      request,
      response,
      options.database,
      options.enableRemoteWriteReceiver ?? false,
      options.enableTypeAndUnitLabels ?? false,
    );
    return true;
  }
  if (url.pathname === '/api/v1/read') {
    await handleRemoteRead(
      request,
      response,
      options.database,
      options.config.externalLabels,
      requestSignal,
      options.remoteReadMaxRequestBytes,
    );
    return true;
  }
  return false;
}
