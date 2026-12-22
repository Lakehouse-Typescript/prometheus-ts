import { describe, expect, test } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';

const scrape = (config: Record<string, unknown>) => ({ scrape_configs: [{ job_name: 'coverage', ...config }] });

describe('configuration validation matrix', () => {
  test('accepts Kubernetes metadata settings across discovery roles', () => {
    const config = parsePrometheusConfig(scrape({
      kubernetes_sd_configs: [
        { role: 'service', attach_metadata: { deployment: true, node: true } },
        { role: 'node', attach_metadata: { namespace: true } },
        { role: 'pod', selectors: [{ role: 'node' }] },
        { role: 'endpoints', attach_metadata: { cronjob: true } },
      ],
    }));
    expect(config.scrapeConfigs[0]?.kubernetesSdConfigs).toHaveLength(4);
  });

  test('rejects conflicting client settings at each configuration level', () => {
    const client = { http_config: {}, follow_redirects: false };
    const inputs = [
      { alerting: { alertmanagers: [client] } },
      { remote_read: [{ url: 'https://read.example', ...client }] },
      { remote_write: [{ url: 'https://write.example', ...client }] },
      scrape(client),
    ];
    for (const input of inputs) {
      expect(() => parsePrometheusConfig(input))
        .toThrow('http_config cannot be combined with top-level');
    }
    for (const provider of ['http_sd_configs', 'consul_sd_configs']) {
      const config = provider === 'http_sd_configs'
        ? { url: 'https://discovery.example', ...client }
        : { server: 'discovery.example', ...client };
      expect(() => parsePrometheusConfig(scrape({ [provider]: [config] })))
        .toThrow('mixes nested and inline HTTP settings');
    }
  });

  test('requires a region for OCI discovery', () => {
    const config = { auth: 'instance_principal', region: ' ' };
    expect(() => parsePrometheusConfig(scrape({ oci_sd_configs: [config] })))
      .toThrow('region must not be empty');
  });

  test('rejects unsupported HTTP client, AWS endpoint, and provider field forms', () => {
    const invalid: readonly unknown[] = [
      { tracing: { unexpected_setting: true } },
      { tracing: { client_type: 'http', endpoint: 'https://user:pass@collector.example' } },
      { tracing: { client_type: 'http', endpoint: 'https://collector.example', headers: { 'X-Test': 'line\nbreak' } } },
      { tracing: { client_type: 'http', endpoint: 'https://collector.example', tls_config: { min_version: 'TLS14' } } },
      { tracing: { client_type: 'http', endpoint: 'https://collector.example', tls_config: { max_version: 'TLS14' } } },
      scrape({ http_config: { proxy_connect_header: { 'X-Test': ['value'] } } }),
      scrape({ http_config: { proxy_url: 'file:///tmp/proxy' } }),
      scrape({ http_config: { http_headers: { 'X-Test': { values: 'value' } } } }),
      scrape({ http_config: { oauth2: { client_id: 'scraper', token_url: 'https://auth.example/token', scopes: 'metrics.read' } } }),
      scrape({ http_config: { oauth2: { client_id: 'scraper', token_url: 'https://auth.example/token', scopes: [1] } } }),
      scrape({ http_config: { oauth2: { client_id: 'scraper', token_url: 'https://auth.example/token', grant_type: 'jwt' } } }),
      scrape({ http_config: { oauth2: {
        client_id: 'scraper', token_url: 'https://auth.example/token',
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      } } }),
      scrape({ http_config: { oauth2: {
        client_id: 'scraper', token_url: 'https://auth.example/token',
        client_certificate_key: 'key',
      } } }),
      scrape({ aws_sd_configs: [{ role: 'ec2', endpoint: 'not-a-url' }] }),
      scrape({ aws_sd_configs: [{ role: 'ec2', endpoint: 'ftp://ec2.example' }] }),
      scrape({ aws_sd_configs: [{ role: 'ec2', endpoint: 'http://ec2.example', http_config: { tls_config: { ca: 'root' } } }] }),
      scrape({ aws_sd_configs: [{ role: 'ec2', endpoint: 'https://ec2.example', bearer_token: 'token', http_config: {} }] }),
      scrape({ aws_sd_configs: [{ role: 'ec2', filters: [{ name: 'state', values: [''] }] }] }),
      scrape({ aws_sd_configs: [{ role: 'ecs', clusters: 'production' }] }),
      scrape({ aws_sd_configs: [{ role: 'elasticache', clusters: [''] }] }),
      scrape({ ecs_sd_configs: [{ request_concurrency: -1 }] }),
      scrape({ lightsail_sd_configs: [{ role: 'ec2' }] }),
      scrape({ elasticache_sd_configs: [{ role: 'rds' }] }),
      scrape({ msk_sd_configs: [{ role: 'ec2' }] }),
      scrape({ mq_sd_configs: [{ role: 'ec2' }] }),
      scrape({ rds_sd_configs: [{ role: 'ec2' }] }),
      scrape({ digitalocean_sd_configs: [{ refresh_interval: '0s' }] }),
      scrape({ gce_sd_configs: [{ project: 'project', refresh_interval: '0s' }] }),
      scrape({ azure_sd_configs: [{ subscription_id: 'sub', tenant_id: 'tenant', client_id: 'client', client_secret: 'secret', refresh_interval: '0s' }] }),
      scrape({ hetzner_sd_configs: [{ role: 'hcloud', refresh_interval: '0s' }] }),
      scrape({ ionos_sd_configs: [{ datacenter_id: 'dc', refresh_interval: '0s' }] }),
      scrape({ vultr_sd_configs: [{ refresh_interval: '0s' }] }),
      scrape({ linode_sd_configs: [{ refresh_interval: '0s' }] }),
      scrape({ nomad_sd_configs: [{ server: 'https://nomad.example', refresh_interval: '0s' }] }),
      scrape({ eureka_sd_configs: [{ server: 'https://eureka.example', refresh_interval: '0s' }] }),
      scrape({ marathon_sd_configs: [{ servers: ['https://marathon.example'], refresh_interval: '0s' }] }),
      scrape({ openstack_sd_configs: [{ role: 'invalid', region: 'eu' }] }),
      scrape({ puppetdb_sd_configs: [{ url: 'https://puppet.example', query: 'nodes', refresh_interval: '0s' }] }),
      scrape({ uyuni_sd_configs: [{ server: 'https://uyuni.example', username: 'user', password: 'pass', refresh_interval: '0s' }] }),
      scrape({ ovhcloud_sd_configs: [{ application_key: 'key', application_secret: 'secret', consumer_key: 'consumer', service: 'vps', refresh_interval: '0s' }] }),
      scrape({ outscale_sd_configs: [{ access_key: 'key', secret_key: 'secret', refresh_interval: '0s' }] }),
      scrape({ triton_sd_configs: [{ account: 'account', dns_suffix: 'triton.example', endpoint: 'api.triton.example', refresh_interval: '0s' }] }),
      scrape({ stackit_sd_configs: [{ project: 'project', refresh_interval: '0s' }] }),
      scrape({ kuma_sd_configs: [{ server: 'https://kuma.example', refresh_interval: '0s' }] }),
      scrape({ oci_sd_configs: [{ auth: 'instance_principal', region: 'eu', refresh_interval: '0s' }] }),
      scrape({ nerve_sd_configs: [{ servers: ['zk:2181'], paths: ['/metrics'], refresh_interval: '0s' }] }),
      scrape({ serverset_sd_configs: [{ servers: ['zk:2181'], paths: ['/metrics'], refresh_interval: '0s' }] }),
      scrape({ docker_sd_configs: [{ host: 'unix:///var/run/docker.sock', refresh_interval: '0s' }] }),
      scrape({ dockerswarm_sd_configs: [{ host: 'tcp://docker.example:2376', role: 'tasks', refresh_interval: '0s' }] }),
    ];
    invalid.forEach((input, index) => expect(() => parsePrometheusConfig(input), `invalid config ${index}`).toThrow());
  });

  test('rejects malformed discovery, authentication, tracing and storage settings at their field paths', () => {
    const invalid: readonly Readonly<{ input: unknown; message: string }>[] = [
      { input: scrape({ file_sd_configs: [{ files: [] }] }), message: 'files must be a non-empty sequence' },
      { input: scrape({ file_sd_configs: [{ files: ['nested/*/targets.json'] }] }), message: "supports one '*' in the final path segment" },
      { input: scrape({ file_sd_configs: [{ files: ['targets.json'], refresh_interval: '0s' }] }), message: 'refresh_interval must be positive' },
      { input: scrape({ dns_sd_configs: [{ names: [], type: 'A', port: 80 }] }), message: 'names must be a non-empty sequence' },
      { input: scrape({ dns_sd_configs: [{ names: ['api'], type: 'A' }] }), message: 'port must be between 1 and 65535 for A records' },
      { input: scrape({ dns_sd_configs: [{ names: ['api'], type: 'AAAA', port: 65_536 }] }), message: 'port must be an integer between 0 and 65535' },
      { input: scrape({ dns_sd_configs: [{ names: ['api'], type: 'PTR' }] }), message: 'type must be A, AAAA, SRV, MX, or NS' },
      { input: scrape({ dns_sd_configs: [{ names: ['api'], refresh_interval: '-1s' }] }), message: 'Invalid duration' },
      { input: scrape({ http_sd_configs: [{ url: 'http://discovery.example', http_config: { tls_config: { ca: 'root' } } }] }), message: 'requires an https URL' },
      { input: scrape({ scrape_protocols: ['OpenMetricsText2.0.0'] }), message: 'must be one of' },
      { input: scrape({ scrape_protocols: ['PrometheusText0.0.4', 'PrometheusText0.0.4'] }), message: 'contains duplicate protocol' },
      { input: scrape({ metric_name_validation_scheme: 'legacy', metric_name_escaping_scheme: 'allow-utf-8' }), message: 'requires metric_name_validation_scheme utf8' },
      { input: scrape({ scrape_timeout: '0s' }), message: 'must be positive' },
      { input: scrape({ params: { module: 'http_2xx' } }), message: 'must be a sequence' },
      { input: scrape({ params: { module: [null] } }), message: 'must be a string' },
      { input: scrape({ static_configs: [{ targets: ['api:9090'], labels: { team: 5 } }] }), message: 'must be a string' },
      { input: { alerting: { alertmanagers: [{ api_version: 'v1' }] } }, message: 'api_version must be v2' },
      { input: { alerting: { alertmanagers: [{ scheme: 'ftp' }] } }, message: 'scheme must be http or https' },
      { input: { alerting: { alertmanagers: [{ timeout: '0s' }] } }, message: 'timeout must be greater than 0ms' },
      { input: { tracing: { client_type: 'grpc-web' } }, message: 'client_type must be grpc or http' },
      { input: { tracing: { sampling_fraction: 2 } }, message: 'sampling_fraction must not exceed 1' },
      { input: { tracing: { timeout: '0s' } }, message: 'timeout must be positive' },
      { input: { tracing: { compression: 'snappy' } }, message: 'compression must be gzip' },
      { input: { tracing: { headers: { 'bad header': 'x' } } }, message: 'contains an invalid header name' },
      { input: { tracing: { headers: { 'X-Test': 'one', 'x-test': 'two' } } }, message: 'contains duplicate header' },
      { input: { tracing: { headers: { 'Content-Type': 'application/json' } } }, message: 'is set by the OTLP protocol' },
      { input: { tracing: { endpoint: 'http://collector.example:4318' } }, message: 'scheme must match tracing.insecure' },
      { input: { tracing: { client_type: 'http', endpoint: 'https://collector.example/path?q=1' } }, message: 'must not contain a query string' },
      { input: { tracing: { endpoint: 'collector.example:4317/path' } }, message: 'must be a host and port without credentials' },
      { input: { tracing: { insecure: true, endpoint: 'http://collector.example', tls_config: { ca: 'root' } } }, message: 'cannot be combined with tracing.insecure' },
      { input: scrape({ http_config: { proxy_url: 'file:///tmp/proxy' } }), message: 'must be an absolute HTTP, HTTPS, or SOCKS5 URL' },
      { input: scrape({ http_config: { proxy_url: 'https://proxy.example/?secret=x' } }), message: 'without a query or fragment' },
      { input: scrape({ http_config: { proxy_connect_header: { 'X-Proxy': ['value'] } } }), message: 'requires proxy_url' },
      { input: scrape({ http_config: { proxy_url: 'https://proxy.example', proxy_connect_header: { 'X-Proxy': ['bad\nvalue'] } } }), message: 'must be a header-safe string' },
      { input: scrape({ http_config: { http_headers: { Authorization: { values: ['secret'] } } } }), message: 'is set by the Prometheus protocol' },
      { input: scrape({ http_config: { http_headers: { 'X-Empty': {} } } }), message: 'must configure at least one value, secret, or file' },
      { input: scrape({ http_config: { http_headers: { 'X-Bad': { files: [''] } } } }), message: 'must be a header-safe string' },
      { input: scrape({ http_config: { oauth2: { client_id: 'scraper' } } }), message: 'token_url must be a non-empty string' },
      { input: scrape({ http_config: { basic_auth: { username: 'scraper', password: 'secret' }, bearer_token: 'token' } }), message: 'must configure only one of' },
      { input: { remote_read: 'invalid' }, message: 'remote_read must be a sequence' },
      { input: { remote_read: [{ name: 'same', url: 'https://a.example' }, { name: 'same', url: 'https://b.example' }] }, message: 'Duplicate remote read name' },
      { input: { remote_read: [{ url: 'https://a.example', remote_timeout: '0s' }] }, message: 'remote_timeout must be positive' },
      { input: { remote_read: [{ url: 'http://a.example', http_config: { tls_config: { ca: 'root' } } }] }, message: 'requires an https URL' },
      { input: { otlp: { translation_strategy: 'BadStrategy' } }, message: 'translation_strategy must be one of' },
      { input: { otlp: { ignore_resource_attributes: ['team', 'team'] } }, message: 'must not contain duplicate attribute' },
      { input: { remote_write: [{ url: 'https://write.example', remote_timeout: '0s' }] }, message: 'remote_timeout must be positive' },
      { input: { remote_write: [{ url: 'https://write.example', protobuf_message: 'bad.Request' }] }, message: 'protobuf_message must be' },
      { input: { remote_write: [{ url: 'https://write.example', mode: 'stateless' }] }, message: 'requires io.prometheus.write.v2.Request' },
      { input: { remote_write: [{ url: 'https://write.example', convert_nhcb_to_classic: 'true' }] }, message: 'must be a boolean' },
      { input: { remote_write: [{ url: 'https://write.example', protobuf_message: 'io.prometheus.write.v2.Request', mode: 'stateless', convert_nhcb_to_classic: true }] }, message: 'cannot be enabled when remote_write mode is "stateless"' },
      { input: { remote_write: [{ url: 'https://write.example', protobuf_message: 'io.prometheus.write.v2.Request', mode: 'stateless-st', convert_nhcb_to_classic: true }] }, message: 'cannot be enabled when remote_write mode is "stateless-st"' },
      { input: { remote_write: [{ url: 'https://write.example', queue_config: { min_backoff: '2s', max_backoff: '1s' } }] }, message: 'min_backoff must not exceed max_backoff' },
      { input: { storage: { tsdb: { retention: { time: '-1s' } } } }, message: 'Invalid duration' },
    ];

    for (const [index, { input, message }] of invalid.entries()) {
      expect(() => parsePrometheusConfig(input), `config ${index}: ${message}`).toThrow(message);
    }
  });

  test('checks provider-specific fields before building discovery configurations', () => {
    const invalid: readonly Readonly<{ input: unknown; message: string }>[] = [
      { input: scrape({ aws_sd_configs: [{ role: 'ec2', access_key: 'key' }] }), message: 'must be configured together' },
      { input: scrape({ aws_sd_configs: [{ role: 'ec2', external_id: 'tenant' }] }), message: 'external_id requires role_arn' },
      { input: scrape({ aws_sd_configs: [{ role: 'ec2', port: -1 }] }), message: 'port must be an integer between 0 and 65535' },
      { input: scrape({ aws_sd_configs: [{ role: 'ec2', filters: [{ name: 'state', values: [] }] }] }), message: 'values must be a non-empty sequence' },
      { input: scrape({ aws_sd_configs: [{ role: 'ecs', clusters: [''] }] }), message: 'clusters[0] must be a non-empty string' },
      { input: scrape({ ecs_sd_configs: [{ request_concurrency: 0 }] }), message: 'request_concurrency must be a positive integer' },
      { input: scrape({ digitalocean_sd_configs: [{ role: 'invalid' }] }), message: 'role must be droplets or databases' },
      { input: scrape({ hetzner_sd_configs: [{}] }), message: 'role is required and must be hcloud or robot' },
      { input: scrape({ hetzner_sd_configs: [{ role: 'cloud' }] }), message: 'role must be hcloud or robot' },
      { input: scrape({ hetzner_sd_configs: [{ role: 'hcloud', port: 0 }] }), message: 'port must be an integer from 1 to 65535' },
      { input: scrape({ hetzner_sd_configs: [{ role: 'hcloud', http_config: {}, bearer_token: 'token' }] }), message: 'cannot be combined with inline HTTP client settings' },
      { input: scrape({ ionos_sd_configs: [{ datacenter_id: ' ' }] }), message: 'datacenter_id must not be empty' },
      { input: scrape({ ionos_sd_configs: [{ datacenter_id: 'dc', port: 65_536 }] }), message: 'port must be an integer from 1 to 65535' },
      { input: scrape({ vultr_sd_configs: [{ port: 0 }] }), message: 'port must be an integer from 1 to 65535' },
      { input: scrape({ linode_sd_configs: [{ port: -1 }] }), message: 'port must be an integer from 1 to 65535' },
      { input: scrape({ scaleway_sd_configs: [{ role: 'server', project_id: 'p', access_key: 'a', secret_key: 's' }] }), message: 'role must be instance or baremetal' },
      { input: scrape({ scaleway_sd_configs: [{ role: 'instance', project_id: ' ', access_key: 'a', secret_key: 's' }] }), message: 'project_id must not be empty' },
      { input: scrape({ scaleway_sd_configs: [{ role: 'instance', project_id: 'p', access_key: ' ', secret_key: 's' }] }), message: 'access_key must not be empty' },
      { input: scrape({ scaleway_sd_configs: [{ role: 'instance', project_id: 'p', access_key: 'a' }] }), message: 'requires secret_key or secret_key_file' },
      { input: scrape({ scaleway_sd_configs: [{ role: 'instance', project_id: 'p', access_key: 'a', secret_key: 's', secret_key_file: 'file' }] }), message: 'accepts only one of secret_key and secret_key_file' },
      { input: scrape({ nomad_sd_configs: [{ server: 'not a URL' }] }), message: 'server must be an absolute HTTP or HTTPS URL' },
      { input: scrape({ nomad_sd_configs: [{ server: 'http://nomad.example/?region=eu' }] }), message: 'without credentials, query, or fragment' },
      { input: scrape({ eureka_sd_configs: [{ server: 'https://user:pass@eureka.example' }] }), message: 'without credentials, query, or fragment' },
      { input: scrape({ eureka_sd_configs: [{ server: 'http://eureka.example', http_config: { tls_config: { ca: 'root' } } }] }), message: 'requires an https server URL' },
      { input: scrape({ marathon_sd_configs: [{ servers: [] }] }), message: 'servers must contain at least one URL' },
      { input: scrape({ marathon_sd_configs: [{ servers: ['http://marathon.example'], auth_token: 'line\nbreak' }] }), message: 'auth_token must not contain a line break' },
      { input: scrape({ marathon_sd_configs: [{ servers: ['http://marathon.example'], auth_token: 'token', http_config: { basic_auth: { username: 'user', password: 'pass' } } }] }), message: 'cannot be combined with HTTP authentication' },
      { input: scrape({ marathon_sd_configs: [{ servers: ['http://marathon.example'], http_config: { tls_config: { ca: 'root' } } }] }), message: 'requires every server URL to use HTTPS' },
      { input: scrape({ openstack_sd_configs: [{ role: 'instance', region: 'eu', domain_name: 'domain', domain_id: 'id' }] }), message: 'configure at most one of domain_name and domain_id' },
      { input: scrape({ openstack_sd_configs: [{ role: 'instance', region: ' ', identity_endpoint: 'ftp://identity.example' }] }), message: 'identity_endpoint must be an absolute HTTP or HTTPS URL' },
      { input: scrape({ openstack_sd_configs: [{ role: 'instance', region: ' ', availability: 'private' }] }), message: 'region must not be empty' },
      { input: scrape({ openstack_sd_configs: [{ role: 'instance', region: 'eu', availability: 'private' }] }), message: 'availability must be public, admin, or internal' },
      { input: scrape({ puppetdb_sd_configs: [{ url: 'https://puppet.example', query: ' ' }] }), message: 'query must not be empty' },
      { input: scrape({ puppetdb_sd_configs: [{ url: 'http://puppet.example', query: 'nodes', http_config: { tls_config: { ca: 'root' } } }] }), message: 'requires an HTTPS URL' },
      { input: scrape({ uyuni_sd_configs: [{ server: 'http://uyuni.example', username: '', password: 'pass' }] }), message: 'username must be a non-empty string' },
      { input: scrape({ uyuni_sd_configs: [{ server: 'http://uyuni.example', username: 'user', password: '', http_config: { tls_config: { ca: 'root' } } }] }), message: 'password must be a non-empty string' },
      { input: scrape({ ovhcloud_sd_configs: [{ application_key: '', application_secret: 's', consumer_key: 'c', service: 'vps' }] }), message: 'application_key must be a non-empty string' },
      { input: scrape({ ovhcloud_sd_configs: [{ application_key: 'a', application_secret: 's', consumer_key: 'c', service: 'server' }] }), message: 'service must be vps or dedicated_server' },
      { input: scrape({ outscale_sd_configs: [{ access_key: 'a' }] }), message: 'requires secret_key or secret_key_file' },
      { input: scrape({ outscale_sd_configs: [{ access_key: 'a', secret_key: 's', secret_key_file: 'file' }] }), message: 'accepts only one of secret_key and secret_key_file' },
      { input: scrape({ triton_sd_configs: [{ account: ' ', dns_suffix: 'example', endpoint: 'api.example' }] }), message: 'account must not be empty' },
      { input: scrape({ triton_sd_configs: [{ account: 'acct', dns_suffix: 'example', endpoint: 'api.example:8080' }] }), message: 'without a port or path' },
      { input: scrape({ stackit_sd_configs: [{ project: 'p', endpoint: 'https://user:pass@stackit.example' }] }), message: 'without credentials, query, or fragment' },
      { input: scrape({ kuma_sd_configs: [{ server: 'http://kuma.example', refresh_interval: '0s' }] }), message: 'refresh_interval must be positive' },
      { input: scrape({ oci_sd_configs: [{ auth: 'bad', region: 'eu' }] }), message: 'auth must be api_key or instance_principal' },
      { input: scrape({ oci_sd_configs: [{ auth: 'api_key', region: 'eu', tenancy: 'tenant' }] }), message: 'user is required for api_key auth' },
      { input: scrape({ nerve_sd_configs: [{ servers: ['zk:2181'], paths: [] }] }), message: 'must contain at least one path' },
      { input: scrape({ docker_sd_configs: [{ host: 'unix:///tmp/docker.sock', http_config: { tls_config: { ca: 'root' } } }] }), message: 'cannot be used with a Unix socket' },
      { input: scrape({ docker_sd_configs: [{ host: 'ftp://docker.example' }] }), message: 'must be an HTTP, HTTPS, or TCP URL without credentials, query, or fragment' },
      { input: scrape({ dockerswarm_sd_configs: [{ host: 'tcp://docker.example', role: 'tasks', port: 65_536 }] }), message: 'port must be an integer from 1 to 65535' },
      { input: scrape({ gce_sd_configs: [{ project: ' ', zone: 'eu-a' }] }), message: 'project must not be empty' },
      { input: scrape({ azure_sd_configs: [{ subscription_id: 'sub', tenant_id: 'tenant', client_id: 'client', client_secret: 'secret', authentication_method: 'OAuth', environment: 'Earth' }] }), message: 'environment must be AzurePublicCloud' },
    ];

    for (const [index, { input, message }] of invalid.entries()) {
      expect(() => parsePrometheusConfig(input), `boundary ${index}: ${message}`).toThrow(message);
    }
  });

  test('rejects duplicate inline HTTP settings consistently across discovery providers', () => {
    const invalid = [
      scrape({ scaleway_sd_configs: [{ role: 'instance', project_id: 'p', access_key: 'a', secret_key: 's', http_config: {}, bearer_token: 'token' }] }),
      scrape({ nomad_sd_configs: [{ server: 'https://nomad.example', http_config: {}, bearer_token: 'token' }] }),
      scrape({ eureka_sd_configs: [{ server: 'https://eureka.example', http_config: {}, bearer_token: 'token' }] }),
      scrape({ marathon_sd_configs: [{ servers: ['https://marathon.example'], http_config: {}, bearer_token: 'token' }] }),
      scrape({ puppetdb_sd_configs: [{ url: 'https://puppet.example', query: 'nodes', http_config: {}, bearer_token: 'token' }] }),
      scrape({ uyuni_sd_configs: [{ server: 'https://uyuni.example', username: 'user', password: 'pass', http_config: {}, bearer_token: 'token' }] }),
      scrape({ ovhcloud_sd_configs: [{ application_key: 'a', application_secret: 's', consumer_key: 'c', service: 'vps', http_config: {}, bearer_token: 'token' }] }),
      scrape({ outscale_sd_configs: [{ access_key: 'a', secret_key: 's', http_config: {}, bearer_token: 'token' }] }),
      scrape({ stackit_sd_configs: [{ project: 'p', http_config: {}, bearer_token: 'token' }] }),
      scrape({ kuma_sd_configs: [{ server: 'https://kuma.example', http_config: {}, bearer_token: 'token' }] }),
      scrape({ oci_sd_configs: [{ auth: 'instance_principal', region: 'eu', http_config: {}, bearer_token: 'token' }] }),
      scrape({ azure_sd_configs: [{
        subscription_id: 'sub', tenant_id: 'tenant', client_id: 'client', client_secret: 'secret',
        http_config: {}, bearer_token: 'token',
      }] }),
    ];
    for (const [index, input] of invalid.entries()) {
      expect(() => parsePrometheusConfig(input), `provider config ${index}`).toThrow('cannot be combined with inline HTTP client settings');
    }
  });

  test('validates provider URL, TLS, tracing, and authentication boundaries', () => {
    const invalid: readonly Readonly<{ input: unknown; message: string }>[] = [
      {
        input: scrape({ scaleway_sd_configs: [{ role: 'instance', project_id: 'p', access_key: 'a', secret_key: 's', api_url: 'not-a-url' }] }),
        message: 'api_url must be an absolute HTTP or HTTPS URL',
      },
      {
        input: scrape({ marathon_sd_configs: [{ servers: ['not-a-url'] }] }),
        message: 'servers[0] must be an absolute HTTP or HTTPS URL',
      },
      {
        input: scrape({ puppetdb_sd_configs: [{ url: 'not-a-url', query: 'nodes' }] }),
        message: 'url must be an absolute HTTP or HTTPS URL',
      },
      {
        input: scrape({ outscale_sd_configs: [{ access_key: 'a', secret_key: 's', endpoint: 'not-a-url' }] }),
        message: 'endpoint must be an absolute HTTP or HTTPS URL',
      },
      {
        input: scrape({ stackit_sd_configs: [{ project: 'p', private_key: 'key' }] }),
        message: 'private_key settings require service_account_key',
      },
      {
        input: scrape({ oci_sd_configs: [{ auth: 'instance_principal', region: 'eu', tenancy: 'tenant' }] }),
        message: 'instance_principal auth cannot be combined with api_key credential fields',
      },
    ];
    for (const { input, message } of invalid) {
      expect(() => parsePrometheusConfig(input), message).toThrow(message);
    }
  });

  test('covers protocol, remote-client, and discovery parser boundaries', () => {
    const invalid: readonly Readonly<{ input: unknown; message: string }>[] = [
      { input: scrape({ scrape_protocols: [] }), message: 'must be a non-empty sequence' },
      { input: scrape({ scrape_protocols: ['not-a-protocol'] }), message: 'must be one of' },
      { input: scrape({ fallback_scrape_protocol: 'not-a-protocol' }), message: 'must be one of' },
      { input: scrape({ metric_name_validation_scheme: 'unknown' }), message: 'must be utf8 or legacy' },
      { input: { tracing: { endpoint: 'ftp://collector.example' } }, message: 'must be a host and port without credentials' },
      { input: scrape({ ecs_sd_configs: [{ role: 'ec2' }] }), message: 'role must be ecs' },
      { input: scrape({ elasticache_sd_configs: [{ request_concurrency: 0 }] }), message: 'request_concurrency must be a positive integer' },
      { input: scrape({ scaleway_sd_configs: [{ role: 'instance', project_id: 'p', access_key: 'a', secret_key: 's', tags_filter: 'api' }] }), message: 'tags_filter must be a sequence' },
      { input: scrape({ eureka_sd_configs: [{ server: 'bad-url' }] }), message: 'server must be an absolute HTTP or HTTPS URL' },
      { input: scrape({ marathon_sd_configs: [{ servers: ['https://user:pass@marathon.example/path'] }] }), message: 'must be an absolute HTTP or HTTPS URL without credentials' },
      { input: scrape({ openstack_sd_configs: [{ role: 'instance', region: 'eu', identity_endpoint: 'bad-url' }] }), message: 'identity_endpoint must be an absolute HTTP or HTTPS URL' },
      { input: scrape({ openstack_sd_configs: [{ role: 'instance', region: 'eu', refresh_interval: '0s' }] }), message: 'refresh_interval must be positive' },
      { input: scrape({ puppetdb_sd_configs: [{ url: 'bad-url', query: 'nodes' }] }), message: 'url must be an absolute HTTP or HTTPS URL' },
      { input: scrape({ uyuni_sd_configs: [{ server: 'bad-url', username: 'user', password: 'pass' }] }), message: 'server must be an absolute HTTP or HTTPS URL' },
      { input: scrape({ consul_sd_configs: [{ scheme: 'ftp' }] }), message: 'scheme must be http or https' },
      { input: scrape({ consul_sd_configs: [{ server: 'https://consul.example/path' }] }), message: 'must be an HTTP or HTTPS host with an optional port' },
      { input: scrape({ consul_sd_configs: [{ path_prefix: '/v1?token=secret' }] }), message: 'path_prefix must not include a query or fragment' },
      { input: scrape({ consul_sd_configs: [{ services: 'api' }] }), message: 'services must be a sequence' },
      { input: scrape({ consul_sd_configs: [{ scheme: 'https', http_config: { basic_auth: { username: 'other', password: 'secret' } }, username: 'u', password: 'p' }] }), message: 'cannot be combined with authentication in http_config' },
      { input: scrape({ kubernetes_sd_configs: [{ role: 'pod', api_server: 'https://kube.example', kubeconfig_file: '/tmp/kubeconfig' }] }), message: 'kubeconfig_file are mutually exclusive' },
      { input: scrape({ kubernetes_sd_configs: [{
        role: 'node', attach_metadata: { namespace: 'invalid' },
      }] }), message: 'attach_metadata.namespace must be a boolean' },
      { input: { remote_write: [{ url: 'https://write.example', headers: { 'Content-Type': 'custom' } }] }, message: 'is set by the remote write protocol' },
      { input: { remote_read: [{ url: 'https://read.example', headers: { 'Bad Header': 'value' } }] }, message: 'contains an invalid header name' },
      { input: { remote_read: [{ url: 'https://read.example', headers: { 'X-Test': 'one', 'x-test': 'two' } }] }, message: 'contains duplicate header' },
      { input: { remote_write: [{ url: 'https://write.example', queue_config: { capacity: 0 } }] }, message: 'capacity must be a positive safe integer' },
      { input: { remote_write: [{ url: 'https://write.example', mode: 'invalid' }] }, message: 'mode must be none, stateless, or stateless-st' },
    ];

    for (const [index, { input, message }] of invalid.entries()) {
      expect(() => parsePrometheusConfig(input), `boundary ${index}: ${message}`).toThrow(message);
    }
  });
});
