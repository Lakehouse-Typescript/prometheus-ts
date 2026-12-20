import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { OtlpConfig } from '../src/config/index.js';
import {
  resolveScrapeMetricNameEscapingScheme, resolveScrapeProtocol,
} from '../src/exposition/scrape-protocol.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { translateOtlpMetrics } from '../src/otlp/translate.js';
import type { OtlpRequest } from '../src/otlp/types.js';
import { runPromtool } from '../src/promtool.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

test('rotates the bounded query cache in insertion order', () => {
  const store = new HeadSampleStore();
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const limit = 65_536;
  for (let index = 0; index < limit + 2; index += 1) {
    store.append(createSample({ labels, timestamp: index + 1, value: index }));
  }
  const first = store.sampleAtForQuery(0);
  const second = store.sampleAtForQuery(1);
  for (let index = 2; index < limit; index += 1) {
    store.sampleAtForQuery(index);
  }
  expect(store.sampleAtForQuery(0)).toBe(first);
  store.sampleAtForQuery(limit);
  expect(store.sampleAtForQuery(1)).toBe(second);
  expect(store.sampleAtForQuery(0)).not.toBe(first);
  store.sampleAtForQuery(limit + 1);
  expect(store.sampleAtForQuery(1)).not.toBe(second);
  expect(Object.isFrozen(store.sampleAtForQuery(limit))).toBe(true);
});

test('preserves service identity across colliding OTLP point attributes', () => {
  const config: OtlpConfig = {
    translationStrategy: 'UnderscoreEscapingWithSuffixes',
    promoteResourceAttributes: ['cloud.region'],
    promoteAllResourceAttributes: false,
    ignoreResourceAttributes: [],
    keepIdentifyingResourceAttributes: false,
    convertHistogramsToNHCB: false,
    promoteScopeMetadata: false,
    labelNameUnderscoreSanitization: true,
    labelNamePreserveMultipleUnderscores: false,
  };
  const resource = (
    instance: string, value: number,
  ): OtlpRequest['resourceMetrics'][number] => ({
    resourceAttributes: [
      { key: 'service.name', value: 'checkout' },
      { key: 'service.instance.id', value: instance },
      { key: 'cloud.region', value: 'resource-region' },
    ],
    scopeMetrics: [{
      scope: { name: '', version: '', schemaUrl: '', attributes: [] },
      schemaUrl: '',
      metrics: [{
        name: 'work', description: '', unit: '',
        data: {
          kind: 'gauge',
          dataPoints: [{
            timeUnixNano: 1_700_000_000_000_000_000n,
            startTimeUnixNano: 0n,
            flags: 0,
            value,
            exemplars: [],
            attributes: [
              { key: 'job', value: 'same' },
              { key: 'instance', value: 'same' },
              { key: 'cloud.region', value: 'point-region' },
              { key: 'http.method', value: 'GET' },
              { key: 'http_method', value: 'HEAD' },
            ],
          }],
        },
      }],
    }],
  });
  const result = translateOtlpMetrics({
    resourceMetrics: [resource('one', 5), resource('two', 7)],
  }, config);
  const points = result.samples.filter((sample) =>
    sample.labels.some(({ name, value }) =>
      name === '__name__' && value === 'work'));
  expect(points).toHaveLength(2);
  expect(points.map((sample) => ({
    value: sample.value,
    labels: Object.fromEntries(
      sample.labels.map(({ name, value }) => [name, value]),
    ),
  }))).toEqual([
    { value: 5, labels: {
      __name__: 'work', job: 'checkout', instance: 'one',
      cloud_region: 'point-region', http_method: 'GET;HEAD',
    } },
    { value: 7, labels: {
      __name__: 'work', job: 'checkout', instance: 'two',
      cloud_region: 'point-region', http_method: 'GET;HEAD',
    } },
  ]);
  expect(result.rejectedDataPoints).toBe(0);
});

test('negotiates versionless and quoted scrape content types', () => {
  expect(resolveScrapeProtocol('application/openmetrics-text; charset=utf-8'))
    .toBe('OpenMetricsText1.0.0');
  expect(resolveScrapeProtocol('text/plain; charset=utf-8'))
    .toBe('PrometheusText0.0.4');
  const contentType = 'APPLICATION/OPENMETRICS-TEXT; version="1.0.0";'
    + ' note="a;b"; escaping="values"';
  expect(resolveScrapeProtocol(contentType)).toBe('OpenMetricsText1.0.0');
  expect(resolveScrapeMetricNameEscapingScheme(contentType)).toBe('values');
  expect(resolveScrapeProtocol(
    'application/openmetrics-text;version=1.0.0;escaping=unknown',
  ))
    .toBe('OpenMetricsText1.0.0');
  expect(resolveScrapeMetricNameEscapingScheme(
    'application/openmetrics-text;version=1.0.0;escaping=unknown', 'dots',
  )).toBe('dots');
  expect(resolveScrapeProtocol(
    'application/openmetrics-text;version="1.0.0', 'PrometheusText1.0.0',
  ))
    .toBe('PrometheusText1.0.0');
});

test('checks referenced rule files and PromQL types in configurations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-rule-check-'));
  directories.push(directory);
  const config = join(directory, 'prometheus.yml');
  const rule = join(directory, 'rules.yml');
  await writeFile(config, 'scrape_configs: []\nrule_files: [rules.yml]\n');
  await expect(runPromtool(['check', 'config', config]))
    .rejects.toThrow('rules.yml');
  await writeFile(rule,
    'groups: [{name: group, rules: [{record: output, expr: "rate(1)"}]}]\n');
  await expect(runPromtool(['check', 'config', config]))
    .rejects.toThrow('rate argument 1');
  await expect(runPromtool(['check', 'rules', rule]))
    .rejects.toThrow('rate argument 1');
  await writeFile(rule, 'groups: [{name: group, rules: '
    + '[{record: output, expr: "limitk(1, up)"}]}]\n');
  await expect(runPromtool(['check', 'rules', rule]))
    .rejects.toThrow('experimental');
  await expect(runPromtool([
    'check', 'rules', rule, '--enable-feature=promql-experimental-functions',
  ])).resolves.toBeUndefined();
  await expect(runPromtool([
    'check', 'config', config, '--enable-feature=promql-experimental-functions',
  ])).resolves.toBeUndefined();
  await expect(runPromtool(['check', 'rules', join(directory, '*.missing')]))
    .rejects.toThrow('No rule files matched');
});
