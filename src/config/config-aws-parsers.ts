import { parseDuration } from "../util/duration.js";
import { type Ec2SdFilter, type AwsSdCommonConfig, type Ec2SdConfig, type EcsSdConfig, type LightsailSdConfig, type ElasticacheSdConfig, type MskSdConfig, type MqSdConfig, type RdsSdConfig } from './config-discovery-types.js';
import { asRecord, asString, rejectUnsupportedKeys, optionalString } from './config-basic-parsers.js';
import { parseHttpClientConfigFromRecord } from './config-http-parsers.js';

export const inlineHttpConfigKeys = Object.freeze([
  'basic_auth', 'authorization', 'bearer_token', 'bearer_token_file', 'oauth2', 'tls_config',
  'follow_redirects', 'enable_http2', 'proxy_url', 'no_proxy', 'proxy_from_environment',
  'proxy_connect_header', 'http_headers',
] as const);

export const ovhCloudApiEndpoints: Readonly<Record<string, string>> = Object.freeze({
  'ovh-eu': 'https://api.eu.ovhcloud.com/1.0',
  'ovh-ca': 'https://api.ca.ovhcloud.com/1.0',
  'ovh-us': 'https://api.us.ovhcloud.com/1.0',
  'kimsufi-eu': 'https://eu.api.kimsufi.com/1.0',
  'kimsufi-ca': 'https://ca.api.kimsufi.com/1.0',
  'soyoustart-eu': 'https://eu.api.soyoustart.com/1.0',
  'soyoustart-ca': 'https://ca.api.soyoustart.com/1.0',
});

function parseAwsEndpoint(record: Record<string, unknown>, context: string): string | undefined {
  const endpointText = optionalString(record.endpoint, `${context}.endpoint`) || undefined;
  if (endpointText === undefined) {return undefined;}
  let endpoint: URL;
  try {
    endpoint = new URL(endpointText);
  } catch {
    throw new TypeError(`${context}.endpoint must be an absolute HTTP or HTTPS URL`);
  }
  if ((endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:')
    || !endpoint.hostname || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new TypeError(`${context}.endpoint must be an HTTP or HTTPS URL without credentials, query, or fragment`);
  }
  return endpoint.toString();
}

function parseAwsCredentials(record: Record<string, unknown>, context: string): Pick<
  AwsSdCommonConfig,
  'accessKey' | 'secretKey' | 'profile' | 'roleArn' | 'externalId'
> {
  const accessKey = optionalString(record.access_key, `${context}.access_key`) || undefined;
  const secretKey = optionalString(record.secret_key, `${context}.secret_key`) || undefined;
  if ((accessKey === undefined) !== (secretKey === undefined)) {
    throw new TypeError(`${context}.access_key and ${context}.secret_key must be configured together`);
  }
  const profile = optionalString(record.profile, `${context}.profile`) || undefined;
  const roleArn = optionalString(record.role_arn, `${context}.role_arn`) || undefined;
  const externalId = optionalString(record.external_id, `${context}.external_id`) || undefined;
  if (externalId !== undefined && roleArn === undefined) {
    throw new TypeError(`${context}.external_id requires role_arn`);
  }
  return {
    ...(accessKey === undefined ? {} : { accessKey }),
    ...(secretKey === undefined ? {} : { secretKey }),
    ...(profile === undefined ? {} : { profile }),
    ...(roleArn === undefined ? {} : { roleArn }),
    ...(externalId === undefined ? {} : { externalId }),
  };
}

function parseAwsHttpConfig(
  record: Record<string, unknown>,
  endpoint: string | undefined,
  context: string,
): AwsSdCommonConfig['httpConfig'] {
  const directHttpConfig = Object.fromEntries(inlineHttpConfigKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(`${context}.http_config cannot be combined with inline HTTP client settings`);
  }
  const httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    `${context}.http_config`,
    context,
  );
  if (httpConfig?.tlsConfig && endpoint !== undefined && new URL(endpoint).protocol !== 'https:') {
    throw new TypeError(`${context}.http_config.tls_config requires an https endpoint`);
  }
  return httpConfig;
}

