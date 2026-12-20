import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, test } from 'vitest';
import { createMetricMetadata } from '../src/model/metadata.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  handleMetadataAndRulesApiRoute,
  handleSeriesSelectionApiRoute,
} from '../src/server/http-metadata-api.js';
import type { PrometheusHttpServerOptions } from '../src/server/http.js';

const request = { method: 'GET' } as IncomingMessage;

function response() {
  const chunks: Buffer[] = [];
  let status = 0;
  const output = {
    writeHead(code: number) {status = code;},
    write(chunk: Buffer) {chunks.push(chunk); return true;},
    end() {},
  };
  return {
    response: output as unknown as ServerResponse,
    read: () => ({
      status, body: JSON.parse(Buffer.concat(chunks).toString()),
    }),
  };
}

function options(count: number): PrometheusHttpServerOptions {
  const rules = Array.from({ length: count }, (_, index) => ({
    name: `rule_${index}`, type: 'recording', health: 'ok', query: 'up',
    labels: {}, lastEvaluation: undefined, evaluationDurationSeconds: 0,
    lastError: undefined, alerts: [],
  }));
  const group = {
    name: 'group', file: 'rules.yml', intervalMs: 1_000, queryOffsetMs: 0,
    limit: 0, lastEvaluation: undefined, evaluationDurationSeconds: 0,
    lastError: undefined, rules,
  };
  const metadata = Array.from({ length: count }, (_, index) =>
    createMetricMetadata({
      metricFamilyName: `metric_${index}`, type: 'gauge', help: '', unit: '',
    }));
  return {
    queryEngine: { enableUnquotedUTF8Names: false },
    database: { metricMetadataAsync: async () => metadata },
    scrapeManager: { getTargetMetadata: () => [] },
    ruleManager: { async *iterateGroupsAsync() {yield group;} },
  } as unknown as PrometheusHttpServerOptions;
}

test('serializes large metadata and rule responses', async () => {
  const config = options(1_025);
  for (const path of ['/api/v1/metadata', '/api/v1/rules']) {
    const output = response();
    expect(await handleMetadataAndRulesApiRoute(
      config, request, output.response, new URL(path, 'http://localhost'),
      new AbortController().signal,
    )).toBe(true);
    const result = output.read();
    expect(result.status).toBe(200);
    if (path.endsWith('metadata')) {
      expect(Object.keys(result.body.data)).toHaveLength(1_025);
    } else {
      expect(result.body.data.groups[0].rules).toHaveLength(1_025);
    }
  }
});

test('cancels large metadata and rule responses at checkpoints', async () => {
  const config = options(1_025);
  for (const path of ['/api/v1/metadata', '/api/v1/rules']) {
    const controller = new AbortController();
    const failure = new Error('request cancelled');
    const pending = handleMetadataAndRulesApiRoute(
      config, request, response().response,
      new URL(path, 'http://localhost'), controller.signal,
    );
    setImmediate(() => controller.abort(failure));
    await expect(pending).rejects.toBe(failure);
  }
});

test.each(['-1', '2147483648'])('validates rule group limit %s',
  async (limit) => {
    await expect(handleMetadataAndRulesApiRoute(
      options(0), request, response().response,
      new URL(`/api/v1/rules?group_limit=${limit}`, 'http://localhost'),
      new AbortController().signal,
    )).rejects.toThrow('non-negative 32-bit integer');
  });

test('yields and checks cancellation while listing many series', async () => {
  const labels = Array.from({ length: 4_097 }, (_, index) =>
    normalizeLabels([{ name: '__name__', value: `metric_${index}` }]));
  const config = {
    queryEngine: {
      enableUnquotedUTF8Names: false,
      getQueryDurationLimit: () => 60_000,
      getQueryDurationReason: () => 'timeout',
    },
    database: { selectSeriesLabels: async () => labels },
  } as unknown as PrometheusHttpServerOptions;
  const url = new URL('/api/v1/series?match%5B%5D=metric', 'http://localhost');
  const controller = new AbortController();
  const reason = new Error('series listing cancelled');
  setImmediate(() => controller.abort(reason));
  await expect(handleSeriesSelectionApiRoute(
    config, request, response().response, url, controller.signal,
  )).rejects.toBe(reason);
  const output = response();
  expect(await handleSeriesSelectionApiRoute(
    config, request, output.response, url, new AbortController().signal,
  )).toBe(true);
  expect(output.read().body.data).toHaveLength(labels.length);
});
