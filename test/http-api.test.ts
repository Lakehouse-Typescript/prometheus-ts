import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import {
  request as httpRequest,
  Server as HttpServer,
  ServerResponse,
} from 'node:http';
import { connect as http2Connect } from 'node:http2';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { request as httpsRequest } from 'node:https';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { hashSync } from 'bcryptjs';
import {
  parsePrometheusConfig,
  type RemoteWriteConfig,
} from '../src/config/index.js';
import { createExemplar } from '../src/model/exemplar.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import {
  PromQLQueryCostLimitError,
  PromQLQueryEngine,
  PromQLQueryExecutionError,
  PromQLQueryResourceLimitError,
  PromQLQuerySampleLimitError,
  PromQLQueryTimeoutError,
} from '../src/promql/engine.js';
import { OtlpMetricsReceiver } from '../src/otlp/receiver.js';
import {
  decodeRemoteReadResponse,
  encodeRemoteReadRequest,
  encodeRemoteWriteRequests,
  MAX_REMOTE_WRITE_REQUEST_BYTES,
  RemoteWriteUnsupportedError,
} from '../src/remote/index.js';
import * as remoteApi from '../src/remote/index.js';
import { MAX_OTLP_REQUEST_BYTES } from '../src/otlp/index.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { StatusNotifications } from '../src/server/notifications.js';
import {
  defaultPrometheusWebConfig,
  type PrometheusWebConfigSnapshot,
} from '../src/server/web-config.js';
import {
  closeHttpServer,
  createPrometheusHttpServer,
  listen,
  type PrometheusHttpServer,
  type PrometheusHttpServerOptions,
} from '../src/server/http.js';

function chunkText(chunk: unknown): string {
  if (typeof chunk === 'string') {
    return chunk;
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk.toString('utf8');
  }
  return '';
}

function streamTypeForContentType(
  contentType: string,
): 'remote-read' | 'search' | undefined {
  if (contentType.startsWith('application/x-streamed-protobuf')) {
    return 'remote-read';
  }
  if (contentType.startsWith('application/x-ndjson')) {
    return 'search';
  }
  return undefined;
}