export function parseAwsSdCommonConfig(record: Record<string, unknown>, context: string): AwsSdCommonConfig {
  const region = optionalString(record.region, `${context}.region`) || undefined;
  const endpoint = parseAwsEndpoint(record, context);
  const credentials = parseAwsCredentials(record, context);
  const httpConfig = parseAwsHttpConfig(record, endpoint, context);
  return Object.freeze({
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(region === undefined ? {} : { region }),
    ...credentials,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseAwsRefreshInterval(record: Record<string, unknown>, context: string): number {
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, `${context}.refresh_interval`));
  if (refreshIntervalMs <= 0) {throw new RangeError(`${context}.refresh_interval must be positive`);}
  return refreshIntervalMs;
}

export function parseAwsPort(record: Record<string, unknown>, context: string): number {
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(`${context}.port must be an integer between 0 and 65535`);
  }
  return port;
}

export function parseEc2Filters(record: Record<string, unknown>, context: string): readonly Ec2SdFilter[] {
  const rawFilters = record.filters ?? [];
  if (!Array.isArray(rawFilters)) {throw new TypeError(`${context}.filters must be a sequence`);}
  const filters = rawFilters.map((rawFilter, filterIndex): Ec2SdFilter => {
    const filterContext = `${context}.filters[${filterIndex}]`;
    const filter = asRecord(rawFilter, filterContext);
    rejectUnsupportedKeys(filter, ['name', 'values'], filterContext);
    const name = asString(filter.name, `${filterContext}.name`);
    if (!Array.isArray(filter.values) || filter.values.length === 0) {
      throw new TypeError(`${filterContext}.values must be a non-empty sequence`);
    }
    const values = filter.values.map((filterValue, valueIndex) => {
      const item = asString(filterValue, `${filterContext}.values[${valueIndex}]`);
      return item;
    });
    return Object.freeze({ name, values: Object.freeze(values) });
  });
  return Object.freeze(filters);
}

export function parseEc2SdConfig(
  record: Record<string, unknown>,
  context: string,
  configField: 'ec2_sd_configs' | 'aws_sd_configs',
): Ec2SdConfig {
  const supported = [
    'role', 'endpoint', 'region', 'access_key', 'secret_key', 'profile', 'role_arn', 'external_id',
    'refresh_interval', 'port', 'filters', 'http_config', ...inlineHttpConfigKeys,
  ];
  rejectUnsupportedKeys(record, supported, context);
  if (configField !== 'aws_sd_configs' && record.role !== undefined
    && asString(record.role, `${context}.role`) !== 'ec2') {
    throw new TypeError(`${context}.role must be ec2`);
  }
  return Object.freeze({
    ...parseAwsSdCommonConfig(record, context),
    refreshIntervalMs: parseAwsRefreshInterval(record, context),
    port: parseAwsPort(record, context),
    filters: parseEc2Filters(record, context),
  });
}

export function parseEcsSdConfig(
  record: Record<string, unknown>,
  context: string,
  configField: 'ecs_sd_configs' | 'aws_sd_configs',
): EcsSdConfig {
  const supported = [
    'role', 'endpoint', 'region', 'access_key', 'secret_key', 'profile', 'role_arn', 'external_id',
    'refresh_interval', 'port', 'clusters', 'http_config', ...inlineHttpConfigKeys,
    ...(configField === 'ecs_sd_configs' ? ['request_concurrency'] : []),
  ];
  rejectUnsupportedKeys(record, supported, context);
  if (configField !== 'aws_sd_configs' && record.role !== undefined
    && asString(record.role, `${context}.role`) !== 'ecs') {
    throw new TypeError(`${context}.role must be ecs`);
  }

  const rawClusters = record.clusters ?? [];
  if (!Array.isArray(rawClusters)) {throw new TypeError(`${context}.clusters must be a sequence`);}
  const clusters = rawClusters.map((cluster, index) => {
    return asString(cluster, `${context}.clusters[${index}]`);
  });
  const requestConcurrency = record.request_concurrency === undefined ? 20 : record.request_concurrency;
  if (typeof requestConcurrency !== 'number' || !Number.isInteger(requestConcurrency) || requestConcurrency <= 0) {
    throw new RangeError(`${context}.request_concurrency must be a positive integer`);
  }

  return Object.freeze({
    ...parseAwsSdCommonConfig(record, context),
    refreshIntervalMs: parseAwsRefreshInterval(record, context),
    port: parseAwsPort(record, context),
    clusters: Object.freeze(clusters),
    requestConcurrency,
  });
}

