import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PrometheusHttpServerOptions } from './http.js';
import type { HttpRequestCounters, HttpRequestDurationCounters } from './http-runtime-metrics.js';
import type { StatusNotifications } from './notifications.js';
import type { EventLoopMetrics } from './event-loop-metrics.js';

export type HttpCoreDependencies = Readonly<{
  options: PrometheusHttpServerOptions;
  statusNotifications: StatusNotifications;
  eventLoopMetrics: EventLoopMetrics;
  httpRequestCounters: HttpRequestCounters;
  httpRequestDurationCounters: HttpRequestDurationCounters;
  routePrefix: string;
}>;

export type HttpCoreRequest = Readonly<HttpCoreDependencies & {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  requestSignal: AbortSignal;
}>;

export type HttpCoreRoute = (context: HttpCoreRequest) => Promise<boolean>;