describe('Prometheus HTTP API', () => {
  let directory: string;
  let database: TimeSeriesDatabase;
  let server: PrometheusHttpServer | undefined;
  let baseUrl: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-http-api-'));
    database = await TimeSeriesDatabase.open({ directory });
  });

  afterEach(async () => {
    if (server) {
      await closeHttpServer(server);
    }
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  test('serves health, status, query, search, metadata, federation, and admin endpoints', async () => {
    const now = Date.now();
    const labels = normalizeLabels([
      { name: '__name__', value: 'up' },
      { name: 'job', value: 'api' },
    ]);
    const sample = createSample({ labels, timestamp: now, value: 1 });
    const integerHistogram = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'api_native_histogram' },
        { name: 'instance', value: 'integer' },
      ]),
      timestamp: now,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 3n,
        sum: 2,
        zeroCount: 1n,
        zeroThreshold: 0.5,
        negativeSpans: [{ offset: -1, length: 1 }],
        negativeDeltas: [1n],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveDeltas: [1n],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const floatHistogram = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'api_native_histogram' },
        { name: 'instance', value: 'float' },
      ]),
      timestamp: now,
      histogram: {
        representation: 'float',
        schema: 0,
        count: 3,
        sum: 2,
        zeroCount: 1,
        zeroThreshold: 0.5,
        negativeSpans: [{ offset: -1, length: 1 }],
        negativeCounts: [1],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveCounts: [1],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const metadata = createMetricMetadata({
      metricFamilyName: 'up',
      type: 'gauge',
      help: 'Scrape health',
      unit: '',
    });
    const metadataVariant = createMetricMetadata({
      metricFamilyName: 'up',
      type: 'counter',
      help: 'Scrape count',
      unit: 'requests',
    });
    const exemplar = createExemplar({
      seriesLabels: labels,
      labels: [{ name: 'trace_id', value: 'trace-1' }],
      timestamp: now,
      value: 1,
    });
    await database.appendWithData(
      [sample, integerHistogram, floatHistogram],
      [exemplar],
      [metadata, metadataVariant],
    );
    const config = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'api',
          scrape_interval: '15001ms',
          body_size_limit: '1500B',
          fallback_scrape_protocol: 'PrometheusText0.0.4',
          static_configs: [{ targets: ['node:9100'] }],
          relabel_configs: [
            {
              source_labels: ['__address__'],
              regex: '([^:]+):([0-9]+)',
              target_label: 'instance',
              replacement: '$1',
            },
            { target_label: 'static_label', replacement: 'static' },
            {
              source_labels: ['__address__'],
              target_label: 'shard',
              action: 'hashmod',
              modulus: 2,
            },
          ],
          metric_relabel_configs: [
            { source_labels: ['__name__'], regex: 'drop_me', action: 'drop' },
          ],
        },
      ],
    });

    const targetStatuses = [
      {
        job: 'api',
        instance: 'node:9100',
        discoveredLabels: labels,
        labels,
        scrapeUrl: 'http://node:9100/metrics',
        scrapeTimeoutMs: 10_000,
        health: 'up',
        lastScrape: now,
        lastScrapeDurationSeconds: 0.25,
        lastError: undefined,
        scrapeIntervalMs: 15_000,
      },
      {
        job: 'api',
        instance: 'node:9200',
        discoveredLabels: labels,
        labels,
        scrapeUrl: 'http://node:9200/metrics',
        scrapeTimeoutMs: 10_000,
        health: 'down',
        lastScrape: undefined,
        lastScrapeDurationSeconds: undefined,
        lastError: undefined,
        scrapeIntervalMs: 15_000,
      },
    ];
    const scrapeManager = {
      getMetrics: () => ({
        pools: [{ jobName: 'api', targetLimit: 0, targets: 1 }],
        exceededTargetLimitTotal: 0,
        exceededNativeHistogramBucketLimitTotal: 0,
        startTimestampSynthesisOutOfOrderTotal: 0,
        scrapeFailureLogEnabled: false,
        scrapeFailureLogFailuresTotal: 0,
      }),
      getScrapeConfig: (jobName: string) =>
        config.scrapeConfigs.find(({ jobName: name }) => name === jobName),
      getScrapeConfigSource: () => ({
        job_name: 'api',
        basic_auth: { username: 'user', password: 'secret-value' },
        http_headers: {
          'X-Scrape-Token': {
            values: ['plain-header-value'],
            secrets: ['secret-header-value'],
            files: ['/run/secrets/header'],
          },
          'X-Malformed': 'redacted-too',
        },
        proxy_connect_header: {
          'X-Proxy-Token': ['proxy-secret'],
          'X-Proxy-Malformed': 'proxy-value',
        },
        proxy_url: 'http://proxy-user:proxy-password@proxy.example:8080',
        extra_proxy: [
          { proxy_url: 'http://:password-only@proxy.example:8081' },
          { proxy_url: 'http://proxy.example:8082' },
        ],
      }),
      getTargets: () => targetStatuses,
      getTargetsAsync: async () => targetStatuses,
      getDroppedTargets: () => [
        {
          jobName: 'api',
          discoveredLabels: labels,
          error: 'unsupported target scheme',
        },
        { jobName: 'api', discoveredLabels: labels, error: undefined },
      ],
      getTargetMetadata: () => [
        { targetLabels: labels, metadata: [metadata] },
        {
          targetLabels: normalizeLabels([
            { name: '__name__', value: 'up' },
            { name: 'job', value: 'worker' },
          ]),
          metadata: [metadata],
        },
        {
          targetLabels: labels,
          metadata: [
            createMetricMetadata({
              metricFamilyName: 'zz_target_only',
              type: 'gauge',
              help: 'Target metadata',
              unit: 'seconds',
            }),
            createMetricMetadata({
              metricFamilyName: 'zz_target_only',
              type: 'gauge',
              help: 'Target metadata',
              unit: 'milliseconds',
            }),
          ],
        },
      ],
    } as unknown as PrometheusHttpServerOptions['scrapeManager'];
    const ruleGroups = [
      {
        name: 'api.rules',
        file: 'rules.yml',
        intervalMs: 30_000,
        queryOffsetMs: 1_000,
        lastEvaluation: now,
        evaluationDurationSeconds: 0.02,
        lastError: undefined,
        rules: [
          {
            name: 'api_requests:rate5m',
            type: 'recording',
            health: 'ok',
            labels: {},
            query: 'up',
          },
        ],
      },
      {
        name: 'empty.rules',
        file: 'empty.yml',
        intervalMs: 30_000,
        queryOffsetMs: 0,
        lastEvaluation: undefined,
        evaluationDurationSeconds: undefined,
        lastError: 'evaluation failed',
        rules: [],
      },
    ];
    const alerts = [
      {
        labels: { alertname: 'HighLatency' },
        annotations: { summary: 'Latency is high' },
        state: 'firing',
        activeAt: now,
        value: 3.5,
      },
    ];
    const ruleManager = {
      getTemplateMetrics: () => ({ expansions: 1, failures: 0 }),
      getGroups: () => ruleGroups,
      iterateGroupsAsync: async function* () {
        yield* ruleGroups;
      },
      getAlerts: () => alerts,
      getAlertsAsync: async () => alerts,
    } as unknown as PrometheusHttpServerOptions['ruleManager'];
    const notifications = new StatusNotifications();
    notifications.add('starting');
    const queryEngine = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      enableSearchApi: true,
      enablePerStepStats: true,
    });
    const evaluateAsync = queryEngine.evaluateAsync.bind(queryEngine);
    vi.spyOn(queryEngine, 'evaluateAsync').mockImplementation(
      async (query, timestamp, options) => {
        options?.onAnnotation?.({
          level: 'warning',
          message: 'instant warning',
        });
        options?.onAnnotation?.({ level: 'info', message: 'instant info' });
        return evaluateAsync(query, timestamp, options);
      },
    );
    const evaluateRangeAsync = queryEngine.evaluateRangeAsync.bind(queryEngine);
    vi.spyOn(queryEngine, 'evaluateRangeAsync').mockImplementation(
      async (query, start, end, step, options) => {
        options?.onAnnotation?.({ level: 'warning', message: 'range warning' });
        options?.onAnnotation?.({ level: 'info', message: 'range info' });
        return evaluateRangeAsync(query, start, end, step, options);
      },
    );
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager,
      ruleManager,
      config,
      notifications,
      flags: { 'enable-feature': 'otlp-deltatocumulative,st-storage' },
      enableLifecycle: true,
      enableAdminApi: true,
      enableOpenMetrics2: true,
      isReady: () => false,
      isDatabaseInitialized: () => true,
      reloadConfig: async () => undefined,
      requestShutdown: () => undefined,
      webCorsOrigin: '.*',
      webSearchMaxLimit: 4,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    const json = async (path: string, init?: RequestInit) => {
      const response = await fetch(`${baseUrl}${path}`, init);
      const text = await response.text();
      try {
        return {
          response,
          body: JSON.parse(text) as {
            status?: string;
            data?: any;
            errorType?: string;
            warnings?: string[];
            infos?: string[];
          },
        };
      } catch {
        throw new Error(`${path} did not return JSON: ${text.slice(0, 160)}`);
      }
    };

    expect((await fetch(`${baseUrl}/-/healthy`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/-/ready`)).status).toBe(503);
    expect((await fetch(`${baseUrl}/-/ready`, { method: 'HEAD' })).status).toBe(
      503,
    );
    expect(
      (await fetch(`${baseUrl}/api/v1/status/walreplay`, { method: 'POST' }))
        .status,
    ).toBe(405);
    const preflight = await fetch(`${baseUrl}/api/v1/labels`, {
      method: 'OPTIONS',
      headers: { origin: 'https://ui.example' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');

    expect((await json('/api/v1/status/walreplay')).body.data).toEqual({
      min: 0,
      max: 0,
      current: 0,
    });
    expect((await json('/api/v1/features')).body.data?.api.search_api).toBe(
      true,
    );
    expect(
      (await json('/api/v1/status/buildinfo')).body.data?.version,
    ).toBeDefined();
    expect((await json('/api/v1/status/flags')).body.data).toMatchObject({
      'enable-feature': 'otlp-deltatocumulative,st-storage',
    });
    expect(
      (await json('/api/v1/status/runtimeinfo')).body.data?.timeSeriesCount,
    ).toBe(3);
    const selfMetrics = await json('/api/v1/status/self_metrics');
    expect(selfMetrics.response.status).toBe(200);
    expect(selfMetrics.body.data).toContainEqual(
      expect.objectContaining({ name: 'prometheus_tsdb_head_series' }),
    );
    expect(
      (
        await json(
          '/api/v1/status/self_metrics?metric_nam' +
            'e_pattern=.*prometheus_tsdb_head.*',
        )
      ).body.data,
    ).toContainEqual(
      expect.objectContaining({ name: 'prometheus_tsdb_head_series' }),
    );
    expect(
      (
        await json(
          '/api/v1/status/self_metrics?metric_nam' +
            'e_pattern=prometheus_tsdb_head&metric_' +
            'name_pattern=up',
        )
      ).response.status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/status/self_metrics`, { method: 'POST' }))
        .status,
    ).toBe(405);
    expect(
      (await json('/api/v1/status/tsdb')).body.data?.headStats.numSamples,
    ).toBe(3);
    expect(
      (await json('/api/v1/status/tsdb?limit=1')).body.data
        ?.seriesCountByMetricName,
    ).toBeDefined();
    expect(
      (await json('/api/v1/status/tsdb/blocks')).body.data?.blocks,
    ).toEqual([]);
    expect((await json('/api/v1/status/config')).body.data?.yaml).toContain(
      'scrape_interval: 15001ms',
    );
    const scrapePoolConfig = (
      await json('/api/v1/scrape_pools/config?scrapePool=api')
    ).body.data?.yaml as string;
    expect(scrapePoolConfig).toContain('scrape_interval: 15001ms');
    expect(scrapePoolConfig).toContain('body_size_limit: 1500B');
    expect((await json('/api/v1/notifications')).body.data).toHaveLength(1);
    const liveNotifications = await fetch(
      `${baseUrl}/api/v1/notifications/live`,
    );
    expect(liveNotifications.status).toBe(200);
    const notificationReader = liveNotifications.body?.getReader();
    if (!notificationReader) {
      throw new Error('Notification stream did not expose a response body');
    }
    const notificationChunk = await notificationReader.read();
    expect(new TextDecoder().decode(notificationChunk.value)).toContain(
      'data: {"text":"starting"',
    );
    await notificationReader.cancel();
    expect((await json('/api/v1/rules')).body.data?.groups[0]).toMatchObject({
      name: 'api.rules',
      health: 'ok',
    });
    expect((await json('/api/v1/alerts')).body.data?.alerts[0]).toMatchObject({
      state: 'firing',
      value: '3.5',
    });
    expect(
      (await json('/api/v1/alertmanagers')).body.data?.activeAlertmanagers,
    ).toEqual([]);

    const time = (now / 1_000).toString();
    const instant = await json(
      `/api/v1/query?query=up&time=${time}&stats=all&cost=true&limit=1`,
    );
    expect(instant.response.status).toBe(200);
    expect(instant.body.data?.result[0]?.value).toEqual([Number(time), '1']);
    expect(instant.body.warnings).toContain('instant warning');
    expect(instant.body.infos).toContain('instant info');
    expect(
      (await json(`/api/v1/query?query=2&time=${time}`)).body.data?.resultType,
    ).toBe('scalar');
    expect(
      (await json(`/api/v1/query?query=%22ready%22&time=${time}`)).body.data
        ?.resultType,
    ).toBe('string');
    expect(
      (await json(`/api/v1/query?query=up%5B5m%5D&time=${time}`)).body.data
        ?.resultType,
    ).toBe('matrix');
    const nativeHistogramResponse = await json(
      `/api/v1/query?query=api_native_histogram&time=${time}`,
    );
    expect(nativeHistogramResponse.body.data?.result).toHaveLength(2);
    expect(
      (
        await json(
          `/api/v1/query?query=api_native_histogram%5B5m%5D&time=${time}`,
        )
      ).body.data?.resultType,
    ).toBe('matrix');
    const negativeHistogramResponse = await json(
      `/api/v1/query?query=-api_native_histogram&time=${time}`,
    );
    const negativeHistogramResults = negativeHistogramResponse.body.data
      ?.result as Array<{
      histogram?: readonly [number, { count: string; buckets: unknown[] }];
    }>;
    expect(negativeHistogramResults).toHaveLength(2);
    expect(
      negativeHistogramResults.every(
        ({ histogram }) =>
          histogram?.[1].count === '-3' &&
          histogram[1].buckets.length === 2 &&
          histogram[1].buckets.every(
            (bucket) => (bucket as unknown[])[3] === '-1',
          ),
      ),
    ).toBe(true);
    const zeroHistogramResponse = await json(
      '/api/v1/query?query=api_native_histogr' +
        'am%20-%20api_native_histogram&time=' +
        `${time}`,
    );
    const zeroHistogramResults = zeroHistogramResponse.body.data
      ?.result as Array<{
      histogram?: readonly [number, { count: string; buckets: unknown[] }];
    }>;
    expect(zeroHistogramResults).toHaveLength(2);
    expect(
      zeroHistogramResults.every(
        ({ histogram }) =>
          histogram?.[1].count === '0' && histogram[1].buckets.length === 0,
      ),
    ).toBe(true);
    const negativeHistogramMatrix = await json(
      '/api/v1/query_range?query=-api_native_' +
        'histogram&start=' +
        `${time}` +
        '&end=' +
        `${time}` +
        '&step=1',
    );
    const negativeHistogramSeries = negativeHistogramMatrix.body.data
      ?.result as Array<{
      histograms?: Array<
        readonly [number, { count: string; buckets: unknown[] }]
      >;
    }>;
    expect(negativeHistogramSeries).toHaveLength(2);
    expect(
      negativeHistogramSeries.every(
        ({ histograms }) =>
          histograms?.[0]?.[1].count === '-3' &&
          histograms[0][1].buckets.length === 2 &&
          histograms[0][1].buckets.every(
            (bucket) => (bucket as unknown[])[3] === '-1',
          ),
      ),
    ).toBe(true);
    expect(
      (await json(`/api/v1/query?query=up&time=${time}&limit=9007199254740992`))
        .response.status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/query?query=requests_total&time=${time}`,
          {
            headers: { 'x-prometheus-use-start-timestamps': 'true' },
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/query?query=requests_total&time=${time}`,
          {
            headers: { 'x-prometheus-use-start-timestamps': 'false' },
          },
        )
      ).status,
    ).toBe(200);
    const range = await json(
      '/api/v1/query_range?query=up&start=' +
        `${time}` +
        '&end=' +
        `${time}` +
        '&step=1&stats=all&cost=true',
    );
    expect(range.response.status).toBe(200);
    expect(range.body.warnings).toContain('range warning');
    expect(range.body.infos).toContain('range info');
    expect(
      (await json(`/api/v1/query_cost?query=up&time=${time}`)).body.data
        ?.estimate.seriesTouched,
    ).toBe(1);
    expect(
      (
        await json(
          `/api/v1/query_range_cost?query=up&start=${time}&end=${time}&step=1`,
        )
      ).response.status,
    ).toBe(200);
    expect(
      (await json('/api/v1/format_query?query=up%20%2B%201')).body.data,
    ).toBe('up + 1');
    expect((await json('/api/v1/parse_query?query=up')).body.data?.type).toBe(
      'vectorSelector',
    );
    expect(
      (await json(`/api/v1/query_exemplars?query=up&start=${time}&end=${time}`))
        .body.data,
    ).toHaveLength(1);
    for (const query of [
      '-up',
      'up + down',
      'topk(up, down)',
      'abs(up)',
      '2',
      '"literal"',
    ]) {
      expect(
        (
          await json(
            '/api/v1/query_exemplars?query=' +
              `${encodeURIComponent(query)}` +
              '&start=' +
              `${time}` +
              '&end=' +
              `${time}`,
          )
        ).response.status,
      ).toBe(200);
    }
    expect(
      (
        await json(
          `/api/v1/query_exemplars?query=sum%28up%29&start=${time}&end=${time}`,
        )
      ).response.status,
    ).toBe(200);
    expect((await json('/api/v1/labels?match%5B%5D=up')).body.data).toContain(
      'job',
    );
    expect(
      (await json(`/api/v1/labels?match%5B%5D=up&start=${time}`)).response
        .status,
    ).toBe(200);
    expect(
      (await json(`/api/v1/labels?match%5B%5D=up&end=${time}`)).response.status,
    ).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/labels?start=2&end=1`)).status).toBe(
      400,
    );
    expect(
      (await json('/api/v1/label/job/values?match%5B%5D=up')).body.data,
    ).toEqual(['api']);
    expect((await json('/api/v1/series?match%5B%5D=up')).body.data).toEqual([
      Object.fromEntries(labels.map(({ name, value }) => [name, value])),
    ]);
    expect((await json('/api/v1/series?match%5B%5D=up')).response.status).toBe(
      200,
    );
    await database.append([
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'up' },
          { name: 'job', value: 'worker' },
          { name: 'instance', value: 'two' },
        ]),
        timestamp: now,
        value: 1,
      }),
    ]);
    const limitedLabelValues = await json(
      '/api/v1/label/job/values?match%5B%5D=up&limit=1',
    );
    expect(limitedLabelValues.body.data).toHaveLength(1);
    expect(limitedLabelValues.body.warnings).toContain(
      'results truncated due to limit',
    );
    const limitedSeries = await json('/api/v1/series?match%5B%5D=up&limit=1');
    expect(limitedSeries.body.data).toHaveLength(1);
    expect(limitedSeries.body.warnings).toContain(
      'results truncated due to limit',
    );
    const limitedLabelNames = await json(
      '/api/v1/labels?match%5B%5D=up&limit=1',
    );
    expect(limitedLabelNames.body.data).toHaveLength(1);
    expect(limitedLabelNames.body.warnings).toContain(
      'results truncated due to limit',
    );
    const limitedInstant = await json(
      `/api/v1/query?query=up&time=${time}&limit=1`,
    );
    expect(limitedInstant.body.data?.result).toHaveLength(1);
    expect(limitedInstant.body.warnings).toContain(
      'results truncated due to limit',
    );
    const limitedRange = await json(
      `/api/v1/query_range?query=up&start=${time}&end=${time}&step=1&limit=1`,
    );
    expect(limitedRange.response.status).toBe(200);
    expect(limitedRange.body.warnings).toContain(
      'results truncated due to limit',
    );
    expect((await json('/api/v1/metadata?metric=up')).body.data?.up).toEqual([
      { type: 'counter', help: 'Scrape count', unit: 'requests' },
      { type: 'gauge', help: 'Scrape health', unit: '' },
    ]);
    const search = async (path: string) => {
      const response = await fetch(`${baseUrl}${path}`);
      return (await response.text())
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              results?: readonly unknown[];
              returned?: number;
            },
        );
    };
    await database.append([
      createSample({
        labels: normalizeLabels([{ name: '__name__', value: 'uptime' }]),
        timestamp: now,
        value: 1,
      }),
    ]);
    await database.append(
      [
        'a_metric',
        'b_metric',
        'metric_alpha',
        'metric_bravo',
        'metric_charlie',
        'metric_delta',
        'metric_echo',
      ].map((name) =>
        createSample({
          labels: normalizeLabels([{ name: '__name__', value: name }]),
          timestamp: now,
          value: 1,
        }),
      ),
    );
    expect(
      (await search('/api/v1/search/metric_names?search%5B%5D=up'))[0]?.results,
    ).toContainEqual(expect.objectContaining({ name: 'up' }));
    expect(
      (await search('/api/v1/search/label_names?search%5B%5D=job'))[0]?.results,
    ).toContainEqual(expect.objectContaining({ name: 'job' }));
    expect(
      (
        await search('/api/v1/search/label_values?label=job&search%5B%5D=api')
      )[0]?.results,
    ).toContainEqual(expect.objectContaining({ value: 'api' }));
    const firstPage = await search(
      '/api/v1/search/metric_names?search%5B%' +
        '5D=up&limit=1&batch_size=1&sort_by=sco' +
        're&include_score=true',
    );
    expect(firstPage[0]?.results).toHaveLength(1);
    expect(
      (firstPage.at(-1) as { returned?: number } | undefined)?.returned,
    ).toBe(1);
    const cursor = (firstPage.at(-1) as { next_cursor?: string } | undefined)
      ?.next_cursor;
    expect(cursor).toBeDefined();
    const secondPage = await search(
      `/api/v1/search/metric_names?cursor=${encodeURIComponent(cursor ?? '')}`,
    );
    expect(secondPage[0]?.results).toContainEqual(
      expect.objectContaining({ name: 'uptime' }),
    );
    const scoredPages = await search(
      '/api/v1/search/metric_names?search%5B%' +
        '5D=metric&sort_by=score&limit=2&batch_' +
        'size=2',
    );
    expect(scoredPages[0]?.results).toHaveLength(2);
    expect(
      (scoredPages.at(-1) as { next_cursor?: string } | undefined)?.next_cursor,
    ).toBeDefined();
    expect(
      (
        await search(
          '/api/v1/search/metric_names?search%5B%' +
            '5D=metric&sort_by=score&limit=1',
        )
      )[0]?.results,
    ).toEqual([expect.objectContaining({ name: 'metric_alpha' })]);
    const ranked = await search(
      '/api/v1/search/metric_names?search%5B%' +
        '5D=metric&fuzz_alg=substring_left&sort' +
        '_by=score&limit=1',
    );
    expect(ranked[0]?.results).toEqual([
      expect.objectContaining({ name: 'metric_alpha' }),
    ]);
    const batched = await search(
      '/api/v1/search/metric_names?search%5B%5D=up&limit=2&batch_size=1',
    );
    expect(batched).toHaveLength(3);
    expect(batched.map((line) => line.results?.length ?? 0)).toEqual([1, 1, 0]);
    const emptySearch = await search(
      '/api/v1/search/metric_names?search%5B%5D=metric_that_does_not_exist',
    );
    expect(emptySearch[0]?.results).toEqual([]);
    expect(
      (emptySearch.at(-1) as { returned?: number } | undefined)?.returned,
    ).toBe(0);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/label_values?search%5B%5D=api`))
        .status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?limit=0`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?limit=5`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?fuzz_alg=invalid`))
        .status,
    ).toBe(400);
    expect(
      (
        await search(
          '/api/v1/search/metric_names?search%5B%5D=metric&fuzz_threshold=100',
        )
      )[0]?.results?.length,
    ).toBeGreaterThan(0);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?sort_by=invalid`))
        .status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?cursor=invalid`))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/search/metric_names?search%5B%' +
            '5D=up&search_expr=up',
        )
      ).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?sort_dir=asc`))
        .status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?sort_by=score`))
        .status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?fuzz_threshold=101`))
        .status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?include_score=maybe`))
        .status,
    ).toBe(400);
    const wrongEndpointCursor = Buffer.from(
      JSON.stringify({
        version: 1,
        endpoint: 'label_names',
        parameters: [],
        after: { value: 'up' },
      }),
    ).toString('base64url');
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/search/metric_names?cursor=${wrongEndpointCursor}`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/search/metric_names?cursor=' +
            `${wrongEndpointCursor}` +
            '&limit=1',
        )
      ).status,
    ).toBe(400);
    const cursorToken = (payload: unknown) =>
      Buffer.from(JSON.stringify(payload)).toString('base64url');
    const scoreParameters = [
      ['sort_by', 'score'],
      ['search[]', 'metric'],
    ];
    const badCursors = [
      cursorToken('not-an-object'),
      cursorToken({
        version: 2,
        endpoint: 'metric_names',
        parameters: [],
        after: { value: 'up' },
      }),
      cursorToken({
        version: 1,
        endpoint: 'metric_names',
        parameters: [],
        after: [],
      }),
      cursorToken({
        version: 1,
        endpoint: 'metric_names',
        parameters: [],
        after: { value: '' },
      }),
      cursorToken({
        version: 1,
        endpoint: 'metric_names',
        parameters: [],
        after: { value: '\ud800' },
      }),
      cursorToken({
        version: 1,
        endpoint: 'metric_names',
        parameters: [[1, 'metric']],
        after: { value: 'up' },
      }),
      cursorToken({
        version: 1,
        endpoint: 'metric_names',
        parameters: [['cursor', 'again']],
        after: { value: 'up' },
      }),
      cursorToken({
        version: 1,
        endpoint: 'metric_names',
        parameters: scoreParameters,
        after: { value: 'metric_alpha' },
      }),
      cursorToken({
        version: 1,
        endpoint: 'metric_names',
        parameters: scoreParameters,
        after: { value: 'metric_alpha', score: 2 },
      }),
      cursorToken({
        version: 1,
        endpoint: 'metric_names',
        parameters: scoreParameters,
        after: { value: 'metric_alpha', score: 'high' },
      }),
    ];
    for (const badCursor of badCursors) {
      expect(
        (
          await fetch(
            `${baseUrl}/api/v1/search/metric_names?cursor=${badCursor}`,
          )
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/search/metric_names?cursor=valid&cursor=duplicate`,
        )
      ).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?cursor=invalid$`))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/search/metric_names?sort_by=al' +
            'pha&sort_dir=invalid',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/search/metric_names?search%5B%' +
            '5D=x&search%5B%5D=y&fuzz_threshold=1.5',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/search/metric_names?search%5B%' +
            '5D=x&search%5B%5D=y&case_sensitive=may' +
            'be',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/search/metric_names?search%5B%' +
            '5D=api&include_metadata=maybe',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/search/label_values?label=job&' +
            'search%5B%5D=api&limit=999999999999999' +
            '999999',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/search/metric_names?start=${time}&end=${time - 1}`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/search/metric_names?fuzz_threshold=not-a-number`,
        )
      ).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?batch_size=1.5`))
        .status,
    ).toBe(400);
    const tooManySearches = new URLSearchParams();
    for (let index = 0; index < 33; index += 1) {
      tooManySearches.append('search[]', 'up');
    }
    expect(
      (await fetch(`${baseUrl}/api/v1/search/metric_names?${tooManySearches}`))
        .status,
    ).toBe(400);
    expect(
      (
        await search(
          '/api/v1/search/metric_names?search%5B%' +
            '5D=metric&sort_by=alpha&sort_dir=dsc&l' +
            'imit=1',
        )
      )[0]?.results,
    ).toEqual([expect.objectContaining({ name: 'metric_echo' })]);

    expect((await fetch(`${baseUrl}/api/v1/query`)).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/v1/query_range?query=up`)).status).toBe(
      400,
    );
    expect(
      (await fetch(`${baseUrl}/api/v1/status/tsdb?limit=1&limit=2`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/status/tsdb?limit=nope`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/status/tsdb?limit=999999999999999999999`))
        .status,
    ).toBe(400);

    const federation = await fetch(`${baseUrl}/federate?match%5B%5D=up`, {
      headers: { accept: 'application/openmetrics-text; version=1.0.0' },
    });
    expect(federation.status).toBe(200);
    expect(await federation.text()).toContain('up{instance="",job="api"} 1');
    expect(await (await fetch(`${baseUrl}/metrics`)).text()).toContain(
      'prometheus_tsdb_head_series 12',
    );
    expect(
      (await fetch(`${baseUrl}/api/v1/openapi.yaml?openapi_version=3.2`))
        .status,
    ).toBe(200);
    expect(
      (await (await fetch(`${baseUrl}/api/v1/openapi.yaml`)).text()).slice(
        0,
        14,
      ),
    ).toBe('openapi: 3.1.0');
    expect(
      (await json('/api/v1/targets')).body.data?.activeTargets[0],
    ).toMatchObject({ scrapePool: 'api', health: 'up' });
    expect(
      (await json('/api/v1/targets?state=dropped')).body.data?.activeTargets,
    ).toEqual([]);
    expect(
      (await json('/api/v1/targets?state=active')).body.data?.droppedTargets,
    ).toEqual([]);
    expect(
      (await json('/api/v1/targets?scrapePool=api')).body.data?.droppedTargets,
    ).toHaveLength(2);
    expect((await fetch(`${baseUrl}/api/v1/scrape_pools`)).status).toBe(200);
    expect((await json('/api/v1/scrape_pools')).body.data?.scrapePools).toEqual(
      ['api'],
    );
    expect(
      (await fetch(`${baseUrl}/api/v1/scrape_pools`, { method: 'POST' }))
        .status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/api/v1/scrape_pools/config?scrapePool=missing`))
        .status,
    ).toBe(400);
    const scrapeConfigResponse = await json(
      '/api/v1/scrape_pools/config?scrapePool=api',
    );
    expect(scrapeConfigResponse.body.data?.yaml).toContain('job_name: api');
    expect(scrapeConfigResponse.body.data?.yaml).toContain(
      'scrape_interval: 15001ms',
    );
    expect(scrapeConfigResponse.body.data?.yaml).toContain(
      'body_size_limit: 1500B',
    );
    expect(scrapeConfigResponse.body.data?.yaml).toContain(
      'fallback_scrape_protocol: PrometheusText0.0.4',
    );
    expect(scrapeConfigResponse.body.data?.yaml).toContain(
      'metric_relabel_configs:',
    );
    expect(scrapeConfigResponse.body.data?.yaml).not.toContain('secret-value');
    expect(scrapeConfigResponse.body.data?.yaml).not.toContain('password-only');
    for (const secret of [
      'plain-header-value',
      'secret-header-value',
      'redacted-too',
      'proxy-secret',
      'proxy-value',
      'proxy-password',
    ]) {
      expect(scrapeConfigResponse.body.data?.yaml).not.toContain(secret);
    }
    const relabelSteps = await json(
      '/api/v1/targets/relabel_steps?scrapePo' +
        'ol=api&labels=%7B%22__address__%22%3A%' +
        '22node%3A9100%22%7D',
    );
    expect(relabelSteps.body.data?.steps[0]?.output.instance).toBe('node');
    expect(relabelSteps.body.data?.steps).toHaveLength(3);
    expect(
      (await json('/api/v1/targets/relabel_steps?scrapePool=api&labels=%7B'))
        .response.status,
    ).toBe(400);
    expect(
      (await json('/api/v1/targets/relabel_steps?scrapePool=api&labels=%5B%5D'))
        .response.status,
    ).toBe(400);
    expect(
      (
        await json(
          '/api/v1/targets/relabel_steps?scrapePo' +
            'ol=api&labels=%7B%22job%22%3A1%7D',
        )
      ).response.status,
    ).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/targets/relabel_steps?scrapePool=api`, {
          method: 'POST',
        })
      ).status,
    ).toBe(405);
    expect((await fetch(`${baseUrl}/api/v1/targets/metadata`)).status).toBe(
      200,
    );
    expect(
      (await json('/api/v1/targets/metadata?match_target=up&metric=up&limit=1'))
        .body.data,
    ).toHaveLength(1);
    expect(
      (await json('/api/v1/targets/metadata?match_target=up[5m]')).response
        .status,
    ).toBe(400);
    expect(
      (await json('/api/v1/targets/metadata?limit=9007199254740992')).response
        .status,
    ).toBe(400);
    expect(
      (await json('/api/v1/metadata?limit=1&limit_per_metric=1')).body.data?.up,
    ).toHaveLength(1);
    expect(
      (await json('/api/v1/metadata?metric=up&limit_per_metric=1')).body.data
        ?.up,
    ).toEqual([{ type: 'counter', help: 'Scrape count', unit: 'requests' }]);
    expect((await json('/api/v1/metadata?limit=-1')).response.status).toBe(400);
    expect(
      (await json('/api/v1/metadata?limit_per_metric=9007199254740992'))
        .response.status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/admin/tsdb/snapshot`, { method: 'POST' }))
        .status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/admin/tsdb/snapshot?skip_head=1`, {
          method: 'POST',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/admin/tsdb/snapshot?skip_head=f`, {
          method: 'POST',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/admin/tsdb/delete_series`, {
          method: 'POST',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/admin/tsdb/delete_series?match' +
            '%5B%5D=up&unexpected=1',
          { method: 'POST' },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/admin/tsdb/delete_series?match%5B%5D=up`,
          { method: 'POST' },
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/admin/tsdb/delete_series?match' +
            '%5B%5D=up&start=' +
            `${time}` +
            '&end=' +
            `${time}`,
          { method: 'POST' },
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/admin/tsdb/delete_series?match' +
            '%5B%5D=absent&start=' +
            `${time}`,
          { method: 'PUT' },
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/admin/tsdb/clean_tombstones`, {
          method: 'POST',
        })
      ).status,
    ).toBe(204);
    expect((await fetch(`${baseUrl}/api/v1/admin/tsdb/snapshot`)).status).toBe(
      405,
    );
    expect(
      (await fetch(`${baseUrl}/api/v1/status/tsdb`, { method: 'POST' })).status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/api/v1/status/tsdb/blocks`, { method: 'POST' }))
        .status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/api/v1/status/flags`, { method: 'POST' }))
        .status,
    ).toBe(405);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/scrape_pools/config?scrapePool=api`, {
          method: 'POST',
        })
      ).status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/api/v1/openapi.yaml`, { method: 'POST' }))
        .status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/-/healthy`, { method: 'POST' })).status,
    ).toBe(404);
    expect(
      (await fetch(`${baseUrl}/api/v1/notifications/live`, { method: 'HEAD' }))
        .status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/api/v1/alerts`, { method: 'POST' })).status,
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}/api/v1/features`, { method: 'DELETE' })).status,
    ).toBe(405);
    const formQuery = await fetch(`${baseUrl}/api/v1/format_query`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'query=up%20%2B%201',
    });
    expect(await formQuery.json()).toMatchObject({ data: 'up + 1' });
    const oversizedForm = await fetch(`${baseUrl}/api/v1/format_query`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ query: 'x'.repeat(1_048_577) }),
    });
    expect(oversizedForm.status).toBe(400);
    const oversizedChunkedForm = await new Promise<
      Readonly<{ statusCode: number; body: string }>
    >((resolve, reject) => {
      const outgoing = httpRequest(
        new URL('/api/v1/format_query', baseUrl),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'transfer-encoding': 'chunked',
            connection: 'close',
          },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer | string) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
          );
          incoming.once('end', () =>
            resolve({
              statusCode: incoming.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      outgoing.once('error', reject);
      const send = (chunk: Buffer): Promise<void> =>
        new Promise((resolveChunk, rejectChunk) => {
          outgoing.write(chunk, (error) =>
            error ? rejectChunk(error) : resolveChunk(),
          );
        });
      void (async () => {
        try {
          await send(Buffer.alloc(600_000, 'x'));
          await send(Buffer.alloc(600_000, 'x'));
          await send(Buffer.alloc(16_000, 'x'));
          outgoing.end();
        } catch (error) {
          outgoing.destroy(error as Error);
        }
      })();
    });
    expect(oversizedChunkedForm.statusCode).toBe(400);
    expect(oversizedChunkedForm.body).toContain('Request body exceeds 1 MiB');
    expect(
      (await json('/api/v1/query?query=up&lookback_delta=1s')).response.status,
    ).toBe(200);
    expect(
      (await json('/api/v1/query?query=up&lookback_delta=-5s')).response.status,
    ).toBe(200);
    expect(
      (
        await json(
          '/api/v1/query?query=vector(1)&timeout=' +
            '1s&max_series=0&max_samples_read=0&cos' +
            't=0&stats=deprecated',
        )
      ).body.warnings,
    ).toContain(
      'The stats parameter value is deprecated; use stats=true or stats=all.',
    );
    expect(
      (await json('/api/v1/query?query=up&lookback_delta=1e30')).response
        .status,
    ).toBe(400);
    expect((await json('/api/v1/query')).response.status).toBe(400);
    expect((await json('/api/v1/query_cost')).response.status).toBe(400);
    expect((await json('/api/v1/query_range?query=up')).response.status).toBe(
      400,
    );
    expect(
      (await json('/api/v1/query_range_cost?query=up')).response.status,
    ).toBe(400);
    expect(
      (await json('/api/v1/query_exemplars?query=up&start=2&end=1')).response
        .status,
    ).toBe(400);
    expect(
      (await json('/api/v1/query_exemplars?start=1')).response.status,
    ).toBe(400);
    expect((await json('/api/v1/parse_query')).response.status).toBe(400);
    expect((await json('/api/v1/format_query')).response.status).toBe(400);
    expect(
      (await json('/api/v1/format_query?query=up%20%2B')).response.status,
    ).toBe(400);
    expect(
      (await json('/api/v1/labels?match%5B%5D=up%5B5m%5D')).response.status,
    ).toBe(400);
    expect(
      (await json('/api/v1/labels?match%5B%5D=%7B%7D')).response.status,
    ).toBe(400);
    expect(
      (await json('/api/v1/series?match%5B%5D=up%5B5m%5D')).response.status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/targets/relabel_steps?scrapePool=missing`,
        )
      ).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/targets/metadata?limit=1.5`)).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/admin/tsdb/snapshot?skip_head=maybe`, {
          method: 'POST',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/admin/tsdb/snapshot?skip_head=' +
            'true&skip_head=false',
          { method: 'POST' },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/admin/tsdb/snapshot?unexpected=1`, {
          method: 'POST',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/admin/tsdb/clean_tombstones?unexpected=1`,
          { method: 'POST' },
        )
      ).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/openapi.yaml?openapi_version=3.0`))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/openapi.yaml?openapi_version=3' +
            '.1&openapi_version=3.2',
        )
      ).status,
    ).toBe(400);
    expect((await json('/api/v1/unknown')).response.status).toBe(404);
    expect((await json('/api/v1/parse_query?query=')).response.status).toBe(
      400,
    );
  });

  test('serializes the runtime config when original YAML is unavailable', async () => {
    const parsedConfig = parsePrometheusConfig({
      scrape_configs: [{ job_name: 'fallback', scrape_interval: '20s' }],
    });
    const config = { ...parsedConfig };
    server = createPrometheusHttpServer({
      database,
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config,
      notifications: new StatusNotifications(),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const response = await fetch(`${baseUrl}/api/v1/status/config`);
    const body = (await response.json()) as {
      status?: string;
      data?: { yaml?: string };
    };
    expect(response.status).toBe(200);
    expect(body.status).toBe('success');
    expect(body.data?.yaml).toContain('scrape_interval: 20s');
  });

  test('filters and paginates rule groups and validates rule query parameters', async () => {
    const ruleGroups = [
      {
        name: 'record_group',
        file: 'rules.yml',
        intervalMs: 30_000,
        queryOffsetMs: 1_000,
        limit: 2,
        lastEvaluation: 1_000,
        evaluationDurationSeconds: 0.25,
        lastError: undefined,
        rules: [
          {
            name: 'healthy_record',
            type: 'recording',
            health: 'ok',
            query: 'up',
            labels: { team: 'api' },
            alerts: [],
          },
        ],
      },
      {
        name: 'alert_group',
        file: 'alerts.yml',
        intervalMs: 15_000,
        queryOffsetMs: 0,
        limit: 0,
        lastEvaluation: undefined,
        evaluationDurationSeconds: undefined,
        lastError: 'evaluation failed',
        rules: [
          {
            name: 'HighLatency',
            type: 'alerting',
            health: 'err',
            query: 'latency > 1',
            labels: {},
            alerts: [
              {
                activeAt: 1_000,
                annotations: { summary: 'high' },
                labels: { alertname: 'HighLatency' },
                state: 'firing',
                value: 3.5,
              },
            ],
          },
          {
            name: 'OtherAlert',
            type: 'alerting',
            health: 'ok',
            query: 'up > 0',
            labels: { team: 'ops' },
            annotations: { summary: 'healthy' },
            forMs: 5_000,
            alerts: [],
          },
        ],
      },
    ];
    const ruleManager = {
      getGroups: () => ruleGroups,
      iterateGroupsAsync: async function* () {
        yield* ruleGroups;
      },
      getAlerts: () => [],
    } as unknown as PrometheusHttpServerOptions['ruleManager'];
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      ruleManager,
      config: parsePrometheusConfig({}),
      notifications: new StatusNotifications(),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const request = async (query = '') => {
      const response = await fetch(`${baseUrl}/api/v1/rules${query}`);
      return {
        response,
        body: (await response.json()) as { status?: string; data?: any },
      };
    };
    const allRules = await request();
    expect(allRules.body.data?.groups).toHaveLength(2);
    expect(allRules.body.data?.groups[0]).toMatchObject({
      name: 'record_group',
      health: 'ok',
      evaluationTime: 0.25,
      rules: [{ name: 'healthy_record', labels: { team: 'api' } }],
    });
    expect(allRules.body.data?.groups[1]).toMatchObject({
      name: 'alert_group',
      lastEvaluation: '0001-01-01T00:00:00Z',
      evaluationTime: 0,
      health: 'err',
      lastError: 'evaluation failed',
      rules: [
        {
          name: 'HighLatency',
          annotations: {},
          duration: 0,
          alerts: [{ value: '3.5' }],
        },
        {
          name: 'OtherAlert',
          annotations: { summary: 'healthy' },
          duration: 5,
          alerts: [],
        },
      ],
    });
    expect(allRules.body.data?.groups[1]?.rules[0]).not.toHaveProperty(
      'labels',
    );

    expect(
      (await request('?type=record')).body.data?.groups.map(
        (group: { name: string }) => group.name,
      ),
    ).toEqual(['record_group']);
    expect(
      (await request('?type=alert')).body.data?.groups.map(
        (group: { name: string }) => group.name,
      ),
    ).toEqual(['alert_group']);
    expect(
      (await request('?type=alert&exclude_alerts=true')).body.data?.groups[0]
        ?.rules[0],
    ).not.toHaveProperty('alerts');
    expect(
      (await request('?rule_name%5B%5D=healthy_record&rule_name%5B%5D=')).body
        .data?.groups,
    ).toHaveLength(1);
    expect(
      (await request('?rule_group%5B%5D=alert_group')).body.data?.groups.map(
        (group: { name: string }) => group.name,
      ),
    ).toEqual(['alert_group']);
    expect(
      (await request('?file%5B%5D=alerts.yml')).body.data?.groups.map(
        (group: { name: string }) => group.name,
      ),
    ).toEqual(['alert_group']);
    expect(
      (await request('?match%5B%5D=&match%5B%5D=%7Bteam%3D%22ops%22%7D')).body
        .data?.groups[0]?.rules,
    ).toMatchObject([{ name: 'OtherAlert' }]);
    expect(
      (await request('?match%5B%5D=%7Bteam%3D%22missing%22%7D')).body.data
        ?.groups,
    ).toEqual([]);

    const unlimitedPage = await request('?group_limit=0');
    expect(unlimitedPage.response.status).toBe(200);
    expect(
      unlimitedPage.body.data?.groups.map(
        (group: { name: string }) => group.name,
      ),
    ).toEqual(['record_group', 'alert_group']);
    expect(unlimitedPage.body.data).not.toHaveProperty('groupNextToken');

    const firstPage = await request('?group_limit=1');
    expect(
      firstPage.body.data?.groups.map((group: { name: string }) => group.name),
    ).toEqual(['record_group']);
    const nextGroupToken = firstPage.body.data?.groupNextToken;
    expect(nextGroupToken).toMatch(/^[0-9a-f]{64}$/u);
    const secondPage = await request(
      `?group_limit=1&group_next_token=${nextGroupToken}`,
    );
    expect(
      secondPage.body.data?.groups.map((group: { name: string }) => group.name),
    ).toEqual(['alert_group']);
    expect(secondPage.body.data).not.toHaveProperty('groupNextToken');

    for (const query of [
      '?type=alert&type=record',
      '?type=unknown',
      '?exclude_alerts=true&exclude_alerts=false',
      '?exclude_alerts=unknown',
      '?group_limit=1&group_limit=2',
      '?group_limit=invalid',
      '?group_next_token=1&group_next_token=2',
      '?group_next_token=1',
      '?group_limit=0&group_next_token=1',
      '?group_limit=1&group_next_token=invalid',
      '?group_limit=1&group_next_token=-1',
      '?group_limit=1&group_next_token=3',
    ]) {
      expect((await request(query)).response.status, query).toBe(400);
    }
  });

  test('covers scrape config formatting, relabel steps, metadata ordering, and target filters', async () => {
    const config = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'base',
          relabel_configs: [
            {
              source_labels: ['__address__'],
              regex: 'blocked',
              action: 'drop',
            },
          ],
        },
      ],
    });
    const baseScrapeConfig = config.scrapeConfigs[0]!;
    const durations = [
      ['year', 31_536_000_000, '1y'],
      ['week', 604_800_000, '1w'],
      ['day', 86_400_000, '1d'],
      ['hour', 3_600_000, '1h'],
      ['minute', 60_000, '1m'],
      ['second', 1_000, '1s'],
      ['millisecond', 1, '1ms'],
      ['fractional', 1_500.5, '1500.5ms'],
    ] as const;
    const byteSizes = [
      ['zero', 0, '0B'],
      ['eb', 1_024 ** 6, '1EB'],
      ['pb', 1_024 ** 5, '1PB'],
      ['tb', 1_024 ** 4, '1TB'],
      ['gb', 1_024 ** 3, '1GB'],
      ['mb', 1_024 ** 2, '1MB'],
      ['kb', 1_024, '1KB'],
      ['byte', 1, '1B'],
      ['fractional-bytes', 1_500.5, '1500.5B'],
    ] as const;
    const scrapeConfigs = new Map<string, typeof baseScrapeConfig>();
    scrapeConfigs.set(baseScrapeConfig.jobName, baseScrapeConfig);
    for (const [jobName, scrapeIntervalMs] of durations) {
      scrapeConfigs.set(jobName, {
        ...baseScrapeConfig,
        jobName,
        scrapeIntervalMs,
      });
    }
    for (const [jobName, bodySizeLimitBytes] of byteSizes) {
      scrapeConfigs.set(jobName, {
        ...baseScrapeConfig,
        jobName,
        bodySizeLimitBytes,
      });
    }
    const fractionalConfig = {
      ...baseScrapeConfig,
      jobName: 'fractional',
      scrapeIntervalMs: 1_500.5,
    };
    const fractionalBytesConfig = {
      ...baseScrapeConfig,
      jobName: 'fractional-bytes',
      bodySizeLimitBytes: 1_500.5,
    };
    scrapeConfigs.set('fractional', fractionalConfig);
    scrapeConfigs.set('fractional-bytes', fractionalBytesConfig);

    const labels = normalizeLabels([
      { name: '__name__', value: 'requests_total' },
      { name: 'job', value: 'api' },
    ]);
    const now = Date.now();
    const metric = createSample({ labels, timestamp: now, value: 3 });
    const metadata = [
      createMetricMetadata({
        metricFamilyName: 'alpha',
        type: 'gauge',
        help: 'z help',
        unit: 'seconds',
      }),
      createMetricMetadata({
        metricFamilyName: 'alpha',
        type: 'gauge',
        help: 'a help',
        unit: '',
      }),
      createMetricMetadata({
        metricFamilyName: 'alpha',
        type: 'counter',
        help: 'count',
        unit: 'requests',
      }),
      createMetricMetadata({
        metricFamilyName: 'zeta',
        type: 'summary',
        help: 'summary',
        unit: '',
      }),
      createMetricMetadata({
        metricFamilyName: 'requests',
        type: 'counter',
        help: 'Requests',
        unit: '',
      }),
    ];
    await database.appendWithData([metric], [], metadata);
    const targetStatuses = [
      {
        job: 'base',
        instance: 'node:9100',
        discoveredLabels: labels,
        labels,
        scrapeUrl: 'http://node:9100/metrics',
        scrapeTimeoutMs: 10_000,
        health: 'up',
        lastScrape: now,
        lastScrapeDurationSeconds: 0.01,
        lastError: undefined,
        scrapeIntervalMs: 1_000,
      },
    ];
    const scrapeManager = {
      getMetrics: () => ({
        pools: [...scrapeConfigs.keys()].map((jobName) => ({
          jobName,
          targetLimit: 0,
          targets: 0,
        })),
      }),
      getScrapeConfig: (jobName: string) => scrapeConfigs.get(jobName),
      getScrapeConfigSource: () => ({
        headers: { Authorization: 'direct-header-secret' },
        http_headers: {
          'X-Token': {
            values: ['plain'],
            secrets: ['secret'],
            files: ['/run/secret'],
          },
          'X-Malformed': 'redacted',
        },
        proxy_connect_header: { 'X-Proxy': ['proxy-secret'] },
        proxy_url: 'http://proxy-user:proxy-pass@example.test:8080',
      }),
      getTargets: () => targetStatuses,
      getTargetsAsync: async () => targetStatuses,
      getDroppedTargets: () => [
        { jobName: 'base', discoveredLabels: labels, error: 'relabelled out' },
      ],
      getTargetMetadata: () => [
        { targetLabels: labels, metadata: [...metadata, metadata[0]!] },
        {
          targetLabels: normalizeLabels([{ name: 'job', value: 'worker' }]),
          metadata: [metadata[3]!, metadata[4]!],
        },
      ],
    } as unknown as PrometheusHttpServerOptions['scrapeManager'];
    const blockMetadata = [
      {
        ulid: '01TESTBLOCK0000000000000000',
        minTime: 1,
        maxTime: 2,
        stats: { numSamples: 1, numSeries: 1, numChunks: 1 },
        compaction: { level: 1, sources: ['01TESTBLOCK0000000000000000'] },
        version: 1,
      },
    ];
    vi.spyOn(database, 'blockMetadata').mockReturnValue(blockMetadata as never);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableQueryCost: true }),
      scrapeManager,
      config,
      enableAdminApi: true,
      enableOpenMetrics2: true,
      webSearchMaxLimit: 2,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const poolConfig = async (jobName: string) => {
      const response = await fetch(
        `${baseUrl}` +
          '/api/v1/scrape_pools/config?scrapePool' +
          '=' +
          `${encodeURIComponent(jobName)}`,
      );
      return {
        response,
        body: (await response.json()) as { data?: { yaml?: string } },
      };
    };
    expect((await fetch(`${baseUrl}/api/v1/scrape_pools/config`)).status).toBe(
      400,
    );
    expect(
      (await fetch(`${baseUrl}/api/v1/scrape_pools/config?scrapePool=missing`))
        .status,
    ).toBe(400);
    for (const [jobName, , interval] of durations) {
      const output = await poolConfig(jobName);
      expect(output.response.status).toBe(200);
      expect(output.body.data?.yaml).toContain(`scrape_interval: ${interval}`);
    }
    for (const [jobName, , byteSize] of byteSizes) {
      const output = await poolConfig(jobName);
      expect(output.response.status).toBe(200);
      expect(output.body.data?.yaml).toContain(`body_size_limit: ${byteSize}`);
    }
    const redacted = (await poolConfig('year')).body.data?.yaml ?? '';
    expect(redacted).toContain('Authorization: "[REDACTED]"');
    expect(redacted).toContain('X-Malformed: "[REDACTED]"');
    expect(redacted).not.toContain('proxy-pass');
    expect(redacted).not.toContain('proxy-secret');

    const relabelUrl =
      `${baseUrl}` +
      '/api/v1/targets/relabel_steps?scrapePo' +
      'ol=base&labels=' +
      `${encodeURIComponent(JSON.stringify({ __address__: 'blocked' }))}`;
    const relabelSteps = await fetch(relabelUrl);
    expect(relabelSteps.status).toBe(200);
    expect((await relabelSteps.json()).data.steps).toMatchObject([
      { keep: false, output: {} },
    ]);
    expect(
      (await fetch(`${baseUrl}/api/v1/targets/relabel_steps`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/targets/relabel_steps?scrapePool=base`))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/targets/relabel_steps?scrapePo' +
            'ol=missing&labels=%7B%7D',
        )
      ).status,
    ).toBe(400);
    expect(
      (await fetch(`${baseUrl}/api/v1/targets?state=dropped`)).status,
    ).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/targets?state=active`)).status).toBe(
      200,
    );
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/targets/metadata?match_target=' +
            '%7Bjob%3D%22api%22%7D&metric=alpha&lim' +
            'it=1',
        )
      ).status,
    ).toBe(200);

    const allMetadata = await fetch(`${baseUrl}/api/v1/metadata`);
    expect(allMetadata.status).toBe(200);
    expect(Object.keys((await allMetadata.json()).data)).toEqual(
      expect.arrayContaining(['alpha', 'zeta']),
    );
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/metadata?metric=alpha&limit=1&limit_per_metric=1`,
        )
      ).status,
    ).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/metadata?limit=nope`)).status).toBe(
      400,
    );
    expect((await fetch(`${baseUrl}/api/v1/status/tsdb/blocks`)).status).toBe(
      200,
    );
    const federation = await fetch(
      `${baseUrl}/federate?match%5B%5D=requests_total`,
      {
        headers: { accept: 'application/openmetrics-text;version=2.0.0' },
      },
    );
    expect(federation.status).toBe(200);
    expect(await federation.text()).toContain('# TYPE requests_total counter');
  });

  test('validates query and search parameters and honors start timestamp headers', async () => {
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, {
        enableQueryCost: true,
        enablePerStepStats: true,
        enableSearchApi: true,
      }),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
        getTargetMetadata: () => [],
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webSearchMaxLimit: 2,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    const badQueries = [
      '/api/v1/query?query=up&max_series=',
      '/api/v1/query?query=up&max_series=-1',
      '/api/v1/query?query=up&max_query_duration=bad',
      '/api/v1/query?query=up&timeout=0',
      '/api/v1/query?query=up&timeout=0s',
      '/api/v1/query?query=up&max_query_duration=0s',
      '/api/v1/query?query=up&lookback_delta=1e100',
      '/api/v1/query?query=up&limit=letters',
      '/api/v1/query?query=up&limit=123456789012345678901',
      '/api/v1/query?query=up&limit=9223372036854775808',
      '/api/v1/query_range?query=up&start=1&end=1&step=0',
      '/api/v1/query_range?query=up&start=1&end=1&step=0.0001',
      '/api/v1/search/metric_names?fuzz_threshold=bad',
      '/api/v1/search/metric_names?fuzz_threshold=101',
      '/api/v1/search/metric_names?fuzz_alg=invalid',
      '/api/v1/search/metric_names?search_expr=foo&search%5B%5D=bar',
      '/api/v1/search/metric_names?case_sensitive=perhaps',
      '/api/v1/search/metric_names?sort_dir=asc',
      '/api/v1/search/metric_names?sort_by=score&sort_dir=asc&search%5B%5D=up',
      '/api/v1/search/metric_names?sort_dir=invalid&sort_by=alpha',
      '/api/v1/search/metric_names?sort_by=score',
      '/api/v1/search/metric_names?limit=0',
      '/api/v1/search/metric_names?limit=letters',
      '/api/v1/search/metric_names?limit=3',
      '/api/v1/search/metric_names?batch_size=bad',
      '/api/v1/search/metric_names?batch_size=0',
      '/api/v1/search/label_values',
    ];
    for (const path of badQueries) {
      expect((await fetch(`${baseUrl}${path}`)).status, path).toBe(400);
    }

    for (const value of ['true', 'false']) {
      const response = await fetch(
        `${baseUrl}/api/v1/query?query=vector%281%29`,
        {
          headers: { 'x-prometheus-use-start-timestamps': value },
        },
      );
      expect(response.status).toBe(200);
    }
    const invalidHeader = await fetch(
      `${baseUrl}/api/v1/query?query=vector%281%29`,
      {
        headers: { 'x-prometheus-use-start-timestamps': 'yes' },
      },
    );
    expect(invalidHeader.status).toBe(400);
    const deprecatedStats = await fetch(
      `${baseUrl}/api/v1/query?query=vector%281%29&stats=deprecated`,
    );
    expect((await deprecatedStats.json()).warnings).toContain(
      'The stats parameter value is deprecated; use stats=true or stats=all.',
    );
    const tinyLookback = await fetch(
      `${baseUrl}/api/v1/query?query=vector%281%29&lookback_delta=0.0001`,
    );
    expect(tinyLookback.status).toBe(200);
    const fractionalUnitLookback = await fetch(
      `${baseUrl}/api/v1/query?query=vector%281%29&lookback_delta=0.0001s`,
    );
    expect(fractionalUnitLookback.status).toBe(400);
    const enabledStats = await fetch(
      `${baseUrl}/api/v1/query?query=vector%281%29&stats=true`,
    );
    expect(enabledStats.status).toBe(200);
    const allStatsAndCosts = await fetch(
      `${baseUrl}` +
        '/api/v1/query?query=vector%281%29&time' +
        'out=1s&stats=all&cost=true&max_query_d' +
        'uration=1s&max_series=10&max_samples_r' +
        'ead=10',
    );
    expect(allStatsAndCosts.status).toBe(200);
    expect((await allStatsAndCosts.json()).data.stats.samples).toBeDefined();
    expect(
      (await fetch(`${baseUrl}/api/v1/query?query=vector%281%29&limit=-1`))
        .status,
    ).toBe(400);
    const durationStep = await fetch(
      `${baseUrl}/api/v1/query_range?query=vector%281%29&start=1&end=2&step=1s`,
    );
    expect(durationStep.status).toBe(200);

    await database.append([
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'series_a' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: Date.now(),
        value: 1,
      }),
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'series_b' },
          { name: 'job', value: 'worker' },
        ]),
        timestamp: Date.now(),
        value: 2,
      }),
    ]);
    const selectors = new URLSearchParams();
    selectors.append('match[]', '{job=~".+"}');
    selectors.append('match[]', '{job="api"}');
    selectors.set('start', String((Date.now() - 1_000) / 1_000));
    selectors.set('end', String((Date.now() + 1_000) / 1_000));
    const selectedSeries = await fetch(`${baseUrl}/api/v1/series?${selectors}`);
    const selectedSeriesBody = await selectedSeries.json();
    expect(selectedSeries.status, JSON.stringify(selectedSeriesBody)).toBe(200);
    expect(selectedSeriesBody.data).toHaveLength(2);
    const limitedQuery = await fetch(
      `${baseUrl}/api/v1/query?query=series_a%20or%20series_b&limit=1`,
    );
    expect(limitedQuery.status).toBe(200);
    expect((await limitedQuery.json()).warnings).toContain(
      'results truncated due to limit',
    );

    const expressionSearch = await fetch(
      `${baseUrl}` +
        '/api/v1/search/metric_names?search_exp' +
        'r=up&sort_by=score&include_score=true&' +
        'case_sensitive=false&include_metadata=' +
        'true',
    );
    const expressionSearchText = await expressionSearch.text();
    expect(expressionSearch.status, expressionSearchText).toBe(200);
    expect(expressionSearchText.trim().split('\n').at(-1)).toContain(
      '"status":"success"',
    );
    const bodyAndUrlSearch = await fetch(
      `${baseUrl}/api/v1/search/metric_names?limit=2`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'search%5B%5D=series&limit=1',
      },
    );
    expect(bodyAndUrlSearch.status).toBe(200);
    const bodyAndUrlSearchLine = JSON.parse(
      (await bodyAndUrlSearch.text()).trim().split('\n')[0] ?? '{}',
    ) as { results?: unknown[] };
    expect(bodyAndUrlSearchLine.results).toHaveLength(1);
    const cursorWithoutScore = Buffer.from(
      JSON.stringify({
        version: 1,
        endpoint: 'metric_names',
        parameters: [['search[]', 'series']],
        after: { value: 'series_a' },
      }),
    ).toString('base64url');
    const resumedSearch = await fetch(
      `${baseUrl}/api/v1/search/metric_names?cursor=${cursorWithoutScore}`,
    );
    expect(resumedSearch.status).toBe(200);
    expect(await resumedSearch.text()).toContain('series_b');
    const labelSearch = await fetch(
      `${baseUrl}` +
        '/api/v1/search/label_names?search%5B%5' +
        'D=job&include_metadata=true',
    );
    expect(labelSearch.status).toBe(200);
  });

  test('allows an explicit result limit when search maximum is disabled', async () => {
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableSearchApi: true }),
      config: parsePrometheusConfig({}),
      webSearchMaxLimit: 0,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    const response = await fetch(
      `${baseUrl}/api/v1/search/metric_names?limit=101`,
    );
    expect(response.status).toBe(200);
    const maximumSafeLimit = await fetch(
      `${baseUrl}/api/v1/search/metric_names?limit=9007199254740991`,
    );
    expect(maximumSafeLimit.status).toBe(200);
  });

  test('applies API CORS origin rules and covers empty and disconnected notification streams', async () => {
    const notifications = new StatusNotifications();
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      notifications,
      webCorsOrigin: '^https://(allowed|other)\\.example$',
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    const noOrigin = await fetch(`${baseUrl}/api/v1/labels`, {
      headers: { vary: 'Accept, Origin' },
    });
    expect(noOrigin.headers.get('vary')).toContain('Origin');
    const preflight = await fetch(`${baseUrl}/api/v1/labels`, {
      method: 'OPTIONS',
      headers: { origin: 'https://other.example' },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBe(
      'https://other.example',
    );

    const emptyStream = await fetch(`${baseUrl}/api/v1/notifications/live`);
    expect(emptyStream.status).toBe(200);
    await emptyStream.body?.cancel();
    notifications.add('queued before disconnect');
    const stream = await fetch(`${baseUrl}/api/v1/notifications/live`);
    const reader = stream.body?.getReader();
    if (!reader) {
      throw new Error('Notification stream did not expose a response body');
    }
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      'queued before disconnect',
    );
    await reader.cancel();
  });

  test('applies backpressure to live notification events and resumes after drain', async () => {
    const notifications = new StatusNotifications();
    notifications.add('notification');
    const originalWrite = ServerResponse.prototype.write;
    const drainWrites = vi
      .spyOn(ServerResponse.prototype, 'write')
      .mockImplementation(function (chunk: any, ...args: any[]) {
        const text = chunkText(chunk);
        if (
          String(this.getHeader('content-type')).startsWith(
            'text/event-stream',
          ) &&
          text.startsWith('data:')
        ) {
          setTimeout(() => this.emit('drain'), 0);
          return false;
        }
        return originalWrite.call(this, chunk, ...args);
      } as never);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      notifications,
    });
    try {
      await listen(server, { host: '127.0.0.1', port: 0 });
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('HTTP server did not bind a TCP address');
      }
      baseUrl = `http://127.0.0.1:${address.port}`;
      const stream = await fetch(`${baseUrl}/api/v1/notifications/live`);
      expect(stream.status).toBe(200);
      await stream.body?.cancel();
      expect(
        drainWrites.mock.calls.some(([chunk]) =>
          String(chunk).startsWith('data:'),
        ),
      ).toBe(true);
    } finally {
      drainWrites.mockRestore();
    }
  });

  test('applies route prefixes, request authentication, lifecycle controls, and API method checks', async () => {
    const queryEngine = new PromQLQueryEngine(database);
    const scrapeManager = {
      getMetrics: () => ({ pools: [] }),
    } as unknown as PrometheusHttpServerOptions['scrapeManager'];
    const authSnapshot = {
      revision: 0,
      config: {
        ...defaultPrometheusWebConfig,
        basicAuthUsers: { admin: hashSync('password', 4) },
      },
      tlsOptions: undefined,
      watchedFiles: [],
    } as const;
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager,
      config: parsePrometheusConfig({}),
      routePrefix: '/prom',
      enableLifecycle: true,
      notifications: new StatusNotifications(0),
      reloadConfig: async () => {
        throw new Error('reload failed');
      },
      requestShutdown: () => undefined,
      webConfigManager: {
        path: undefined,
        snapshot: authSnapshot,
        refreshIfChanged: async () => authSnapshot,
      } as unknown as PrometheusHttpServerOptions['webConfigManager'],
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    expect((await fetch(`${baseUrl}/`)).status).toBe(401);
    expect(
      (await fetch(`${baseUrl}/prom/api/v1/status/buildinfo`)).status,
    ).toBe(401);
    const authorization =
      'Basic ' + `${Buffer.from('admin:password').toString('base64')}`;
    for (const malformed of [
      'Basic !!!',
      'Basic A',
      'Basic Og==',
      'Basic dXNlcg==',
    ]) {
      expect(
        (
          await fetch(`${baseUrl}/prom/api/v1/status/buildinfo`, {
            headers: { authorization: malformed },
          })
        ).status,
      ).toBe(401);
    }
    expect(
      (
        await fetch(`${baseUrl}/`, {
          headers: { authorization },
          redirect: 'manual',
        })
      ).status,
    ).toBe(302);
    expect(
      (
        await fetch(`${baseUrl}/prom`, {
          headers: { authorization },
          redirect: 'manual',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/`, {
          method: 'POST',
          headers: { authorization },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/prom/api/v1/status/buildinfo`, {
          headers: { authorization },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/prom/api/v1/status/buildinfo`, {
          method: 'POST',
          headers: { authorization },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/prom/api/v1/notifications`, {
          method: 'POST',
          headers: { authorization },
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${baseUrl}/prom/api/v1/notifications/live`, {
          headers: { authorization },
        })
      ).status,
    ).toBe(204);
    expect(
      (await fetch(`${baseUrl}/outside`, { headers: { authorization } }))
        .status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/prom/-/reload`, {
          method: 'POST',
          headers: { authorization },
        })
      ).status,
    ).toBe(500);
    expect(
      (
        await fetch(`${baseUrl}/prom/-/reload`, {
          method: 'PUT',
          headers: { authorization },
        })
      ).status,
    ).toBe(500);
    expect(
      (
        await fetch(`${baseUrl}/prom/-/quit`, {
          method: 'POST',
          headers: { authorization },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/prom/-/quit`, {
          method: 'PUT',
          headers: { authorization },
        })
      ).status,
    ).toBe(200);
  });

  test('reports disabled receivers and applies API CORS policy without a matching origin', async () => {
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webCorsOrigin: '^https://allowed\\.example$',
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const preflight = await fetch(`${baseUrl}/api/v1/labels`, {
      method: 'OPTIONS',
      headers: { origin: 'https://blocked.example' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('vary')).toContain('Origin');
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

    expect(
      (await fetch(`${baseUrl}/api/v1/write`, { method: 'POST', body: '' }))
        .status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
          method: 'POST',
          body: '',
        })
      ).status,
    ).toBe(404);
    expect((await fetch(`${baseUrl}/api/v1/read`)).status).toBe(405);
    expect(
      (await fetch(`${baseUrl}/api/v1/admin/tsdb/snapshot`, { method: 'POST' }))
        .status,
    ).toBe(404);
    expect((await fetch(`${baseUrl}/api/v1/features`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/status/flags`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/labels`)).status).toBe(200);
  });

  test('serves console templates and user assets with the expected request data and methods', async () => {
    const consoleTemplatesPath = join(directory, 'consoles');
    const consoleLibrariesPath = join(directory, 'console_libraries');
    const userAssetsPath = join(directory, 'user');
    await mkdir(consoleTemplatesPath);
    await mkdir(consoleLibrariesPath);
    await mkdir(userAssetsPath);
    await writeFile(join(consoleTemplatesPath, 'index.html'), 'console index');
    await writeFile(
      join(consoleTemplatesPath, 'health.html'),
      [
        '{{.Path}}|{{.Params.zone}}|{{index ' +
          '.RawParams "zone"}}|{{externalURL}}|{{' +
          '.ExternalLabels.cluster}}|{{template ' +
          '"badge" .}}',
      ].join(''),
    );
    await writeFile(
      join(consoleLibrariesPath, 'badge.lib'),
      '{{define "badge"}}healthy{{end}}',
    );
    await writeFile(join(userAssetsPath, 'app.js'), 'globalThis.ready = true;');

    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({
        global: { external_labels: { cluster: 'test' } },
      }),
      consoleTemplatesPath,
      consoleLibrariesPath,
      userAssetsPath,
      externalUrl: 'https://prom.example/prefix/',
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const index = await fetch(`${baseUrl}/consoles/`);
    expect(index.status).toBe(200);
    expect(await index.text()).toBe('console index');
    const rendered = await fetch(
      `${baseUrl}/consoles/health.html?zone=east&zone=west`,
    );
    expect(rendered.status).toBe(200);
    expect(await rendered.text()).toBe(
      'health.html|east|east west|https://prom.example/prefix/|test|healthy',
    );
    const head = await fetch(`${baseUrl}/consoles/health.html`, {
      method: 'HEAD',
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect((await fetch(`${baseUrl}/consoles/missing.html`)).status).toBe(404);
    const rejectedConsoleMethod = await fetch(
      `${baseUrl}/consoles/health.html`,
      { method: 'POST' },
    );
    expect(rejectedConsoleMethod.status).toBe(405);
    expect(rejectedConsoleMethod.headers.get('allow')).toBe('GET, HEAD');
    const rejectedUserAssetMethod = await fetch(`${baseUrl}/user/app.js`, {
      method: 'POST',
    });
    expect(rejectedUserAssetMethod.status).toBe(405);
    expect(rejectedUserAssetMethod.headers.get('allow')).toBe('GET, HEAD');

    const asset = await fetch(`${baseUrl}/user/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(await asset.text()).toBe('globalThis.ready = true;');
    expect(
      (await fetch(`${baseUrl}/user/app.js`, { method: 'HEAD' })).status,
    ).toBe(200);
    expect((await fetch(`${baseUrl}/user/missing.js`)).status).toBe(404);
  });

  test('keeps health checks available while the database initializes and applies agent route limits', async () => {
    let initialized = false;
    let ready = false;
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      agentMode: true,
      enableAdminApi: true,
      isDatabaseInitialized: () => initialized,
      isReady: () => ready,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    expect((await fetch(`${baseUrl}/-/healthy`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/-/ready`)).status).toBe(503);
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      503,
    );
    initialized = true;
    ready = true;
    expect((await fetch(`${baseUrl}/-/ready`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      200,
    );
    expect((await fetch(`${baseUrl}/api/v1/features`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/query?query=up`)).status).toBe(404);
    expect(
      (await fetch(`${baseUrl}/api/v1/admin/tsdb/snapshot`, { method: 'POST' }))
        .status,
    ).toBe(404);
    const agentPage = await fetch(`${baseUrl}/`);
    expect(agentPage.status).toBe(200);
    expect(await agentPage.text()).toContain('Prometheus Agent');
  });

  test('receives remote writes, serves remote reads, and accepts compressed OTLP JSON', async () => {
    const queryEngine = new PromQLQueryEngine(database);
    const otlpReceiver = new OtlpMetricsReceiver(database);
    const config = parsePrometheusConfig({});
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config,
      enableRemoteWriteReceiver: true,
      enableOtlpReceiver: true,
      otlpReceiver,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const timestamp = Date.now();
    const v1Config: RemoteWriteConfig = {
      url: `${baseUrl}/api/v1/write`,
      timeoutMs: 1_000,
      protobufMessage: 'prometheus.WriteRequest',
      mode: 'none',
      sendExemplars: true,
      sendNativeHistograms: true,
      sendMetadata: true,
      headers: {},
      writeRelabelConfigs: [],
      queueConfig: {
        capacity: 10,
        maxSamplesPerSend: 10,
        minBackoffMs: 10,
        maxBackoffMs: 100,
      },
    };
    const v1Sample = createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'remote_write_metric' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      value: 7,
    });
    const v1Request = encodeRemoteWriteRequests(
      { samples: [v1Sample], exemplars: [], metadata: [] },
      v1Config,
      {},
    )[0];
    if (!v1Request) {
      throw new Error('Remote write v1 encoder produced no request');
    }
    const v1Response = await fetch(`${baseUrl}/api/v1/write`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf; proto=prometheus.WriteRequest',
        'x-prometheus-remote-write-version': '0.1.0',
      },
      body: v1Request.body,
    });
    expect(v1Response.status).toBe(200);

    const v2Config: RemoteWriteConfig = {
      ...v1Config,
      protobufMessage: 'io.prometheus.write.v2.Request',
    };
    const v2Sample = createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'remote_write_v2_metric' },
      ]),
      timestamp: timestamp + 1,
      value: 9,
    });
    const v2Request = encodeRemoteWriteRequests(
      { samples: [v2Sample], exemplars: [], metadata: [] },
      v2Config,
      {},
    )[0];
    if (!v2Request) {
      throw new Error('Remote write v2 encoder produced no request');
    }
    const v2Response = await fetch(`${baseUrl}/api/v1/write`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type':
          'application/x-protobuf; ' +
          'proto=io.prometheus.write.v2.Request; ' +
          'mode=none',
        'x-prometheus-remote-write-version': '2.0.0',
      },
      body: v2Request.body,
    });
    expect(v2Response.status).toBe(204);
    expect(
      v2Response.headers.get('x-prometheus-remote-write-samples-written'),
    ).toBe('1');
    expect((await fetch(`${baseUrl}/api/v1/write`)).status).toBe(405);
    const unsupportedWrite = await fetch(`${baseUrl}/api/v1/write`, {
      method: 'POST',
      body: '',
    });
    expect(unsupportedWrite.status).toBe(415);
    expect(unsupportedWrite.headers.get('accept-encoding')).toBe('snappy');

    const readRequest = encodeRemoteReadRequest(
      [
        {
          start: timestamp - 1,
          end: timestamp + 2,
          matchers: [
            { name: '__name__', operator: '=', value: 'remote_write_metric' },
          ],
        },
      ],
      [0],
    );
    const readResponse = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf',
      },
      body: readRequest,
    });
    expect(readResponse.status).toBe(200);
    const decodedRead = decodeRemoteReadResponse(
      Buffer.from(await readResponse.arrayBuffer()),
      readResponse.headers.get('content-type'),
      1,
    );
    expect(decodedRead[0]?.[0]?.samples).toEqual([
      expect.objectContaining({ timestamp, value: 7 }),
    ]);
    const streamedRead = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf',
      },
      body: encodeRemoteReadRequest(
        [
          {
            start: timestamp - 1,
            end: timestamp + 2,
            matchers: [
              { name: '__name__', operator: '=', value: 'remote_write_metric' },
            ],
          },
        ],
        [1, 0],
      ),
    });
    expect(streamedRead.status).toBe(200);
    expect(streamedRead.headers.get('content-type')).toContain(
      'streamed-protobuf',
    );
    const streamedDecoded = decodeRemoteReadResponse(
      Buffer.from(await streamedRead.arrayBuffer()),
      streamedRead.headers.get('content-type'),
      1,
    );
    expect(streamedDecoded[0]?.[0]?.samples).toEqual([
      expect.objectContaining({ timestamp, value: 7 }),
    ]);
    const unsupportedRead = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST',
      body: '',
    });
    expect(unsupportedRead.status).toBe(415);
    expect((await fetch(`${baseUrl}/api/v1/read`)).status).toBe(405);
    expect((await fetch(`${baseUrl}/api/v1/search/metric_names`)).status).toBe(
      404,
    );

    const methodError = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`);
    expect(methodError.status).toBe(405);
    expect(methodError.headers.get('allow')).toBe('POST');
    const protocolError = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'invalid',
    });
    expect(protocolError.status).toBe(415);
    const otlpResponse = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'accept-encoding': 'gzip;q=1',
      },
      body: gzipSync(Buffer.from('{"resourceMetrics":[]}')),
    });
    expect(otlpResponse.status).toBe(200);
    expect(otlpResponse.headers.get('content-encoding')).toBe('gzip');
    expect(await otlpResponse.text()).toBe('{}');
    const invalidOtlpJson = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(invalidOtlpJson.status).toBe(400);
  });

  test('continues streamed remote-read and search responses through backpressure', async () => {
    const timestamp = Date.now();
    const metricName = 'streamed_backpressure_metric';
    await database.append([
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: metricName },
          { name: 'job', value: 'api' },
        ]),
        timestamp,
        value: 1,
      }),
    ]);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableSearchApi: true }),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const originalWrite = ServerResponse.prototype.write;
    const forcedBackpressure = new Set<string>();
    const writeSpy = vi
      .spyOn(ServerResponse.prototype, 'write')
      .mockImplementation(function (...args) {
        const accepted = originalWrite.apply(this, args);
        const contentType = String(this.getHeader('content-type') ?? '');
        const streamType = streamTypeForContentType(contentType);
        if (streamType && !forcedBackpressure.has(streamType)) {
          forcedBackpressure.add(streamType);
          const response = this;
          setImmediate(() => response.emit('drain'));
          return false;
        }
        return accepted;
      });

    try {
      const remoteRead = await fetch(`${baseUrl}/api/v1/read`, {
        method: 'POST',
        headers: {
          'content-encoding': 'snappy',
          'content-type': 'application/x-protobuf',
        },
        body: encodeRemoteReadRequest(
          [
            {
              start: timestamp - 1,
              end: timestamp + 1,
              matchers: [
                { name: '__name__', operator: '=', value: metricName },
              ],
            },
          ],
          [1, 0],
        ),
      });
      expect(remoteRead.status).toBe(200);
      expect(
        decodeRemoteReadResponse(
          Buffer.from(await remoteRead.arrayBuffer()),
          remoteRead.headers.get('content-type'),
          1,
        )[0]?.[0]?.samples,
      ).toEqual([expect.objectContaining({ timestamp, value: 1 })]);

      const search = await fetch(
        `${baseUrl}/api/v1/search/metric_names?search%5B%5D=${metricName}`,
      );
      expect(search.status).toBe(200);
      const searchLines = (await search.text())
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              results?: readonly { name: string }[];
              status?: string;
            },
        );
      expect(searchLines[0]?.results).toEqual([{ name: metricName }]);
      expect(searchLines.at(-1)?.status).toBe('success');
      expect(forcedBackpressure).toEqual(new Set(['remote-read', 'search']));
    } finally {
      writeSpy.mockRestore();
    }
  });

  test('cleans up streamed responses when clients close or writes fail', async () => {
    const timestamp = Date.now();
    const metricName = 'stream_failure_metric';
    const notifications = new StatusNotifications();
    notifications.add('queued');
    await database.append([
      createSample({
        labels: normalizeLabels([{ name: '__name__', value: metricName }]),
        timestamp,
        value: 1,
      }),
    ]);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableSearchApi: true }),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      notifications,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const originalWrite = ServerResponse.prototype.write;
    let mode:
      | 'search-destroy'
      | 'search-error'
      | 'search-flush-destroy'
      | 'search-trailer-destroy'
      | 'remote-close'
      | 'remote-error'
      | 'remote-head-destroy'
      | 'notification-destroy' = 'search-destroy';
    let triggered = false;
    const writeSpy = vi
      .spyOn(ServerResponse.prototype, 'write')
      .mockImplementation(function (chunk: any, ...args: any[]) {
        const contentType = String(this.getHeader('content-type') ?? '');
        const text = chunkText(chunk);
        const search =
          mode.startsWith('search-') &&
          mode !== 'search-flush-destroy' &&
          (mode !== 'search-trailer-destroy' || text.includes('"has_more"')) &&
          contentType.startsWith('application/x-ndjson');
        const remoteRead =
          mode.startsWith('remote-') &&
          mode !== 'remote-head-destroy' &&
          contentType.startsWith('application/x-streamed-protobuf');
        const notification =
          mode === 'notification-destroy' &&
          contentType.startsWith('text/event-stream') &&
          text.startsWith(': connected');
        if (!triggered && (search || remoteRead || notification)) {
          triggered = true;
          if (mode === 'search-destroy') {
            this.destroy();
          } else if (mode === 'search-trailer-destroy') {
            this.destroy();
          } else if (mode === 'notification-destroy') {
            this.destroy();
          } else if (mode.endsWith('error')) {
            setImmediate(() =>
              this.emit('error', new Error('simulated response write failure')),
            );
          } else {
            setImmediate(() => this.destroy());
          }
          return false;
        }
        return originalWrite.call(this, chunk, ...args);
      } as never);
    const originalWriteHead = ServerResponse.prototype.writeHead;
    const writeHeadSpy = vi
      .spyOn(ServerResponse.prototype, 'writeHead')
      .mockImplementation(function (...args: any[]) {
        const result = originalWriteHead.apply(this, args as never);
        const headers = args[1] as Record<string, unknown> | undefined;
        if (
          mode === 'remote-head-destroy' &&
          String(
            headers?.['content-type'] ?? this.getHeader('content-type'),
          ).startsWith('application/x-streamed-protobuf')
        ) {
          triggered = true;
          this.destroy();
        }
        return result;
      } as never);
    const originalFlushHeaders = ServerResponse.prototype.flushHeaders;
    const flushHeadersSpy = vi
      .spyOn(ServerResponse.prototype, 'flushHeaders')
      .mockImplementation(function (...args: any[]) {
        const result = originalFlushHeaders.apply(this, args as never);
        if (
          mode === 'search-flush-destroy' &&
          String(this.getHeader('content-type')).startsWith(
            'application/x-ndjson',
          )
        ) {
          triggered = true;
          this.destroy();
        }
        return result;
      } as never);
    try {
      const attempt = async (
        selectedMode: typeof mode,
        path: string,
        init?: RequestInit,
      ): Promise<void> => {
        mode = selectedMode;
        triggered = false;
        try {
          const response = await fetch(`${baseUrl}${path}`, init);
          expect(response.status).toBe(200);
          await response.text().catch(() => undefined);
        } catch {
          // A destroyed response can fail before fetch exposes its headers.
        }
        expect(triggered, selectedMode).toBe(true);
      };
      await attempt(
        'search-destroy',
        `/api/v1/search/metric_names?search%5B%5D=${metricName}`,
      );
      await attempt(
        'search-flush-destroy',
        `/api/v1/search/metric_names?search%5B%5D=${metricName}`,
      );
      await attempt(
        'search-error',
        `/api/v1/search/metric_names?search%5B%5D=${metricName}`,
      );
      await attempt(
        'search-trailer-destroy',
        `/api/v1/search/metric_names?search%5B%5D=${metricName}`,
      );
      await attempt('notification-destroy', '/api/v1/notifications/live');
      const remoteRead = {
        method: 'POST',
        headers: {
          'content-encoding': 'snappy',
          'content-type': 'application/x-protobuf',
        },
        body: encodeRemoteReadRequest(
          [
            {
              start: timestamp - 1,
              end: timestamp + 1,
              matchers: [
                { name: '__name__', operator: '=', value: metricName },
              ],
            },
          ],
          [1, 0],
        ),
      } satisfies RequestInit;
      await attempt('remote-close', '/api/v1/read', remoteRead);
      await attempt('remote-head-destroy', '/api/v1/read', remoteRead);
      await attempt('remote-error', '/api/v1/read', remoteRead);
    } finally {
      writeSpy.mockRestore();
      writeHeadSpy.mockRestore();
      flushHeadersSpy.mockRestore();
    }
  });

  test('normalizes a non-Error failure after response headers are sent', async () => {
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const originalWriteHead = ServerResponse.prototype.writeHead;
    const writeHead = vi
      .spyOn(ServerResponse.prototype, 'writeHead')
      .mockImplementation(function (...args: any[]) {
        try {
          originalWriteHead.apply(this, args as never);
        } catch {
          // The API's inner handler has already written the first
          // response headers.
        }
        throw 'request handler failed after headers';
      } as never);
    const destroy = vi.spyOn(ServerResponse.prototype, 'destroy');
    try {
      await expect(
        fetch(`${baseUrl}/api/v1/status/buildinfo`),
      ).rejects.toThrow();
      expect(
        destroy.mock.calls.map(([error]) =>
          error instanceof Error ? error.message : error,
        ),
      ).toContain('request handler failed after headers');
    } finally {
      destroy.mockRestore();
      writeHead.mockRestore();
    }
  });

  test('returns a web configuration failure before sending headers and ignores late query errors after disconnect', async () => {
    const invalidSnapshot: PrometheusWebConfigSnapshot = {
      revision: 1,
      config: {
        ...defaultPrometheusWebConfig,
        headers: { 'invalid header name': 'value' },
      },
      tlsOptions: undefined,
      watchedFiles: [],
    };
    const setStatus = vi.fn();
    const tracingManager = {
      enabled: true,
      withServerSpan: async (
        _name: string,
        _headers: unknown,
        _attributes: unknown,
        run: (span: {
          setAttribute(key: string, value: string | number | boolean): void;
          setStatus(status: unknown): void;
        }) => Promise<void>,
      ) => run({ setAttribute: () => undefined, setStatus }),
    } as unknown as PrometheusHttpServerOptions['tracingManager'];
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webConfigManager: {
        snapshot: invalidSnapshot,
        refreshIfChanged: async () => invalidSnapshot,
      } as unknown as PrometheusHttpServerOptions['webConfigManager'],
      tracingManager,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    const failedHeaders = await fetch(`${baseUrl}/api/v1/status/buildinfo`);
    expect(failedHeaders.status).toBe(500);
    expect(await failedHeaders.text()).toContain(
      'Web configuration or request handling failed',
    );
    expect(setStatus).toHaveBeenCalledWith({ code: 2 });

    if (server) {
      await closeHttpServer(server);
    }
    let evaluationStarted!: () => void;
    let rejectEvaluation!: (error: Error) => void;
    const started = new Promise<void>((resolve) => {
      evaluationStarted = resolve;
    });
    const queryEngine = new PromQLQueryEngine(database);
    let querySignal!: AbortSignal;
    vi.spyOn(queryEngine, 'evaluateAsync').mockImplementation(
      (_query, _timestamp, options) =>
        new Promise((_, reject) => {
          querySignal = options?.signal as AbortSignal;
          rejectEvaluation = reject;
          evaluationStarted();
        }),
    );
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const queryAddress = server.address();
    if (!queryAddress || typeof queryAddress === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    const outgoing = httpRequest(
      `http://127.0.0.1:${queryAddress.port}/api/v1/query?query=vector%281%29`,
    );
    outgoing.on('error', () => undefined);
    outgoing.end();
    await started;
    outgoing.destroy();
    await new Promise<void>((resolve) => {
      if (querySignal.aborted) {
        resolve();
      } else {
        querySignal.addEventListener('abort', () => resolve(), { once: true });
      }
    });
    rejectEvaluation(new Error('query failed after client disconnect'));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  test('cleans up request handling when responses are aborted, destroyed, or fail after headers', async () => {
    const snapshot: PrometheusWebConfigSnapshot = {
      revision: 1,
      config: {
        ...defaultPrometheusWebConfig,
        headers: { 'x-lifecycle-failure': 'enabled' },
      },
      tlsOptions: undefined,
      watchedFiles: [],
    };
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webConfigManager: {
        snapshot,
        refreshIfChanged: async () => snapshot,
      } as unknown as PrometheusHttpServerOptions['webConfigManager'],
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    server.prependListener('request', (request) => {
      if (request.url === '/aborted') {
        Object.defineProperty(request, 'aborted', {
          configurable: true,
          value: true,
        });
      }
    });

    const originalSetHeader = ServerResponse.prototype.setHeader;
    let mode: 'destroy' | 'after-headers' = 'destroy';
    const setHeaderSpy = vi
      .spyOn(ServerResponse.prototype, 'setHeader')
      .mockImplementation(function (name: any, value: any) {
        if (String(name).toLowerCase() === 'x-lifecycle-failure') {
          if (mode === 'after-headers') {
            originalSetHeader.call(this, name, value);
            this.writeHead(200);
            throw new Error('header observer failed after headers');
          }
          this.destroy();
          throw new Error('header observer failed after destroy');
        }
        return originalSetHeader.call(this, name, value);
      } as never);
    const expectClosed = async (path: string): Promise<void> => {
      try {
        const response = await fetch(`${baseUrl}${path}`);
        await response.arrayBuffer();
        throw new Error(
          `${path} unexpectedly completed with HTTP ${response.status}`,
        );
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('/')) {
          throw error;
        }
      }
    };
    try {
      await expectClosed('/aborted');
      await expectClosed('/destroyed');
      mode = 'after-headers';
      await expectClosed('/after-headers');
    } finally {
      setHeaderSpy.mockRestore();
    }
  });

  test('handles query cost estimation warnings, deadlines, timeouts, and client aborts', async () => {
    const queryEngine = new PromQLQueryEngine(database, {
      enableQueryCost: true,
    });
    const estimate = vi
      .spyOn(queryEngine, 'estimateQueryCostAsync')
      .mockRejectedValue('estimate failed');
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const warning = await fetch(
      `${baseUrl}/api/v1/query?query=vector%281%29&cost=true`,
    );
    expect(warning.status).toBe(200);
    expect((await warning.json()).warnings).toContain(
      'Cost estimation could not be completed: estimate failed',
    );

    const zeroDeadline = vi
      .spyOn(queryEngine, 'getQueryDurationLimit')
      .mockReturnValue(0);
    const deadline = await fetch(
      `${baseUrl}/api/v1/query?query=vector%281%29&cost=true`,
    );
    expect(deadline.status).toBe(503);
    expect((await deadline.json()).errorType).toBe('timeout');
    zeroDeadline.mockRestore();

    estimate.mockRejectedValue(new PromQLQueryTimeoutError(1));
    const timedOutEstimate = await fetch(
      `${baseUrl}/api/v1/query?query=vector%281%29&cost=true`,
    );
    expect(timedOutEstimate.status).toBe(503);

    let signalStarted!: () => void;
    let rejectEstimate!: (error: Error) => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    estimate.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectEstimate = reject;
          signalStarted();
        }),
    );
    const outgoing = httpRequest(
      `${baseUrl}/api/v1/query?query=vector%281%29&cost=true`,
    );
    outgoing.on('error', () => undefined);
    outgoing.end();
    await started;
    outgoing.destroy();
    rejectEstimate(new Error('estimation aborted'));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  test('serializes matrices and native histograms and serves metadata-aware search through traced requests', async () => {
    const timestamp = Date.now();
    const upLabels = normalizeLabels([
      { name: '__name__', value: 'up' },
      { name: 'job', value: 'api' },
    ]);
    const histogramLabels = normalizeLabels([
      { name: '__name__', value: 'http_latency_seconds' },
      { name: 'job', value: 'api' },
    ]);
    const metadata = [
      createMetricMetadata({
        metricFamilyName: 'http_requests',
        type: 'counter',
        help: 'Request count',
        unit: 'requests',
      }),
      createMetricMetadata({
        metricFamilyName: 'http_latency_seconds',
        type: 'histogram',
        help: 'Latency',
        unit: 'seconds',
      }),
    ];
    await database.appendWithData(
      [
        createSample({ labels: upLabels, timestamp, value: 1 }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'http_requests_total' },
          ]),
          timestamp,
          value: 7,
        }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'http_latency_seconds_bucket' },
            { name: 'le', value: '+Inf' },
          ]),
          timestamp,
          value: 4,
        }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'http_latency_seconds_sum' },
          ]),
          timestamp,
          value: 2,
        }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'http_latency_seconds_count' },
          ]),
          timestamp,
          value: 4,
        }),
        createNativeHistogramSample({
          labels: histogramLabels,
          timestamp,
          histogram: {
            representation: 'integer',
            schema: 0,
            count: 4n,
            sum: 2,
            zeroCount: 1n,
            zeroThreshold: 0.5,
            positiveSpans: [{ offset: 0, length: 1 }],
            negativeSpans: [],
            positiveDeltas: [3n],
            negativeDeltas: [],
            customValues: [],
            counterResetHint: 'unknown',
          },
        }),
      ],
      [],
      metadata,
    );

    const targetLabels = upLabels;
    const scrapeManager = {
      getMetrics: () => ({
        pools: [{ jobName: 'api', targetLimit: 0, targets: 1 }],
        exceededTargetLimitTotal: 0,
        exceededNativeHistogramBucketLimitTotal: 0,
        startTimestampSynthesisOutOfOrderTotal: 0,
        scrapeFailureLogEnabled: false,
        scrapeFailureLogFailuresTotal: 0,
      }),
      getScrapeConfig: () => undefined,
      getScrapeConfigSource: () => undefined,
      getTargets: () => [],
      getTargetsAsync: async () => [],
      getDroppedTargets: () => [],
      getTargetMetadata: () => [{ targetLabels, metadata }],
    } as unknown as PrometheusHttpServerOptions['scrapeManager'];
    const spans: Array<{
      name: string;
      attributes: Record<string, string | number | boolean>;
    }> = [];
    const tracingManager = {
      enabled: true,
      withServerSpan: async (
        name: string,
        _headers: unknown,
        attributes: Record<string, string | number | boolean>,
        run: (span: {
          setAttribute(key: string, value: string | number | boolean): void;
          setStatus(status: unknown): void;
        }) => Promise<void>,
      ) => {
        const span = { name, attributes };
        spans.push(span);
        await run({
          setAttribute: (key, value) => {
            span.attributes[key] = value;
          },
          setStatus: () => undefined,
        });
      },
    } as unknown as PrometheusHttpServerOptions['tracingManager'];
    const queryEngine = new PromQLQueryEngine(database, {
      enableSearchApi: true,
    });
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager,
      config: parsePrometheusConfig({
        scrape_configs: [{ job_name: 'api', scrape_interval: '30s' }],
      }),
      tracingManager,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    const time = (timestamp / 1_000).toString();

    const instant = await fetch(
      `${baseUrl}/api/v1/query?query=http_latency_seconds&time=${time}`,
    );
    const instantBody = (await instant.json()) as {
      data: {
        resultType: string;
        result: Array<{
          histogram?: [number, { count: string; buckets: unknown[] }];
        }>;
      };
    };
    expect(instantBody.data.resultType).toBe('vector');
    expect(instantBody.data.result[0]?.histogram?.[1]).toMatchObject({
      count: '4',
      buckets: expect.any(Array),
    });
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/query?query=http_latency_secon' +
            'ds&time=' +
            `${time}` +
            '&timeout=10s',
        )
      ).status,
    ).toBe(200);

    const matrix = await fetch(
      `${baseUrl}/api/v1/query?query=http_latency_seconds%5B1m%5D&time=${time}`,
    );
    const matrixBody = (await matrix.json()) as {
      data: { resultType: string; result: Array<{ histograms?: unknown[] }> };
    };
    expect(matrixBody.data.resultType).toBe('matrix');
    expect(matrixBody.data.result[0]?.histograms).toHaveLength(1);

    const formQuery = await fetch(`${baseUrl}/api/v1/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ query: 'up', time }).toString(),
    });
    expect(formQuery.status).toBe(200);
    expect(
      (
        (await formQuery.json()) as {
          data: { result: Array<{ value: [number, string] }> };
        }
      ).data.result[0]?.value,
    ).toEqual([Number(time), '1']);

    const metadataSearch = await fetch(
      `${baseUrl}` +
        '/api/v1/search/metric_names?search%5B%' +
        '5D=http_latency_seconds&include_metada' +
        'ta=true',
    );
    const metadataLines = (await metadataSearch.text())
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { results?: Array<Record<string, unknown>> },
      );
    expect(metadataLines.flatMap((line) => line.results ?? [])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'http_latency_seconds',
          type: 'histogram',
          help: 'Latency',
          unit: 'seconds',
        }),
        expect.objectContaining({
          name: 'http_latency_seconds_bucket',
          type: 'histogram',
        }),
        expect.objectContaining({
          name: 'http_latency_seconds_sum',
          type: 'histogram',
        }),
        expect.objectContaining({
          name: 'http_latency_seconds_count',
          type: 'histogram',
        }),
      ]),
    );

    const labelsResponse = await fetch(
      `${baseUrl}` +
        '/api/v1/labels?match%5B%5D=up&match%5B' +
        '%5D=http_latency_seconds',
    );
    expect(labelsResponse.status).toBe(200);
    expect(
      ((await labelsResponse.json()) as { data: string[] }).data,
    ).toContain('job');
    expect(
      (
        await fetch(
          `${baseUrl}` +
            '/api/v1/metadata?metric=http_latency_s' +
            'econds&limit=1&limit_per_metric=1',
        )
      ).status,
    ).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/targets?state=active`)).status).toBe(
      200,
    );
    expect(
      (await fetch(`${baseUrl}/api/v1/targets?state=dropped`)).status,
    ).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/scrape_pools`)).status).toBe(200);
    expect(spans.length).toBeGreaterThan(0);
    expect(
      spans.every(
        ({ attributes }) =>
          typeof attributes['http.response.status_code'] === 'number',
      ),
    ).toBe(true);
  });

  test('refreshes web configuration, limits requests, and applies origin-aware CORS', async () => {
    const firstSnapshot = {
      revision: 1,
      config: {
        ...defaultPrometheusWebConfig,
        headers: { 'x-web-config-revision': 'first' },
        rateLimit: { intervalMs: 60_000, burst: 1 },
      },
      tlsOptions: undefined,
      watchedFiles: [],
    } as const;
    let committedSnapshot: PrometheusWebConfigSnapshot = firstSnapshot;
    let candidateSnapshot: PrometheusWebConfigSnapshot = firstSnapshot;
    const refreshIfChanged = vi.fn(
      async (
        validate: (
          previous: PrometheusWebConfigSnapshot,
          next: PrometheusWebConfigSnapshot,
        ) => void,
      ) => {
        validate(committedSnapshot, candidateSnapshot);
        committedSnapshot = candidateSnapshot;
        return candidateSnapshot;
      },
    );
    const onWebConfigReloadError = vi.fn();
    const webConfigManager = {
      path: undefined,
      get snapshot() {
        return committedSnapshot;
      },
      refreshIfChanged,
    } as unknown as PrometheusHttpServerOptions['webConfigManager'];
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webConfigManager,
      webCorsOrigin: 'https://allowed\\.example',
      onWebConfigReloadError,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const allowedOrigin = { origin: 'https://allowed.example' };
    const preflight = await fetch(`${baseUrl}/api/v1/status/buildinfo`, {
      method: 'OPTIONS',
      headers: allowedOrigin,
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(
      'https://allowed.example',
    );
    expect(preflight.headers.get('vary')).toBe('Origin');
    expect(preflight.headers.get('x-web-config-revision')).toBe('first');

    const firstRequest = await fetch(`${baseUrl}/api/v1/status/buildinfo`, {
      headers: allowedOrigin,
    });
    expect(firstRequest.status).toBe(200);
    expect(firstRequest.headers.get('access-control-allow-origin')).toBe(
      'https://allowed.example',
    );
    const limitedRequest = await fetch(`${baseUrl}/api/v1/status/buildinfo`, {
      headers: { origin: 'https://blocked.example' },
    });
    expect(limitedRequest.status).toBe(429);
    expect(
      Number(limitedRequest.headers.get('retry-after')),
    ).toBeGreaterThanOrEqual(1);
    expect(
      limitedRequest.headers.get('access-control-allow-origin'),
    ).toBeNull();

    candidateSnapshot = {
      ...firstSnapshot,
      revision: 2,
      config: {
        ...firstSnapshot.config,
        rateLimit: { intervalMs: 30_000, burst: 2 },
      },
    };
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      429,
    );

    candidateSnapshot = {
      ...firstSnapshot,
      revision: 3,
      config: { ...firstSnapshot.config, tlsEnabled: true },
      tlsOptions: { cert: Buffer.from('unused'), key: Buffer.from('unused') },
    };
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      429,
    );
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      429,
    );
    expect(onWebConfigReloadError).toHaveBeenCalledTimes(1);

    candidateSnapshot = {
      ...firstSnapshot,
      revision: 3,
      tlsOptions: { cert: Buffer.from('unused'), key: Buffer.from('unused') },
    };
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      429,
    );
    candidateSnapshot = firstSnapshot;
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      429,
    );
    candidateSnapshot = {
      ...firstSnapshot,
      revision: 3,
      config: {
        ...firstSnapshot.config,
        headers: { 'x-web-config-revision': 'third' },
        rateLimit: { intervalMs: 0, burst: 0 },
      },
    };
    const refreshedRequest = await fetch(`${baseUrl}/api/v1/status/buildinfo`);
    expect(refreshedRequest.status).toBe(200);
    expect(refreshedRequest.headers.get('x-web-config-revision')).toBe('third');
    expect(refreshIfChanged).toHaveBeenCalled();
  });

  test('starts and closes every configured listener and rejects mismatched address lists', async () => {
    const addresses = [
      { host: '127.0.0.1', port: 0 },
      { host: '127.0.0.1', port: 0 },
    ] as const;
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      listenAddresses: addresses,
    });
    await expect(listen(server, addresses[0])).rejects.toThrow(
      'has 2 listener(s), but 1 address(es) were supplied',
    );
    await expect(
      listen(server, [addresses[0], { host: '127.0.0.1', port: 70_000 }]),
    ).rejects.toThrow();
    await listen(server, addresses);
    expect(server.listening).toBe(true);
    await closeHttpServer(server);
    expect(server.listening).toBe(false);
  });

  test('reports failures while closing multiple listener groups with and without callbacks', async () => {
    const originalClose = HttpServer.prototype.close;
    let closeCount = 0;
    const closeSpy = vi
      .spyOn(HttpServer.prototype, 'close')
      .mockImplementation(function (callback?: (error?: Error) => void) {
        closeCount += 1;
        const failThisClose = closeCount === 2 || closeCount === 4;
        return originalClose.call(this, (error?: Error) =>
          callback?.(
            failThisClose
              ? new Error('simulated listener close failure')
              : error,
          ),
        );
      } as never);
    const options = {
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      listenAddresses: [
        { host: '127.0.0.1', port: 0 },
        { host: '127.0.0.1', port: 0 },
      ],
    } satisfies PrometheusHttpServerOptions;
    try {
      server = createPrometheusHttpServer(options);
      await listen(server, options.listenAddresses);
      await expect(closeHttpServer(server)).rejects.toThrow(
        'simulated listener close failure',
      );

      server = createPrometheusHttpServer(options);
      await listen(server, options.listenAddresses);
      const closeFailure = new Promise<Error>((resolve) =>
        server!.once('error', resolve),
      );
      server.close();
      await expect(closeFailure).resolves.toMatchObject({
        message: 'simulated listener close failure',
      });

      server = createPrometheusHttpServer(options);
      await listen(server, options.listenAddresses);
      const closed = new Promise<void>((resolve) =>
        server!.once('close', resolve),
      );
      server.close();
      await closed;
    } finally {
      closeSpy.mockRestore();
    }
  });

  test('coalesces concurrent web config refreshes and reports repeated failures once', async () => {
    const snapshot: PrometheusWebConfigSnapshot = {
      revision: 1,
      config: {
        ...defaultPrometheusWebConfig,
        headers: { 'x-refresh-revision': 'one' },
      },
      tlsOptions: undefined,
      watchedFiles: [],
    };
    let mode: 'wait' | 'fail' | 'success' = 'wait';
    let releaseRefresh!: () => void;
    let signalRefreshStarted!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refreshStarted = new Promise<void>((resolve) => {
      signalRefreshStarted = resolve;
    });
    const refreshIfChanged = vi.fn(async () => {
      if (mode === 'wait') {
        signalRefreshStarted();
        await refreshGate;
      }
      if (mode === 'fail') {
        throw 'temporary web config failure';
      }
      return snapshot;
    });
    const onWebConfigReloadError = vi.fn();
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      listenAddresses: [
        { host: '127.0.0.1', port: 0 },
        { host: '127.0.0.1', port: 0 },
      ],
      webConfigManager: {
        path: undefined,
        snapshot,
        refreshIfChanged,
      } as unknown as PrometheusHttpServerOptions['webConfigManager'],
      onWebConfigReloadError,
    });
    await listen(server, [
      { host: '127.0.0.1', port: 0 },
      { host: '127.0.0.1', port: 0 },
    ]);
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    let requestCount = 0;
    let signalBothRequests!: () => void;
    const bothRequestsArrived = new Promise<void>((resolve) => {
      signalBothRequests = resolve;
    });
    server.prependListener('request', () => {
      requestCount += 1;
      if (requestCount === 2) {
        signalBothRequests();
      }
    });
    const firstRequest = fetch(`${baseUrl}/api/v1/status/buildinfo`);
    await refreshStarted;
    const secondRequest = fetch(`${baseUrl}/api/v1/status/buildinfo`);
    await bothRequestsArrived;
    expect(refreshIfChanged).toHaveBeenCalledTimes(1);
    releaseRefresh();
    const [firstResponse, secondResponse] = await Promise.all([
      firstRequest,
      secondRequest,
    ]);
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    mode = 'fail';
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      200,
    );
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      200,
    );
    expect(onWebConfigReloadError).toHaveBeenCalledTimes(1);
    expect(onWebConfigReloadError.mock.calls[0]?.[0]).toMatchObject({
      message: 'temporary web config failure',
    });
    mode = 'success';
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      200,
    );
    mode = 'fail';
    expect((await fetch(`${baseUrl}/api/v1/status/buildinfo`)).status).toBe(
      200,
    );
    expect(onWebConfigReloadError).toHaveBeenCalledTimes(2);
  });

  test('refreshes path-backed web configuration on its timer and stops after close', async () => {
    const snapshot: PrometheusWebConfigSnapshot = {
      revision: 1,
      config: defaultPrometheusWebConfig,
      tlsOptions: undefined,
      watchedFiles: [],
    };
    const refreshIfChanged = vi.fn(async () => {
      throw new Error('configuration refresh failed');
    });
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      listenAddresses: [
        { host: '127.0.0.1', port: 0 },
        { host: '127.0.0.1', port: 0 },
      ],
      webConfigManager: {
        path: '/virtual/web-config.yml',
        snapshot,
        refreshIfChanged,
      } as unknown as PrometheusHttpServerOptions['webConfigManager'],
      onWebConfigReloadError: () => {
        throw new Error('reload error observer failed');
      },
    });
    await listen(server, [
      { host: '127.0.0.1', port: 0 },
      { host: '127.0.0.1', port: 0 },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(refreshIfChanged).toHaveBeenCalled();
    const callsAtClose = refreshIfChanged.mock.calls.length;
    await closeHttpServer(server);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(refreshIfChanged).toHaveBeenCalledTimes(callsAtClose);
  });

  test('reports listen errors from the server error event', async () => {
    const blocker = createNetServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const address = blocker.address();
    if (!address || typeof address === 'string') {
      throw new Error('Port blocker did not bind a TCP address');
    }
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
    });
    try {
      await expect(
        listen(server, { host: '127.0.0.1', port: address.port }),
      ).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await new Promise<void>((resolve, reject) =>
        blocker.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test('serves API requests over HTTP/2 when enabled by web configuration', async () => {
    const tlsOptions: NonNullable<PrometheusWebConfigSnapshot['tlsOptions']> = {
      cert: await readFile(
        join(process.cwd(), 'test/fixtures/web-config-test-cert.pem'),
      ),
      key: await readFile(
        join(process.cwd(), 'test/fixtures/web-config-test-key.pem'),
      ),
      minVersion: 'TLSv1.2',
      requestCert: false,
      rejectUnauthorized: false,
    };
    const snapshot: PrometheusWebConfigSnapshot = {
      revision: 1,
      config: { ...defaultPrometheusWebConfig, tlsEnabled: true, http2: true },
      tlsOptions,
      watchedFiles: [],
    };
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webConfigManager: {
        snapshot,
        refreshIfChanged: async () => snapshot,
      } as unknown as PrometheusHttpServerOptions['webConfigManager'],
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTPS server did not bind a TCP address');
    }
    const client = http2Connect(`https://127.0.0.1:${address.port}`, {
      rejectUnauthorized: false,
    });
    try {
      const response = await new Promise<
        Readonly<{ status: number; body: string }>
      >((resolve, reject) => {
        const request = client.request({
          ':path': '/api/v1/status/buildinfo',
          ':method': 'GET',
        });
        const chunks: Buffer[] = [];
        let status = 0;
        request.once('response', (headers) => {
          status = Number(headers[':status'] ?? 0);
        });
        request.on('data', (chunk: Buffer | string) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        request.once('end', () =>
          resolve({ status, body: Buffer.concat(chunks).toString('utf8') }),
        );
        request.once('error', reject);
        request.end();
      });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body).data.version).toBeDefined();

      const eventStream = await new Promise<
        Readonly<{ status: number; body: string }>
      >((resolve, reject) => {
        const request = client.request({
          ':path': '/api/v1/notifications/live',
          ':method': 'GET',
        });
        let status = 0;
        request.once('response', (headers) => {
          status = Number(headers[':status'] ?? 0);
        });
        request.once('data', (chunk: Buffer | string) => {
          resolve({
            status,
            body: Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk,
          });
          request.close();
        });
        request.once('error', reject);
        request.end();
      });
      expect(eventStream.status).toBe(200);
      expect(eventStream.body).toContain(': connected');
    } finally {
      client.close();
    }
  });

  test('serves HTTPS requests and refreshes the active TLS context', async () => {
    const tlsOptions: NonNullable<PrometheusWebConfigSnapshot['tlsOptions']> = {
      cert: await readFile(
        join(process.cwd(), 'test/fixtures/web-config-test-cert.pem'),
      ),
      key: await readFile(
        join(process.cwd(), 'test/fixtures/web-config-test-key.pem'),
      ),
      minVersion: 'TLSv1.2',
      requestCert: false,
      rejectUnauthorized: false,
    };
    const initialSnapshot: PrometheusWebConfigSnapshot = {
      revision: 0,
      config: { ...defaultPrometheusWebConfig, tlsEnabled: true, http2: false },
      tlsOptions,
      watchedFiles: [],
    };
    let refreshedSnapshot = initialSnapshot;
    const onWebConfigReloadError = vi.fn();
    const webConfigManager = {
      snapshot: initialSnapshot,
      refreshIfChanged: async (
        validate: (
          previous: PrometheusWebConfigSnapshot,
          next: PrometheusWebConfigSnapshot,
        ) => void,
      ) => {
        validate(initialSnapshot, refreshedSnapshot);
        return refreshedSnapshot;
      },
    } as unknown as NonNullable<
      PrometheusHttpServerOptions['webConfigManager']
    >;
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webConfigManager,
      onWebConfigReloadError,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTPS server did not bind a TCP address');
    }
    const getStatus = async (): Promise<number> =>
      new Promise((resolve, reject) => {
        const request = httpsRequest(
          `https://127.0.0.1:${address.port}/api/v1/status/buildinfo`,
          {
            rejectUnauthorized: false,
          },
          (response) => {
            response.resume();
            response.once('end', () => resolve(response.statusCode ?? 0));
          },
        );
        request.once('error', reject);
        request.end();
      });

    expect(await getStatus()).toBe(200);
    refreshedSnapshot = {
      ...initialSnapshot,
      revision: 1,
      tlsOptions: {
        ...tlsOptions,
        cert: Buffer.from(tlsOptions.cert),
        key: Buffer.from(tlsOptions.key),
      },
    };
    expect(await getStatus()).toBe(200);
    refreshedSnapshot = {
      ...refreshedSnapshot,
      revision: 2,
      tlsOptions: { ...refreshedSnapshot.tlsOptions, maxVersion: 'TLSv1.3' },
    };
    expect(await getStatus()).toBe(200);
    refreshedSnapshot = {
      ...refreshedSnapshot,
      revision: 3,
      tlsOptions: {
        ...refreshedSnapshot.tlsOptions,
        cert: Buffer.from(refreshedSnapshot.tlsOptions.cert),
        requestCert: undefined,
        rejectUnauthorized: undefined,
      },
    };
    expect(await getStatus()).toBe(200);
    const lastSuccessfulSnapshot = refreshedSnapshot;
    const setSecureContext = vi
      .spyOn(server as any, 'setSecureContext')
      .mockImplementation(() => {
        throw new Error('TLS context reload failed');
      });
    try {
      refreshedSnapshot = {
        ...lastSuccessfulSnapshot,
        revision: 4,
        tlsOptions: {
          ...lastSuccessfulSnapshot.tlsOptions,
          maxVersion: 'TLSv1.2',
        },
      };
      expect(await getStatus()).toBe(200);
      expect(await getStatus()).toBe(200);
      expect(onWebConfigReloadError).toHaveBeenCalledTimes(1);
    } finally {
      setSecureContext.mockRestore();
    }
    refreshedSnapshot = lastSuccessfulSnapshot;
    expect(await getStatus()).toBe(200);
    refreshedSnapshot = {
      ...lastSuccessfulSnapshot,
      revision: 5,
      config: {
        ...lastSuccessfulSnapshot.config,
        http2: !lastSuccessfulSnapshot.config.http2,
      },
    };
    expect(await getStatus()).toBe(200);
    expect(onWebConfigReloadError).toHaveBeenCalledTimes(2);
    refreshedSnapshot = {
      ...lastSuccessfulSnapshot,
      revision: 6,
      config: initialSnapshot.config,
      tlsOptions: undefined,
    };
    expect(await getStatus()).toBe(200);
    expect(onWebConfigReloadError).toHaveBeenCalledTimes(3);
  });

  test('enforces TLS client certificate checks for secure connections and HTTP requests', async () => {
    const tlsOptions: NonNullable<PrometheusWebConfigSnapshot['tlsOptions']> = {
      cert: await readFile(
        join(process.cwd(), 'test/fixtures/web-config-test-cert.pem'),
      ),
      key: await readFile(
        join(process.cwd(), 'test/fixtures/web-config-test-key.pem'),
      ),
      minVersion: 'TLSv1.2',
      requestCert: false,
      rejectUnauthorized: false,
    };
    const snapshot: PrometheusWebConfigSnapshot = {
      revision: 1,
      config: {
        ...defaultPrometheusWebConfig,
        tlsEnabled: true,
        clientAllowedSans: ['expected.example'],
      },
      tlsOptions,
      watchedFiles: [],
    };
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webConfigManager: {
        snapshot,
        refreshIfChanged: async () => snapshot,
      } as unknown as PrometheusHttpServerOptions['webConfigManager'],
    });
    const socket = Object.assign(new EventEmitter(), {
      authorized: false,
      destroy: vi.fn(),
      getPeerCertificate: () => ({}),
    });
    const secureConnectionListener = (server as any)
      .listeners('secureConnection')
      .at(-1) as (value: unknown) => void;
    secureConnectionListener(socket);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(socket.destroy).toHaveBeenCalledOnce();

    socket.destroy.mockClear();
    const request = Object.assign(new EventEmitter(), {
      aborted: false,
      headers: {},
      httpVersion: '1.1',
      httpVersionMajor: 1,
      method: 'GET',
      resume: vi.fn(),
      socket,
      url: '/api/v1/status/buildinfo',
    });
    const response = Object.assign(new EventEmitter(), {
      destroyed: false,
      headersSent: false,
      writableEnded: false,
    });
    (server as any).emit('request', request, response);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(request.resume).toHaveBeenCalledOnce();
    expect(socket.destroy).toHaveBeenCalledOnce();
  });

  test('merges response Vary headers and selects the first origin header value', async () => {
    const firstSnapshot: PrometheusWebConfigSnapshot = {
      revision: 1,
      config: {
        ...defaultPrometheusWebConfig,
        headers: { vary: ['Accept', 'Origin'] as unknown as string },
      },
      tlsOptions: undefined,
      watchedFiles: [],
    };
    let currentSnapshot = firstSnapshot;
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webConfigManager: {
        snapshot: firstSnapshot,
        refreshIfChanged: async () => currentSnapshot,
      } as unknown as PrometheusHttpServerOptions['webConfigManager'],
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const existingOrigin = await fetch(`${baseUrl}/api/v1/status/buildinfo`, {
      headers: { origin: 'https://first.example' },
    });
    expect(existingOrigin.headers.get('vary')).toContain('Accept');
    expect(existingOrigin.headers.get('vary')).toContain('Origin');
    expect(existingOrigin.headers.get('access-control-allow-origin')).toBe('*');

    currentSnapshot = {
      ...firstSnapshot,
      revision: 2,
      config: { ...firstSnapshot.config, headers: { vary: '*' } },
    };
    const httpServer = server;
    const listeners = httpServer.listeners('request');
    const forwardingListener = (
      request: import('node:http').IncomingMessage,
      response: ServerResponse,
    ): void => {
      if (request.url === '/api/v1/status/buildinfo') {
        request.headers.origin = [
          'https://first.example',
          'https://ignored.example',
        ];
      }
      for (const listener of listeners) {
        (listener as typeof forwardingListener)(request, response);
      }
    };
    httpServer.removeAllListeners('request');
    httpServer.on('request', forwardingListener);
    try {
      const firstArrayOrigin = await fetch(
        `${baseUrl}/api/v1/status/buildinfo`,
      );
      expect(firstArrayOrigin.headers.get('vary')).toBe('*');
      expect(firstArrayOrigin.headers.get('access-control-allow-origin')).toBe(
        '*',
      );
    } finally {
      httpServer.removeAllListeners('request');
      for (const listener of listeners) {
        httpServer.on('request', listener as typeof forwardingListener);
      }
    }
  });

  test('caches active metadata and maps Prometheus metric family suffixes', async () => {
    const families = [
      {
        name: 'telemetry_counter',
        type: 'counter' as const,
        names: ['telemetry_counter', 'telemetry_counter_total'],
      },
      {
        name: 'telemetry_hist',
        type: 'histogram' as const,
        names: [
          'telemetry_hist_bucket',
          'telemetry_hist_sum',
          'telemetry_hist_count',
        ],
      },
      {
        name: 'telemetry_gauge',
        type: 'gaugehistogram' as const,
        names: [
          'telemetry_gauge_bucket',
          'telemetry_gauge_gsum',
          'telemetry_gauge_gcount',
        ],
      },
      {
        name: 'telemetry_summary',
        type: 'summary' as const,
        names: ['telemetry_summary_sum', 'telemetry_summary_count'],
      },
      {
        name: 'telemetry_build',
        type: 'info' as const,
        names: ['telemetry_build', 'telemetry_build_info'],
      },
      {
        name: 'telemetry_total',
        type: 'counter' as const,
        names: ['telemetry_total_total'],
      },
      {
        name: 'telemetry_info',
        type: 'info' as const,
        names: ['telemetry_info_info'],
      },
    ];
    const metadata = families.map(({ name, type }) =>
      createMetricMetadata({
        metricFamilyName: name,
        type,
        help: `${name} help`,
        unit: 'units',
      }),
    );
    metadata.push(
      createMetricMetadata({
        metricFamilyName: 'telemetry_counter',
        type: 'counter',
        help: 'duplicate type help',
        unit: 'other',
      }),
    );
    metadata.push(
      createMetricMetadata({
        metricFamilyName: 'telemetry_counter',
        type: 'gauge',
        help: 'gauge variant',
        unit: '',
      }),
    );
    const scrapeManager = {
      getMetrics: () => ({ pools: [] }),
      getTargetMetadata: vi.fn(() => [
        { targetLabels: normalizeLabels([]), metadata },
      ]),
    } as unknown as PrometheusHttpServerOptions['scrapeManager'];
    const now = Date.now();
    const names = families.flatMap(({ names: metricNames }) => metricNames);
    await database.append(
      names.map((name) =>
        createSample({
          labels: normalizeLabels([{ name: '__name__', value: name }]),
          timestamp: now,
          value: 1,
        }),
      ),
    );
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableSearchApi: true }),
      scrapeManager,
      config: parsePrometheusConfig({}),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const readMetadata = async () => {
      const response = await fetch(
        `${baseUrl}` +
          '/api/v1/search/metric_names?search%5B%' +
          '5D=telemetry&include_metadata=true&lim' +
          'it=50',
      );
      expect(response.status).toBe(200);
      const rows = (await response.text())
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as { results?: Array<Record<string, string>> },
        );
      return rows.flatMap(({ results }) => results ?? []);
    };
    const firstRead = await readMetadata();
    expect(await readMetadata()).toEqual(firstRead);
    expect(scrapeManager.getTargetMetadata).toHaveBeenCalledTimes(1);
    const byName = new Map(firstRead.map((entry) => [entry.name, entry]));
    expect(byName.get('telemetry_counter_total')).toMatchObject({
      type: 'counter',
      help: 'telemetry_counter help',
    });
    expect(byName.get('telemetry_hist_bucket')?.type).toBe('histogram');
    expect(byName.get('telemetry_gauge_gsum')?.type).toBe('gaugehistogram');
    expect(byName.get('telemetry_gauge_gcount')?.type).toBe('gaugehistogram');
    expect(byName.get('telemetry_summary_sum')?.type).toBe('summary');
    expect(byName.get('telemetry_summary_count')?.type).toBe('summary');
    expect(byName.get('telemetry_build_info')?.type).toBe('info');
    expect(byName.get('telemetry_total_total')?.type).toBeUndefined();
    expect(byName.get('telemetry_info_info')?.type).toBeUndefined();
  });

  test('omits cursors for empty or invalid UTF-8 search values with explicit warnings', async () => {
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableSearchApi: true }),
      config: parsePrometheusConfig({}),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    const iterator = vi.spyOn(database, 'iterateSearchLabelValues');
    const readTrailer = async () => {
      const response = await fetch(
        `${baseUrl}/api/v1/search/label_values?label=message&limit=1`,
      );
      expect(response.status).toBe(200);
      const lines = (await response.text())
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              warnings?: string[];
              next_cursor?: string;
            },
        );
      return lines.at(-1);
    };
    try {
      iterator.mockImplementation(function* () {
        yield '';
        yield 'value';
      });
      const emptyValueTrailer = await readTrailer();
      expect(emptyValueTrailer?.next_cursor).toBeUndefined();
      expect(emptyValueTrailer?.warnings).toContain(
        'A next_cursor could not be created because the last result is empty.',
      );

      iterator.mockImplementation(function* () {
        yield '\ud800';
        yield '\udfff';
      });
      const invalidTextTrailer = await readTrailer();
      expect(invalidTextTrailer?.next_cursor).toBeUndefined();
      expect(invalidTextTrailer?.warnings?.[0]).toContain(
        'contains invalid text',
      );

      iterator.mockImplementation(function* () {
        yield 'a'.repeat(20_000);
        yield 'b';
      });
      const oversizedCursorTrailer = await readTrailer();
      expect(oversizedCursorTrailer?.next_cursor).toBeUndefined();
      expect(oversizedCursorTrailer?.warnings?.[0]).toContain(
        'exceeds the 16384-character limit',
      );

      iterator.mockImplementation(function* () {
        yield 'zebra';
        yield 'alpha';
        yield 'delta';
        yield 'omega';
      });
      const heapSearch = await fetch(
        `${baseUrl}/api/v1/search/metric_names?limit=2`,
      );
      expect(heapSearch.status).toBe(200);
      const heapLines = (await heapSearch.text())
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              results?: Array<{ name: string }>;
              next_cursor?: string;
            },
        );
      expect(heapLines[0]?.results?.map(({ name }) => name)).toEqual([
        'alpha',
        'delta',
      ]);
      expect(heapLines.at(-1)?.next_cursor).toBeDefined();
    } finally {
      iterator.mockRestore();
    }
  });

  test('traces requests with missing socket metadata and applies protocol defaults', async () => {
    const spans: Array<{
      name: string;
      attributes: Record<string, string | number | boolean>;
    }> = [];
    const tracingManager = {
      enabled: true,
      withServerSpan: async (
        name: string,
        _headers: unknown,
        attributes: Record<string, string | number | boolean>,
        run: (span: {
          setAttribute(key: string, value: string | number | boolean): void;
          setStatus(status: unknown): void;
        }) => Promise<void>,
      ) => {
        spans.push({ name, attributes });
        await run({
          setAttribute: (key, value) => {
            attributes[key] = value;
          },
          setStatus: () => undefined,
        });
      },
    } as unknown as PrometheusHttpServerOptions['tracingManager'];
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      tracingManager,
      enableRemoteWriteReceiver: true,
      enableOtlpReceiver: true,
      otlpReceiver: new OtlpMetricsReceiver(database),
    });

    const issueRequest = async (
      method?: string,
      url?: string,
      headers: Record<string, string | readonly string[]> = {},
      bodyChunks: readonly (Buffer | string)[] = [],
    ) => {
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const request = Object.assign(new EventEmitter(), {
        aborted: false,
        headers,
        httpVersion: '1.1',
        socket: new EventEmitter(),
        resume: vi.fn(),
        iterator: async function* (_options?: { destroyOnReturn?: boolean }) {
          yield* bodyChunks;
        },
        [Symbol.asyncIterator]: async function* () {
          yield* bodyChunks;
        },
        ...(method === undefined ? {} : { method }),
        ...(url === undefined ? {} : { url }),
      });
      const response = Object.assign(new EventEmitter(), {
        destroyed: false,
        headersSent: false,
        writableEnded: false,
        statusCode: 200,
        headers: new Map<string, unknown>(),
        setHeader(name: string, value: unknown) {
          this.headers.set(name.toLowerCase(), value);
          return this;
        },
        getHeader(name: string) {
          return this.headers.get(name.toLowerCase());
        },
        writeHead(statusCode: number, headers?: Record<string, unknown>) {
          this.statusCode = statusCode;
          this.headersSent = true;
          for (const [name, value] of Object.entries(headers ?? {})) {
            this.headers.set(name.toLowerCase(), value);
          }
          return this;
        },
        write() {
          return true;
        },
        end() {
          this.writableEnded = true;
          finish();
          return this;
        },
      });
      (server as any).emit('request', request, response);
      await finished;
      return response;
    };

    const queryResponse = await issueRequest(
      'GET',
      '/api/v1/query?query=vector(1)',
    );
    expect(queryResponse.statusCode).toBe(200);
    expect(
      (
        await issueRequest('GET', '/api/v1/query?query=vector(1)', {
          'x-prometheus-use-start-timestamps': ['false'],
        })
      ).statusCode,
    ).toBe(200);
    const unknownRequestResponse = await issueRequest();
    expect(unknownRequestResponse.statusCode).toBe(405);
    const invalidLengthResponse = await issueRequest(
      'POST',
      '/api/v1/otlp/v1/metrics',
      {
        'content-type': 'application/json',
        'content-length': 'not-a-number',
      },
    );
    expect(invalidLengthResponse.statusCode).toBe(400);
    const oversizedRequestBody = Buffer.alloc(
      Math.max(MAX_REMOTE_WRITE_REQUEST_BYTES, MAX_OTLP_REQUEST_BYTES) + 1,
    );
    const oversizedWrite = await issueRequest(
      'POST',
      '/api/v1/write',
      {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf; proto=prometheus.WriteRequest',
      },
      [oversizedRequestBody],
    );
    expect(oversizedWrite.statusCode).toBe(413);
    const oversizedRead = await issueRequest(
      'POST',
      '/api/v1/read',
      {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf',
      },
      [oversizedRequestBody],
    );
    expect(oversizedRead.statusCode).toBe(413);
    const oversizedOtlp = await issueRequest(
      'POST',
      '/api/v1/otlp/v1/metrics',
      {
        'content-type': 'application/json',
      },
      [oversizedRequestBody],
    );
    expect(oversizedOtlp.statusCode).toBe(413);
    expect(spans[0]).toMatchObject({
      name: 'HTTP GET',
      attributes: { 'http.request.method': 'GET', 'url.path': '/api/v1/query' },
    });
    expect(spans[0]?.attributes).not.toHaveProperty('server.address');
    expect(spans[0]?.attributes).not.toHaveProperty('server.port');
    expect(spans[1]).toMatchObject({
      name: 'HTTP GET',
      attributes: { 'http.request.method': 'GET', 'url.path': '/api/v1/query' },
    });
    expect(spans[2]).toMatchObject({
      name: 'HTTP UNKNOWN',
      attributes: { 'http.request.method': 'UNKNOWN', 'url.path': '/' },
    });
  });

  test('renders runtime metrics with optional managers and metadata-free search results', async () => {
    const scrapeManager = {
      getMetrics: () => ({
        pools: [],
        exceededTargetLimitTotal: 0,
        exceededNativeHistogramBucketLimitTotal: 0,
        startTimestampSynthesisOutOfOrderTotal: 0,
        scrapeFailureLogEnabled: true,
        scrapeFailureLogFailuresTotal: 2,
      }),
      getTargetMetadata: () => [],
    } as unknown as PrometheusHttpServerOptions['scrapeManager'];
    const remoteWriteManager = {
      getMetrics: () => ({
        failedSamples: 1,
        sentSamples: 2,
        pendingSamples: 3,
        pendingRequests: 4,
        retriedRequests: 5,
        endpoints: 1,
      }),
    } as unknown as PrometheusHttpServerOptions['remoteWriteManager'];
    const remoteReadManager = {
      getMetrics: () => ({
        endpoints: 1,
        queries: 2,
        errors: 3,
        series: 4,
        samples: 5,
        requestDurationSeconds: 6,
      }),
    } as unknown as PrometheusHttpServerOptions['remoteReadManager'];
    const notifier = {
      targets: [],
      getMetrics: () => ({
        alertmanagers: 1,
        sent: 2,
        errors: 3,
        activeAlerts: 4,
        resolvedAlerts: 5,
      }),
    } as unknown as PrometheusHttpServerOptions['notifier'];
    const queryEngine = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      enablePerStepStats: true,
      enableSearchApi: true,
    });
    let queryLogEnabled = false;
    const searchMetadata = createMetricMetadata({
      metricFamilyName: 'runtime_search_metric',
      type: 'gauge',
      help: '',
      unit: '',
    });
    await database.appendWithData(
      [
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'runtime_search_metric' },
          ]),
          timestamp: Date.now(),
          value: 1,
        }),
      ],
      [],
      [searchMetadata],
    );
    scrapeManager.getTargetMetadata = () => [
      { targetLabels: normalizeLabels([]), metadata: [searchMetadata] },
    ];
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager,
      config: parsePrometheusConfig({}),
      notifier,
      remoteWriteManager,
      remoteReadManager,
      otlpReceiver: new OtlpMetricsReceiver(database),
      queryLogMetrics: () => ({ enabled: queryLogEnabled, failures: 1 }),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const disabledLogMetrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(disabledLogMetrics).toContain(
      'prometheus_engine_query_log_enabled 0',
    );
    expect(disabledLogMetrics).toContain(
      'prometheus_target_scrape_failure_log_enabled 1',
    );
    expect(disabledLogMetrics).toContain(
      'prometheus_template_text_expansions_total 0',
    );
    expect(disabledLogMetrics).toContain(
      'prometheus_remote_storage_samples_total 2',
    );
    expect(disabledLogMetrics).toContain(
      'prometheus_remote_storage_read_samples_total 5',
    );
    expect(disabledLogMetrics).toContain(
      'prometheus_otlp_receiver_requests_total 0',
    );
    queryLogEnabled = true;
    expect(await (await fetch(`${baseUrl}/metrics`)).text()).toContain(
      'prometheus_engine_query_log_enabled 1',
    );

    const resultSearch = await fetch(
      `${baseUrl}` +
        '/api/v1/search/metric_names?search%5B%' +
        '5D=runtime_search_metric&include_metad' +
        'ata=true',
    );
    const resultText = await resultSearch.text();
    expect(resultSearch.status).toBe(200);
    expect(resultText).toContain('"type":"gauge"');
    expect(resultText).not.toContain('"help"');
    expect(resultText).not.toContain('"unit"');
    expect(resultText).toContain(
      'configured remote-read backends do not support indexed search',
    );
    const emptySearch = await fetch(
      `${baseUrl}` +
        '/api/v1/search/metric_names?search%5B%' +
        '5D=metric_that_does_not_exist',
    );
    expect(emptySearch.status).toBe(200);
    expect(await emptySearch.text()).toContain(
      'configured remote-read backends do not support indexed search',
    );
    expect(
      (await (await fetch(`${baseUrl}/api/v1/rules`)).json()).data.groups,
    ).toEqual([]);
    expect(
      (await (await fetch(`${baseUrl}/api/v1/alerts`)).json()).data.alerts,
    ).toEqual([]);
  });

  test('covers default web routes and scrape config fallbacks', async () => {
    const timestamp = Date.now();
    const firstLabels = normalizeLabels([
      { name: '__name__', value: 'branch_metric' },
      { name: 'instance', value: 'first' },
    ]);
    const secondLabels = normalizeLabels([
      { name: '__name__', value: 'branch_metric' },
      { name: 'instance', value: 'second' },
    ]);
    await database.append([
      createSample({ labels: firstLabels, timestamp, value: 1 }),
      createSample({ labels: secondLabels, timestamp, value: 2 }),
    ]);
    const config = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'defaults',
          fallback_scrape_protocol: 'PrometheusText0.0.4',
          static_configs: [{ targets: ['node:9100'] }],
          metric_relabel_configs: [
            { source_labels: ['__name__'], regex: 'drop_me', action: 'drop' },
          ],
        },
      ],
    });
    const parsedScrapeConfig = config.scrapeConfigs[0];
    if (!parsedScrapeConfig) {
      throw new Error('Expected a default scrape config');
    }
    const scrapeConfig = {
      ...parsedScrapeConfig,
      params: undefined,
      relabelConfigs: [],
    };
    const targetMetadata = [
      createMetricMetadata({
        metricFamilyName: 'zz_target_only',
        type: 'gauge',
        help: 'Target metadata',
        unit: 'seconds',
      }),
      createMetricMetadata({
        metricFamilyName: 'zz_target_only',
        type: 'gauge',
        help: 'Target metadata',
        unit: 'milliseconds',
      }),
    ];
    const scrapeManager = {
      getMetrics: () => ({
        pools: [],
        exceededTargetLimitTotal: 0,
        exceededNativeHistogramBucketLimitTotal: 0,
        startTimestampSynthesisOutOfOrderTotal: 0,
        scrapeFailureLogEnabled: false,
        scrapeFailureLogFailuresTotal: 0,
      }),
      getScrapeConfig: (jobName: string) =>
        jobName === 'defaults' ? scrapeConfig : undefined,
      getScrapeConfigSource: () => undefined,
      getTargets: () => [],
      getTargetsAsync: async () => [],
      getDroppedTargets: () => [],
      getTargetMetadata: () => [
        { targetLabels: normalizeLabels([]), metadata: targetMetadata },
      ],
    } as unknown as PrometheusHttpServerOptions['scrapeManager'];
    const queryEngine = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      enableSearchApi: true,
    });
    vi.spyOn(queryEngine, 'getQueryCostMetrics').mockReturnValue({
      rejected: { max_series: 0, max_samples_read: 0, max_duration: 0 },
      seriesTouched: { count: 0, sum: 0, buckets: [] },
      samplesRead: { count: 0, sum: 0, buckets: [] },
      querySamples: { total: 0, samplesRead: 0 },
    });
    let shutdownRequested = false;
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager,
      config,
      routePrefix: '////',
      enableAdminApi: true,
      enableLifecycle: true,
      reloadConfig: async () => undefined,
      requestShutdown: () => {
        shutdownRequested = true;
      },
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    const time = (timestamp / 1_000).toString();

    expect((await fetch(`${baseUrl}/-/ready`)).status).toBe(200);
    const openApi = await fetch(`${baseUrl}/api/v1/openapi.yaml`);
    expect(openApi.status).toBe(200);
    expect((await openApi.text()).slice(0, 14)).toBe('openapi: 3.1.0');
    const consoleResponse = await fetch(`${baseUrl}/consoles/`);
    expect(consoleResponse.status).toBe(200);
    expect(await consoleResponse.text()).toContain('href="/"');
    expect((await fetch(`${baseUrl}/user/app.js`)).status).toBe(404);

    const poolConfig = await fetch(
      `${baseUrl}/api/v1/scrape_pools/config?scrapePool=defaults`,
    );
    const poolConfigBody = (await poolConfig.json()) as {
      data: { yaml: string };
    };
    expect(poolConfig.status).toBe(200);
    expect(poolConfigBody.data.yaml).toContain(
      'fallback_scrape_protocol: PrometheusText0.0.4',
    );
    expect(poolConfigBody.data.yaml).toContain('params: {}');
    expect(poolConfigBody.data.yaml).toContain('metric_relabel_configs:');
    expect(poolConfigBody.data.yaml).not.toMatch(/^relabel_configs:/mu);

    const metadata = await fetch(`${baseUrl}/api/v1/metadata`);
    const metadataBody = (await metadata.json()) as {
      data: Record<string, Array<{ unit: string }>>;
    };
    expect(metadataBody.data.zz_target_only?.map(({ unit }) => unit)).toEqual([
      'milliseconds',
      'seconds',
    ]);
    const range = await fetch(
      `${baseUrl}` +
        '/api/v1/query_range?query=branch_metri' +
        'c&start=' +
        `${time}` +
        '&end=' +
        `${time}` +
        '&step=1&limit=1',
    );
    expect(range.status).toBe(200);
    expect((await range.json()).warnings).toContain(
      'results truncated due to limit',
    );
    expect(
      (await fetch(`${baseUrl}/api/v1/series?match%5B%5D=branch_metric`))
        .status,
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}/federate?match%5B%5D=branch_metric`)).status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/admin/tsdb/delete_series?match%5B%5D=absent`,
          { method: 'PUT' },
        )
      ).status,
    ).toBe(204);
    expect((await fetch(`${baseUrl}/-/reload`, { method: 'PUT' })).status).toBe(
      200,
    );
    expect((await fetch(`${baseUrl}/-/quit`, { method: 'PUT' })).status).toBe(
      200,
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(shutdownRequested).toBe(true);
    const metrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metrics).toContain(
      'prometheus_engine_query_series_touched_bucket{le="1"} 0',
    );

    await closeHttpServer(server);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager,
      config,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const noCostAddress = server.address();
    if (!noCostAddress || typeof noCostAddress === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    const noCostMetrics = await (
      await fetch(`http://127.0.0.1:${noCostAddress.port}/metrics`)
    ).text();
    expect(noCostMetrics).not.toContain(
      'prometheus_engine_query_series_touched',
    );
  });

  test('rejects search requests when the configured maximum is invalid', async () => {
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableSearchApi: true }),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      webSearchMaxLimit: -1,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/v1/search/metric_names`,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
      'web.search.max-limit must be a non-negative safe integer',
    );
  });

  test('listens to standalone Node HTTP servers and validates listener group addresses', async () => {
    const standaloneServer = new HttpServer();
    server = standaloneServer as PrometheusHttpServer;
    await expect(listen(server, [])).rejects.toThrow(
      'has 1 listener(s), but 0 address(es) were supplied',
    );
    await listen(server, [{ host: '127.0.0.1', port: 0 }]);
    expect(standaloneServer.listening).toBe(true);
    await closeHttpServer(server);
    expect(standaloneServer.listening).toBe(false);
  });

  test('handles remote write, remote read, and OTLP protocol requests', async () => {
    const scrapeManager = {
      getMetrics: () => ({ pools: [] }),
    } as unknown as PrometheusHttpServerOptions['scrapeManager'];
    const otlpReceiver = new OtlpMetricsReceiver(database);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager,
      config: parsePrometheusConfig({}),
      enableRemoteWriteReceiver: true,
      enableOtlpReceiver: true,
      otlpReceiver,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    expect((await fetch(`${baseUrl}/api/v1/write`)).status).toBe(405);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/write`, {
          method: 'POST',
          body: Buffer.from('invalid'),
          headers: { 'content-type': 'application/x-protobuf' },
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/write`, {
          method: 'POST',
          body: Buffer.from('invalid'),
          headers: {
            'content-type':
              'application/x-protobuf; ' +
              'proto=io.prometheus.write.v2.Request; ' +
              'mode=invalid',
            'content-encoding': 'snappy',
            'x-prometheus-remote-write-version': '2.0.0',
          },
        })
      ).status,
    ).toBe(415);

    expect((await fetch(`${baseUrl}/api/v1/read`)).status).toBe(405);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/read`, {
          method: 'POST',
          body: Buffer.from('invalid'),
          headers: { 'content-encoding': 'gzip' },
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/read`, {
          method: 'POST',
          body: Buffer.from('invalid'),
          headers: {
            'content-encoding': 'snappy',
            'content-type': 'application/x-protobuf',
            'x-prometheus-remote-read-version': '2.0.0',
          },
        })
      ).status,
    ).toBe(415);

    expect((await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`)).status).toBe(405);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
          method: 'POST',
          body: Buffer.from('{}'),
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
          method: 'POST',
          body: '{',
          headers: { 'content-type': 'application/json' },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
          method: 'POST',
          body: '{}',
          headers: {
            'content-type': 'application/json',
            'content-encoding': 'br',
          },
        })
      ).status,
    ).toBe(415);
    const accepted = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      body: '{}',
      headers: {
        'content-type': 'application/json',
        'accept-encoding': 'gzip;q=1, identity;q=0',
      },
    });
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get('content-encoding')).toBe('gzip');

    const protobufResponse = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      body: Buffer.alloc(0),
      headers: { 'content-type': 'application/x-protobuf' },
    });
    expect(protobufResponse.status).toBe(200);
    expect(protobufResponse.headers.get('content-type')).toBe(
      'application/x-protobuf',
    );
    expect(await protobufResponse.arrayBuffer()).toHaveProperty(
      'byteLength',
      0,
    );

    const partialProtobufIngest = vi
      .spyOn(otlpReceiver, 'ingest')
      .mockResolvedValue({
        samples: [],
        exemplars: [],
        metadata: [],
        rejectedDataPoints: 2,
        warnings: [],
      });
    const partialProtobufResponse = await fetch(
      `${baseUrl}/api/v1/otlp/v1/metrics`,
      {
        method: 'POST',
        body: Buffer.alloc(0),
        headers: { 'content-type': 'application/x-protobuf' },
      },
    );
    expect(partialProtobufResponse.status).toBe(200);
    expect(
      Buffer.from(await partialProtobufResponse.arrayBuffer()).length,
    ).toBeGreaterThan(0);
    partialProtobufIngest.mockRestore();

    const gzipNegotiations: Array<[string, boolean]> = [
      ['', false],
      ['br', false],
      ['gzip;foo=bar', true],
      ['gzip,,identity', true],
      ['gzip;q=invalid', false],
      ['br, *;q=1', true],
      ['gzip;q=0, *;q=1', false],
    ];
    for (const [acceptEncoding, compressed] of gzipNegotiations) {
      const response = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
        method: 'POST',
        body: '{}',
        headers: {
          'content-type': 'application/json',
          'accept-encoding': acceptEncoding,
        },
      });
      expect(response.status).toBe(200);
      expect(
        response.headers.get('content-encoding') === 'gzip',
        acceptEncoding,
      ).toBe(compressed);
      await response.arrayBuffer();
    }
  });

  test('rejects ambiguous remote-write negotiation and malformed OTLP compression', async () => {
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      enableRemoteWriteReceiver: true,
      enableOtlpReceiver: true,
      otlpReceiver: new OtlpMetricsReceiver(database),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const invalidNegotiations: Array<Record<string, string>> = [
      { 'content-encoding': 'gzip', 'content-type': 'application/x-protobuf' },
      { 'content-encoding': 'snappy' },
      { 'content-encoding': 'snappy', 'content-type': 'application/json' },
      {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf; proto=unknown',
      },
      {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf; mode=stateless',
      },
      {
        'content-encoding': 'snappy',
        'content-type':
          'application/x-protobuf; proto=prometheus.WriteRequest; proto=other',
      },
      {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf; proto=prometheus.WriteRequest',
        'x-prometheus-remote-write-version': '1.0.0',
      },
      {
        'content-encoding': 'snappy',
        'content-type':
          'application/x-protobuf; proto=io.prometheus.write.v2.Request',
      },
      {
        'content-encoding': 'snappy',
        'content-type':
          'application/x-protobuf; ' +
          'proto=io.prometheus.write.v2.Request; ' +
          'mode=invalid',
        'x-prometheus-remote-write-version': '2.0.0',
      },
      {
        'content-encoding': 'snappy',
        'content-type':
          'application/x-protobuf; ' +
          'proto=io.prometheus.write.v2.Request; ' +
          'mode=none; mode=stateless',
        'x-prometheus-remote-write-version': '2.0.0',
      },
    ];
    for (const headers of invalidNegotiations) {
      const response = await fetch(`${baseUrl}/api/v1/write`, {
        method: 'POST',
        headers,
        body: '',
      });
      expect(response.status, JSON.stringify(headers)).toBe(415);
    }

    const invalidGzip = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: 'not a gzip stream',
    });
    expect(invalidGzip.status).toBe(400);

    const oversizedGzip = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: gzipSync(Buffer.alloc(MAX_OTLP_REQUEST_BYTES + 1)),
    });
    expect(oversizedGzip.status).toBe(413);

    const invalidTimestampHeader = await fetch(
      `${baseUrl}/api/v1/query?query=up`,
      {
        headers: { 'x-prometheus-use-start-timestamps': 'sometimes' },
      },
    );
    expect(invalidTimestampHeader.status).toBe(400);
  });

  test('accepts string request chunks and preserves receiver error details', async () => {
    await database.append([
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'chunked_search_metric' },
        ]),
        timestamp: Date.now(),
        value: 1,
      }),
    ]);
    const receiver = new OtlpMetricsReceiver(database);
    const ingest = vi.spyOn(receiver, 'ingest');
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableSearchApi: true }),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
      enableRemoteWriteReceiver: true,
      enableOtlpReceiver: true,
      otlpReceiver: receiver,
    });
    server.prependListener('request', (request) => request.setEncoding('utf8'));
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const form = await fetch(`${baseUrl}/api/v1/search/metric_names`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'search%5B%5D=chunked_search',
    });
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('chunked_search_metric');

    const invalidWrite = await fetch(`${baseUrl}/api/v1/write`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf',
      },
      body: 'not a protobuf body',
    });
    expect(invalidWrite.status).toBe(400);
    const invalidRead = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf',
      },
      body: 'not a protobuf body',
    });
    expect(invalidRead.status).toBe(400);

    ingest.mockResolvedValue({
      samples: [],
      exemplars: [],
      metadata: [],
      rejectedDataPoints: 2,
      warnings: ['two data points were rejected'],
    });
    const partial = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(partial.status).toBe(200);
    expect(await partial.json()).toEqual({
      partialSuccess: {
        rejectedDataPoints: '2',
        errorMessage: 'two data points were rejected',
      },
    });

    ingest.mockResolvedValue({
      samples: [],
      exemplars: [],
      metadata: [],
      rejectedDataPoints: 1,
      warnings: [],
    });
    const rejected = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toEqual({
      partialSuccess: { rejectedDataPoints: '1' },
    });

    ingest.mockRejectedValue('receiver failed');
    const receiverFailure = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(receiverFailure.status).toBe(500);
  });

  test('maps query failures to their API status and rejects oversized form bodies', async () => {
    const queryEngine = new PromQLQueryEngine(database);
    server = createPrometheusHttpServer({
      database,
      queryEngine,
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config: parsePrometheusConfig({}),
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const evaluate = vi.spyOn(queryEngine, 'evaluateAsync');
    evaluate.mockRejectedValueOnce(
      new PromQLQueryCostLimitError('max_series', 1),
    );
    const costLimit = await fetch(`${baseUrl}/api/v1/query?query=up`);
    expect(costLimit.status).toBe(422);
    expect((await costLimit.json()).errorType).toBe('cost_limit');

    evaluate.mockRejectedValueOnce(new PromQLQueryTimeoutError(25));
    const timeout = await fetch(`${baseUrl}/api/v1/query?query=up`);
    expect(timeout.status).toBe(503);
    expect((await timeout.json()).errorType).toBe('timeout');

    for (const [error, status, type] of [
      [new PromQLQuerySampleLimitError(), 422, 'execution'],
      [new PromQLQueryResourceLimitError(10), 503, 'resource_limit'],
      [new PromQLQueryExecutionError(new Error('invalid expression')),
        422, 'execution'],
    ] as const) {
      evaluate.mockRejectedValueOnce(error);
      const response = await fetch(`${baseUrl}/api/v1/query?query=up`);
      expect(response.status).toBe(status);
      expect((await response.json()).errorType).toBe(type);
    }

    const tooManySteps = await fetch(
      `${baseUrl}/api/v1/query_range?query=up&start=0&end=11001&step=1`,
    );
    expect(tooManySteps.status).toBe(400);
    expect((await tooManySteps.json()).error).toContain('11000 step limit');

    evaluate.mockRejectedValueOnce(new SyntaxError('invalid query syntax'));
    const badData = await fetch(`${baseUrl}/api/v1/query?query=up`);
    expect(badData.status).toBe(400);
    expect((await badData.json()).errorType).toBe('bad_data');

    evaluate.mockRejectedValueOnce(new Error('unexpected query failure'));
    const internal = await fetch(`${baseUrl}/api/v1/query?query=up`);
    expect(internal.status).toBe(500);
    expect((await internal.json()).errorType).toBe('internal');

    const oversizedForm = await fetch(`${baseUrl}/api/v1/format_query`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `query=up&padding=${'x'.repeat(1_048_577)}`,
    });
    expect(oversizedForm.status).toBe(400);
    evaluate.mockRestore();
  });

  test('handles alternate remote protocol headers and unsupported response formats', async () => {
    const timestamp = Date.now();
    const config = parsePrometheusConfig({});
    const otlpReceiver = new OtlpMetricsReceiver(database);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database),
      scrapeManager: {
        getMetrics: () => ({ pools: [] }),
      } as unknown as PrometheusHttpServerOptions['scrapeManager'],
      config,
      enableRemoteWriteReceiver: true,
      enableOtlpReceiver: true,
      otlpReceiver,
    });
    server.prependListener('request', (request) => {
      if (request.url === '/api/v1/write?array') {
        request.headers['x-prometheus-remote-write-version'] = [
          '0.1.0',
          '0.2.0',
        ];
      }
      if (request.url === '/api/v1/read?array') {
        request.headers['x-prometheus-remote-read-version'] = [
          '0.1.0',
          '0.2.0',
        ];
      }
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not bind a TCP address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const writeConfig: RemoteWriteConfig = {
      url: `${baseUrl}/api/v1/write`,
      timeoutMs: 1_000,
      protobufMessage: 'prometheus.WriteRequest',
      mode: 'none',
      sendExemplars: true,
      sendNativeHistograms: true,
      sendMetadata: true,
      headers: {},
      writeRelabelConfigs: [],
      queueConfig: {
        capacity: 10,
        maxSamplesPerSend: 10,
        minBackoffMs: 10,
        maxBackoffMs: 100,
      },
    };
    const sample = createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'remote_header_metric' },
      ]),
      timestamp,
      value: 1,
    });
    const writeRequest = encodeRemoteWriteRequests(
      { samples: [sample], exemplars: [], metadata: [] },
      writeConfig,
      {},
    )[0];
    if (!writeRequest) {
      throw new Error('Remote write encoder produced no request');
    }
    const writeResponse = await fetch(`${baseUrl}/api/v1/write?array`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type':
          'application/x-protobuf; ignored; proto=prometheus.WriteRequest',
      },
      body: writeRequest.body,
    });
    expect(writeResponse.status).toBe(200);

    const v2Config: RemoteWriteConfig = {
      ...writeConfig,
      protobufMessage: 'io.prometheus.write.v2.Request',
    };
    const v2Sample = createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'remote_default_mode_metric' },
      ]),
      timestamp: timestamp + 1,
      value: 2,
    });
    const emptyV2 = encodeRemoteWriteRequests(
      { samples: [v2Sample], exemplars: [], metadata: [] },
      v2Config,
      {},
    )[0];
    if (!emptyV2) {
      throw new Error('Remote write v2 encoder produced no request');
    }
    const v2Response = await fetch(`${baseUrl}/api/v1/write`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type':
          'application/x-protobuf; proto=io.prometheus.write.v2.Request',
        'x-prometheus-remote-write-version': '2.0.0',
      },
      body: emptyV2.body,
    });
    expect(v2Response.status).toBe(204);

    const readRequest = encodeRemoteReadRequest(
      [
        {
          start: timestamp - 1,
          end: timestamp + 1,
          matchers: [{ name: '__name__', operator: '=', value: 'missing' }],
        },
      ],
      [0],
    );
    const readResponse = await fetch(`${baseUrl}/api/v1/read?array`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf',
      },
      body: readRequest,
    });
    expect(readResponse.status).toBe(200);
    const unsupportedResponse = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf',
      },
      body: Buffer.from([2, 4, 0x10, 99]),
    });
    expect(unsupportedResponse.status).toBe(415);
    const missingWriteContentType = await fetch(`${baseUrl}/api/v1/write`, {
      method: 'POST',
      headers: { 'content-encoding': 'snappy' },
      body: new Uint8Array(),
    });
    expect(missingWriteContentType.status).toBe(415);
    const missingReadContentType = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST',
      headers: { 'content-encoding': 'snappy' },
      body: new Uint8Array(),
    });
    expect(missingReadContentType.status).toBe(415);

    const oversizedRequest = (
      path: string,
      contentLength: number,
      headers: Readonly<Record<string, string>>,
    ) =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          new URL(path, baseUrl),
          {
            method: 'POST',
            headers: {
              ...headers,
              'content-length': String(contentLength),
              connection: 'close',
            },
          },
          (response) => {
            response.resume();
            response.once('end', () => {
              request.destroy();
              resolve(response.statusCode ?? 0);
            });
          },
        );
        request.once('error', reject);
        request.flushHeaders();
      });
    expect(
      await oversizedRequest(
        '/api/v1/write',
        MAX_REMOTE_WRITE_REQUEST_BYTES + 1,
        {
          'content-encoding': 'snappy',
          'content-type': 'application/x-protobuf',
        },
      ),
    ).toBe(413);
    expect(
      await oversizedRequest(
        '/api/v1/read',
        MAX_REMOTE_WRITE_REQUEST_BYTES + 1,
        {
          'content-encoding': 'snappy',
          'content-type': 'application/x-protobuf',
        },
      ),
    ).toBe(413);
    expect(
      await oversizedRequest(
        '/api/v1/otlp/v1/metrics',
        MAX_OTLP_REQUEST_BYTES + 1,
        {
          'content-type': 'application/json',
        },
      ),
    ).toBe(413);

    const rejectingReceiver = vi
      .spyOn(otlpReceiver, 'ingest')
      .mockRejectedValue(new RangeError('request exceeds receiver limit'));
    const receiverLimit = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(receiverLimit.status).toBe(413);
    rejectingReceiver.mockRestore();

    const failingRead = vi
      .spyOn(database, 'prepareQuery')
      .mockImplementation(() => {
        throw 'remote read failed';
      });
    const readFailure = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf',
      },
      body: readRequest,
    });
    expect(readFailure.status).toBe(500);
    expect(await readFailure.text()).toContain('Internal server error');
    failingRead.mockRestore();

    const streamedReadRequest = encodeRemoteReadRequest(
      [
        {
          start: timestamp - 1,
          end: timestamp + 1,
          matchers: [
            { name: '__name__', operator: '=', value: 'remote_header_metric' },
          ],
        },
      ],
      [1],
    );
    const failingStreamedRead = vi
      .spyOn(database, 'prepareQuery')
      .mockImplementation(() => {
        throw 'streamed remote read failed';
      });
    await expect(
      fetch(`${baseUrl}/api/v1/read`, {
        method: 'POST',
        headers: {
          'content-encoding': 'snappy',
          'content-type': 'application/x-protobuf',
        },
        body: streamedReadRequest,
      }),
    ).rejects.toThrow();
    failingStreamedRead.mockRestore();

    const failingWrite = vi
      .spyOn(database, 'appendWithData')
      .mockRejectedValue('remote write failed');
    const writeFailure = await fetch(`${baseUrl}/api/v1/write`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': 'application/x-protobuf; proto=prometheus.WriteRequest',
      },
      body: writeRequest.body,
    });
    expect(writeFailure.status).toBe(500);
    expect(await writeFailure.text()).toContain('Internal server error');
    failingWrite.mockRestore();

    const v2Decoder = vi
      .spyOn(remoteApi, 'decodeRemoteWriteV2Async')
      .mockImplementation(() => {
        throw new RemoteWriteUnsupportedError(
          'unsupported remote write feature',
        );
      });
    try {
      const unsupportedV2 = await fetch(`${baseUrl}/api/v1/write`, {
        method: 'POST',
        headers: {
          'content-encoding': 'snappy',
          'content-type':
            'application/x-protobuf; proto=io.prometheus.write.v2.Request',
          'x-prometheus-remote-write-version': '2.0.0',
        },
        body: emptyV2.body,
      });
      expect(unsupportedV2.status).toBe(415);
    } finally {
      v2Decoder.mockRestore();
    }
  });
});
