import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, test } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { handleScrapeRoutes } from '../src/server/http-core-scrape-routes.js';
import type { HttpCoreRequest } from '../src/server/http-core-types.js';
import { handleQueryApiRoute } from '../src/server/http-query-api.js';
import type { PrometheusHttpServerOptions } from '../src/server/http.js';

const request = { method: 'GET' } as IncomingMessage;

function response() {
  const chunks: Buffer[] = [];
  const output = {
    writeHead() {},
    write(chunk: Buffer) {chunks.push(chunk); return true;},
    end() {},
  };
  return {
    response: output as unknown as ServerResponse,
    data: () => JSON.parse(Buffer.concat(chunks).toString()).data,
  };
}

test('filters large active and dropped target lists cooperatively', async () => {
  const active = Array.from({ length: 1_025 }, (_, index) => ({
    job: index % 2 ? 'other' : 'api', labels: [], discoveredLabels: [],
    scrapeUrl: 'http://example.test/metrics', health: 'up',
    scrapeIntervalMs: 1_000, scrapeTimeoutMs: 500,
  }));
  const dropped = active.map(({ job }) => ({
    jobName: job, discoveredLabels: [],
  }));
  const options = { scrapeManager: {
    getTargetsAsync: async () => active, getDroppedTargets: () => dropped,
  } };
  const output = response();
  const context = {
    options, request, response: output.response,
    url: new URL('/api/v1/targets?scrapePool=api', 'http://localhost'),
    requestSignal: new AbortController().signal,
  } as unknown as HttpCoreRequest;
  expect(await handleScrapeRoutes(context)).toBe(true);
  expect(output.data().activeTargets).toHaveLength(513);
  expect(output.data().droppedTargets).toHaveLength(513);

  for (const state of ['active', 'dropped']) {
    const controller = new AbortController();
    const cancelled = new Error('target request cancelled');
    const pending = handleScrapeRoutes({
      ...context, requestSignal: controller.signal,
      url: new URL(`/api/v1/targets?state=${state}`, 'http://localhost'),
    });
    setImmediate(() => controller.abort(cancelled));
    await expect(pending).rejects.toBe(cancelled);
  }
});

test('groups large exemplar responses and observes cancellation', async () => {
  const exemplars = Array.from({ length: 4_104 }, (_, index) => {
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests' },
      { name: 'instance', value: String(Math.floor(index / 8)) },
    ]);
    return createExemplar({
      seriesLabels: labels,
      labels: [{ name: 'trace_id', value: String(index) }],
      timestamp: index + 1, value: index,
    });
  });
  const options = {
    queryEngine: { enableUnquotedUTF8Names: false },
    database: { selectExemplarsForMatchersAsync: async () => exemplars },
  } as unknown as PrometheusHttpServerOptions;
  const url = new URL('/api/v1/query_exemplars?query=requests',
    'http://localhost');
  const output = response();
  expect(await handleQueryApiRoute(
    options, request, output.response, url, new AbortController().signal,
  )).toBe(true);
  expect(output.data()).toHaveLength(513);
  expect(output.data()[0].exemplars).toHaveLength(8);

  const controller = new AbortController();
  const cancelled = new Error('exemplar request cancelled');
  const pending = handleQueryApiRoute(
    options, request, response().response, url, controller.signal,
  );
  setImmediate(() => controller.abort(cancelled));
  await expect(pending).rejects.toBe(cancelled);
});

test('filters target metadata cooperatively at both collection levels',
  async () => {
    const metric = (index: number) => createMetricMetadata({
      metricFamilyName: `metric_${index}`, type: 'gauge', help: '', unit: '',
    });
    const targets = Array.from({ length: 4_097 }, (_, index) => ({
      targetLabels: normalizeLabels([
        { name: 'instance', value: String(index) },
      ]),
      metadata: [metric(index)],
    }));
    const context = (metadata: typeof targets, signal: AbortSignal) => ({
      options: {
        queryEngine: { enableUnquotedUTF8Names: false },
        scrapeManager: { getTargetMetadata: () => metadata },
      },
      request, response: response().response, requestSignal: signal,
      url: new URL('/api/v1/targets/metadata?limit=2', 'http://localhost'),
    }) as unknown as HttpCoreRequest;
    for (const metadata of [
      targets, [{ ...targets[0]!, metadata: targets.map((_, i) => metric(i)) }],
    ]) {
      const controller = new AbortController();
      const failure = new Error('metadata collection cancelled');
      const pending = handleScrapeRoutes(context(metadata, controller.signal));
      setImmediate(() => controller.abort(failure));
      await expect(pending).rejects.toBe(failure);
    }
    const output = response();
    const selected = {
      ...context(targets, new AbortController().signal),
      response: output.response,
    };
    expect(await handleScrapeRoutes(selected)).toBe(true);
    expect(output.data()).toHaveLength(2);
  });
