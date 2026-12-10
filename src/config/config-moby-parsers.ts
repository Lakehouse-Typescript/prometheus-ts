import { parseDuration } from "../util/duration.js";
import { type ZooKeeperSdConfig, type MobySdFilter, type DockerSdConfig, type DockerSwarmSdConfig } from './config-discovery-types.js';
import { type HttpClientConfig } from './config-runtime-types.js';
import { asRecord, asString, asBoolean, rejectUnsupportedKeys } from './config-basic-parsers.js';
import { parseHttpClientConfigFromRecord } from './config-http-parsers.js';
import { inlineHttpConfigKeys } from './config-aws-parsers.js';

export function parseZooKeeperSdConfig(
  record: Record<string, unknown>,
  context: string,
  provider: 'nerve' | 'serverset',
): ZooKeeperSdConfig {
  rejectUnsupportedKeys(record, ['servers', 'paths', 'timeout'], context);
  const serversValue = record.servers;
  if (!Array.isArray(serversValue) || serversValue.length === 0) {
    throw new TypeError(`${provider} SD config must contain at least one ZooKeeper server`);
  }
  const servers = Object.freeze(serversValue.map((value, index) =>
    asString(value, `${context}.servers[${index}]`)));
  const pathsValue = record.paths;
  if (!Array.isArray(pathsValue) || pathsValue.length === 0) {
    throw new TypeError(`${provider} SD config must contain at least one path`);
  }
  const paths = Object.freeze(pathsValue.map((value, index) => {
    const path = asString(value, `${context}.paths[${index}]`);
    if (!path.startsWith('/')) {
      throw new TypeError(`${provider} SD config paths must begin with '/': ${path}`);
    }
    return path;
  }));
  const timeoutMs = record.timeout === undefined
    ? 10_000
    : parseDuration(asString(record.timeout, `${context}.timeout`));
  if (timeoutMs <= 0) {throw new RangeError(`${context}.timeout must be positive`);}
  return Object.freeze({ servers, paths, timeoutMs });
}

export function parseMobySdFilters(value: unknown, context: string): readonly MobySdFilter[] {
  if (value === undefined) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) => {
    const itemContext = context + '[' + index + ']';
    const record = asRecord(input, itemContext);
    rejectUnsupportedKeys(record, ['name', 'values'], itemContext);
    const name = asString(record.name, itemContext + '.name');
    if (!Array.isArray(record.values)) {throw new TypeError(itemContext + '.values must be a sequence');}
    const values = Object.freeze(record.values.map((filterValue, valueIndex) => {
      if (typeof filterValue !== 'string') {throw new TypeError(itemContext + '.values[' + valueIndex + '] must be a string');}
      return filterValue;
    }));
    return Object.freeze({ name, values });
  }));
}

type MobyHost = Readonly<{ apiUrl: string; socketPath?: string }>;

function parseUnixMobyHost(value: string, httpConfig: HttpClientConfig | undefined, context: string): MobyHost | undefined {
  if (!value.startsWith('unix://')) {return undefined;}
  let socketPath: string;
  try {
    socketPath = decodeURIComponent(value.slice('unix://'.length));
  } catch {
    throw new TypeError(context + '.host must contain a valid encoded Unix socket path');
  }
  if (!socketPath.startsWith('/') || socketPath.includes('\0') || socketPath.includes('?') || socketPath.includes('#')) {
    throw new TypeError(context + '.host must contain an absolute Unix socket path');
  }
  if (httpConfig?.tlsConfig) {throw new TypeError(context + '.http_config.tls_config cannot be used with a Unix socket');}
  return Object.freeze({ apiUrl: 'http://localhost/', socketPath });
}

