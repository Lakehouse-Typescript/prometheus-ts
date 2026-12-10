import { parseDuration } from "../util/duration.js";
import { type DigitalOceanSdConfig, type HetznerSdConfig, type IonosSdConfig, type VultrSdConfig, type LinodeSdConfig, type ScalewaySdConfig, type NomadSdConfig, type EurekaSdConfig, type MarathonSdConfig } from './config-discovery-types.js';
import { asString, asBoolean, rejectUnsupportedKeys, optionalProperty, parseStringChoice } from './config-basic-parsers.js';
import { parseHttpClientConfigFromRecord } from './config-http-parsers.js';
import { inlineHttpConfigKeys, parseAwsSdCommonConfig, parseAwsRefreshInterval, parseAwsPort } from './config-aws-parsers.js';

export function parseDigitalOceanSdConfig(record: Record<string, unknown>, context: string): DigitalOceanSdConfig {
  rejectUnsupportedKeys(record, [
    'role', 'refresh_interval', 'port', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  const roleValue = record.role === undefined ? 'droplets' : asString(record.role, `${context}.role`);
  if (roleValue !== 'droplets' && roleValue !== 'databases') {
    throw new TypeError(`${context}.role must be droplets or databases`);
  }
  const { httpConfig } = parseAwsSdCommonConfig(record, context);
  return Object.freeze({
    role: roleValue,
    refreshIntervalMs: parseAwsRefreshInterval(record, context),
    port: parseAwsPort(record, context),
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseHetznerSdConfig(record: Record<string, unknown>, context: string): HetznerSdConfig {
  rejectUnsupportedKeys(record, [
    'role', 'refresh_interval', 'port', 'label_selector', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  if (record.role === undefined) {throw new TypeError(`${context}.role is required and must be hcloud or robot`);}
  const role = asString(record.role, `${context}.role`);
  if (role !== 'hcloud' && role !== 'robot') {
    throw new TypeError(`${context}.role must be hcloud or robot`);
  }
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, `${context}.refresh_interval`));
  if (refreshIntervalMs <= 0) {throw new RangeError(`${context}.refresh_interval must be positive`);}
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`${context}.port must be an integer from 1 to 65535`);
  }
  const labelSelector = record.label_selector === undefined
    ? undefined
    : asString(record.label_selector, `${context}.label_selector`);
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
  return Object.freeze({
    role,
    refreshIntervalMs,
    port,
    ...(labelSelector === undefined ? {} : { labelSelector }),
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseIonosSdConfig(record: Record<string, unknown>, context: string): IonosSdConfig {
  rejectUnsupportedKeys(record, [
    'datacenter_id', 'refresh_interval', 'port', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  const datacenterId = asString(record.datacenter_id, `${context}.datacenter_id`);
  if (!datacenterId.trim()) {throw new TypeError(`${context}.datacenter_id must not be empty`);}
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, `${context}.refresh_interval`));
  if (refreshIntervalMs <= 0) {throw new RangeError(`${context}.refresh_interval must be positive`);}
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`${context}.port must be an integer from 1 to 65535`);
  }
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
  return Object.freeze({
    datacenterId,
    refreshIntervalMs,
    port,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseVultrSdConfig(record: Record<string, unknown>, context: string): VultrSdConfig {
  rejectUnsupportedKeys(record, [
    'refresh_interval', 'port', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, `${context}.refresh_interval`));
  if (refreshIntervalMs <= 0) {throw new RangeError(`${context}.refresh_interval must be positive`);}
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`${context}.port must be an integer from 1 to 65535`);
  }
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
  return Object.freeze({
    refreshIntervalMs,
    port,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseLinodeSdConfig(record: Record<string, unknown>, context: string): LinodeSdConfig {
  rejectUnsupportedKeys(record, [
    'region', 'tag_separator', 'refresh_interval', 'port', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer from 1 to 65535');
  }
  const region = record.region === undefined ? '' : asString(record.region, context + '.region');
  const tagSeparator = record.tag_separator === undefined ? ',' : asString(record.tag_separator, context + '.tag_separator');
  const directHttpConfig = Object.fromEntries(inlineHttpConfigKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(context + '.http_config cannot be combined with inline HTTP client settings');
  }
  const httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    context + '.http_config',
    context,
  );
  return Object.freeze({
    region,
    tagSeparator,
    refreshIntervalMs,
    port,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

function parseScalewayCredentials(record: Record<string, unknown>, context: string) {
  const secretKey = record.secret_key === undefined ? undefined : asString(record.secret_key, context + '.secret_key');
  const secretKeyFile = record.secret_key_file === undefined
    ? undefined
    : asString(record.secret_key_file, context + '.secret_key_file');
  if ((secretKey === undefined || secretKey.length === 0) && (secretKeyFile === undefined || secretKeyFile.length === 0)) {
    throw new TypeError(context + ' requires secret_key or secret_key_file');
  }
  if (secretKey !== undefined && secretKeyFile !== undefined) {
    throw new TypeError(context + ' accepts only one of secret_key and secret_key_file');
  }
  return {
    ...optionalProperty('secretKey', secretKey),
    ...optionalProperty('secretKeyFile', secretKeyFile),
  };
}

function parseScalewayApiUrl(value: unknown, context: string): URL {
  const apiUrl = value === undefined ? 'https://api.scaleway.com' : asString(value, context + '.api_url');
  let parsedApiUrl: URL;
  try {
    parsedApiUrl = new URL(apiUrl);
  } catch {
    throw new TypeError(context + '.api_url must be an absolute HTTP or HTTPS URL');
  }
  if ((parsedApiUrl.protocol !== 'http:' && parsedApiUrl.protocol !== 'https:')
    || parsedApiUrl.username.length > 0 || parsedApiUrl.password.length > 0
    || parsedApiUrl.search.length > 0 || parsedApiUrl.hash.length > 0) {
    throw new TypeError(context + '.api_url must be an absolute HTTP or HTTPS URL without credentials, query, or fragment');
  }
  return parsedApiUrl;
}

function parseScalewayTags(value: unknown, context: string): readonly string[] {
  if (value !== undefined && !Array.isArray(value)) {
    throw new TypeError(context + '.tags_filter must be a sequence');
  }
  return Object.freeze((value ?? []).map((tag, index) => asString(tag, context + '.tags_filter[' + index + ']')));
}

function parseScalewayHttpConfig(record: Record<string, unknown>, context: string) {
  const directHttpConfig = Object.fromEntries(inlineHttpConfigKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(context + '.http_config cannot be combined with inline HTTP client settings');
  }
  return parseHttpClientConfigFromRecord(record, directHttpConfig, context + '.http_config', context);
}

export function parseScalewaySdConfig(record: Record<string, unknown>, context: string): ScalewaySdConfig {
  rejectUnsupportedKeys(record, [
    'role', 'project_id', 'api_url', 'zone', 'access_key', 'secret_key', 'secret_key_file',
    'name_filter', 'tags_filter', 'refresh_interval', 'port', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  const role = asString(record.role, context + '.role');
  if (role !== 'instance' && role !== 'baremetal') {
    throw new TypeError(context + '.role must be instance or baremetal');
  }
  const projectId = asString(record.project_id, context + '.project_id');
  if (!projectId.trim()) {throw new TypeError(context + '.project_id must not be empty');}
  const accessKey = asString(record.access_key, context + '.access_key');
  if (!accessKey.trim()) {throw new TypeError(context + '.access_key must not be empty');}
  const credentials = parseScalewayCredentials(record, context);
  const parsedApiUrl = parseScalewayApiUrl(record.api_url, context);
  const zone = record.zone === undefined ? 'fr-par-1' : asString(record.zone, context + '.zone');
  if (!zone.trim()) {throw new TypeError(context + '.zone must not be empty');}
  const nameFilter = record.name_filter === undefined ? '' : asString(record.name_filter, context + '.name_filter');
  const tagsFilter = parseScalewayTags(record.tags_filter, context);
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer from 1 to 65535');
  }
  const httpConfig = parseScalewayHttpConfig(record, context);
  return Object.freeze({
    role,
    projectId,
    apiUrl: parsedApiUrl.toString().replace(/\/$/, ''),
    zone,
    accessKey,
    ...credentials,
    nameFilter,
    tagsFilter,
    refreshIntervalMs,
    port,
    ...optionalProperty('httpConfig', httpConfig),
  });
}

export function parseNomadSdConfig(record: Record<string, unknown>, context: string): NomadSdConfig {
  rejectUnsupportedKeys(record, [
    'allow_stale', 'namespace', 'refresh_interval', 'region', 'server', 'tag_separator',
    'http_config', ...inlineHttpConfigKeys,
  ], context);
  const allowStale = asBoolean(record.allow_stale, true, context + '.allow_stale');
  const namespace = record.namespace === undefined ? 'default' : asString(record.namespace, context + '.namespace');
  const region = record.region === undefined ? 'global' : asString(record.region, context + '.region');
  const server = record.server === undefined ? 'http://localhost:4646' : asString(record.server, context + '.server');
  if (!server.trim()) {throw new TypeError(context + '.server must not be empty');}
  let parsedServer: URL;
  try {
    parsedServer = new URL(server);
  } catch {
    throw new TypeError(context + '.server must be an absolute HTTP or HTTPS URL');
  }
  if ((parsedServer.protocol !== 'http:' && parsedServer.protocol !== 'https:')
    || parsedServer.username.length > 0
    || parsedServer.password.length > 0
    || parsedServer.search.length > 0
    || parsedServer.hash.length > 0) {
    throw new TypeError(context + '.server must be an absolute HTTP or HTTPS URL without credentials, query, or fragment');
  }
  const tagSeparator = record.tag_separator === undefined ? ',' : asString(record.tag_separator, context + '.tag_separator');
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const directHttpConfig = Object.fromEntries(inlineHttpConfigKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(context + '.http_config cannot be combined with inline HTTP client settings');
  }
  const httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    context + '.http_config',
    context,
  );
  return Object.freeze({
    allowStale,
    namespace,
    refreshIntervalMs,
    region,
    server: parsedServer.toString(),
    tagSeparator,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseEurekaSdConfig(record: Record<string, unknown>, context: string): EurekaSdConfig {
  rejectUnsupportedKeys(record, [
    'server', 'refresh_interval', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  const server = asString(record.server, context + '.server');
  if (!server.trim()) {throw new TypeError(context + '.server must not be empty');}
  let parsedServer: URL;
  try {
    parsedServer = new URL(server);
  } catch {
    throw new TypeError(context + '.server must be an absolute HTTP or HTTPS URL');
  }
  if ((parsedServer.protocol !== 'http:' && parsedServer.protocol !== 'https:')
    || !parsedServer.hostname
    || parsedServer.username.length > 0
    || parsedServer.password.length > 0
    || parsedServer.search.length > 0
    || parsedServer.hash.length > 0) {
    throw new TypeError(context + '.server must be an absolute HTTP or HTTPS URL without credentials, query, or fragment');
  }
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 30_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const directHttpConfig = Object.fromEntries(inlineHttpConfigKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(context + '.http_config cannot be combined with inline HTTP client settings');
  }
  const httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    context + '.http_config',
    context,
  );
  if (httpConfig?.tlsConfig && parsedServer.protocol !== 'https:') {
    throw new TypeError(context + '.http_config.tls_config requires an https server URL');
  }
  return Object.freeze({
    server: parsedServer.toString(),
    refreshIntervalMs,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseMarathonSdConfig(record: Record<string, unknown>, context: string): MarathonSdConfig {
  rejectUnsupportedKeys(record, [
    'servers', 'refresh_interval', 'auth_token', 'auth_token_file', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  if (!Array.isArray(record.servers) || record.servers.length === 0) {
    throw new TypeError(context + '.servers must contain at least one URL');
  }
  const servers = Object.freeze(record.servers.map((value, index) => {
    const serverContext = context + '.servers[' + index + ']';
    const server = asString(value, serverContext);
    let parsed: URL;
    try {
      parsed = new URL(server);
    } catch {
      throw new TypeError(serverContext + ' must be an absolute HTTP or HTTPS URL');
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || !parsed.hostname
      || parsed.username.length > 0
      || parsed.password.length > 0
      || parsed.search.length > 0
      || parsed.hash.length > 0) {
      throw new TypeError(serverContext + ' must be an absolute HTTP or HTTPS URL without credentials, query, or fragment');
    }
    return parsed.toString();
  }));
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 30_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}

  const token = parseStringChoice(record, 'auth_token', 'auth_token_file', context);
  if (token.inline !== undefined && /[\r\n]/u.test(token.inline)) {
    throw new TypeError(context + '.auth_token must not contain a line break');
  }
  const directHttpConfig = Object.fromEntries(inlineHttpConfigKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(context + '.http_config cannot be combined with inline HTTP client settings');
  }
  const httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    context + '.http_config',
    context,
  );
  if ((token.inline !== undefined || token.file !== undefined)
    && httpConfig !== undefined
    && (httpConfig.basicAuth !== undefined
      || httpConfig.authorization !== undefined
      || httpConfig.bearerToken !== undefined
      || httpConfig.bearerTokenFile !== undefined
      || httpConfig.oauth2 !== undefined)) {
    throw new TypeError(context + ' auth_token and auth_token_file cannot be combined with HTTP authentication');
  }
  if (httpConfig?.tlsConfig && servers.some((server) => new URL(server).protocol !== 'https:')) {
    throw new TypeError(context + '.http_config.tls_config requires every server URL to use HTTPS');
  }

  return Object.freeze({
    servers,
    refreshIntervalMs,
    ...(token.inline === undefined ? {} : { authToken: token.inline }),
    ...(token.file === undefined ? {} : { authTokenFile: token.file }),
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}
