import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  getScrapeConfigBaseDirectory,
  getScrapeConfigSource,
  loadPrometheusConfig,
  parseByteSize,
  parsePrometheusConfig,
} from '../src/config/index.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import {
  applyMetricRelabelConfigs,
  applyRelabelConfigs,
  createMetricMetadataLookup,
  findMetricMetadataForSample,
  parseRelabelConfigs,
} from '../src/relabeling/index.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('Prometheus configuration', () => {
  test('parses defaults, scrape jobs, storage, alerts, remote endpoints and tracing', () => {
    const config = parsePrometheusConfig({
      global: {
        scrape_interval: '30s', scrape_timeout: '10s', evaluation_interval: '15s', rule_query_offset: '2s',
        body_size_limit: '1MB', sample_limit: 500, label_limit: 20, query_max_series: 100,
        query_max_samples_read: 1_000, query_max_duration: '5s', external_labels: { cluster: 'prod' },
      },
      storage: {
        exemplars: { max_exemplars: 50 },
        tsdb: { out_of_order_time_window: '30s', retention: { time: '7d', size: '1GB' } },
      },
      alerting: {
        alertmanagers: [{ scheme: 'https', path_prefix: '/alerts', timeout: '5s', static_configs: [{ targets: ['am:9093'] }] }],
      },
      remote_write: [{
        name: 'primary', url: 'https://remote.example/write', send_exemplars: true,
        headers: { 'x-tenant': 'team-a' },
        queue_config: { capacity: 100, max_samples_per_send: 10, min_backoff: '1s', max_backoff: '5s' },
      }],
      remote_read: [{ name: 'archive', url: 'https://remote.example/read', required_matchers: { cluster: 'prod' }, read_recent: true }],
      otlp: { translation_strategy: 'NoTranslation', promote_resource_attributes: ['service.name'], promote_scope_metadata: true },
      tracing: {
        client_type: 'http', endpoint: 'https://traces.example/v1/traces', sampling_fraction: 0.5,
        compression: 'gzip', timeout: '5s', headers: { authorization: 'Bearer token' },
      },
      rule_files: ['rules/*.yml'], scrape_config_files: ['jobs/*.yml'],
      scrape_configs: [{
        job_name: 'api', scheme: 'https', metrics_path: '/custom', params: { module: ['http', 'tcp'] },
        static_configs: [{ targets: ['api:9443'], labels: { region: 'eu' } }],
        file_sd_configs: [{ files: ['targets/*.yml'], refresh_interval: '1m' }],
        dns_sd_configs: [{ names: ['_metrics._tcp.example.net'], type: 'SRV', refresh_interval: '30s' }],
        http_sd_configs: [{ url: 'https://discovery.example/targets', refresh_interval: '1m' }],
        scrape_protocols: ['PrometheusText1.0.0', 'PrometheusText0.0.4'],
        metric_name_validation_scheme: 'legacy', metric_name_escaping_scheme: 'underscores',
        native_histogram_bucket_limit: 100, native_histogram_min_bucket_factor: 1.2,
        relabel_configs: [{ source_labels: ['__address__'], target_label: 'instance', replacement: '$1' }],
        metric_relabel_configs: [{ action: 'drop', source_labels: ['debug'], regex: 'true' }],
        http_config: { bearer_token: 'secret', follow_redirects: false, enable_http2: false },
      }],
    });

    expect(config).toMatchObject({
      scrapeIntervalMs: 30_000, scrapeTimeoutMs: 10_000, evaluationIntervalMs: 15_000,
      ruleQueryOffsetMs: 2_000, retentionTimeMs: 604_800_000, retentionSizeBytes: 1_073_741_824,
      queryMaxSeries: 100, queryMaxSamplesRead: 1_000, queryMaxDurationMs: 5_000,
      externalLabels: { cluster: 'prod' }, maxExemplars: 50,
      remoteWriteConfigs: [{ name: 'primary', sendExemplars: true, queueConfig: { capacity: 100 } }],
      remoteReadConfigs: [{ name: 'archive', readRecent: true }],
      otlp: { translationStrategy: 'NoTranslation', promoteScopeMetadata: true },
      tracing: { clientType: 'http', samplingFraction: 0.5, compression: 'gzip' },
      scrapeConfigs: [{
        jobName: 'api', scheme: 'https', metricsPath: '/custom', scrapeIntervalMs: 30_000,
        staticConfigs: [{ targets: ['api:9443'], labels: { region: 'eu' } }],
        fileSdConfigs: [{ refreshIntervalMs: 60_000 }], dnsSdConfigs: [{ type: 'SRV' }],
        httpSdConfigs: [{ url: 'https://discovery.example/targets' }], metricNameValidationScheme: 'legacy',
        bodySizeLimitBytes: 1_048_576, sampleLimit: 500, scrapeProtocols: ['PrometheusText1.0.0', 'PrometheusText0.0.4'],
      }],
    });
    expect(Object.isFrozen(config.scrapeConfigs)).toBe(true);
    expect(getScrapeConfigSource(config, 'api')?.job_name).toBe('api');
    const cloned = getScrapeConfigSource(config, 'api');
    if (cloned) {cloned.job_name = 'changed';}
    expect(getScrapeConfigSource(config, 'api')?.job_name).toBe('api');
    expect(getScrapeConfigBaseDirectory(config, 'api')).toBeUndefined();
  });

  test('loads split scrape files relative to their own directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-config-'));
    temporaryDirectories.push(directory);
    await mkdir(join(directory, 'jobs', 'nested'), { recursive: true });
    await writeFile(join(directory, 'prometheus.yml'), [
      'global:', '  scrape_interval: 30s', 'scrape_config_files:', '  - jobs/**/*.yml',
      'scrape_configs:', '  - job_name: main', '    static_configs:', '      - targets: [localhost:9090]', '',
    ].join('\n'));
    const splitFile = join(directory, 'jobs', 'nested', 'worker.yml');
    await writeFile(splitFile, [
      'scrape_configs:', '  - job_name: worker', '    scrape_failure_log_file: failures.log',
      '    static_configs:', '      - targets: [localhost:9100]', '',
    ].join('\n'));

    const config = await loadPrometheusConfig(join(directory, 'prometheus.yml'));
    expect(config.scrapeConfigs.map(({ jobName }) => jobName)).toEqual(['main', 'worker']);
    expect(getScrapeConfigBaseDirectory(config, 'main')).toBe(directory);
    expect(getScrapeConfigBaseDirectory(config, 'worker')).toBe(dirname(splitFile));
    expect(config.scrapeConfigs[1]?.scrapeFailureLogFile).toBe(join(dirname(splitFile), 'failures.log'));
    await expect(loadPrometheusConfig(join(directory, 'prometheus.yml'), { })).resolves.toMatchObject({ scrapeConfigs: expect.any(Array) });
  });

  test('resolves global, tracing, and main-job files while accepting empty split files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-config-paths-'));
    temporaryDirectories.push(directory);
    const jobsDirectory = join(directory, 'jobs');
    await mkdir(jobsDirectory, { recursive: true });
    const configPath = join(directory, 'prometheus.yml');
    await writeFile(configPath, [
      'global:', '  scrape_failure_log_file: logs/global-failures.log', '  query_log_file: logs/queries.log',
      'tracing:', '  endpoint: https://traces.example:4318',
      '  tls_config:', '    ca_file: tls/ca.pem', '    cert_file: tls/client.pem', '    key_file: tls/client-key.pem',
      'scrape_config_files:', '  - jobs/*.yml',
      'scrape_configs:', '  - job_name: main', '    scrape_failure_log_file: logs/main-failures.log',
      '    static_configs:', '      - targets: [localhost:9090]', '',
    ].join('\n'));
    await writeFile(join(jobsDirectory, 'empty.yml'), '{}\n');

    const config = await loadPrometheusConfig(configPath);
    expect(config.scrapeFailureLogFile).toBe(join(directory, 'logs/global-failures.log'));
    expect(config.queryLogFile).toBe(join(directory, 'logs/queries.log'));
    expect(config.scrapeConfigs).toHaveLength(1);
    expect(config.scrapeConfigs[0]?.scrapeFailureLogFile).toBe(join(directory, 'logs/main-failures.log'));
    expect(config.tracing.tlsConfig).toMatchObject({
      caFile: join(directory, 'tls/ca.pem'),
      certFile: join(directory, 'tls/client.pem'),
      keyFile: join(directory, 'tls/client-key.pem'),
    });

    const inlineTlsPath = join(directory, 'inline-tls.yml');
    await writeFile(inlineTlsPath, [
      'tracing:', '  tls_config:', '    ca: inline-ca', '    cert: inline-cert', '    key: inline-key',
      'scrape_configs:', '  - job_name: inline-tls', '    static_configs:', '      - targets: [localhost:9091]', '',
    ].join('\n'));
    const inlineTlsConfig = await loadPrometheusConfig(inlineTlsPath);
    expect(inlineTlsConfig.tracing.tlsConfig).toMatchObject({ ca: 'inline-ca', cert: 'inline-cert', key: 'inline-key' });
  });

  test('reports invalid and duplicate jobs from split scrape files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-config-errors-'));
    temporaryDirectories.push(directory);
    const jobsDirectory = join(directory, 'jobs');
    await mkdir(jobsDirectory, { recursive: true });
    const configPath = join(directory, 'prometheus.yml');
    await writeFile(configPath, 'scrape_config_files:\n  - jobs/*.yml\n');

    await writeFile(join(jobsDirectory, 'invalid.yml'), [
      'scrape_configs:', '  - job_name: invalid', '    metrics_path: []', '',
    ].join('\n'));
    await expect(loadPrometheusConfig(configPath)).rejects.toThrow('error parsing scrape config file');

    await rm(join(jobsDirectory, 'invalid.yml'));
    const jobConfig = ['scrape_configs:', '  - job_name: duplicate', '    static_configs:', '      - targets: [localhost:9090]', ''].join('\n');
    await writeFile(join(jobsDirectory, 'a.yml'), jobConfig);
    await writeFile(join(jobsDirectory, 'b.yml'), jobConfig);
    await expect(loadPrometheusConfig(configPath)).rejects.toThrow('found multiple scrape configs with job name');
  });

  test('rejects malformed intervals, duplicate jobs, invalid limits and inconsistent settings', () => {
    expect(parseByteSize('2KB', 'size')).toBe(2_048);
    for (const value of [null, '1k', '1.5MB', '01KB']) {expect(() => parseByteSize(value, 'size')).toThrow();}
    expect(() => parseByteSize('999999999999999999EB', 'size')).toThrow('safe byte range');
    expect(() => parsePrometheusConfig(null)).toThrow('must be a mapping');
    expect(() => parsePrometheusConfig({ scrape_configs: {} })).toThrow('must be a sequence');
    expect(() => parsePrometheusConfig({ scrape_configs: [{ job_name: 'x' }, { job_name: 'x' }] })).toThrow('Duplicate scrape job');
    expect(() => parsePrometheusConfig({ global: { scrape_interval: '5s', scrape_timeout: '6s' } })).toThrow('must not exceed');
    const relativePath = parsePrometheusConfig({
      scrape_configs: [{ job_name: 'x', metrics_path: 'metrics' }],
    });
    expect(relativePath.scrapeConfigs[0]?.metricsPath).toBe('metrics');
    expect(() => parsePrometheusConfig({ global: { sample_limit: -1 } })).toThrow('non-negative safe integer');
    expect(() => parsePrometheusConfig({ global: { metric_name_validation_scheme: 'legacy', metric_name_escaping_scheme: 'allow-utf-8' } }))
      .toThrow('requires metric_name_validation_scheme utf8');
    expect(() => parsePrometheusConfig({ scrape_configs: [{ job_name: 'x', scrape_protocols: ['OpenMetricsText2.0.0'] }] }))
      .toThrow('must be one of');
    expect(parsePrometheusConfig({ scrape_configs: [{ job_name: 'x', scrape_protocols: ['OpenMetricsText2.0.0'] }] }, { enableOpenMetrics2: true }))
      .toMatchObject({ scrapeConfigs: [{ scrapeProtocols: ['OpenMetricsText2.0.0'] }] });
  });

  test('validates remote endpoints, OTLP options, tracing headers and HTTP auth', () => {
    expect(() => parsePrometheusConfig({ remote_read: [{ url: 'ftp://remote.example' }] })).toThrow('absolute HTTP or HTTPS URL');
    expect(() => parsePrometheusConfig({ remote_write: [{ url: 'ftp://remote.example' }] })).toThrow('must use http or https');
    expect(() => parsePrometheusConfig({ remote_write: [{ url: 'https://user:pass@remote.example' }] })).toThrow('credentials must be configured');
    expect(() => parsePrometheusConfig({ remote_read: [{ url: 'https://remote.example', headers: { authorization: 'x' } }] }))
      .toThrow('set by the remote read protocol');
    expect(() => parsePrometheusConfig({ remote_write: [{ url: 'https://remote.example', headers: { 'content-type': 'x' } }] }))
      .toThrow('set by the remote write protocol');
    expect(() => parsePrometheusConfig({ otlp: { promote_all_resource_attributes: true, promote_resource_attributes: ['x'] } }))
      .toThrow('cannot be combined');
    expect(() => parsePrometheusConfig({ otlp: { ignore_resource_attributes: ['x'] } })).toThrow('requires otlp.promote_all_resource_attributes');
    expect(() => parsePrometheusConfig({ tracing: { headers: { Authorization: 'a', authorization: 'b' } } })).toThrow('duplicate header');
    expect(() => parsePrometheusConfig({ tracing: { endpoint: ' host:4317' } })).toThrow('surrounding whitespace');
    expect(() => parsePrometheusConfig({ tracing: { endpoint: 'https://user:pass@example:4317' } })).toThrow('without credentials');
    expect(() => parsePrometheusConfig({ scrape_configs: [{
      job_name: 'x', http_config: { basic_auth: { username: 'a', password: 'b' }, bearer_token: 'conflict' },
    }] })).toThrow('only one of basic_auth');
    expect(() => parsePrometheusConfig({ alerting: { alertmanagers: [{ path_prefix: '/a?b' }] } })).toThrow('absolute URL path');
  });
});