function parseNamedPipeMobyHost(
  value: string,
  httpConfig: HttpClientConfig | undefined,
  context: string,
): MobyHost | undefined {
  if (!value.startsWith('npipe://')) {return undefined;}
  const socketPath = value.slice('npipe://'.length).replace(/\//g, '\\');
  if (!socketPath.startsWith('\\\\.\\pipe\\') || socketPath.includes('?') || socketPath.includes('#')) {
    throw new TypeError(context + '.host must be a Windows named pipe URL such as npipe:////./pipe/docker_engine');
  }
  if (httpConfig?.tlsConfig) {throw new TypeError(context + '.http_config.tls_config cannot be used with a Windows named pipe');}
  return Object.freeze({ apiUrl: 'http://localhost/', socketPath });
}

function parseNetworkMobyHost(value: string, httpConfig: HttpClientConfig | undefined, context: string): MobyHost {
  const useTlsForTcp = value.startsWith('tcp://') && httpConfig?.tlsConfig !== undefined;
  const urlText = value.startsWith('tcp://') ? value.replace(/^tcp:/, useTlsForTcp ? 'https:' : 'http:') : value;
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw new TypeError(context + '.host must be an HTTP, HTTPS, TCP, Unix socket, or Windows named pipe URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:')
    || !url.hostname
    || url.username.length > 0
    || url.password.length > 0
    || url.search.length > 0
    || url.hash.length > 0) {
    throw new TypeError(context + '.host must be an HTTP, HTTPS, or TCP URL without credentials, query, or fragment');
  }
  if (httpConfig?.tlsConfig && url.protocol !== 'https:') {
    throw new TypeError(context + '.http_config.tls_config requires an HTTPS host or TCP URL');
  }
  return Object.freeze({ apiUrl: url.toString() });
}

export function parseMobyHost(host: string, httpConfig: HttpClientConfig | undefined, context: string): MobyHost {
  const value = host.trim();
  if (value.length === 0) {throw new TypeError(context + '.host must not be empty');}
  const unixHost = parseUnixMobyHost(value, httpConfig, context);
  if (unixHost) {return unixHost;}
  const namedPipeHost = parseNamedPipeMobyHost(value, httpConfig, context);
  if (namedPipeHost) {return namedPipeHost;}
  return parseNetworkMobyHost(value, httpConfig, context);
}

export function parseDockerSdConfig(record: Record<string, unknown>, context: string): DockerSdConfig {
  rejectUnsupportedKeys(record, [
    'filters', 'host', 'host_networking_host', 'http_config', 'match_first_network', 'port',
    'refresh_interval', ...inlineHttpConfigKeys,
  ], context);
  const host = asString(record.host, context + '.host');
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer from 1 to 65535');
  }
  const hostNetworkingHost = record.host_networking_host === undefined
    ? 'localhost'
    : asString(record.host_networking_host, context + '.host_networking_host');
  const matchFirstNetwork = asBoolean(record.match_first_network, true, context + '.match_first_network');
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
  const endpoint = parseMobyHost(host, httpConfig, context);
  return Object.freeze({
    ...endpoint,
    filters: parseMobySdFilters(record.filters, context + '.filters'),
    hostNetworkingHost,
    matchFirstNetwork,
    port,
    refreshIntervalMs,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseDockerSwarmSdConfig(record: Record<string, unknown>, context: string): DockerSwarmSdConfig {
  rejectUnsupportedKeys(record, [
    'filters', 'host', 'http_config', 'port', 'refresh_interval', 'role', ...inlineHttpConfigKeys,
  ], context);
  const host = asString(record.host, context + '.host');
  const role = asString(record.role, context + '.role');
  if (role !== 'services' && role !== 'tasks' && role !== 'nodes') {
    throw new TypeError(context + '.role must be services, tasks, or nodes');
  }
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer from 1 to 65535');
  }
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
  const endpoint = parseMobyHost(host, httpConfig, context);
  return Object.freeze({
    ...endpoint,
    filters: parseMobySdFilters(record.filters, context + '.filters'),
    role,
    port,
    refreshIntervalMs,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}
