import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { stringify as stringifyYaml } from 'yaml';
import { getPrometheusConfigSource } from '../config/index.js';
import { normalizedPrometheusConfigSource, redactConfigSecrets } from './http-config-source.js';
import { sendJson, sendJsonAsync, sendText, statusResponse } from './http-response.js';
import { buildInformation, startedAt } from './http-runtime-metrics.js';
import type { PrometheusHttpServerOptions } from './http.js';
import { withRequestQueryTimeout } from './http-secured-server.js';
import { badRequest } from './http-errors.js';

export async function handleStatusApiRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  requestSignal: AbortSignal,
): Promise<boolean> {
  if (url.pathname === '/api/v1/status/buildinfo') {
    sendJson(response, 200, statusResponse(buildInformation(options.version)));
    return true;
  }

  if (url.pathname === '/api/v1/status/flags') {
    if (request.method !== 'GET') {
      sendText(response, 405, 'Method not allowed');
      return true;
    }
    sendJson(response, 200, statusResponse(options.flags ?? {}));
    return true;
  }

  if (url.pathname === '/api/v1/status/runtimeinfo') {
    const stats = await withRequestQueryTimeout(options.queryEngine, requestSignal, (context) =>
      options.database.statsAsync(context));
    const runtimeStatus = options.runtimeStatus?.();
    sendJson(response, 200, statusResponse({
      startTime: new Date(startedAt).toISOString(),
      serverTime: new Date().toISOString(),
      CWD: process.cwd(),
      hostname: hostname(),
      nodeVersion: process.version,
      uptime: process.uptime(),
      reloadConfigSuccess: runtimeStatus?.reloadConfigSuccess ?? true,
      lastConfigTime: runtimeStatus?.lastConfigTime ?? new Date(startedAt).toISOString(),
      timeSeriesCount: stats.series,
      storageRetention: `${stats.retentionDurationMs / 1_000}s`,
    }));
    return true;
  }

  if (url.pathname === '/api/v1/status/tsdb') {
    if (request.method !== 'GET') {
      sendText(response, 405, 'Method not allowed');
      return true;
    }
    const limitValues = url.searchParams.getAll('limit');
    if (limitValues.length > 1) {throw badRequest('limit may only be specified once');}
    const limitText = limitValues[0];
    let limit: number | undefined;
    if (limitText !== undefined) {
      if (!/^\d+$/u.test(limitText)) {throw badRequest('limit must be a non-negative integer');}
      limit = Number(limitText);
      if (!Number.isSafeInteger(limit)) {throw badRequest('limit exceeds the safe integer range');}
    }
    const { cardinality, stats } = await withRequestQueryTimeout(options.queryEngine, requestSignal, async (context) => {
      const cardinality = await options.database.cardinalityStatsAsync(limit, context);
      const stats = await options.database.statsAsync(context);
      return Object.freeze({ cardinality, stats });
    });
    await sendJsonAsync(response, 200, statusResponse({
      ...cardinality,
      headStats: {
        ...cardinality.headStats,
        numSamples: stats.headSamples,
        numExemplars: stats.exemplarCount,
      },
      blockStats: {
        numBlocks: stats.blockCount,
        numSamples: stats.blockSamples,
      },
      walStats: {
        numSamples: stats.headSamples,
      },
      walPath: stats.walPath,
    }), requestSignal);
    return true;
  }

  if (url.pathname === '/api/v1/status/tsdb/blocks') {
    if (request.method !== 'GET') {
      sendText(response, 405, 'Method not allowed');
      return true;
    }
    const blocks = options.database.blockMetadata().map((meta) => ({
      ulid: meta.ulid,
      minTime: meta.minTime,
      maxTime: meta.maxTime,
      stats: {
        numSamples: meta.stats.numSamples,
        numSeries: meta.stats.numSeries,
        numChunks: meta.stats.numChunks,
      },
      compaction: {
        level: meta.compaction.level,
        sources: meta.compaction.sources,
      },
      version: meta.version,
    }));
    await sendJsonAsync(response, 200, statusResponse({ blocks }), requestSignal);
    return true;
  }

  if (url.pathname === '/api/v1/status/config') {
    const configSource = normalizedPrometheusConfigSource(
      options.config,
      getPrometheusConfigSource(options.config),
    );
    sendJson(response, 200, statusResponse({ yaml: stringifyYaml(redactConfigSecrets(configSource)) }));
    return true;
  }

  return false;
}