export function parseLightsailSdConfig(
  record: Record<string, unknown>,
  context: string,
  configField: 'lightsail_sd_configs' | 'aws_sd_configs',
): LightsailSdConfig {
  const supported = [
    'role', 'endpoint', 'region', 'access_key', 'secret_key', 'profile', 'role_arn', 'external_id',
    'refresh_interval', 'port', 'http_config', ...inlineHttpConfigKeys,
  ];
  rejectUnsupportedKeys(record, supported, context);
  if (configField !== 'aws_sd_configs' && record.role !== undefined
    && asString(record.role, `${context}.role`) !== 'lightsail') {
    throw new TypeError(`${context}.role must be lightsail`);
  }
  return Object.freeze({
    ...parseAwsSdCommonConfig(record, context),
    refreshIntervalMs: parseAwsRefreshInterval(record, context),
    port: parseAwsPort(record, context),
  });
}

export function parseElasticacheSdConfig(
  record: Record<string, unknown>,
  context: string,
  configField: 'elasticache_sd_configs' | 'aws_sd_configs',
): ElasticacheSdConfig {
  const supported = [
    'role', 'endpoint', 'region', 'access_key', 'secret_key', 'profile', 'role_arn', 'external_id',
    'refresh_interval', 'port', 'clusters', 'http_config', ...inlineHttpConfigKeys,
    ...(configField === 'elasticache_sd_configs' ? ['request_concurrency'] : []),
  ];
  rejectUnsupportedKeys(record, supported, context);
  if (configField !== 'aws_sd_configs' && record.role !== undefined
    && asString(record.role, `${context}.role`) !== 'elasticache') {
    throw new TypeError(`${context}.role must be elasticache`);
  }

  const rawClusters = record.clusters ?? [];
  if (!Array.isArray(rawClusters)) {throw new TypeError(`${context}.clusters must be a sequence`);}
  const clusters = rawClusters.map((cluster, index) => {
    return asString(cluster, `${context}.clusters[${index}]`);
  });
  const requestConcurrency = record.request_concurrency === undefined ? 10 : record.request_concurrency;
  if (typeof requestConcurrency !== 'number' || !Number.isInteger(requestConcurrency) || requestConcurrency <= 0) {
    throw new RangeError(`${context}.request_concurrency must be a positive integer`);
  }
  return Object.freeze({
    ...parseAwsSdCommonConfig(record, context),
    refreshIntervalMs: parseAwsRefreshInterval(record, context),
    port: parseAwsPort(record, context),
    clusters: Object.freeze(clusters),
    requestConcurrency,
  });
}

