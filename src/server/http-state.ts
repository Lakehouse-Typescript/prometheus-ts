import type { Server } from 'node:http';
import type { Http2SecureServer } from 'node:http2';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsToObject } from '../model/index.js';
import type { TargetStatus } from '../scrape/manager.js';
import type { DroppedTarget } from '../scrape/targets.js';
import type { StatusNotifications } from './notifications.js';
import { formatDuration } from '../util/duration.js';

export type PrometheusHttpServer = Server | Http2SecureServer;

export const serverGroups = new WeakMap<
  PrometheusHttpServer,
  readonly PrometheusHttpServer[]
>();

export const serverStatusNotifications = new WeakMap<
  PrometheusHttpServer,
  StatusNotifications
>();

export const agentEndpoints = new Set([
  '/',
  '/targets',
  '/metrics',
  '/api/v1/openapi.yaml',
  '/api/v1/features',
  '/api/v1/notifications',
  '/api/v1/notifications/live',
  '/api/v1/scrape_pools',
  '/api/v1/scrape_pools/config',
  '/api/v1/targets',
  '/api/v1/targets/metadata',
  '/api/v1/targets/relabel_steps',
  '/api/v1/status/buildinfo',
  '/api/v1/status/config',
  '/api/v1/status/flags',
  '/api/v1/status/runtimeinfo',
  '/api/v1/status/self_metrics',
]);

export async function targetsDataAsync(
  targets: readonly TargetStatus[],
  droppedTargets: readonly DroppedTarget[],
  signal: AbortSignal,
): Promise<
  Readonly<{
    activeTargets: readonly unknown[];
    droppedTargets: readonly unknown[];
  }>
> {
  const activeTargets: unknown[] = [];
  const formattedDroppedTargets: unknown[] = [];
  let processed = 0;
  for (const target of targets) {
    activeTargets.push({
      discoveredLabels: labelsToObject(target.discoveredLabels),
      labels: labelsToObject(target.labels),
      scrapePool: target.job,
      scrapeUrl: target.scrapeUrl,
      globalUrl: target.scrapeUrl,
      lastError: target.lastError ?? '',
      lastScrape:
        target.lastScrape === undefined
          ? '0001-01-01T00:00:00Z'
          : new Date(target.lastScrape).toISOString(),
      lastScrapeDuration: target.lastScrapeDurationSeconds ?? 0,
      health: target.health,
      scrapeInterval: formatDuration(target.scrapeIntervalMs),
      scrapeTimeout: formatDuration(target.scrapeTimeoutMs),
    });
    processed += 1;
    if (processed % 1_024 === 0) {
      signal.throwIfAborted();
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
  }
  for (const target of droppedTargets) {
    formattedDroppedTargets.push({
      discoveredLabels: labelsToObject(target.discoveredLabels),
      scrapePool: target.jobName,
      ...(target.error === undefined ? {} : { lastError: target.error }),
    });
    processed += 1;
    if (processed % 1_024 === 0) {
      signal.throwIfAborted();
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
  }
  signal.throwIfAborted();
  return {
    activeTargets,
    droppedTargets: formattedDroppedTargets,
  };
}
