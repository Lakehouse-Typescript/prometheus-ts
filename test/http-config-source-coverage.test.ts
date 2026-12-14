import { describe, expect, test } from 'vitest';
import {
  getPrometheusConfigSource,
  parsePrometheusConfig,
} from '../src/config/index.js';
import {
  normalizedPrometheusConfigSource,
  redactConfigSecrets,
  relabelConfigToApi,
} from '../src/server/http-config-source.js';

describe('HTTP config source coverage', () => {
  test('redacts credentials in nested values, headers, and URLs', () => {
    const redacted = redactConfigSecrets({
      scrape_configs: [
        {
          basic_auth: { password: 'pass', password_file: '/secret/password' },
          client_secret_file_path: '/secret/client',
          credential: 'credential',
          private_key_id: 'key-id',
          ca_file: '/secret/ca',
          cert: 'certificate',
          headers: {
            Authorization: 'Bearer secret',
            'X-Plain': 'still private',
          },
          http_headers: {
            'X-Values': {
              values: ['plain', 'value'],
              secrets: ['secret'],
              files: ['/secret/file'],
              other: 'plain',
            },
            'X-Invalid': null,
            'X-Array': ['raw'],
          },
          proxy_connect_header: {
            Authorization: ['one', 'two'],
            'X-Bad': 'raw',
          },
          endpoint_url:
            'https://user:password@service.example/path?auth=one&sig=two&' +
              'token=three&region=west#keep',
          safe_url: 'https://service.example/path?token=secret',
          metrics_path: 'not a URL?token=raw#fragment',
          other_url: 'https://service.example/path?region=west',
        },
      ],
      nested: [{ token: 'secret', passphrase: 'secret', apiKey: 'secret' }],
      unchanged: 7,
      empty: null,
    }) as Record<string, unknown>;
    const scrape = (redacted.scrape_configs as Record<string, unknown>[])[0]!;

    expect(scrape).toMatchObject({
      basic_auth: { password: '[REDACTED]', password_file: '[REDACTED]' },
      client_secret_file_path: '[REDACTED]',
      credential: '[REDACTED]',
      private_key_id: '[REDACTED]',
      ca_file: '[REDACTED]',
      cert: '[REDACTED]',
      headers: { Authorization: '[REDACTED]', 'X-Plain': '[REDACTED]' },
      http_headers: {
        'X-Values': {
          values: ['[REDACTED]', '[REDACTED]'],
          secrets: ['[REDACTED]'],
          files: ['/secret/file'],
          other: 'plain',
        },
        'X-Invalid': '[REDACTED]',
        'X-Array': '[REDACTED]',
      },
      proxy_connect_header: {
        Authorization: ['[REDACTED]', '[REDACTED]'],
        'X-Bad': '[REDACTED]',
      },
    });
    expect(scrape.endpoint_url).toContain('auth=%5BREDACTED%5D');
    expect(scrape.endpoint_url).toContain('sig=%5BREDACTED%5D');
    expect(scrape.endpoint_url).toContain('token=%5BREDACTED%5D');
    expect(scrape.endpoint_url).toContain('region=west');
    expect(scrape.endpoint_url).toContain('%5BREDACTED%5D:%5BREDACTED%5D@');
    expect(scrape.safe_url).toBe(
      'https://service.example/path?token=%5BREDACTED%5D',
    );
    expect(scrape.metrics_path).toBe('not a URL?token=%5BREDACTED%5D#fragment');
    expect(scrape.other_url).toBe('https://service.example/path?region=west');
    expect(redacted.nested).toEqual([
      { token: '[REDACTED]', passphrase: '[REDACTED]', apiKey: '[REDACTED]' },
    ]);
    expect(redacted.unchanged).toBe(7);
    expect(redacted.empty).toBeNull();
  });

  test('normalizes configured and default Prometheus settings into the API source shape', () => {
    const config = parsePrometheusConfig({
      global: {
        scrape_interval: '30s',
        scrape_timeout: '10s',
        evaluation_interval: '1m',
        rule_query_offset: '5s',
        metric_name_escaping_scheme: 'underscores',
        always_scrape_classic_histograms: false,
        convert_classic_histograms_to_nhcb: false,
        external_labels: { cluster: 'west' },
        query_max_series: 50,
        query_max_samples_read: 100,
        query_max_duration: '30s',
        query_log_file: 'logs/queries.log',
        scrape_failure_log_file: 'logs/failures.log',
        body_size_limit: '1MB',
        sample_limit: 10,
        target_limit: 20,
        keep_dropped_targets: 4,
        label_limit: 5,
        label_name_length_limit: 40,
        label_value_length_limit: 80,
      },
      storage: {
        tsdb: {
          retention: { time: '30d', size: '2GB' },
          out_of_order_time_window: '5m',
        },
        exemplars: { max_exemplars: 42 },
      },
      rule_files: ['rules/*.yml'],
      scrape_config_files: ['jobs/*.yml'],
      scrape_configs: [
        {
          job_name: 'source',
          scrape_interval: '30s',
          scrape_timeout: '10s',
          metrics_path: '/probe',
          scheme: 'https',
          params: { module: ['http_2xx'] },
          honor_labels: true,
          honor_timestamps: false,
          track_timestamps_staleness: true,
          extra_scrape_metrics: true,
          scrape_native_histograms: true,
          convert_classic_histograms_to_nhcb: true,
          always_scrape_classic_histograms: true,
          body_size_limit: '2MB',
          sample_limit: 11,
          target_limit: 21,
          keep_dropped_targets: 5,
          label_limit: 6,
          label_name_length_limit: 41,
          label_value_length_limit: 81,
          native_histogram_bucket_limit: 128,
          native_histogram_min_bucket_factor: 1.1,
          scrape_failure_log_file: 'logs/job-failures.log',
          fallback_scrape_protocol: 'PrometheusText0.0.4',
          static_configs: [
            { targets: ['metrics.example:9100'], labels: { team: 'platform' } },
          ],
          relabel_configs: [
            { source_labels: ['__address__'], target_label: 'instance' },
          ],
          metric_relabel_configs: [
            { source_labels: ['__name__'], regex: 'debug_.*', action: 'drop' },
          ],
        },
      ],
      remote_write: [
        {
          name: 'writer',
          url: 'https://remote.example/write',
          remote_timeout: '2m',
          protobuf_message: 'io.prometheus.write.v2.Request',
          send_exemplars: true,
          send_native_histograms: true,
          convert_nhcb_to_classic: true,
          metadata_config: { send: true },
          headers: { 'x-source': 'test' },
          queue_config: {
            capacity: 200,
            max_memory_bytes: 5_000_000,
            max_disk_bytes: 10_000_000,
            max_samples_per_send: 50,
            min_backoff: '10ms',
            max_backoff: '1s',
          },
          write_relabel_configs: [
            { source_labels: ['job'], target_label: 'job_copy' },
          ],
        },
        { url: 'https://direct.example/write' },
      ],
      remote_read: [
        {
          name: 'reader',
          url: 'https://remote.example/read',
          remote_timeout: '2m',
          read_recent: true,
          filter_external_labels: true,
          required_matchers: { cluster: 'west' },
          headers: { 'x-source': 'test' },
        },
        { url: 'https://direct.example/read' },
      ],
      alerting: {
        alert_relabel_configs: [
          { source_labels: ['cluster'], target_label: 'region' },
        ],
        alertmanagers: [
          {
            scheme: 'https',
            path_prefix: '/alerts',
            timeout: '5s',
            static_configs: [
              {
                targets: ['alerts.example:9093'],
                labels: { team: 'platform' },
              },
            ],
            relabel_configs: [
              { source_labels: ['__address__'], target_label: 'instance' },
            ],
          },
          {
            static_configs: [{ targets: ['alerts-secondary.example:9093'] }],
          },
          {},
        ],
      },
      tracing: {
        client_type: 'http',
        endpoint: 'https://traces.example:4318/custom',
        sampling_fraction: 0.5,
        timeout: '2s',
        compression: 'gzip',
        headers: { authorization: 'secret' },
        tls_config: {
          ca: 'ca-data',
          cert_file: '/etc/ssl/cert.pem',
          key: 'key-data',
          server_name: 'traces.example',
          min_version: 'TLS12',
          max_version: 'TLS13',
        },
      },
      otlp: {
        promote_all_resource_attributes: true,
        ignore_resource_attributes: ['process.command_line'],
        keep_identifying_resource_attributes: true,
        convert_histograms_to_nhcb: true,
        promote_scope_metadata: true,
        label_name_preserve_multiple_underscores: false,
      },
    });
    const source = getPrometheusConfigSource(config)!;
    const normalized = normalizedPrometheusConfigSource(config, source);
    expect(normalized).toMatchObject({
      rule_files: ['rules/*.yml'],
      scrape_config_files: ['jobs/*.yml'],
      global: {
        scrape_interval: '30s',
        query_max_series: 50,
        query_max_samples_read: 100,
        query_log_file: 'logs/queries.log',
        scrape_failure_log_file: 'logs/failures.log',
        external_labels: { cluster: 'west' },
      },
      storage: {
        tsdb: {
          retention: { time: '30d', size: '2GB' },
          out_of_order_time_window: '5m',
        },
        exemplars: { max_exemplars: 42 },
      },
      scrape_configs: [
        {
          job_name: 'source',
          honor_labels: true,
          track_timestamps_staleness: true,
          body_size_limit: '2MB',
          sample_limit: 11,
          target_limit: 21,
          static_configs: [{ targets: ['metrics.example:9100'] }],
        },
      ],
      alerting: { alert_relabel_configs: [{ target_label: 'region' }] },
      tracing: {
        compression: 'gzip',
        tls_config: {
          ca: 'ca-data',
          cert_file: '/etc/ssl/cert.pem',
          key: 'key-data',
        },
      },
      otlp: {
        promote_all_resource_attributes: true,
        convert_histograms_to_nhcb: true,
      },
    });
    const remoteWrites = normalized.remote_write as Record<string, unknown>[];
    const remoteReads = normalized.remote_read as Record<string, unknown>[];
    const alerting = normalized.alerting as Record<string, unknown>;
    const alertmanagers = alerting.alertmanagers as Record<string, unknown>[];
    expect(remoteWrites[0]).toMatchObject({
      name: 'writer',
      convert_nhcb_to_classic: true,
      queue_config: { capacity: 200 },
    });
    expect(remoteWrites[1]).toMatchObject({
      url: 'https://direct.example/write',
      convert_nhcb_to_classic: false,
    });
    expect(remoteReads[0]).toMatchObject({
      name: 'reader',
      required_matchers: { cluster: 'west' },
    });
    expect(remoteReads[1]).toMatchObject({
      url: 'https://direct.example/read',
      read_recent: false,
    });
    expect(alertmanagers[0]).toMatchObject({ path_prefix: '/alerts' });
    expect(alertmanagers[1]).toMatchObject({
      static_configs: [{ targets: ['alerts-secondary.example:9093'] }],
    });
    expect(alertmanagers[2]).toMatchObject({ api_version: 'v2' });

    const withoutSource = normalizedPrometheusConfigSource(config, undefined);
    expect(withoutSource.scrape_configs).toMatchObject([
      { job_name: 'source' },
    ]);
    const withUnknownJob = normalizedPrometheusConfigSource(config, {
      scrape_configs: [{ job_name: 'unknown', custom_field: true }],
    });
    expect(withUnknownJob.scrape_configs).toEqual([
      { job_name: 'unknown', custom_field: true },
    ]);

    const defaultConfig = parsePrometheusConfig({});
    expect(
      normalizedPrometheusConfigSource(defaultConfig, undefined).scrape_configs,
    ).toBeUndefined();
    expect(normalizedPrometheusConfigSource(defaultConfig, {})).toMatchObject({
      global: { scrape_native_histograms: false },
      storage: { exemplars: { max_exemplars: 100_000 } },
      tracing: { client_type: 'grpc', timeout: '10s' },
      otlp: { translation_strategy: 'UnderscoreEscapingWithSuffixes' },
    });
    const zeroOptions = normalizedPrometheusConfigSource(defaultConfig, {
      global: {
        sample_limit: 0,
        target_limit: 0,
        keep_dropped_targets: 0,
        label_limit: 0,
        label_name_length_limit: 0,
        label_value_length_limit: 0,
        body_size_limit: '0B',
      },
    });
    expect(zeroOptions.global).not.toHaveProperty('sample_limit');
    expect(zeroOptions.global).not.toHaveProperty('body_size_limit');

    const legacyConfig = parsePrometheusConfig({
      global: { metric_name_validation_scheme: 'legacy' },
    });
    expect(
      normalizedPrometheusConfigSource(
        legacyConfig,
        getPrometheusConfigSource(legacyConfig)!,
      ),
    ).toMatchObject({ global: { metric_name_escaping_scheme: 'underscores' } });

    const sparseConfig = {
      ...config,
      remoteWriteConfigs: config.remoteWriteConfigs.map((item, index) =>
        index === 0
          ? {
              ...item,
              name: undefined,
              convertNHCBToClassic: undefined,
              headers: {},
              writeRelabelConfigs: [],
              queueConfig: { ...item.queueConfig, maxMemoryBytes: undefined },
            }
          : item,
      ),
      remoteReadConfigs: config.remoteReadConfigs.map((item, index) =>
        index === 0
          ? {
              ...item,
              name: undefined,
              requiredMatchers: {},
              headers: {},
            }
          : item,
      ),
      alertmanagerConfigs: config.alertmanagerConfigs.map((item, index) =>
        index === 0
          ? {
              ...item,
              staticConfigs: [
                { targets: ['alerts-empty-labels.example:9093'], labels: {} },
              ],
              relabelConfigs: [],
            }
          : item,
      ),
    } as typeof config;
    const sparse = normalizedPrometheusConfigSource(sparseConfig, source);
    expect(sparse.remote_write?.[0]).not.toHaveProperty('name');
    expect(sparse.remote_write?.[0]).not.toHaveProperty('headers');
    expect(sparse.remote_write?.[0]?.queue_config).toHaveProperty(
      'max_memory_bytes',
    );
    expect(sparse.remote_read?.[0]).not.toHaveProperty('name');
    expect(sparse.remote_read?.[0]).not.toHaveProperty('headers');
    expect(sparse.remote_read?.[0]).not.toHaveProperty('required_matchers');
  });

  test('converts relabel rules with and without optional fields', () => {
    const rules = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'relabel',
          relabel_configs: [
            {
              action: 'replace',
              regex: '(.*)',
              replacement: '$1',
              separator: ';',
              target_label: 'job_copy',
            },
            {
              action: 'hashmod',
              source_labels: ['job'],
              target_label: 'job_hash',
              modulus: 3,
            },
          ],
        },
      ],
    }).scrapeConfigs[0]!.relabelConfigs;
    expect(rules.map(relabelConfigToApi)).toMatchObject([
      {
        action: 'replace',
        regex: '(.*)',
        replacement: '$1',
        separator: ';',
        target_label: 'job_copy',
      },
      {
        action: 'hashmod',
        source_labels: ['job'],
        target_label: 'job_hash',
        modulus: 3,
      },
    ]);
  });
});