export function parseMskSdConfig(
  record: Record<string, unknown>,
  context: string,
  configField: 'msk_sd_configs' | 'aws_sd_configs',
): MskSdConfig {
  const supported = [
    'role', 'endpoint', 'region', 'access_key', 'secret_key', 'profile', 'role_arn', 'external_id',
    'refresh_interval', 'port', 'clusters', 'http_config', ...inlineHttpConfigKeys,
    ...(configField === 'msk_sd_configs' ? ['request_concurrency'] : []),
  ];
  rejectUnsupportedKeys(record, supported, context);
  if (configField !== 'aws_sd_configs' && record.role !== undefined
    && asString(record.role, `${context}.role`) !== 'msk') {
    throw new TypeError(`${context}.role must be msk`);
  }
  const rawClusters = record.clusters ?? [];
  if (!Array.isArray(rawClusters)) {throw new TypeError(`${context}.clusters must be a sequence`);}
  const clusters = rawClusters.map((cluster, index) => {
    return asString(cluster, `${context}.clusters[${index}]`);
  });
  const requestConcurrency = record.request_concurrency === undefined ? 10 : record.request_concurrency;
  if (typeof requestConcurrency !== 'number' || !Number.isInteger(requestConcurrency) || requestConcurrency <= 0) {
    throw new RangeError(`${context}.request_concurrency must be a positive integer`);
  }
  return Object.freeze({
    ...parseAwsSdCommonConfig(record, context),
    refreshIntervalMs: parseAwsRefreshInterval(record, context),
    port: parseAwsPort(record, context),
    clusters: Object.freeze(clusters),
    requestConcurrency,
  });
}

export function parseMqSdConfig(
  record: Record<string, unknown>,
  context: string,
  configField: 'mq_sd_configs' | 'aws_sd_configs',
): MqSdConfig {
  const supported = [
    'role', 'endpoint', 'region', 'access_key', 'secret_key', 'profile', 'role_arn', 'external_id',
    'refresh_interval', 'http_config', ...inlineHttpConfigKeys,
    ...(configField === 'mq_sd_configs' ? ['request_concurrency'] : []),
  ];
  rejectUnsupportedKeys(record, supported, context);
  if (configField !== 'aws_sd_configs' && record.role !== undefined
    && asString(record.role, `${context}.role`) !== 'mq') {
    throw new TypeError(`${context}.role must be mq`);
  }
  const requestConcurrency = record.request_concurrency === undefined ? 10 : record.request_concurrency;
  if (typeof requestConcurrency !== 'number' || !Number.isInteger(requestConcurrency) || requestConcurrency <= 0) {
    throw new RangeError(`${context}.request_concurrency must be a positive integer`);
  }
  return Object.freeze({
    ...parseAwsSdCommonConfig(record, context),
    refreshIntervalMs: parseAwsRefreshInterval(record, context),
    requestConcurrency,
  });
}

export function parseRdsSdConfig(
  record: Record<string, unknown>,
  context: string,
  configField: 'rds_sd_configs' | 'aws_sd_configs',
): RdsSdConfig {
  const supported = [
    'role', 'endpoint', 'region', 'access_key', 'secret_key', 'profile', 'role_arn', 'external_id',
    'refresh_interval', 'port', 'clusters', 'filters', 'http_config', ...inlineHttpConfigKeys,
    ...(configField === 'rds_sd_configs' ? ['request_concurrency'] : []),
  ];
  rejectUnsupportedKeys(record, supported, context);
  if (configField !== 'aws_sd_configs' && record.role !== undefined
    && asString(record.role, `${context}.role`) !== 'rds') {
    throw new TypeError(`${context}.role must be rds`);
  }
  const rawClusters = record.clusters ?? [];
  if (!Array.isArray(rawClusters)) {throw new TypeError(`${context}.clusters must be a sequence`);}
  const clusters = rawClusters.map((cluster, index) => {
    return asString(cluster, `${context}.clusters[${index}]`);
  });
  const requestConcurrency = record.request_concurrency === undefined ? 10 : record.request_concurrency;
  if (typeof requestConcurrency !== 'number' || !Number.isInteger(requestConcurrency) || requestConcurrency <= 0) {
    throw new RangeError(`${context}.request_concurrency must be a positive integer`);
  }
  return Object.freeze({
    ...parseAwsSdCommonConfig(record, context),
    refreshIntervalMs: parseAwsRefreshInterval(record, context),
    port: parseAwsPort(record, context),
    clusters: Object.freeze(clusters),
    filters: parseEc2Filters(record, context),
    requestConcurrency,
  });
}
