import type { PrometheusHttpServer, PrometheusHttpServerOptions } from './http.js';
import { serverGroups, serverStatusNotifications } from './http-state.js';
import { createSecuredHttpServer, normalizeRoutePrefix } from './http-secured-server.js';
import { createHttpCoreHandler } from './http-core-handler.js';
import { EventLoopMetrics } from './event-loop-metrics.js';
import { StatusNotifications } from './notifications.js';
import type { HttpRequestCounters, HttpRequestDurationCounters } from './http-runtime-metrics.js';

export function createPrometheusHttpServer(options: PrometheusHttpServerOptions): PrometheusHttpServer {
  const statusNotifications = options.notifications ?? new StatusNotifications();
  const eventLoopMetrics = new EventLoopMetrics();
  const httpRequestCounters: HttpRequestCounters = new Map();
  const httpRequestDurationCounters: HttpRequestDurationCounters = new Map();
  const coreHandler = createHttpCoreHandler({
    options,
    statusNotifications,
    eventLoopMetrics,
    httpRequestCounters,
    httpRequestDurationCounters,
    routePrefix: normalizeRoutePrefix(options.routePrefix),
  });
  const server = createSecuredHttpServer(options, coreHandler, httpRequestCounters, httpRequestDurationCounters);
  serverStatusNotifications.set(server, statusNotifications);
  const listeners = serverGroups.get(server) ?? [server];
  for (const listener of listeners) {
    listener.on('listening', () => eventLoopMetrics.start());
    listener.on('close', () => {
      if (!listeners.some((candidate) => candidate.listening)) {eventLoopMetrics.stop();}
    });
  }
  return server;
}
