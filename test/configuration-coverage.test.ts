import { describe, expect, test } from 'vitest';
import {
  getPrometheusConfigSource,
  getScrapeConfigSource,
  parseByteSize,
  parsePrometheusConfig,
} from '../src/config/index.js';

const serviceDiscovery = {
  static_configs: [
    { targets: ['static.example:9090'], labels: { team: 'platform' } },
  ],
  file_sd_configs: [
    { files: ['targets/*.json', 'more.yaml'], refresh_interval: '30s' },
  ],
  dns_sd_configs: [
    { names: ['api.example'], type: 'SRV', port: 9090, refresh_interval: '1m' },
  ],
  http_sd_configs: [
    { url: 'https://discovery.example/targets', refresh_interval: '1m' },
  ],
  consul_sd_configs: [
    {
      server: 'consul.example:8500',
      path_prefix: '/consul',
      services: ['api'],
      tags: ['metrics'],
      node_meta: { team: 'platform' },
      allow_stale: false,
      datacenter: 'west',
      namespace: 'monitoring',
    },
  ],
  kubernetes_sd_configs: [
    {
      role: 'pod',
      namespaces: { names: ['monitoring', 'payments'] },
      selectors: [
        { role: 'pod', label: 'app=api', field: 'status.phase=Running' },
      ],
      attach_metadata: {
        node: true,
        namespace: true,
        deployment: true,
        job: true,
        cronjob: true,
      },
    },
  ],
  aws_sd_configs: [
    {
      role: 'ec2',
      region: 'us-east-1',
      filters: [{ name: 'tag:team', values: ['platform'] }],
    },
    { role: 'ecs', region: 'us-east-1', clusters: ['production'] },
    { role: 'lightsail', region: 'us-east-1', port: 8080 },
    { role: 'elasticache', region: 'us-east-1', clusters: ['cache'] },
    { role: 'msk', region: 'us-east-1', clusters: ['events'] },
    { role: 'mq', region: 'us-east-1' },
    {
      role: 'rds',
      region: 'us-east-1',
      clusters: ['database'],
      filters: [{ name: 'engine', values: ['postgres'] }],
    },
  ],
  ec2_sd_configs: [
    {
      region: 'us-east-1',
      refresh_interval: '2m',
      filters: [{ name: 'state', values: ['running'] }],
    },
  ],
  ecs_sd_configs: [{ region: 'us-east-1', clusters: ['production'] }],
  lightsail_sd_configs: [{ region: 'us-east-1' }],
  elasticache_sd_configs: [{ region: 'us-east-1', clusters: ['cache'] }],
  msk_sd_configs: [{ region: 'us-east-1', clusters: ['events'] }],
  mq_sd_configs: [{ region: 'us-east-1' }],
  rds_sd_configs: [
    {
      region: 'us-east-1',
      filters: [{ name: 'engine', values: ['postgres'] }],
    },
  ],
  digitalocean_sd_configs: [{ role: 'databases' }],
  gce_sd_configs: [
    {
      project: 'metrics-prod',
      zone: 'us-central1-a',
      filter: 'status = RUNNING',
      tag_separator: ';',
    },
  ],
  azure_sd_configs: [
    {
      subscription_id: 'subscription-1',
      authentication_method: 'ManagedIdentity',
      environment: 'AzurePublicCloud',
    },
  ],
  hetzner_sd_configs: [{ role: 'hcloud', label_selector: 'team=platform' }],
  ionos_sd_configs: [{ datacenter_id: 'dc-1' }],
  vultr_sd_configs: [{ port: 9100 }],
  linode_sd_configs: [{ region: 'eu-west', tag_separator: ';' }],
  scaleway_sd_configs: [
    {
      role: 'instance',
      project_id: 'project-1',
      access_key: 'access',
      secret_key: 'secret',
      tags_filter: ['prometheus'],
    },
  ],
  nomad_sd_configs: [
    { server: 'https://nomad.example', namespace: 'monitoring', region: 'eu' },
  ],
  eureka_sd_configs: [{ server: 'https://eureka.example:8761' }],
  marathon_sd_configs: [
    { servers: ['https://marathon.example'], auth_token: 'marathon-token' },
  ],
  openstack_sd_configs: [
    {
      role: 'instance',
      region: 'region-one',
      username: 'prom',
      password: 'secret',
      project_name: 'monitoring',
    },
  ],
  puppetdb_sd_configs: [
    {
      url: 'https://puppet.example:8081',
      query: 'nodes',
      include_parameters: true,
    },
  ],
  uyuni_sd_configs: [
    {
      server: 'https://uyuni.example',
      username: 'prom',
      password: 'secret',
      entitlement: 'monitoring',
    },
  ],
  ovhcloud_sd_configs: [
    {
      application_key: 'key',
      application_secret: 'secret',
      consumer_key: 'consumer',
      service: 'vps',
    },
  ],
  outscale_sd_configs: [
    { access_key: 'access', secret_key: 'secret', region: 'eu-west-2' },
  ],
  triton_sd_configs: [
    {
      account: 'account',
      dns_suffix: 'triton.example',
      endpoint: 'api.triton.example',
      groups: ['prometheus'],
    },
  ],
  stackit_sd_configs: [
    { project: 'project-1', credentials_file_path: '/tmp/stackit.json' },
  ],
  kuma_sd_configs: [
    { server: 'https://kuma.example', client_id: 'prometheus' },
  ],
  oci_sd_configs: [
    {
      auth: 'instance_principal',
      region: 'eu-frankfurt-1',
      compartments: ['root'],
    },
  ],
  nerve_sd_configs: [{ servers: ['zk1:2181'], paths: ['/services/metrics'] }],
  serverset_sd_configs: [{ servers: ['zk1:2181'], paths: ['/services/api'] }],
  docker_sd_configs: [
    {
      host: 'unix:///var/run/docker.sock',
      filters: [{ name: 'status', values: ['running'] }],
    },
  ],
  dockerswarm_sd_configs: [
    { host: 'tcp://docker.example:2376', role: 'tasks' },
  ],
};