describe('relabeling', () => {
  const source = normalizeLabels([
    { name: '__name__', value: 'http_requests_total' },
    { name: 'environment', value: 'Production' },
    { name: 'instance', value: 'api-17.example' },
    { name: 'job', value: 'api' },
  ]);

  test('parses supported actions and applies replace, case, hash, keep and drop rules', () => {
    const configs = parseRelabelConfigs([
      { source_labels: ['instance'], regex: 'api-([0-9]+)\\.(.*)', target_label: 'node', replacement: '$1' },
      { source_labels: ['environment'], target_label: 'environment', action: 'lowercase' },
      { source_labels: ['job'], target_label: 'job_upper', action: 'uppercase' },
      { source_labels: ['job'], target_label: 'shard', action: 'hashmod', modulus: 16 },
      { source_labels: ['job'], regex: 'api', action: 'keep' },
    ], 'relabel_configs');
    const result = applyRelabelConfigs(source, configs);
    expect(result).toEqual(expect.arrayContaining([
      { name: 'node', value: '17' }, { name: 'environment', value: 'production' },
      { name: 'job_upper', value: 'API' },
    ]));
    expect(result?.find(({ name }) => name === 'shard')?.value).toMatch(/^\d+$/u);
    expect(applyRelabelConfigs(source, parseRelabelConfigs([{ action: 'drop', source_labels: ['job'], regex: 'api' }], 'drop')))
      .toBeUndefined();
    expect(applyRelabelConfigs(source, parseRelabelConfigs([{ action: 'keep', source_labels: ['job'], regex: 'worker' }], 'keep')))
      .toBeUndefined();
  });

  test('applies equality, mapping and label selection actions', () => {
    expect(applyRelabelConfigs(source, parseRelabelConfigs([
      { action: 'keepequal', source_labels: ['job'], target_label: 'job' },
    ], 'equal'))).toBeDefined();
    expect(applyRelabelConfigs(source, parseRelabelConfigs([
      { action: 'dropequal', source_labels: ['job'], target_label: 'job' },
    ], 'equal'))).toBeUndefined();
    const mapped = applyRelabelConfigs(source, parseRelabelConfigs([
      { action: 'labelmap', regex: '(.*)', replacement: 'copy_$1' },
    ], 'map'));
    expect(mapped?.some(({ name }) => name === 'copy_job')).toBe(true);
    const kept = applyRelabelConfigs(source, parseRelabelConfigs([{ action: 'labelkeep', regex: '__name__|job' }], 'keep'));
    expect(kept?.map(({ name }) => name)).toEqual(['__name__', 'job']);
    const dropped = applyRelabelConfigs(source, parseRelabelConfigs([{ action: 'labeldrop', regex: 'environment|instance' }], 'drop'));
    expect(dropped?.map(({ name }) => name)).toEqual(['__name__', 'job']);
    const deleted = applyRelabelConfigs(source, parseRelabelConfigs([
      { action: 'replace', source_labels: ['job'], target_label: 'job', replacement: '' },
    ], 'delete'));
    expect(deleted?.some(({ name }) => name === 'job')).toBe(false);
  });

  test('validates rule schemas and regexes before execution', () => {
    for (const invalid of [
      {},
      { action: 'unknown' },
      { action: 'hashmod', target_label: 'x', modulus: 0 },
      { action: 'replace' },
      { action: 'keepequal', target_label: 'x', regex: '.*' },
      { action: 'labeldrop', source_labels: ['job'], regex: '.*' },
      { action: 'lowercase', target_label: 'x', replacement: 'bad' },
      { source_labels: ['job'], regex: '[' },
    ]) {
      expect(() => parseRelabelConfigs([invalid], 'relabel')).toThrow();
    }
    expect(() => parseRelabelConfigs({}, 'relabel')).toThrow('must be a sequence');
    expect(() => parseRelabelConfigs([{ source_labels: [''] }], 'relabel')).toThrow('non-empty string');
  });

  test('validates static __type__ and labelmap replacements like Prometheus', () => {
    const typeRule = (replacement: string): unknown => ({
      target_label: '__type__',
      replacement,
    });
    expect(() => parseRelabelConfigs([typeRule('countr')], 'relabel')).toThrow(
      'replacement "countr" is not a metric type',
    );
    const allowed = ['counter', 'gaugehistogram', 'unknown', '', '$1'];
    for (const replacement of allowed) {
      expect(() => parseRelabelConfigs([typeRule(replacement)], 'relabel'))
        .not.toThrow();
    }
    expect(() => parseRelabelConfigs([
      { target_label: 'kind', replacement: 'countr' },
    ], 'relabel')).not.toThrow();
    expect(() => parseRelabelConfigs([
      { action: 'labelmap', replacement: '' },
    ], 'relabel')).toThrow('replacement must be a label name for labelmap');
  });

  test('validates malformed relabel mappings and optional fields', () => {
    expect(parseRelabelConfigs(undefined, 'relabel')).toEqual([]);
    for (const input of [null, [], 1, 'rule']) {
      expect(() => parseRelabelConfigs([input], 'relabel')).toThrow('must be a mapping');
    }
    expect(() => parseRelabelConfigs([{ source_labels: 'job' }], 'relabel')).toThrow('source_labels must be a sequence');
    expect(() => parseRelabelConfigs([{ source_labels: [1] }], 'relabel')).toThrow('non-empty string');
    expect(() => parseRelabelConfigs([{ action: 1 }], 'relabel')).toThrow('supported relabel action');
    expect(
      parseRelabelConfigs(
        [{ action: 'replace', target_label: 'bad\u0000name' }],
        'relabel',
      ),
    ).toMatchObject([{ targetLabel: 'bad\u0000name' }]);
    for (const field of ['regex', 'separator', 'replacement']) {
      expect(() => parseRelabelConfigs([{ target_label: 'x', [field]: 1 }], 'relabel')).toThrow(`${field} must be a string`);
    }
    for (const config of [
      { action: 'keepequal', target_label: 'x', regex: 'x' },
      { action: 'labeldrop', separator: ',' },
      { action: 'labelkeep', replacement: 'x' },
      { action: 'keepequal', modulus: 1 },
      { action: 'dropequal', separator: ',' },
    ]) {
      expect(() => parseRelabelConfigs([config], 'relabel')).toThrow();
    }
    expect(() => parseRelabelConfigs([{ action: 'hashmod', target_label: 'x', modulus: Number.MAX_SAFE_INTEGER + 1 }], 'relabel'))
      .toThrow('positive safe integer');
  });

  test('covers relabel execution with absent sources and unmatched or invalid replacements', () => {
    const missingSource = parseRelabelConfigs([
      { action: 'replace', source_labels: ['missing'], target_label: 'joined', replacement: 'empty' },
      { action: 'hashmod', source_labels: ['also_missing'], target_label: 'shard', modulus: 1 },
    ], 'relabel');
    expect(applyRelabelConfigs(source, missingSource)).toEqual(expect.arrayContaining([
      { name: 'joined', value: 'empty' }, { name: 'shard', value: '0' },
    ]));
    expect(applyRelabelConfigs(source, parseRelabelConfigs([
      { action: 'replace', source_labels: ['job'], regex: 'worker', target_label: 'new', replacement: 'value' },
    ], 'relabel'))).toEqual(source);
    const invalidExpandedName = applyRelabelConfigs(
      [{ name: 'x', value: '\ud800' }],
      parseRelabelConfigs([{ source_labels: ['x'], regex: '(.*)', target_label: '$1', replacement: 'value' }], 'relabel'),
    );
    expect(invalidExpandedName).toEqual([{ name: 'x', value: '\ud800' }]);
    expect(applyRelabelConfigs(source, [
      { sourceLabels: ['job'], separator: ';', regex: '(.*)', targetLabel: 'hash', replacement: '$1', action: 'hashmod' },
    ])?.find(({ name }) => name === 'hash')?.value).toBe('0');
  });

  test('covers equal actions, virtual metadata, and label mapping skips', () => {
    const equalSource = normalizeLabels([
      { name: 'job', value: 'api' }, { name: 'other', value: 'worker' },
    ]);
    expect(applyRelabelConfigs(equalSource, parseRelabelConfigs([
      { action: 'keepequal', source_labels: ['job'], target_label: 'other' },
    ], 'equal'))).toBeUndefined();
    expect(applyRelabelConfigs(equalSource, parseRelabelConfigs([
      { action: 'dropequal', source_labels: ['job'], target_label: 'other' },
    ], 'equal'))).toBeDefined();
    expect(applyRelabelConfigs(equalSource, parseRelabelConfigs([
      { action: 'keepequal', source_labels: ['job'], target_label: 'missing' },
    ], 'equal'))).toBeUndefined();

    const gaugeMetadata = createMetricMetadata({ metricFamilyName: 'requests', type: 'gauge', help: 'help', unit: 'items' });
    const gaugeSample = normalizeLabels([
      { name: '__name__', value: 'requests' }, { name: 'job', value: 'api' },
    ]);
    const unknownType = applyMetricRelabelConfigs(gaugeSample, gaugeMetadata, parseRelabelConfigs([
      { source_labels: ['job'], target_label: '__type__', replacement: 'unknown' },
    ], 'metric_relabel'));
    expect(unknownType?.metadata).toEqual({ metricFamilyName: 'requests', type: 'unknown', help: 'help', unit: 'items' });

    const reservedMap = applyMetricRelabelConfigs(gaugeSample, gaugeMetadata, parseRelabelConfigs([
      { action: 'labelmap', regex: 'job', replacement: '__help__' },
      { action: 'labelmap', regex: 'does_not_match', replacement: 'copy_$1' },
    ], 'metric_relabel'));
    expect(reservedMap?.metadata).toEqual(gaugeMetadata);
    const invalidMappedName = parseRelabelConfigs([
      { action: 'labelmap', regex: '^job$', replacement: 'bad\u0000name' },
    ], 'metric_relabel');
    expect(applyRelabelConfigs(equalSource, invalidMappedName)).toContainEqual({
      name: 'bad\u0000name',
      value: 'api',
    });
  });

  test('indexes metadata lookups with the same results as a full scan', () => {
    const types = ['unknown', 'counter', 'gauge', 'histogram',
      'gaugehistogram', 'summary', 'info'] as const;
    const stems = ['a', 'a_total', 'a_info', 'a_g', 'a_count', 'b'];
    const suffixes = ['', '_total', '_info', '_bucket', '_sum', '_count',
      '_gsum', '_gcount', '_created', '_total_total'];
    let seed = 7;
    const next = (limit: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % limit;
    };
    for (let round = 0; round < 200; round += 1) {
      const metadata = Array.from({ length: 1 + next(6) }, () =>
        createMetricMetadata({
          metricFamilyName: stems[next(stems.length)]!,
          type: types[next(types.length)]!,
          help: String(next(3)),
          unit: '',
        }));
      const lookup = createMetricMetadataLookup(metadata);
      for (const stem of stems) {
        for (const suffix of suffixes) {
          const name = stem + suffix;
          expect(lookup(name), name).toBe(
            findMetricMetadataForSample(name, metadata),
          );
        }
      }
    }
  });

  test('covers metadata lookup precedence and unknown family candidates', () => {
    const exact = createMetricMetadata({ metricFamilyName: 'requests', type: 'gauge', help: '', unit: '' });
    expect(findMetricMetadataForSample('requests', [exact])).toEqual(exact);
    expect(findMetricMetadataForSample('other_total', [exact])).toBeUndefined();
    const suffixedCounter = createMetricMetadata({ metricFamilyName: 'jobs', type: 'counter', help: '', unit: '' });
    expect(findMetricMetadataForSample('jobs_total', [suffixedCounter])).toEqual(suffixedCounter);
    const alreadySuffixedFamily = createMetricMetadata({ metricFamilyName: 'jobs_total', type: 'counter', help: '', unit: '' });
    expect(findMetricMetadataForSample('jobs_total_total', [alreadySuffixedFamily])).toBeUndefined();
    const duplicateUnknown = createMetricMetadata({ metricFamilyName: 'legacy', type: 'unknown', help: '', unit: '' });
    expect(findMetricMetadataForSample('legacy_total', [duplicateUnknown, duplicateUnknown])).toEqual(duplicateUnknown);

    const unknownSample = normalizeLabels([{ name: '__name__', value: 'legacy_total' }]);
    const renamedType = applyMetricRelabelConfigs(unknownSample, createMetricMetadata({
      metricFamilyName: 'legacy', type: 'unknown', help: 'legacy help', unit: '',
    }), parseRelabelConfigs([
      { source_labels: ['__name__'], target_label: '__type__', replacement: 'counter' },
    ], 'metric_relabel'));
    expect(renamedType?.metadata).toEqual({ metricFamilyName: 'legacy', type: 'counter', help: 'legacy help', unit: '' });

    const noDetails = createMetricMetadata({ metricFamilyName: 'legacy', type: 'unknown', help: '', unit: '' });
    expect(applyMetricRelabelConfigs(unknownSample, noDetails, [])?.metadata).toEqual(noDetails);
    expect(applyMetricRelabelConfigs(unknownSample, createMetricMetadata({
      metricFamilyName: 'legacy', type: 'unknown', help: 'legacy help', unit: '',
    }), parseRelabelConfigs([{ action: 'drop', source_labels: ['__name__'], regex: 'legacy_total' }], 'metric_relabel')))
      .toBeUndefined();
    const removedName = applyMetricRelabelConfigs(unknownSample, noDetails, parseRelabelConfigs([
      { source_labels: ['__name__'], target_label: '__name__', replacement: '' },
    ], 'metric_relabel'));
    expect(removedName?.metadata).toBeUndefined();
  });

  test('rebuilds family names from histogram, gauge histogram, and summary suffixes', () => {
    const cases = [
      { type: 'histogram' as const, suffixes: ['_bucket', '_sum', '_count'] },
      { type: 'gaugehistogram' as const, suffixes: ['_bucket', '_gsum', '_gcount'] },
      { type: 'summary' as const, suffixes: ['_sum', '_count'] },
    ];
    for (const { type, suffixes } of cases) {
      const metadata = createMetricMetadata({ metricFamilyName: 'unrelated', type, help: '', unit: '' });
      for (const suffix of suffixes) {
        const result = applyMetricRelabelConfigs(
          normalizeLabels([{ name: '__name__', value: `old${suffix}` }]),
          metadata,
          parseRelabelConfigs([{
            source_labels: ['__name__'], target_label: '__name__', replacement: `new${suffix}`,
          }], 'metric_relabel'),
        );
        expect(result?.metadata?.metricFamilyName).toBe(`new`);
        expect(result?.metadata?.type).toBe(type);
      }
      const unmatched = applyMetricRelabelConfigs(
        normalizeLabels([{ name: '__name__', value: 'old_metric' }]),
        metadata,
        parseRelabelConfigs([{
          source_labels: ['__name__'], target_label: '__name__', replacement: 'new_metric',
        }], 'metric_relabel'),
      );
      expect(unmatched?.metadata?.metricFamilyName).toBe('new_metric');
    }
  });

  test('handles absent metric names and metadata family boundary cases', () => {
    const gaugeMetadata = createMetricMetadata({ metricFamilyName: 'previous', type: 'gauge', help: '', unit: '' });
    const addedName = applyMetricRelabelConfigs([], gaugeMetadata, parseRelabelConfigs([
      { source_labels: ['__name__'], regex: '', target_label: '__name__', replacement: 'created' },
    ], 'metric_relabel'));
    expect(addedName?.metadata?.metricFamilyName).toBe('created');
    expect(addedName?.sourceMetadata).toBeUndefined();
    const metadataFromRelabeledType = applyMetricRelabelConfigs(
      normalizeLabels([{ name: '__name__', value: 'generated_metric' }]),
      undefined,
      parseRelabelConfigs([{ target_label: '__type__', replacement: 'gauge' }], 'metric_relabel'),
    );
    expect(metadataFromRelabeledType?.metadata).toMatchObject({ metricFamilyName: 'generated_metric', type: 'gauge' });
    expect(applyMetricRelabelConfigs([], gaugeMetadata, [])?.metadata).toBeUndefined();
    const emptyFamily = applyMetricRelabelConfigs(
      normalizeLabels([{ name: '__name__', value: 'old_metric' }]),
      createMetricMetadata({ metricFamilyName: 'unrelated', type: 'histogram', help: 'help', unit: '' }),
      parseRelabelConfigs([{
        source_labels: ['__name__'], target_label: '__name__', replacement: '_bucket',
      }], 'metric_relabel'),
    );
    expect(emptyFamily?.metadata).toBeUndefined();
    expect(applyMetricRelabelConfigs(
      normalizeLabels([{ name: '__name__', value: 'plain' }]), undefined, [],
    )?.metadata).toBeUndefined();
  });

  test('covers direct action fallbacks and non-matching drop rules', () => {
    expect(applyRelabelConfigs(source, parseRelabelConfigs([
      { action: 'drop', source_labels: ['job'], regex: 'worker' },
    ], 'relabel'))).toEqual(source);
    for (const config of [
      { sourceLabels: ['job'], separator: ';', regex: '(.*)', replacement: '$1', action: 'hashmod' as const },
      { sourceLabels: ['job'], separator: ';', regex: '(.*)', replacement: '$1', action: 'lowercase' as const },
      { sourceLabels: ['job'], separator: ';', regex: '(.*)', replacement: '$1', action: 'uppercase' as const },
    ]) {
      expect(() => applyRelabelConfigs(source, [config])).toThrow('Invalid label name');
    }
    const directReplace = {
      sourceLabels: ['job'], separator: ';', regex: '(.*)', replacement: 'unused', action: 'replace' as const,
    };
    expect(applyRelabelConfigs(source, [directReplace])).toEqual(source);
    const implicitEqual = { sourceLabels: ['missing'], separator: ';', regex: '(.*)', replacement: '$1', action: 'keepequal' as const };
    expect(applyRelabelConfigs(source, [implicitEqual])).toBeDefined();
    const implicitDropEqual = { ...implicitEqual, action: 'dropequal' as const };
    expect(applyRelabelConfigs(source, [implicitDropEqual])).toBeUndefined();
  });

  test('tracks family metadata through relabeling and detects suffix metadata', () => {
    const metadata = createMetricMetadata({ metricFamilyName: 'http_requests', type: 'counter', help: 'Requests', unit: 'requests' });
    expect(findMetricMetadataForSample('http_requests_total', [metadata])).toEqual(metadata);
    expect(findMetricMetadataForSample('http_requests_created', [metadata])).toBeUndefined();
    const renamed = applyMetricRelabelConfigs(source, metadata, parseRelabelConfigs([
      { source_labels: ['__name__'], regex: '(.*)', target_label: '__name__', replacement: 'renamed_total' },
    ], 'metric_relabel'));
    expect(renamed).toMatchObject({
      metadata: { metricFamilyName: 'renamed', type: 'counter', help: 'Requests', unit: 'requests' },
      sourceMetadata: { metricFamilyName: 'http_requests_total', type: 'counter' },
    });
    expect(renamed?.labels).toEqual(expect.arrayContaining([{ name: '__name__', value: 'renamed_total' }]));
    const dropped = applyMetricRelabelConfigs(source, metadata, parseRelabelConfigs([
      { action: 'drop', source_labels: ['job'], regex: 'api' },
    ], 'metric_relabel'));
    expect(dropped).toBeUndefined();
    expect(applyMetricRelabelConfigs(source, undefined, []).metadata).toBeUndefined();
  });

  test('matches metadata suffixes and preserves virtual metadata through relabel actions', () => {
    const families = [
      { name: 'request_duration', type: 'histogram' as const, samples: ['request_duration_bucket', 'request_duration_sum', 'request_duration_count'] },
      { name: 'queue_depth', type: 'gaugehistogram' as const, samples: ['queue_depth_bucket', 'queue_depth_gsum', 'queue_depth_gcount'] },
      { name: 'rpc_latency', type: 'summary' as const, samples: ['rpc_latency_sum', 'rpc_latency_count'] },
      { name: 'build', type: 'info' as const, samples: ['build_info'] },
      { name: 'legacy', type: 'unknown' as const, samples: ['legacy_total', 'legacy_bucket', 'legacy_count'] },
    ];
    for (const family of families) {
      const metadata = createMetricMetadata({ metricFamilyName: family.name, type: family.type, help: 'help', unit: '' });
      for (const sampleName of family.samples) {
        expect(findMetricMetadataForSample(sampleName, [metadata])).toEqual(metadata);
      }
    }

    const gaugeMetadata = createMetricMetadata({ metricFamilyName: 'requests', type: 'gauge', help: 'request count', unit: 'items' });
    const sourceSample = normalizeLabels([
      { name: '__name__', value: 'requests' }, { name: 'job', value: 'api' },
    ]);
    const mapped = applyMetricRelabelConfigs(sourceSample, gaugeMetadata, parseRelabelConfigs([
      { action: 'labelmap', regex: 'job', replacement: '__type__' },
    ], 'metric_relabel'));
    expect(mapped?.metadata).toEqual(gaugeMetadata);
    const dropped = applyMetricRelabelConfigs(sourceSample, gaugeMetadata, parseRelabelConfigs([
      { action: 'labeldrop', regex: 'job' },
    ], 'metric_relabel'));
    expect(dropped?.metadata).toEqual(gaugeMetadata);
    const kept = applyMetricRelabelConfigs(sourceSample, gaugeMetadata, parseRelabelConfigs([
      { action: 'labelkeep', regex: '__name__' },
    ], 'metric_relabel'));
    expect(kept?.metadata).toEqual(gaugeMetadata);

    const unknownMetadata = createMetricMetadata({ metricFamilyName: 'legacy', type: 'unknown', help: 'legacy metric', unit: '' });
    const renamedUnknown = applyMetricRelabelConfigs(
      normalizeLabels([{ name: '__name__', value: 'legacy_total' }]),
      unknownMetadata,
      parseRelabelConfigs([{
        source_labels: ['__name__'], target_label: '__name__', regex: '.*', replacement: 'renamed',
      }], 'metric_relabel'),
    );
    expect(renamedUnknown?.metadata).toBeUndefined();
  });
});