describe('Prometheus configuration schema', () => {
  test('validates primitive configuration values and boundary forms', () => {
    expect(parseByteSize('1B', 'size')).toBe(1);
    expect(parseByteSize('1KB', 'size')).toBe(1_024);
    expect(parseByteSize('1MB', 'size')).toBe(1_024 ** 2);
    expect(parseByteSize('1GB', 'size')).toBe(1_024 ** 3);
    expect(parseByteSize('1TB', 'size')).toBe(1_024 ** 4);
    expect(parseByteSize('1PB', 'size')).toBe(1_024 ** 5);
    expect(parseByteSize('0EB', 'size')).toBe(0);
    for (const invalid of [undefined, 1, '', '01KB', '-1B', '1b', '1KB ']) {
      expect(() => parseByteSize(invalid, 'size')).toThrow();
    }
    expect(() => parseByteSize('9007199254740991EB', 'size')).toThrow(
      'safe byte range',
    );

    const invalid: readonly Readonly<{ input: unknown; message: string }>[] = [
      { input: null, message: 'Prometheus configuration must be a mapping' },
      { input: { global: [] }, message: 'global must be a mapping' },
      { input: { storage: true }, message: 'storage must be a mapping' },
      {
        input: { storage: { tsdb: [] } },
        message: 'storage.tsdb must be a mapping',
      },
      {
        input: { storage: { tsdb: { retention: [] } } },
        message: 'storage.tsdb.retention must be a mapping',
      },
      {
        input: { storage: { exemplars: null } },
        message: 'storage.exemplars must be a mapping',
      },
      { input: { alerting: 'invalid' }, message: 'alerting must be a mapping' },
      {
        input: { global: { scrape_native_histograms: 'true' } },
        message: 'must be a boolean',
      },
      {
        input: { global: { scrape_protocols: [] } },
        message: 'must be a non-empty sequence',
      },
      {
        input: { global: { scrape_protocols: ['bad'] } },
        message: 'must be one of',
      },
      {
        input: {
          global: {
            scrape_protocols: ['PrometheusText0.0.4', 'PrometheusText0.0.4'],
          },
        },
        message: 'contains duplicate protocol',
      },
      {
        input: { global: { metric_name_validation_scheme: 'invalid' } },
        message: 'must be utf8 or legacy',
      },
      {
        input: { global: { metric_name_escaping_scheme: 'invalid' } },
        message: 'must be allow-utf-8',
      },
      {
        input: {
          global: {
            metric_name_validation_scheme: 'legacy',
            metric_name_escaping_scheme: 'allow-utf-8',
          },
        },
        message: 'requires metric_name_validation_scheme utf8',
      },
      {
        input: { global: { body_size_limit: 'invalid' } },
        message: 'must use B, KB, MB, GB, TB, PB, or EB',
      },
      {
        input: { global: { sample_limit: -1 } },
        message: 'must be a non-negative safe integer',
      },
      {
        input: { global: { scrape_interval: '0s' } },
        message: 'intervals must be positive',
      },
      {
        input: { storage: { exemplars: { max_exemplars: -1 } } },
        message: 'must be a non-negative safe integer',
      },
      {
        input: { rule_files: 'rules.yml' },
        message: 'rule_files must be a sequence',
      },
      {
        input: { scrape_config_files: [''] },
        message: 'must be a non-empty string',
      },
      {
        input: { scrape_configs: 'invalid' },
        message: 'scrape_configs must be a sequence',
      },
      {
        input: { scrape_configs: [{}] },
        message: 'job_name must be a non-empty string',
      },
      {
        input: { scrape_configs: [{ job_name: 'bad', scheme: 'ftp' }] },
        message: 'scheme must be http or https',
      },
      {
        input: {
          scrape_configs: [{ job_name: 'bad', metrics_path: [] }],
        },
        message: 'metrics_path must be a non-empty string',
      },
      {
        input: {
          scrape_configs: [{ job_name: 'bad', params: { module: 'blackbox' } }],
        },
        message: 'must be a sequence',
      },
      {
        input: {
          scrape_configs: [{ job_name: 'bad', params: { module: [1] } }],
        },
        message: 'must be a string',
      },
      {
        input: {
          scrape_configs: [{ job_name: 'bad', label_limit: Number.NaN }],
        },
        message: 'must be a non-negative safe integer',
      },
      {
        input: {
          scrape_configs: [
            { job_name: 'bad', native_histogram_min_bucket_factor: Infinity },
          ],
        },
        message: 'must be a finite non-negative number',
      },
      {
        input: { scrape_configs: [{ job_name: 'bad',
          static_configs: [{ targets: 1 }] }] },
        message: 'targets must be a sequence',
      },
      {
        input: {
          alerting: {
            alertmanagers: [
              { static_configs: [{ targets: 'not-a-sequence' }] },
            ],
          },
        },
        message: 'targets must be a sequence',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'bad',
              static_configs: [{ targets: ['host:9090'], labels: { team: 1 } }],
            },
          ],
        },
        message: 'must be a string',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'dns',
              dns_sd_configs: [
                {
                  names: ['host'],
                  type: 'A',
                  port: 80,
                  refresh_interval: '0s',
                },
              ],
            },
          ],
        },
        message: 'refresh_interval must be positive',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'ec2',
              ec2_sd_configs: [{ filters: 'not-a-sequence' }],
            },
          ],
        },
        message: 'filters must be a sequence',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'ec2',
              ec2_sd_configs: [{ filters: [{ name: 'state', values: [''] }] }],
            },
          ],
        },
        message: 'must be a non-empty string',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'azure',
              azure_sd_configs: [
                {
                  subscription_id: 'sub',
                  authentication_method: 'ManagedIdentity',
                  client_id: 1,
                },
              ],
            },
          ],
        },
        message: 'must be a string',
      },
    ];
    for (const { input, message } of invalid) {
      expect(() => parsePrometheusConfig(input), message).toThrow(message);
    }
  });

  test('parses global, scrape, discovery, alerting, remote, tracing, and OTLP configuration together', () => {
    const config = parsePrometheusConfig(
      {
        global: {
          scrape_interval: '30s',
          scrape_timeout: '10s',
          evaluation_interval: '1m',
          rule_query_offset: '5s',
          external_labels: { cluster: 'west', replica: 'a' },
          query_log_file: 'logs/queries.log',
          scrape_protocols: ['OpenMetricsText1.0.0', 'PrometheusText0.0.4'],
        },
        rule_files: ['rules/*.yml'],
        scrape_config_files: ['jobs/*.yml'],
        scrape_configs: [
          {
            job_name: 'all-providers',
            scrape_interval: '30s',
            scrape_timeout: '10s',
            metrics_path: '/probe',
            scheme: 'https',
            params: { module: ['http_2xx', 'http_3xx'] },
            honor_labels: true,
            honor_timestamps: false,
            track_timestamps_staleness: true,
            scrape_protocols: ['PrometheusProto', 'PrometheusText0.0.4'],
            metric_name_validation_scheme: 'legacy',
            metric_name_escaping_scheme: 'underscores',
            body_size_limit: '1MB',
            sample_limit: 100,
            target_limit: 50,
            label_limit: 20,
            label_name_length_limit: 100,
            label_value_length_limit: 200,
            keep_dropped_targets: 10,
            scrape_failure_log_file: 'logs/failures.log',
            fallback_scrape_protocol: 'PrometheusText0.0.4',
            metric_relabel_configs: [
              {
                source_labels: ['job'],
                target_label: 'team',
                replacement: 'platform',
              },
            ],
            relabel_configs: [
              { source_labels: ['__address__'], target_label: 'instance' },
            ],
            ...serviceDiscovery,
          },
        ],
        alerting: {
          alert_relabel_configs: [
            {
              source_labels: ['cluster'],
              target_label: 'region',
              replacement: 'west',
            },
          ],
          alertmanagers: [
            {
              scheme: 'https',
              path_prefix: '/alerts',
              timeout: '5s',
              static_configs: [{ targets: ['alertmanager.example:9093'] }],
              file_sd_configs: [{ files: ['alertmanagers/*.json'] }],
            },
          ],
        },
        remote_read: [
          {
            name: 'read-primary',
            url: 'https://remote.example/read',
            remote_timeout: '2m',
            required_matchers: { cluster: 'west' },
            read_recent: true,
            filter_external_labels: true,
            headers: { 'x-read-source': 'test' },
          },
        ],
        remote_write: [
          {
            name: 'write-primary',
            url: 'https://remote.example/write',
            remote_timeout: '1m',
            protobuf_message: 'io.prometheus.write.v2.Request',
            send_exemplars: true,
            send_native_histograms: true,
            convert_nhcb_to_classic: true,
            metadata_config: { send: true },
            headers: { 'x-write-source': 'test' },
            queue_config: {
              capacity: 100,
              max_samples_per_send: 20,
              min_backoff: '10ms',
              max_backoff: '1s',
            },
            write_relabel_configs: [
              {
                source_labels: ['job'],
                target_label: 'replica',
                replacement: 'west-a',
              },
            ],
          },
        ],
        tracing: {
          client_type: 'http',
          endpoint: 'https://traces.example:4318/custom',
          sampling_fraction: 0.5,
          timeout: '2s',
          compression: 'gzip',
          headers: { authorization: 'Bearer tracing' },
          tls_config: {
            server_name: 'traces.example',
            min_version: 'TLS12',
            max_version: 'TLS13',
          },
        },
        otlp: {
          translation_strategy: 'UnderscoreEscapingWithSuffixes',
          promote_all_resource_attributes: true,
          ignore_resource_attributes: ['process.command_line'],
          keep_identifying_resource_attributes: true,
          convert_histograms_to_nhcb: true,
          promote_scope_metadata: true,
          label_name_underscore_sanitization: true,
          label_name_preserve_multiple_underscores: false,
        },
      },
      { preferStartTimestampProtocols: true, enableOpenMetrics2: true },
    );

    expect(config.scrapeConfigs[0]).toMatchObject({
      jobName: 'all-providers',
      scrapeIntervalMs: 30_000,
      scrapeTimeoutMs: 10_000,
      metricsPath: '/probe',
      honorLabels: true,
      honorTimestamps: false,
      ec2SdConfigs: [{ region: 'us-east-1' }, { region: 'us-east-1' }],
      azureSdConfigs: [
        {
          subscriptionId: 'subscription-1',
          authenticationMethod: 'ManagedIdentity',
        },
      ],
      dockerSwarmSdConfigs: [{ role: 'tasks' }],
    });
    expect(config).toMatchObject({
      scrapeIntervalMs: 30_000,
      evaluationIntervalMs: 60_000,
      ruleQueryOffsetMs: 5_000,
    });
    expect(config.alertmanagerConfigs[0]).toMatchObject({
      pathPrefix: '/alerts',
      fileSdConfigs: [{ refreshIntervalMs: 300_000 }],
    });
    expect(config.remoteWriteConfigs[0]?.queueConfig).toMatchObject({
      capacity: 100,
      maxSamplesPerSend: 20,
    });
    expect(config.remoteWriteConfigs[0]?.convertNHCBToClassic).toBe(true);
    expect(config.remoteReadConfigs[0]).toMatchObject({
      readRecent: true,
      filterExternalLabels: true,
    });
    expect(config.tracing).toMatchObject({
      clientType: 'http',
      compression: 'gzip',
      samplingFraction: 0.5,
    });
    expect(config.otlp).toMatchObject({
      convertHistogramsToNHCB: true,
      promoteScopeMetadata: true,
    });
  });

  test('accepts every AWS role alias and default provider configuration', () => {
    const roles = [
      'ec2',
      'ecs',
      'lightsail',
      'elasticache',
      'msk',
      'mq',
      'rds',
    ] as const;
    const config = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'aws-aliases',
          aws_sd_configs: roles.map((role) => ({ role, region: 'us-west-2' })),
        },
      ],
    });
    const job = config.scrapeConfigs[0]!;
    expect(job.ec2SdConfigs).toHaveLength(1);
    expect(job.ecsSdConfigs).toHaveLength(1);
    expect(job.lightsailSdConfigs).toHaveLength(1);
    expect(job.elasticacheSdConfigs).toHaveLength(1);
    expect(job.mskSdConfigs).toHaveLength(1);
    expect(job.mqSdConfigs).toHaveLength(1);
    expect(job.rdsSdConfigs).toHaveLength(1);
  });

  test('uses config defaults and preserves populated AWS discovery options', () => {
    const defaults = parsePrometheusConfig({
      scrape_configs: [{ job_name: 'defaults' }],
    });
    expect(defaults.scrapeConfigs[0]).toMatchObject({
      jobName: 'defaults',
      scheme: 'http',
      metricsPath: '/metrics',
      honorTimestamps: true,
      honorLabels: false,
      enableCompression: true,
      bodySizeLimitBytes: 0,
      scrapeProtocols: [
        'OpenMetricsText1.0.0',
        'OpenMetricsText0.0.1',
        'PrometheusText1.0.0',
        'PrometheusText0.0.4',
      ],
      scrapeProtocolsWithNativeHistograms: [
        'PrometheusProto',
        'OpenMetricsText1.0.0',
        'OpenMetricsText0.0.1',
        'PrometheusText1.0.0',
        'PrometheusText0.0.4',
      ],
      scrapeProtocolsWithoutNativeHistograms: [
        'OpenMetricsText1.0.0',
        'OpenMetricsText0.0.1',
        'PrometheusText1.0.0',
        'PrometheusText0.0.4',
      ],
      staticConfigs: [],
      ec2SdConfigs: [],
    });

    const aws = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'aws-options',
          ec2_sd_configs: [
            {
              role: 'ec2',
              endpoint: 'https://ec2.example',
              region: 'us-east-1',
              access_key: 'access',
              secret_key: 'secret',
              profile: 'production',
              role_arn: 'arn:aws:iam::123456789012:role/prometheus',
              external_id: 'tenant-1',
              refresh_interval: '30s',
              port: 9100,
              filters: [{ name: 'state', values: ['running'] }],
              proxy_url: 'https://proxy.example:8443',
            },
          ],
          ecs_sd_configs: [
            { request_concurrency: 3, clusters: ['production'] },
          ],
          lightsail_sd_configs: [
            { http_config: { bearer_token: 'lightsail-token' } },
          ],
        },
      ],
    }).scrapeConfigs[0]!;

    expect(aws.ec2SdConfigs).toMatchObject([
      {
        endpoint: 'https://ec2.example/',
        region: 'us-east-1',
        accessKey: 'access',
        secretKey: 'secret',
        profile: 'production',
        roleArn: 'arn:aws:iam::123456789012:role/prometheus',
        externalId: 'tenant-1',
        refreshIntervalMs: 30_000,
        port: 9100,
        filters: [{ name: 'state', values: ['running'] }],
        httpConfig: { proxyUrl: 'https://proxy.example:8443/' },
      },
    ]);
    expect(aws.ecsSdConfigs).toMatchObject([
      { requestConcurrency: 3, clusters: ['production'] },
    ]);
    expect(aws.lightsailSdConfigs).toMatchObject([
      { httpConfig: { bearerToken: 'lightsail-token' } },
    ]);
  });

  test('parses explicit and inline HTTP client options across discovery providers', () => {
    const job = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'provider-http-options',
          aws_sd_configs: [
            { role: 'ec2', region: 'us-east-1', http_config: {} },
            { role: 'ecs', region: 'us-east-1', bearer_token: 'aws-token' },
          ],
          digitalocean_sd_configs: [
            { role: 'databases', http_config: {} },
            { role: 'droplets', bearer_token: 'digitalocean-token' },
          ],
          hetzner_sd_configs: [
            { role: 'hcloud', http_config: {} },
            { role: 'robot', bearer_token: 'hetzner-token' },
          ],
          ionos_sd_configs: [
            { datacenter_id: 'dc-1', http_config: {} },
            { datacenter_id: 'dc-2', bearer_token: 'ionos-token' },
          ],
          vultr_sd_configs: [
            { http_config: {} },
            { bearer_token: 'vultr-token' },
          ],
          linode_sd_configs: [
            { region: 'eu-west', http_config: {} },
            { region: 'us-east', bearer_token: 'linode-token' },
          ],
          scaleway_sd_configs: [
            {
              role: 'instance',
              project_id: 'project-1',
              access_key: 'access',
              secret_key: 'secret',
              http_config: {},
            },
            {
              role: 'baremetal',
              project_id: 'project-2',
              access_key: 'access',
              secret_key_file: '/run/secrets/scaleway',
              bearer_token: 'scaleway-token',
            },
          ],
          nomad_sd_configs: [
            { server: 'https://nomad.example', http_config: {} },
            { server: 'https://nomad.example', bearer_token: 'nomad-token' },
          ],
          eureka_sd_configs: [
            { server: 'https://eureka.example', http_config: {} },
            { server: 'https://eureka.example', bearer_token: 'eureka-token' },
          ],
          marathon_sd_configs: [
            { servers: ['https://marathon.example'], http_config: {} },
            {
              servers: ['https://marathon.example'],
              auth_token_file: '/run/secrets/marathon',
            },
          ],
          puppetdb_sd_configs: [
            {
              url: 'https://puppet.example:8081',
              query: 'nodes',
              http_config: {},
            },
            {
              url: 'https://puppet.example:8081',
              query: 'nodes',
              bearer_token: 'puppet-token',
            },
          ],
          uyuni_sd_configs: [
            {
              server: 'https://uyuni.example',
              username: 'prom',
              password: 'secret',
              http_config: {},
            },
            {
              server: 'https://uyuni.example',
              username: 'prom',
              password: 'secret',
              bearer_token: 'uyuni-token',
            },
          ],
          ovhcloud_sd_configs: [
            {
              application_key: 'key',
              application_secret: 'secret',
              consumer_key: 'consumer',
              service: 'vps',
              http_config: {},
            },
            {
              application_key: 'key',
              application_secret: 'secret',
              consumer_key: 'consumer',
              service: 'dedicated_server',
              bearer_token: 'ovh-token',
            },
          ],
          outscale_sd_configs: [
            {
              access_key: 'access',
              secret_key: 'secret',
              region: 'eu-west-2',
              http_config: {},
            },
            {
              access_key: 'access',
              secret_key_file: '/run/secrets/outscale',
              region: 'eu-west-2',
              bearer_token: 'outscale-token',
            },
          ],
          triton_sd_configs: [
            {
              account: 'account',
              dns_suffix: 'triton.example',
              endpoint: 'api.triton.example',
              tls_config: {},
            },
          ],
          stackit_sd_configs: [
            { project: 'project-1', http_config: {} },
            { project: 'project-2', bearer_token: 'stackit-token' },
          ],
          kuma_sd_configs: [
            { server: 'https://kuma.example', http_config: {} },
            { server: 'https://kuma.example', bearer_token: 'kuma-token' },
          ],
          oci_sd_configs: [
            {
              auth: 'instance_principal',
              region: 'eu-frankfurt-1',
              http_config: {},
            },
          ],
          docker_sd_configs: [
            { host: 'unix:///var/run/docker.sock', http_config: {} },
            { host: 'tcp://docker.example:2376', bearer_token: 'docker-token' },
          ],
          dockerswarm_sd_configs: [
            {
              host: 'tcp://docker.example:2376',
              role: 'tasks',
              http_config: {},
            },
            {
              host: 'tcp://docker.example:2376',
              role: 'nodes',
              bearer_token: 'swarm-token',
            },
          ],
          azure_sd_configs: [
            {
              subscription_id: 'subscription-1',
              authentication_method: 'ManagedIdentity',
              http_config: {},
            },
            {
              subscription_id: 'subscription-2',
              authentication_method: 'SDK',
              bearer_token: 'azure-token',
            },
          ],
          http_sd_configs: [
            { url: 'https://discovery.example/targets', http_config: {} },
            {
              url: 'https://discovery.example/targets',
              http_config: { bearer_token: 'http-sd-token' },
            },
          ],
          consul_sd_configs: [
            { server: 'consul.example:8500', http_config: {} },
            {
              server: 'consul.example:8500',
              username: 'prom',
              password: 'secret',
            },
          ],
          kubernetes_sd_configs: [
            { role: 'pod', http_config: {} },
            { role: 'pod', bearer_token: 'kubernetes-token' },
          ],
        },
      ],
    }).scrapeConfigs[0]!;

    expect(job.ec2SdConfigs).toMatchObject([{ httpConfig: {} }]);
    expect(job.ecsSdConfigs).toMatchObject([
      { httpConfig: { bearerToken: 'aws-token' } },
    ]);
    expect(job.digitalOceanSdConfigs).toMatchObject([
      { role: 'databases', httpConfig: {} },
      { role: 'droplets', httpConfig: { bearerToken: 'digitalocean-token' } },
    ]);
    expect(job.scalewaySdConfigs).toMatchObject([
      { secretKey: 'secret', httpConfig: {} },
      {
        secretKeyFile: '/run/secrets/scaleway',
        httpConfig: { bearerToken: 'scaleway-token' },
      },
    ]);
    expect(job.tritonSdConfigs).toMatchObject([{ httpConfig: {} }]);
    expect(job.dockerSdConfigs).toMatchObject([
      { httpConfig: {} },
      { httpConfig: { bearerToken: 'docker-token' } },
    ]);
    expect(job.kubernetesSdConfigs).toMatchObject([
      { httpConfig: {} },
      { httpConfig: { bearerToken: 'kubernetes-token' } },
    ]);
  });

  test('rejects malformed optional provider, remote, and scrape settings', () => {
    const invalid: readonly unknown[] = [
      {
        scrape_configs: [
          {
            job_name: 'elasticache',
            elasticache_sd_configs: [{ clusters: 'cache' }],
          },
        ],
      },
      {
        scrape_configs: [
          { job_name: 'msk', msk_sd_configs: [{ clusters: 'events' }] },
        ],
      },
      {
        scrape_configs: [
          { job_name: 'rds', rds_sd_configs: [{ clusters: 'database' }] },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'scaleway',
            scaleway_sd_configs: [
              {
                role: 'instance',
                project_id: 'p',
                access_key: 'a',
                secret_key: 's',
                zone: ' ',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'scaleway',
            scaleway_sd_configs: [
              {
                role: 'instance',
                project_id: 'p',
                access_key: 'a',
                secret_key: 's',
                refresh_interval: '0s',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'dns',
            dns_sd_configs: [
              { names: ['api.example'], refresh_interval: '0s' },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          { job_name: 'nomad', nomad_sd_configs: [{ server: ' ' }] },
        ],
      },
      {
        scrape_configs: [
          { job_name: 'eureka', eureka_sd_configs: [{ server: ' ' }] },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'openstack',
            openstack_sd_configs: [
              { role: 'instance', region: 'eu', username: '' },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'uyuni',
            uyuni_sd_configs: [
              {
                server: 'https://uyuni.example',
                username: '',
                password: 'secret',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'uyuni',
            uyuni_sd_configs: [
              {
                server: 'https://uyuni.example',
                username: 'prom',
                password: '',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'ovh',
            ovhcloud_sd_configs: [
              {
                application_key: '',
                application_secret: 's',
                consumer_key: 'c',
                service: 'vps',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'ovh',
            ovhcloud_sd_configs: [
              {
                application_key: 'k',
                application_secret: '',
                consumer_key: 'c',
                service: 'vps',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'ovh',
            ovhcloud_sd_configs: [
              {
                application_key: 'k',
                application_secret: 's',
                consumer_key: '',
                service: 'vps',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'outscale',
            outscale_sd_configs: [
              { access_key: 'a', secret_key: 's', region: ' ' },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'outscale',
            outscale_sd_configs: [{ access_key: ' ', secret_key: 's' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'triton',
            triton_sd_configs: [
              {
                account: 'a',
                role: 'invalid',
                dns_suffix: 'd',
                endpoint: 'api.example',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'triton',
            triton_sd_configs: [
              { account: 'a', dns_suffix: ' ', endpoint: 'api.example' },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          { job_name: 'stackit', stackit_sd_configs: [{ project: ' ' }] },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'kuma',
            kuma_sd_configs: [
              { server: 'https://kuma.example', fetch_timeout: '0s' },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'oci',
            oci_sd_configs: [{ auth: 'api_key', region: ' ' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'oci',
            oci_sd_configs: [
              {
                auth: 'api_key',
                region: 'r',
                tenancy: 't',
                user: 'u',
                key_file: 'k',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'oci',
            oci_sd_configs: [
              {
                auth: 'api_key',
                region: 'r',
                tenancy: 't',
                user: 'u',
                fingerprint: 'f',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'oci',
            oci_sd_configs: [
              { auth: 'instance_principal', region: 'r', compartments: 'root' },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'docker',
            docker_sd_configs: [
              {
                host: 'unix:///var/run/docker.sock',
                filters: 'not-a-sequence',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'docker',
            docker_sd_configs: [
              {
                host: 'unix:///var/run/docker.sock',
                filters: [{ name: 'state', values: 'running' }],
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'docker',
            docker_sd_configs: [
              {
                host: 'unix:///var/run/docker.sock',
                filters: [{ name: 'state', values: [1] }],
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'docker',
            docker_sd_configs: [{ host: ' ', filters: [] }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'docker',
            docker_sd_configs: [
              {
                host: 'npipe:////./pipe/docker_engine',
                http_config: { tls_config: { ca: 'root' } },
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          { job_name: 'gce', gce_sd_configs: [{ project: 'p', zone: ' ' }] },
        ],
      },
      {
        scrape_configs: [
          { job_name: 'azure', azure_sd_configs: [{ subscription_id: ' ' }] },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'azure',
            azure_sd_configs: [
              {
                subscription_id: 's',
                authentication_method: 'OAuth',
                tenant_id: 't',
                client_secret: 'secret',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'azure',
            azure_sd_configs: [
              {
                subscription_id: 's',
                authentication_method: 'OAuth',
                tenant_id: 't',
                client_id: 'c',
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'http-sd',
            http_sd_configs: [
              { url: 'https://discovery.example', refresh_interval: '0s' },
            ],
          },
        ],
      },
      { scrape_config_files: 'jobs/*.yml' },
      {
        scrape_configs: [
          {
            job_name: 'consul',
            consul_sd_configs: [{ refresh_interval: '0s' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'consul',
            consul_sd_configs: [
              { username: 'prom', http_config: { bearer_token: 'token' } },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'marathon',
            marathon_sd_configs: [
              {
                servers: ['https://marathon.example'],
                auth_token: 'inline-token',
                http_config: {
                  basic_auth: { username: 'prom', password: 'secret' },
                },
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'marathon',
            marathon_sd_configs: [
              {
                servers: ['https://marathon.example'],
                auth_token_file: '/run/secrets/marathon',
                http_config: {
                  oauth2: {
                    client_id: 'prom',
                    token_url: 'https://auth.example/token',
                  },
                },
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'kubernetes',
            kubernetes_sd_configs: [
              { role: 'pod', namespaces: { names: 'metrics' } },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'kubernetes',
            kubernetes_sd_configs: [
              {
                role: 'pod',
                api_server: 'https://kube.example',
                namespaces: { own_namespace: true },
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'kubernetes',
            kubernetes_sd_configs: [
              { role: 'pod', selectors: 'not-a-sequence' },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'nerve',
            nerve_sd_configs: [
              { servers: ['zk:2181'], paths: ['/metrics'], timeout: '0s' },
            ],
          },
        ],
      },
      { alerting: { alertmanagers: 'not-a-sequence' } },
      {
        remote_read: [
          { url: 'https://read.example' },
          { url: 'https://read.example' },
        ],
      },
      {
        remote_read: [
          { url: 'https://read.example', headers: { 'bad header': 'value' } },
        ],
      },
      {
        remote_write: [
          { url: 'https://write.example', headers: { 'bad header': 'value' } },
        ],
      },
      { otlp: { ignore_resource_attributes: 'team' } },
      { otlp: { ignore_resource_attributes: [''] } },
      { remote_write: 'not-a-sequence' },
      {
        remote_write: [
          { name: 'duplicate', url: 'https://one.example' },
          { name: 'duplicate', url: 'https://two.example' },
        ],
      },
      {
        remote_write: [
          { url: 'https://write.example' },
          { url: 'https://write.example' },
        ],
      },
      {
        remote_write: [
          { url: 'https://write.example', queue_config: { min_backoff: '0s' } },
        ],
      },
    ];

    for (const [index, input] of invalid.entries()) {
      expect(
        () => parsePrometheusConfig(input),
        `malformed config ${index}`,
      ).toThrow();
    }
  });

  test('populates optional provider, authentication, and remote configuration values', () => {
    const parsed = parsePrometheusConfig(
      {
        global: { scrape_failure_log_file: 'logs/global-failures.log' },
        tracing: { endpoint: 'collector.example:4318', insecure: true },
        scrape_configs: [
          {
            job_name: 'provider-optionals',
            scrape_failure_log_file: 'logs/job-failures.log',
            scrape_native_histograms: true,
            scrape_interval: '1m',
            scrape_timeout: '10s',
            scaleway_sd_configs: [
              {
                role: 'instance',
                project_id: 'project',
                access_key: 'access',
                secret_key_file: '/run/secrets/scaleway',
                zone: 'nl-ams-1',
                name_filter: 'database',
                tags_filter: ['production', 'metrics'],
              },
            ],
            nomad_sd_configs: [{}, { tag_separator: ';' }],
            eureka_sd_configs: [
              { server: 'https://eureka.example', http_config: {} },
            ],
            marathon_sd_configs: [
              {
                servers: ['https://marathon.example'],
                bearer_token: 'direct-token',
              },
              {
                servers: ['https://marathon.example'],
                auth_token: 'inline-token',
              },
            ],
            openstack_sd_configs: [
              {
                identity_endpoint: 'https://identity.example/v3',
                username: 'prom',
                userid: 'prom-id',
                password: 'inline-password',
                project_name: 'metrics',
                domain_name: 'users',
                application_credential_name: 'prometheus',
                application_credential_secret: 'inline-secret',
                role: 'instance',
                region: 'eu-west',
                all_tenants: true,
                availability: 'admin',
                tls_config: { ca: 'root-ca' },
              },
              {
                identity_endpoint: 'https://identity.example/v3',
                password_file: '/run/secrets/password',
                project_id: 'project-id',
                domain_id: 'domain-id',
                application_credential_id: 'credential-id',
                application_credential_secret_file:
                  '/run/secrets/application-secret',
                role: 'hypervisor',
                region: 'eu-west',
                availability: 'internal',
              },
            ],
            uyuni_sd_configs: [
              {
                server: 'https://uyuni.example',
                username: 'prom',
                password: 'secret',
                separator: '|',
                entitlement: 'base',
              },
            ],
            stackit_sd_configs: [
              {
                project: 'project-inline',
                service_account_key: '{"type":"service_account"}',
                private_key: 'inline-key',
              },
              {
                project: 'project-file',
                service_account_key_path: '/run/secrets/service-account.json',
                private_key_path: '/run/secrets/private-key',
                credentials_file_path: '/etc/stackit/credentials.json',
              },
            ],
            azure_sd_configs: [
              {
                subscription_id: 'subscription',
                authentication_method: 'OAuth',
                tenant_id: 'tenant',
                client_id: 'client',
                client_secret: 'secret',
                resource_group: 'monitoring',
              },
            ],
            gce_sd_configs: [{ project: 'project-2', zone: 'us-east1-b' }],
            nerve_sd_configs: [
              {
                servers: ['zk:2181'],
                paths: ['/services/metrics'],
                timeout: '5s',
              },
            ],
            dns_sd_configs: [{ names: ['api.example'] }],
            oci_sd_configs: [
              {
                auth: 'api_key',
                tenancy: 'tenancy',
                user: 'user',
                fingerprint: 'fingerprint',
                key_file: '/run/oci/key.pem',
                key_passphrase: 'inline-passphrase',
                region: 'eu-frankfurt-1',
                compartments: ['root'],
              },
              {
                auth: 'api_key',
                tenancy: 'tenancy',
                user: 'user',
                fingerprint: 'fingerprint',
                key_file: '/run/oci/key.pem',
                key_passphrase_file: '/run/secrets/oci-passphrase',
                region: 'eu-frankfurt-1',
                http_headers: {
                  'X-Request-Source': { values: ['prometheus'] },
                },
              },
            ],
            docker_sd_configs: [
              {
                host: 'unix:///var/run/docker.sock',
                host_networking_host: 'gateway.internal',
                match_first_network: false,
              },
            ],
            consul_sd_configs: [
              {
                server: 'consul.example:8500',
                path_prefix: '',
                token: 'consul-token',
                datacenter: 'dc-1',
                namespace: 'monitoring',
                partition: 'default',
                services: ['api'],
                tags: ['metrics'],
                filter: 'Service.Meta.team == prometheus',
                health_filter: 'passing',
                tag_separator: '|',
                allow_stale: false,
                refresh_interval: '45s',
                username: 'prom',
              },
              {
                server: 'consul.example:8500',
                services: ['api'],
                tags: ['metrics'],
                username: 'prom',
                password: 'secret',
                tag_separator: '',
              },
              {
                server: 'consul.example:8500',
                http_config: {},
                password: 'secret',
              },
            ],
            kubernetes_sd_configs: [
              {
                role: 'pod',
                kubeconfig_file: '/home/prometheus/.kube/config',
                namespaces: { names: ['monitoring'] },
              },
              { role: 'pod', namespaces: { own_namespace: true } },
              { role: 'pod', api_server: 'https://kube.example' },
            ],
          },
        ],
        alerting: {
          alertmanagers: [
            {
              http_config: {},
              static_configs: [{ targets: ['alertmanager.example:9093'] }],
            },
          ],
        },
        remote_read: [
          {
            url: 'https://remote.example/read',
            http_config: {},
            required_matchers: { cluster: 'west' },
          },
        ],
        remote_write: [
          {
            url: 'https://remote.example/write',
            http_config: {},
            queue_config: { capacity: null, max_samples_per_send: null },
          },
          { url: 'https://direct.example/write', bearer_token: 'direct-token' },
        ],
      },
      { preferStartTimestampProtocols: true },
    );

    const job = parsed.scrapeConfigs[0]!;
    expect(parsePrometheusConfig({ tracing: {} }).tracing.endpoint).toBe('');
    expect(parsed.scrapeFailureLogFile).toBe('logs/global-failures.log');
    expect(job.scrapeFailureLogFile).toBe('logs/job-failures.log');
    expect(job.scrapeProtocols).toContain('PrometheusProto');
    expect(job.scalewaySdConfigs).toMatchObject([
      {
        secretKeyFile: '/run/secrets/scaleway',
        nameFilter: 'database',
        tagsFilter: ['production', 'metrics'],
      },
    ]);
    expect(job.nomadSdConfigs).toMatchObject([
      { server: 'http://localhost:4646/' },
      { tagSeparator: ';' },
    ]);
    expect(job.eurekaSdConfigs).toMatchObject([{ httpConfig: {} }]);
    expect(job.marathonSdConfigs).toMatchObject([
      { httpConfig: { bearerToken: 'direct-token' } },
      { authToken: 'inline-token' },
    ]);
    expect(job.openstackSdConfigs).toMatchObject([
      {
        identityEndpoint: 'https://identity.example/v3',
        username: 'prom',
        userId: 'prom-id',
        password: 'inline-password',
        projectName: 'metrics',
        domainName: 'users',
        applicationCredentialName: 'prometheus',
        applicationCredentialSecret: 'inline-secret',
        allTenants: true,
        availability: 'admin',
        tlsConfig: { ca: 'root-ca' },
      },
      {
        passwordFile: '/run/secrets/password',
        projectId: 'project-id',
        domainId: 'domain-id',
        applicationCredentialId: 'credential-id',
        applicationCredentialSecretFile: '/run/secrets/application-secret',
      },
    ]);
    expect(job.uyuniSdConfigs).toMatchObject([
      { separator: '|', entitlement: 'base' },
    ]);
    expect(job.stackitSdConfigs).toMatchObject([
      {
        serviceAccountKey: '{"type":"service_account"}',
        privateKey: 'inline-key',
      },
      {
        serviceAccountKeyFile: '/run/secrets/service-account.json',
        privateKeyFile: '/run/secrets/private-key',
      },
    ]);
    expect(job.azureSdConfigs).toMatchObject([
      {
        tenantId: 'tenant',
        clientId: 'client',
        clientSecret: 'secret',
        resourceGroup: 'monitoring',
      },
    ]);
    expect(job.gceSdConfigs).toMatchObject([
      { project: 'project-2', zone: 'us-east1-b' },
    ]);
    expect(job.nerveSdConfigs).toMatchObject([{ timeoutMs: 5_000 }]);
    expect(job.ociSdConfigs).toMatchObject([
      {
        tenancy: 'tenancy',
        user: 'user',
        fingerprint: 'fingerprint',
        keyFile: '/run/oci/key.pem',
        keyPassphrase: 'inline-passphrase',
      },
      {
        tenancy: 'tenancy',
        user: 'user',
        fingerprint: 'fingerprint',
        keyFile: '/run/oci/key.pem',
        keyPassphraseFile: '/run/secrets/oci-passphrase',
        httpConfig: {
          httpHeaders: { 'X-Request-Source': { values: ['prometheus'] } },
        },
      },
    ]);
    expect(job.dnsSdConfigs).toMatchObject([{ names: ['api.example'] }]);
    expect(job.dockerSdConfigs).toMatchObject([
      { hostNetworkingHost: 'gateway.internal', matchFirstNetwork: false },
    ]);
    expect(job.consulSdConfigs[1]).toMatchObject({
      httpConfig: { basicAuth: { username: 'prom', password: 'secret' } },
      tagSeparator: '',
    });
    expect(job.kubernetesSdConfigs[0]).toMatchObject({
      kubeconfigFile: '/home/prometheus/.kube/config',
    });
    expect(job.kubernetesSdConfigs[1]).toMatchObject({
      namespaces: { ownNamespace: true },
    });
    expect(job.kubernetesSdConfigs[2]).toMatchObject({
      apiServer: 'https://kube.example',
    });
    expect(job.consulSdConfigs[0]).toMatchObject({
      pathPrefix: '',
      token: 'consul-token',
      datacenter: 'dc-1',
      namespace: 'monitoring',
      partition: 'default',
      filter: 'Service.Meta.team == prometheus',
      healthFilter: 'passing',
      tagSeparator: '|',
      allowStale: false,
    });
    expect(job.consulSdConfigs[1]?.tagSeparator).toBe('');
    expect(job.consulSdConfigs[2]).toMatchObject({
      httpConfig: { basicAuth: { password: 'secret' } },
    });
    expect(parsed.alertmanagerConfigs).toMatchObject([{ httpConfig: {} }]);
    expect(parsed.remoteReadConfigs).toMatchObject([{ httpConfig: {} }]);
    expect(parsed.remoteWriteConfigs).toMatchObject([
      {
        httpConfig: {},
        queueConfig: { capacity: 10_000, maxSamplesPerSend: 2_000 },
      },
      { httpConfig: { bearerToken: 'direct-token' } },
    ]);
  });

  test('returns isolated snapshots of the original scrape configuration', () => {
    const config = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'source',
          static_configs: [{ targets: ['metrics.example:9100'] }],
          relabel_configs: [
            { source_labels: ['__address__'], target_label: 'instance' },
          ],
        },
      ],
    });
    const source = getScrapeConfigSource(config, 'source');
    expect(source).toMatchObject({
      job_name: 'source',
      static_configs: [{ targets: ['metrics.example:9100'] }],
    });
    expect(getScrapeConfigSource(config, 'missing')).toBeUndefined();

    const staticConfigs = source?.static_configs as Array<{
      targets: string[];
    }>;
    staticConfigs[0]!.targets[0] = 'mutated.example:9100';
    expect(getScrapeConfigSource(config, 'source')).toMatchObject({
      static_configs: [{ targets: ['metrics.example:9100'] }],
    });
  });

  test('returns no original source for a programmatically created config object', () => {
    expect(
      getPrometheusConfigSource({} as ReturnType<typeof parsePrometheusConfig>),
    ).toBeUndefined();
  });

  test('validates roles on dedicated AWS discovery sections', () => {
    const providers = [
      ['ec2_sd_configs', 'ec2', 'ecs'],
      ['ecs_sd_configs', 'ecs', 'ec2'],
      ['lightsail_sd_configs', 'lightsail', 'ec2'],
      ['elasticache_sd_configs', 'elasticache', 'ec2'],
      ['msk_sd_configs', 'msk', 'ec2'],
      ['mq_sd_configs', 'mq', 'ec2'],
      ['rds_sd_configs', 'rds', 'ec2'],
    ] as const;
    for (const [field, expectedRole, role] of providers) {
      expect(
        () =>
          parsePrometheusConfig({
            scrape_configs: [
              {
                job_name: field,
                [field]: [{ role }],
              },
            ],
          }),
        field,
      ).toThrow(`role must be ${expectedRole}`);
    }
  });

  test('rejects incompatible source definitions and invalid feature-dependent settings', () => {
    const invalid = [
      [
        {
          scrape_configs: [
            {
              job_name: 'timeout',
              scrape_interval: '1s',
              scrape_timeout: '2s',
            },
          ],
        },
        'must be positive and no longer than its interval',
      ],
      [
        {
          scrape_configs: [
            {
              job_name: 'protocol',
              scrape_protocols: ['OpenMetricsText2.0.0'],
            },
          ],
        },
        'must be one of',
      ],
      [
        {
          scrape_configs: [
            {
              job_name: 'azure',
              azure_sd_configs: [{ subscription_id: 'sub' }],
            },
          ],
        },
        'tenant_id is required',
      ],
      [
        {
          scrape_configs: [
            { job_name: 'aws', aws_sd_configs: [{ role: 'invalid' }] },
          ],
        },
        'is not supported yet',
      ],
      [
        {
          scrape_configs: [
            {
              job_name: 'sd',
              kubernetes_sd_configs: [
                {
                  role: 'pod',
                  api_server: 'http://k8s',
                  selectors: [{ role: 'service' }],
                },
              ],
            },
          ],
        },
        'role is not supported for Kubernetes pod discovery',
      ],
      [
        {
          scrape_configs: [
            {
              job_name: 'sd',
              consul_sd_configs: [{ path_prefix: '/api?x=1' }],
            },
          ],
        },
        'must not include a query',
      ],
      [
        {
          scrape_configs: [
            {
              job_name: 'sd',
              marathon_sd_configs: [
                {
                  servers: ['http://marathon'],
                  auth_token: 'a',
                  auth_token_file: 'b',
                },
              ],
            },
          ],
        },
        'mutually exclusive',
      ],
      [
        {
          tracing: {
            client_type: 'http',
            endpoint: 'http://trace.example',
            insecure: true,
            headers: { 'Content-Type': 'override' },
          },
        },
        'set by the OTLP protocol',
      ],
      [
        { tracing: { client_type: 'grpc', endpoint: 'trace.example/path' } },
        'gRPC path',
      ],
      [
        {
          remote_read: [
            {
              url: 'https://read.example',
              headers: { Authorization: 'override' },
            },
          ],
        },
        'set by the remote read protocol',
      ],
      [
        {
          remote_write: [
            {
              url: 'https://write.example',
              headers: { 'Content-Type': 'override' },
            },
          ],
        },
        'set by the remote write protocol',
      ],
    ] as const;
    for (const [input, message] of invalid) {
      expect(() => parsePrometheusConfig(input)).toThrow(message);
    }
  });

  test('parses OAuth grants, proxy settings, TLS, and custom HTTP headers', () => {
    const scrape = (httpConfig: unknown) =>
      parsePrometheusConfig({
        scrape_configs: [
          {
            job_name: 'authenticated',
            static_configs: [{ targets: ['metrics.example:9100'] }],
            http_config: httpConfig,
          },
        ],
      }).scrapeConfigs[0]?.httpConfig;
    const clientCredentials = scrape({
      oauth2: {
        client_id: 'scraper',
        client_secret_file: '/run/secrets/oauth-secret',
        token_url: 'https://auth.example/token',
        scopes: ['metrics.read', 'tenant.read'],
        endpoint_params: { audience: 'metrics-api' },
        claims: { tenant: 'west' },
        tls_config: {
          ca_file: '/etc/ssl/auth-ca.pem',
          cert_file: '/etc/ssl/client.pem',
          key_file: '/etc/ssl/client-key.pem',
          server_name: 'auth.example',
        },
        proxy_url: 'https://proxy.example:8443',
        no_proxy: 'localhost,.internal',
        proxy_from_environment: true,
        proxy_connect_header: { 'X-Proxy-Region': ['west', 'eu'] },
      },
      follow_redirects: false,
      enable_http2: true,
      http_headers: {
        'X-Tenant': {
          values: ['west'],
          secrets: ['header-secret'],
          files: ['/run/secrets/header'],
        },
      },
    });
    expect(clientCredentials).toMatchObject({
      oauth2: {
        clientId: 'scraper',
        grantType: 'client_credentials',
        clientSecretFile: '/run/secrets/oauth-secret',
        scopes: ['metrics.read', 'tenant.read'],
        endpointParams: { audience: 'metrics-api' },
        claims: { tenant: 'west' },
        tlsConfig: {
          caFile: '/etc/ssl/auth-ca.pem',
          serverName: 'auth.example',
        },
        proxyUrl: 'https://proxy.example:8443/',
        noProxy: 'localhost,.internal',
        proxyFromEnvironment: true,
        proxyConnectHeader: { 'X-Proxy-Region': ['west', 'eu'] },
      },
      followRedirects: false,
      enableHttp2: true,
      httpHeaders: {
        'X-Tenant': {
          values: ['west'],
          secrets: ['header-secret'],
          files: ['/run/secrets/header'],
        },
      },
    });

    const jwtBearer = scrape({
      oauth2: {
        client_id: 'signer',
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        client_certificate_key: 'private-key',
        client_certificate_key_id: 'key-id',
        signature_algorithm: 'RS512',
        iss: 'prometheus',
        audience: 'metrics-api',
        token_url: 'https://auth.example/jwt',
      },
    });
    expect(jwtBearer?.oauth2).toMatchObject({
      grantType: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      clientCertificateKey: 'private-key',
      clientCertificateKeyId: 'key-id',
      signatureAlgorithm: 'RS512',
      issuer: 'prometheus',
      audience: 'metrics-api',
    });

    const otherAuth = scrape({
      authorization: { type: 'Token', credentials_file: '/run/secrets/token' },
      proxy_url: 'socks5h://proxy.internal:1080',
      proxy_connect_header: { 'Proxy-Key': [] },
      http_headers: { 'X-Trace': { values: ['trace'] } },
    });
    expect(otherAuth).toMatchObject({
      authorization: { type: 'Token', credentialsFile: '/run/secrets/token' },
      proxyUrl: 'socks5h://proxy.internal:1080',
      proxyConnectHeader: { 'Proxy-Key': [] },
    });

    const inlineBasicAuth = scrape({
      basic_auth: { username: 'prometheus', password: 'secret' },
    });
    const fileBasicAuth = scrape({
      basic_auth: {
        username_file: '/run/secrets/username',
        password_file: '/run/secrets/password',
      },
    });
    const inlineBearerToken = scrape({ bearer_token: 'inline-token' });
    const fileBearerToken = scrape({
      bearer_token_file: '/run/secrets/bearer-token',
    });
    const inlineClientSecret = scrape({
      oauth2: {
        client_id: 'scraper',
        client_secret: 'inline-secret',
        token_url: 'https://auth.example/token',
      },
    });
    const fileJwtKey = scrape({
      oauth2: {
        client_id: 'signer',
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        client_certificate_key_file: '/run/secrets/jwt-key',
        token_url: 'https://auth.example/jwt',
      },
    });
    expect(inlineBasicAuth?.basicAuth).toEqual({
      username: 'prometheus',
      password: 'secret',
    });
    expect(fileBasicAuth?.basicAuth).toEqual({
      usernameFile: '/run/secrets/username',
      passwordFile: '/run/secrets/password',
    });
    expect(inlineBearerToken?.bearerToken).toBe('inline-token');
    expect(fileBearerToken?.bearerTokenFile).toBe('/run/secrets/bearer-token');
    expect(inlineClientSecret?.oauth2?.clientSecret).toBe('inline-secret');
    expect(fileJwtKey?.oauth2?.clientCertificateKeyFile).toBe(
      '/run/secrets/jwt-key',
    );
  });

  test('parses inline tracing TLS material on a secure endpoint', () => {
    const tracing = parsePrometheusConfig({
      tracing: {
        endpoint: 'traces.example:4318',
        tls_config: { ca: 'root-ca', cert: 'client-cert', key: 'client-key' },
      },
    }).tracing;
    expect(tracing.tlsConfig).toMatchObject({
      ca: 'root-ca',
      cert: 'client-cert',
      key: 'client-key',
    });
  });

  test('rejects invalid OAuth, proxy, TLS, and custom header configurations', () => {
    const scrape = (httpConfig: unknown) =>
      parsePrometheusConfig({
        scrape_configs: [
          {
            job_name: 'invalid',
            static_configs: [{ targets: ['metrics.example:9100'] }],
            http_config: httpConfig,
          },
        ],
      });
    const validOAuth = {
      client_id: 'scraper',
      token_url: 'https://auth.example/token',
    };
    const invalid: readonly Readonly<{ config: unknown; message: string }>[] = [
      {
        config: { oauth2: { ...validOAuth, grant_type: 'password' } },
        message: 'grant_type must be client_credentials',
      },
      {
        config: { oauth2: { ...validOAuth, signature_algorithm: 'HS256' } },
        message: 'signature_algorithm must be RS256',
      },
      {
        config: {
          oauth2: {
            ...validOAuth,
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          },
        },
        message:
          'client_certificate_key or client_certificate_key_file is required',
      },
      {
        config: { oauth2: { ...validOAuth, client_certificate_key: 'key' } },
        message: 'require the JWT bearer grant',
      },
      {
        config: { oauth2: { ...validOAuth, token_url: 'not-a-url' } },
        message: 'token_url must be an absolute HTTP or HTTPS URL',
      },
      {
        config: {
          oauth2: {
            ...validOAuth,
            token_url: 'https://user:pass@auth.example/token',
          },
        },
        message: 'without credentials or a fragment',
      },
      {
        config: {
          oauth2: {
            ...validOAuth,
            token_url: 'http://auth.example/token',
            tls_config: { ca: 'ca' },
          },
        },
        message: 'requires an https token_url',
      },
      {
        config: { oauth2: { ...validOAuth, proxy_url: 'ftp://proxy.example' } },
        message: 'absolute HTTP, HTTPS, or SOCKS5 URL',
      },
      {
        config: {
          oauth2: {
            ...validOAuth,
            proxy_connect_header: { 'bad header': ['x'] },
          },
        },
        message: 'invalid header name',
      },
      {
        config: {
          oauth2: { ...validOAuth, proxy_connect_header: { 'X-Proxy': ['x'] } },
        },
        message: 'requires proxy_url',
      },
      {
        config: {
          oauth2: { ...validOAuth, tls_config: { cert: 'only-cert' } },
        },
        message: 'must be configured together',
      },
      {
        config: {
          oauth2: {
            ...validOAuth,
            tls_config: { min_version: 'TLS13', max_version: 'TLS12' },
          },
        },
        message: 'min_version must not exceed max_version',
      },
      {
        config: {
          http_headers: { 'Content-Type': { values: ['application/json'] } },
        },
        message: 'set by the Prometheus protocol',
      },
      {
        config: { http_headers: { 'X-Empty': {} } },
        message: 'must configure at least one value, secret, or file',
      },
      {
        config: { http_headers: { 'X-File': { files: [''] } } },
        message: 'must be a header-safe string',
      },
      {
        config: { http_headers: { 'X-Unsafe': { values: ['bad\nvalue'] } } },
        message: 'must be a header-safe string',
      },
      {
        config: { http_headers: { 'X-Values': { values: 'not-a-list' } } },
        message: 'values must be a sequence',
      },
      {
        config: { http_headers: { 'bad header': { values: ['x'] } } },
        message: 'invalid header name',
      },
      {
        config: {
          http_headers: {
            'X-Dup': { values: ['a'] },
            'x-dup': { values: ['b'] },
          },
        },
        message: 'duplicate header',
      },
      {
        config: { proxy_connect_header: { 'X-Proxy': ['value'] } },
        message: 'requires proxy_url',
      },
      {
        config: { proxy_connect_header: { 'X-Proxy': 'value' } },
        message: 'must be a sequence',
      },
      {
        config: { proxy_url: 'https://proxy.example?invalid=1' },
        message: 'without a query or fragment',
      },
    ];
    for (const { config, message } of invalid) {
      expect(() => scrape(config), message).toThrow(message);
    }
    expect(() =>
      parsePrometheusConfig({ tracing: { sampling_fraction: 1.1 } }),
    ).toThrow('must not exceed 1');
    expect(() => parsePrometheusConfig({ tracing: { timeout: '0s' } })).toThrow(
      'must be positive',
    );
    expect(() =>
      parsePrometheusConfig({
        tracing: { insecure: true, tls_config: { ca: 'ca' } },
      }),
    ).toThrow('cannot be combined');
    expect(() =>
      parsePrometheusConfig({
        tracing: { headers: { 'bad header': 'value' } },
      }),
    ).toThrow('invalid header name');
    expect(() =>
      parsePrometheusConfig({
        tracing: {
          client_type: 'http',
          endpoint: 'https://trace.example?tenant=west',
        },
      }),
    ).toThrow('must not contain a query string');
  });

  test('requires every service-discovery section to be a sequence', () => {
    const fields = [
      'static_configs',
      'file_sd_configs',
      'dns_sd_configs',
      'http_sd_configs',
      'consul_sd_configs',
      'kubernetes_sd_configs',
      'aws_sd_configs',
      'ec2_sd_configs',
      'ecs_sd_configs',
      'lightsail_sd_configs',
      'elasticache_sd_configs',
      'msk_sd_configs',
      'mq_sd_configs',
      'rds_sd_configs',
      'digitalocean_sd_configs',
      'gce_sd_configs',
      'azure_sd_configs',
      'hetzner_sd_configs',
      'ionos_sd_configs',
      'vultr_sd_configs',
      'linode_sd_configs',
      'scaleway_sd_configs',
      'nomad_sd_configs',
      'eureka_sd_configs',
      'marathon_sd_configs',
      'openstack_sd_configs',
      'puppetdb_sd_configs',
      'uyuni_sd_configs',
      'ovhcloud_sd_configs',
      'outscale_sd_configs',
      'triton_sd_configs',
      'stackit_sd_configs',
      'kuma_sd_configs',
      'oci_sd_configs',
      'nerve_sd_configs',
      'serverset_sd_configs',
      'docker_sd_configs',
      'dockerswarm_sd_configs',
    ];
    for (const field of fields) {
      const scrapeConfig = { job_name: 'invalid-sequence', [field]: {} };
      expect(
        () => parsePrometheusConfig({ scrape_configs: [scrapeConfig] }),
        field,
      ).toThrow('must be a sequence');
    }
  });

  test('rejects invalid service-discovery values at each provider boundary', () => {
    const invalidProviders: readonly (readonly [string, unknown])[] = [
      ['static_configs', [{ targets: 'invalid' }]],
      ['file_sd_configs', [{ files: ['targets.txt'] }]],
      ['dns_sd_configs', [{ names: ['localhost'], type: 'TXT', port: 80 }]],
      ['http_sd_configs', [{ url: 'file:///targets.json' }]],
      [
        'consul_sd_configs',
        [{ server: 'http://user:pass@consul.example:8500' }],
      ],
      ['kubernetes_sd_configs', [{ role: 'invalid' }]],
      ['aws_sd_configs', [{ role: 'ec2', access_key: 'only-one-credential' }]],
      ['ec2_sd_configs', [{ role: 'ecs' }]],
      ['ecs_sd_configs', [{ role: 'ec2', request_concurrency: 0 }]],
      ['lightsail_sd_configs', [{ role: 'ec2' }]],
      ['elasticache_sd_configs', [{ role: 'elasticache', clusters: [''] }]],
      ['msk_sd_configs', [{ role: 'msk', request_concurrency: 0 }]],
      ['mq_sd_configs', [{ role: 'mq', request_concurrency: 0 }]],
      ['rds_sd_configs', [{ role: 'rds', request_concurrency: 0 }]],
      ['digitalocean_sd_configs', [{ role: 'invalid' }]],
      ['gce_sd_configs', [{ project: '', zone: 'us-central1-a' }]],
      ['azure_sd_configs', [{ subscription_id: 'subscription' }]],
      ['hetzner_sd_configs', [{ role: 'invalid' }]],
      ['ionos_sd_configs', [{ datacenter_id: ' ' }]],
      ['vultr_sd_configs', [{ port: 0 }]],
      ['linode_sd_configs', [{ port: 70_000 }]],
      [
        'scaleway_sd_configs',
        [
          {
            role: 'invalid',
            project_id: 'project',
            access_key: 'access',
            secret_key: 'secret',
          },
        ],
      ],
      ['nomad_sd_configs', [{ server: 'ftp://nomad.example' }]],
      ['eureka_sd_configs', [{ server: 'https://user:pass@eureka.example' }]],
      ['marathon_sd_configs', [{ servers: [] }]],
      ['openstack_sd_configs', [{ role: 'invalid' }]],
      ['puppetdb_sd_configs', [{ url: 'https://puppet.example', query: ' ' }]],
      [
        'uyuni_sd_configs',
        [
          {
            server: 'https://uyuni.example',
            username: '',
            password: 'password',
          },
        ],
      ],
      [
        'ovhcloud_sd_configs',
        [
          {
            application_key: 'key',
            application_secret: 'secret',
            consumer_key: 'consumer',
            endpoint: 'invalid',
          },
        ],
      ],
      [
        'outscale_sd_configs',
        [
          {
            region: 'eu-west-2',
            access_key: 'access',
            secret_key: 'secret',
            endpoint: 'ftp://api.example',
          },
        ],
      ],
      ['triton_sd_configs', [{ account: 'metrics' }]],
      ['stackit_sd_configs', [{ project: 'metrics', private_key: 'private' }]],
      ['kuma_sd_configs', [{ server: 'ftp://kuma.example' }]],
      ['oci_sd_configs', [{ auth: 'api_key', region: 'eu-frankfurt-1' }]],
      ['nerve_sd_configs', [{ servers: [], paths: ['/services/api'] }]],
      [
        'serverset_sd_configs',
        [{ servers: ['zk.example:2181'], paths: ['relative/path'] }],
      ],
      ['docker_sd_configs', [{ host: 'file:///var/run/docker.sock' }]],
      [
        'dockerswarm_sd_configs',
        [{ host: 'tcp://docker.example:2376', role: 'invalid' }],
      ],
    ];
    for (const [field, value] of invalidProviders) {
      expect(
        () =>
          parsePrometheusConfig({
            scrape_configs: [{ job_name: `invalid-${field}`, [field]: value }],
          }),
        field,
      ).toThrow();
    }
  });

  test('validates provider credential modes, service endpoints, and target selectors', () => {
    const invalid: readonly Readonly<{
      field: string;
      value: unknown;
      message: string;
    }>[] = [
      {
        field: 'kubernetes_sd_configs',
        value: { role: 'pod', api_server: 'ftp://kube.example' },
        message: 'api_server must use http or https',
      },
      {
        field: 'kubernetes_sd_configs',
        value: { role: 'pod', api_server: 'https://user:secret@kube.example' },
        message: 'must not include credentials',
      },
      {
        field: 'kubernetes_sd_configs',
        value: {
          role: 'pod',
          api_server: 'https://kube.example',
          kubeconfig_file: '/tmp/kubeconfig',
        },
        message: 'mutually exclusive',
      },
      {
        field: 'kubernetes_sd_configs',
        value: {
          role: 'pod',
          api_server: 'https://kube.example',
          bearer_token: 'token',
          http_config: {},
        },
        message: 'cannot be combined with top-level HTTP client settings',
      },
      {
        field: 'kubernetes_sd_configs',
        value: {
          role: 'pod',
          api_server: 'http://kube.example',
          tls_config: { ca: 'inline-ca' },
        },
        message: 'requires an https api_server',
      },
      {
        field: 'kubernetes_sd_configs',
        value: {
          role: 'pod',
          api_server: 'https://kube.example',
          namespaces: { own_namespace: true, names: ['metrics'] },
        },
        message: 'requires in-cluster configuration',
      },
      {
        field: 'kubernetes_sd_configs',
        value: {
          role: 'pod',
          selectors: [
            { role: 'pod' },
            { role: 'pod', field: 'metadata.name=x' },
          ],
        },
        message: 'duplicate role',
      },
      {
        field: 'kubernetes_sd_configs',
        value: { role: 'service', attach_metadata: { node: 'invalid' } },
        message: 'attach_metadata.node must be a boolean',
      },
      {
        field: 'kubernetes_sd_configs',
        value: { role: 'pod', selectors: [{ role: 'service' }] },
        message: 'role is not supported for Kubernetes pod discovery',
      },
      {
        field: 'oci_sd_configs',
        value: {
          auth: 'instance_principal',
          region: 'eu-frankfurt-1',
          key_file: '/tmp/key',
        },
        message: 'cannot be combined',
      },
      {
        field: 'oci_sd_configs',
        value: {
          region: 'eu-frankfurt-1',
          tenancy: 't',
          user: 'u',
          fingerprint: 'f',
          key_file: '/tmp/key',
          compartments: ['   '],
        },
        message: 'must not be empty',
      },
      {
        field: 'oci_sd_configs',
        value: {
          region: 'eu-frankfurt-1',
          tenancy: 't',
          user: 'u',
          fingerprint: 'f',
          key_file: '/tmp/key',
          port: 65_536,
        },
        message: 'port must be an integer',
      },
      {
        field: 'oci_sd_configs',
        value: {
          auth: 'instance_principal',
          region: 'eu-frankfurt-1',
          http_config: { authorization: { credentials: 'token' } },
        },
        message: 'uses OCI request signing',
      },
      {
        field: 'oci_sd_configs',
        value: {
          auth: 'instance_principal',
          region: 'eu-frankfurt-1',
          http_config: { http_headers: { 'X-Date': { values: ['override'] } } },
        },
        message: 'cannot override the OCI signing header',
      },
      {
        field: 'docker_sd_configs',
        value: { host: 'unix://relative/docker.sock' },
        message: 'absolute Unix socket path',
      },
      {
        field: 'docker_sd_configs',
        value: {
          host: 'unix:///var/run/docker.sock',
          tls_config: { ca: 'inline-ca' },
        },
        message: 'cannot be used with a Unix socket',
      },
      {
        field: 'docker_sd_configs',
        value: { host: 'npipe://invalid' },
        message: 'Windows named pipe URL',
      },
      {
        field: 'docker_sd_configs',
        value: { host: 'https://user:secret@docker.example' },
        message: 'without credentials, query, or fragment',
      },
      {
        field: 'dockerswarm_sd_configs',
        value: {
          host: 'tcp://docker.example:2376',
          role: 'tasks',
          tls_config: { ca: 'ca' },
          http_config: { follow_redirects: true },
        },
        message: 'cannot be combined with inline HTTP client settings',
      },
      {
        field: 'scaleway_sd_configs',
        value: {
          role: 'instance',
          project_id: 'p',
          access_key: 'a',
          secret_key: 's',
          secret_key_file: '/tmp/s',
        },
        message: 'only one of secret_key and secret_key_file',
      },
      {
        field: 'scaleway_sd_configs',
        value: {
          role: 'instance',
          project_id: 'p',
          access_key: 'a',
          secret_key: 's',
          api_url: 'https://user:pass@scw.example',
        },
        message: 'without credentials',
      },
    ];
    for (const { field, value, message } of invalid) {
      expect(
        () =>
          parsePrometheusConfig({
            scrape_configs: [
              { job_name: `invalid-${field}`, [field]: [value] },
            ],
          }),
        field,
      ).toThrow(message);
    }

    const valid = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'provider-options',
          kubernetes_sd_configs: [
            {
              role: 'pod',
              namespaces: { names: ['metrics', 'observability'] },
              selectors: [
                { role: 'pod', label: 'app=api' },
                { role: 'node', field: 'metadata.name=node-a' },
              ],
              attach_metadata: {
                node: true,
                namespace: true,
                deployment: true,
                job: true,
                cronjob: true,
              },
            },
          ],
          oci_sd_configs: [
            {
              auth: 'instance_principal',
              region: 'eu-frankfurt-1',
              compartments: ['root', 'production'],
              port: 9100,
            },
          ],
          docker_sd_configs: [
            {
              host: 'unix:///var/run/docker.sock',
              filters: [{ name: 'label', values: ['team=api'] }],
            },
            {
              host: 'npipe:////./pipe/docker_engine',
              match_first_network: false,
            },
            {
              host: 'tcp://docker.example:2376',
              http_config: { tls_config: { ca: 'inline-ca' } },
            },
          ],
          dockerswarm_sd_configs: [
            { host: 'https://docker.example:2376', role: 'nodes', port: 9100 },
          ],
          scaleway_sd_configs: [
            {
              role: 'baremetal',
              project_id: 'project',
              access_key: 'access',
              secret_key_file: '/run/secrets/scaleway',
              tags_filter: ['metrics'],
              zone: 'fr-par-2',
            },
          ],
        },
      ],
    });
    expect(valid.scrapeConfigs[0]).toMatchObject({
      kubernetesSdConfigs: [
        {
          role: 'pod',
          namespaces: {
            ownNamespace: false,
            names: ['metrics', 'observability'],
          },
          attachMetadata: { node: true, namespace: true },
        },
      ],
      ociSdConfigs: [
        {
          auth: 'instance_principal',
          region: 'eu-frankfurt-1',
          compartments: ['root', 'production'],
          port: 9100,
        },
      ],
      dockerSdConfigs: [
        { apiUrl: 'http://localhost/', socketPath: '/var/run/docker.sock' },
        { socketPath: '\\\\.\\pipe\\docker_engine' },
        { apiUrl: 'https://docker.example:2376/' },
      ],
      dockerSwarmSdConfigs: [{ role: 'nodes' }],
      scalewaySdConfigs: [
        {
          role: 'baremetal',
          secretKeyFile: '/run/secrets/scaleway',
          tagsFilter: ['metrics'],
        },
      ],
    });
  });

  test('rejects provider-specific authentication, endpoint, and feature combinations', () => {
    const invalidConfigurations: readonly unknown[] = [
      {
        tracing: {
          endpoint: 'http://trace.example:4318',
          insecure: true,
          tls_config: { ca: 'inline' },
        },
      },
      { tracing: { endpoint: 'not an endpoint' } },
      {
        scrape_configs: [
          { job_name: 'proxy', http_config: { proxy_url: 'relative' } },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'ionos',
            ionos_sd_configs: [
              { datacenter_id: 'dc', http_config: {}, bearer_token: 'token' },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'vultr',
            vultr_sd_configs: [{ http_config: {}, bearer_token: 'token' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'linode',
            linode_sd_configs: [{ http_config: {}, bearer_token: 'token' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'lightsail',
            lightsail_sd_configs: [{ role: 'ec2', region: 'eu-west-1' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'elasticache',
            elasticache_sd_configs: [{ role: 'redis', region: 'eu-west-1' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'digitalocean',
            digitalocean_sd_configs: [{ api_url: 'not a URL' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'digitalocean-tags',
            digitalocean_sd_configs: [{ tags_filter: 'metrics' }],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'oci',
            oci_sd_configs: [
              {
                auth: 'instance_principal',
                region: 'eu-frankfurt-1',
                endpoint: 'http://oci.example',
                http_config: { tls_config: { ca: 'inline' } },
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'triton',
            triton_sd_configs: [
              {
                account: 'acct',
                dns_suffix: 'example.org',
                endpoint: 'https://api.example.org',
                http_config: { tls_config: { ca: 'inline' } },
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'docker-http-tls',
            docker_sd_configs: [
              {
                host: 'http://docker.example:2375',
                http_config: { tls_config: { ca: 'inline' } },
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'kube-duplicates',
            kubernetes_sd_configs: [
              {
                role: 'pod',
                namespaces: { names: ['monitoring', 'monitoring'] },
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'kube-selectors',
            kubernetes_sd_configs: [
              {
                role: 'pod',
                selectors: [{ role: 'service', label: 'app=api' }],
              },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'kube-attach',
            kubernetes_sd_configs: [
              { role: 'service', attach_metadata: { deployment: 'invalid' } },
            ],
          },
        ],
      },
      {
        scrape_configs: [
          {
            job_name: 'kube-redirects',
            kubernetes_sd_configs: [
              {
                role: 'pod',
                api_server: 'https://kube.example',
                http_config: { follow_redirects: false },
              },
            ],
          },
        ],
      },
      {
        remote_write: [
          {
            url: 'https://remote.example/api/v1/write',
            protobuf_message: 'io.prometheus.write.v2.Request',
            mode: 'stateless',
            send_native_histograms: false,
          },
        ],
      },
      {
        remote_write: [
          {
            url: 'https://remote.example/api/v1/write',
            protobuf_message: 'io.prometheus.write.v2.Request',
            mode: 'stateless',
            metadata_config: { send: false },
          },
        ],
      },
      {
        remote_write: [
          {
            url: 'https://remote.example/api/v1/write',
            http_config: {},
            basic_auth: { username: 'user', password: 'secret' },
          },
        ],
      },
      {
        remote_write: [
          {
            url: 'http://remote.example/api/v1/write',
            http_config: { tls_config: { ca: 'inline' } },
          },
        ],
      },
      { global: { query_max_duration: '-1s' } },
      { global: { rule_query_offset: '-1ms' } },
    ];

    for (const [index, config] of invalidConfigurations.entries()) {
      expect(() => parsePrometheusConfig(config), `case ${index}`).toThrow();
    }
  });

  test('validates remaining provider URL, port, TLS, and header boundaries', () => {
    const invalidConfigurations: readonly Readonly<{
      input: unknown;
      message: string;
    }>[] = [
      {
        input: {
          scrape_configs: [
            {
              job_name: 'scaleway-port',
              scaleway_sd_configs: [
                {
                  role: 'instance',
                  project_id: 'project',
                  access_key: 'key',
                  secret_key: 'secret',
                  port: 0,
                },
              ],
            },
          ],
        },
        message: 'port must be an integer from 1 to 65535',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'openstack-port',
              openstack_sd_configs: [
                {
                  role: 'instance',
                  region: 'west',
                  username: 'prometheus',
                  password: 'secret',
                  port: 0,
                },
              ],
            },
          ],
        },
        message: 'port must be an integer from 1 to 65535',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'puppet-url',
              puppetdb_sd_configs: [
                {
                  url: 'https://user:secret@puppet.example:8081',
                  query: 'nodes',
                },
              ],
            },
          ],
        },
        message: 'without credentials, query, or fragment',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'puppet-port',
              puppetdb_sd_configs: [
                {
                  url: 'https://puppet.example:8081',
                  query: 'nodes',
                  port: 0,
                },
              ],
            },
          ],
        },
        message: 'port must be an integer from 1 to 65535',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'uyuni-url',
              uyuni_sd_configs: [
                {
                  server: 'https://user:secret@uyuni.example',
                  username: 'prometheus',
                  password: 'secret',
                },
              ],
            },
          ],
        },
        message: 'without credentials, query, or fragment',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'uyuni-tls',
              uyuni_sd_configs: [
                {
                  server: 'http://uyuni.example',
                  username: 'prometheus',
                  password: 'secret',
                  http_config: { tls_config: { ca: 'inline-ca' } },
                },
              ],
            },
          ],
        },
        message: 'requires an HTTPS server URL',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'outscale-port',
              outscale_sd_configs: [
                {
                  region: 'eu-west-2',
                  access_key: 'key',
                  secret_key: 'secret',
                  port: 65_536,
                },
              ],
            },
          ],
        },
        message: 'port must be an integer between 0 and 65535',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'outscale-tls',
              outscale_sd_configs: [
                {
                  region: 'eu-west-2',
                  access_key: 'key',
                  secret_key: 'secret',
                  endpoint: 'http://api.example',
                  http_config: { tls_config: { ca: 'inline-ca' } },
                },
              ],
            },
          ],
        },
        message: 'requires an HTTPS endpoint',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'triton-endpoint',
              triton_sd_configs: [
                {
                  account: 'metrics',
                  dns_suffix: 'example.org',
                  endpoint: '%',
                },
              ],
            },
          ],
        },
        message: 'hostname or bracketed IPv6 address',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'triton-groups',
              triton_sd_configs: [
                {
                  account: 'metrics',
                  dns_suffix: 'example.org',
                  endpoint: 'api.example.org',
                  groups: 'metrics',
                },
              ],
            },
          ],
        },
        message: 'groups must be a sequence',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'triton-port',
              triton_sd_configs: [
                {
                  account: 'metrics',
                  dns_suffix: 'example.org',
                  endpoint: 'api.example.org',
                  port: 0,
                },
              ],
            },
          ],
        },
        message: 'port must be an integer from 1 to 65535',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'triton-version',
              triton_sd_configs: [
                {
                  account: 'metrics',
                  dns_suffix: 'example.org',
                  endpoint: 'api.example.org',
                  version: 0,
                },
              ],
            },
          ],
        },
        message: 'version must be a positive integer',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'stackit-endpoint',
              stackit_sd_configs: [
                {
                  project: 'project',
                  endpoint: 'not-a-url',
                },
              ],
            },
          ],
        },
        message: 'endpoint must be an absolute HTTP or HTTPS URL',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'stackit-region',
              stackit_sd_configs: [
                {
                  project: 'project',
                  region: '\t',
                },
              ],
            },
          ],
        },
        message: 'region must not be empty',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'stackit-port',
              stackit_sd_configs: [
                {
                  project: 'project',
                  port: -1,
                },
              ],
            },
          ],
        },
        message: 'port must be an integer between 0 and 65535',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'stackit-auth',
              stackit_sd_configs: [
                {
                  project: 'project',
                  service_account_key: 'inline-key',
                  http_config: {
                    basic_auth: { username: 'metrics', password: 'secret' },
                  },
                },
              ],
            },
          ],
        },
        message: 'cannot be combined with HTTP authentication',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'stackit-tls',
              stackit_sd_configs: [
                {
                  project: 'project',
                  endpoint: 'http://api.example',
                  http_config: { tls_config: { ca: 'inline-ca' } },
                },
              ],
            },
          ],
        },
        message: 'requires an HTTPS endpoint',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'kuma-url',
              kuma_sd_configs: [{ server: 'not-a-url' }],
            },
          ],
        },
        message: 'server must be an absolute HTTP or HTTPS URL',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'kuma-tls',
              kuma_sd_configs: [
                {
                  server: 'http://kuma.example',
                  http_config: { tls_config: { ca: 'inline-ca' } },
                },
              ],
            },
          ],
        },
        message: 'requires an HTTPS server URL',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'docker-host',
              docker_sd_configs: [{ host: 'unix://relative.sock' }],
            },
          ],
        },
        message: 'absolute Unix socket path',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'docker-encoded-socket',
              docker_sd_configs: [{ host: 'unix:///%E0%A4%A' }],
            },
          ],
        },
        message: 'valid encoded Unix socket path',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'docker-url',
              docker_sd_configs: [{ host: 'not-a-url' }],
            },
          ],
        },
        message: 'HTTP, HTTPS, TCP, Unix socket, or Windows named pipe URL',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'docker-scheme',
              docker_sd_configs: [{ host: 'ftp://docker.example' }],
            },
          ],
        },
        message: 'must be an HTTP, HTTPS, or TCP URL',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'docker-port',
              docker_sd_configs: [{ host: 'http://docker.example', port: 0 }],
            },
          ],
        },
        message: 'port must be an integer from 1 to 65535',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'docker-http',
              docker_sd_configs: [
                {
                  host: 'http://docker.example',
                  http_config: {},
                  bearer_token: 'token',
                },
              ],
            },
          ],
        },
        message: 'cannot be combined with inline HTTP client settings',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'azure-auth',
              azure_sd_configs: [
                {
                  subscription_id: 'subscription',
                  authentication_method: 'Unsupported',
                },
              ],
            },
          ],
        },
        message:
          'authentication_method must be OAuth, ' +
          'ManagedIdentity, SDK, or ' +
          'WorkloadIdentity',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'http-sd-url',
              http_sd_configs: [{ url: 'not-a-url' }],
            },
          ],
        },
        message: 'url must be an absolute HTTP or HTTPS URL',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'http-sd-credentials',
              http_sd_configs: [
                {
                  url: 'https://user:secret@discovery.example/targets',
                },
              ],
            },
          ],
        },
        message: 'must not include credentials or a fragment',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'consul-url',
              consul_sd_configs: [{ server: 'host name:8500' }],
            },
          ],
        },
        message: 'server must be a host with an optional port',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'consul-scheme',
              consul_sd_configs: [
                {
                  scheme: 'http',
                  server: 'https://consul.example:8500',
                },
              ],
            },
          ],
        },
        message: 'server URL scheme must match',
      },
      {
        input: {
          scrape_configs: [
            {
              job_name: 'consul-tls',
              consul_sd_configs: [
                {
                  scheme: 'http',
                  http_config: { tls_config: { ca: 'inline-ca' } },
                },
              ],
            },
          ],
        },
        message: 'requires scheme https',
      },
      {
        input: {
          remote_write: [
            {
              url: 'https://remote.example/write',
              headers: { 'X-Bad': 'bad\nvalue' },
            },
          ],
        },
        message: 'must be a header-safe string',
      },
      {
        input: {
          remote_read: [
            {
              url: 'https://remote.example/read',
              headers: { 'X-Bad': 'bad\nvalue' },
            },
          ],
        },
        message: 'must be a header-safe string',
      },
      {
        input: { remote_read: [{ url: 'not-a-url' }] },
        message: 'url must be an absolute HTTP or HTTPS URL',
      },
    ];

    for (const [index, { input, message }] of invalidConfigurations.entries()) {
      expect(() => parsePrometheusConfig(input), `case ${index}`).toThrow(
        message,
      );
    }

    const consulAuth = parsePrometheusConfig({
      scrape_configs: [
        {
          job_name: 'consul-auth',
          consul_sd_configs: [{ username: 'prometheus', password: 'secret' }],
        },
      ],
    });
    expect(
      consulAuth.scrapeConfigs[0]?.consulSdConfigs[0]?.httpConfig?.basicAuth,
    ).toEqual({ username: 'prometheus', password: 'secret' });
  });

  test('rejects empty scrape failure paths and OTLP resource names', () => {
    expect(() =>
      parsePrometheusConfig({ global: { scrape_failure_log_file: '' } }),
    ).toThrow('global.scrape_failure_log_file must be a non-empty string');
    expect(() =>
      parsePrometheusConfig({
        scrape_configs: [
          { job_name: 'empty-path', scrape_failure_log_file: '' },
        ],
      }),
    ).toThrow('empty-path.scrape_failure_log_file must be a non-empty string');
    expect(() =>
      parsePrometheusConfig({ otlp: { promote_resource_attributes: [''] } }),
    ).toThrow('otlp.promote_resource_attributes[0] must be a non-empty string');
  });
});
