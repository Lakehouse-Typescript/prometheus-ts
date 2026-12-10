import { parseDuration } from "../util/duration.js";
import { type OutscaleSdConfig, type TritonSdConfig, type StackitSdConfig, type KumaSdConfig, type OciSdConfig } from './config-discovery-types.js';
import { asString, rejectUnsupportedKeys, optionalProperty, parseStringChoice } from './config-basic-parsers.js';
import { parseHttpClientConfigFromRecord, parseHttpClientConfig } from './config-http-parsers.js';
import { inlineHttpConfigKeys } from './config-aws-parsers.js';

function parseCloudHttpConfig(record: Record<string, unknown>, context: string) {
  const directHttpConfig = Object.fromEntries(inlineHttpConfigKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(context + '.http_config cannot be combined with inline HTTP client settings');
  }
  return parseHttpClientConfigFromRecord(record, directHttpConfig, context + '.http_config', context);
}

function parseAbsoluteCloudUrl(value: string, context: string, field: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(context + '.' + field + ' must be an absolute HTTP or HTTPS URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname
    || url.username.length > 0 || url.password.length > 0 || url.search.length > 0 || url.hash.length > 0) {
    throw new TypeError(context + '.' + field + ' must be an absolute HTTP or HTTPS URL without credentials, query, or fragment');
  }
  return url;
}

function parseOutscaleCredentials(record: Record<string, unknown>, context: string) {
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
  return { ...optionalProperty('secretKey', secretKey), ...optionalProperty('secretKeyFile', secretKeyFile) };
}

export function parseOutscaleSdConfig(record: Record<string, unknown>, context: string): OutscaleSdConfig {
  rejectUnsupportedKeys(record, [
    'endpoint', 'region', 'access_key', 'secret_key', 'secret_key_file', 'refresh_interval', 'port',
    'http_config', ...inlineHttpConfigKeys,
  ], context);
  const region = record.region === undefined ? 'eu-west-2' : asString(record.region, context + '.region');
  if (!region.trim()) {throw new TypeError(context + '.region must not be empty');}
  const accessKey = asString(record.access_key, context + '.access_key');
  if (!accessKey.trim()) {throw new TypeError(context + '.access_key must not be empty');}
  const credentials = parseOutscaleCredentials(record, context);

  const endpoint = record.endpoint === undefined
    ? 'https://api.' + region + '.outscale.com/api/v1'
    : asString(record.endpoint, context + '.endpoint');
  const parsedEndpoint = parseAbsoluteCloudUrl(endpoint, context, 'endpoint');
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer between 0 and 65535');
  }
  const httpConfig = parseCloudHttpConfig(record, context);
  if (httpConfig?.tlsConfig && parsedEndpoint.protocol !== 'https:') {
    throw new TypeError(context + '.http_config.tls_config requires an HTTPS endpoint');
  }
  return Object.freeze({
    endpoint: parsedEndpoint.toString(),
    region,
    accessKey,
    ...credentials,
    refreshIntervalMs,
    port,
    ...optionalProperty('httpConfig', httpConfig),
  });
}

export function parseTritonSdConfig(record: Record<string, unknown>, context: string): TritonSdConfig {
  rejectUnsupportedKeys(record, [
    'account', 'role', 'dns_suffix', 'endpoint', 'groups', 'port', 'refresh_interval', 'version', 'tls_config',
  ], context);
  const account = asString(record.account, context + '.account');
  if (!account.trim()) {throw new TypeError(context + '.account must not be empty');}
  const role = record.role === undefined ? 'container' : asString(record.role, context + '.role');
  if (role !== 'container' && role !== 'cn') {throw new TypeError(context + '.role must be container or cn');}
  const dnsSuffix = asString(record.dns_suffix, context + '.dns_suffix');
  if (!dnsSuffix.trim()) {throw new TypeError(context + '.dns_suffix must not be empty');}
  const parsedEndpoint = parseTritonEndpoint(asString(record.endpoint, context + '.endpoint'), context);
  const groups = parseTritonGroups(record.groups, context);
  const port = record.port === undefined ? 9163 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer from 1 to 65535');
  }
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const version = record.version === undefined ? 1 : record.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new RangeError(context + '.version must be a positive integer');
  }
  const httpConfig = record.tls_config === undefined
    ? undefined
    : parseHttpClientConfig({ tls_config: record.tls_config }, context + '.tls_config');
  return Object.freeze({
    account,
    role,
    dnsSuffix,
    endpoint: parsedEndpoint.hostname,
    groups: Object.freeze(groups),
    port,
    refreshIntervalMs,
    version,
    ...optionalProperty('httpConfig', httpConfig),
  });
}

function parseTritonEndpoint(endpointText: string, context: string): URL {
  let endpoint: URL;
  try {
    endpoint = new URL('https://' + endpointText);
  } catch {
    throw new TypeError(context + '.endpoint must be a hostname or bracketed IPv6 address');
  }
  if (!endpoint.hostname || endpoint.username.length > 0 || endpoint.password.length > 0
    || endpoint.port.length > 0 || endpoint.pathname !== '/' || endpoint.search.length > 0 || endpoint.hash.length > 0) {
    throw new TypeError(context + '.endpoint must be a hostname or bracketed IPv6 address without a port or path');
  }
  return endpoint;
}

function parseTritonGroups(value: unknown, context: string): string[] {
  if (value !== undefined && !Array.isArray(value)) {
    throw new TypeError(context + '.groups must be a sequence');
  }
  return (value ?? []).map((group, index) => asString(group, context + '.groups[' + index + ']'));
}

export function parseStackitSdConfig(record: Record<string, unknown>, context: string): StackitSdConfig {
  rejectUnsupportedKeys(record, [
    'project', 'region', 'endpoint', 'port', 'refresh_interval', 'service_account_key',
    'service_account_key_path', 'private_key', 'private_key_path', 'credentials_file_path',
    'http_config', ...inlineHttpConfigKeys,
  ], context);
  const project = asString(record.project, context + '.project');
  if (!project.trim()) {throw new TypeError(context + '.project must not be empty');}
  const region = record.region === undefined ? 'eu01' : asString(record.region, context + '.region');
  const endpointText = record.endpoint === undefined
    ? 'https://iaas.api.' + region + '.stackit.cloud'
    : asString(record.endpoint, context + '.endpoint');
  const parsedEndpoint = parseAbsoluteCloudUrl(endpointText, context, 'endpoint');
  if (!region.trim() && record.endpoint === undefined) {
    throw new TypeError(context + '.region must not be empty when endpoint is omitted');
  }
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer between 0 and 65535');
  }
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}

  const serviceAccountKey = parseStringChoice(
    record, 'service_account_key', 'service_account_key_path', context,
  );
  const privateKey = parseStringChoice(record, 'private_key', 'private_key_path', context);
  const credentialsFilePath = record.credentials_file_path === undefined
    ? undefined
    : asString(record.credentials_file_path, context + '.credentials_file_path');
  if ((privateKey.inline !== undefined || privateKey.file !== undefined)
    && serviceAccountKey.inline === undefined
    && serviceAccountKey.file === undefined
    && credentialsFilePath === undefined) {
    throw new TypeError(context + '.private_key settings require service_account_key, service_account_key_path, or credentials_file_path');
  }

  const httpConfig = parseStackitHttpConfig(record, context, parsedEndpoint.protocol, serviceAccountKey);
  return Object.freeze({
    project,
    region,
    endpoint: parsedEndpoint.toString(),
    port,
    refreshIntervalMs,
    ...optionalProperty('serviceAccountKey', serviceAccountKey.inline),
    ...optionalProperty('serviceAccountKeyFile', serviceAccountKey.file),
    ...optionalProperty('privateKey', privateKey.inline),
    ...optionalProperty('privateKeyFile', privateKey.file),
    ...optionalProperty('credentialsFilePath', credentialsFilePath),
    ...optionalProperty('httpConfig', httpConfig),
  });
}

function parseStackitHttpConfig(
  record: Record<string, unknown>,
  context: string,
  protocol: string,
  serviceAccountKey: ReturnType<typeof parseStringChoice>,
) {
  const httpConfig = parseCloudHttpConfig(record, context);
  const hasStackitKey = serviceAccountKey.inline !== undefined || serviceAccountKey.file !== undefined;
  const hasHttpAuthentication = httpConfig?.basicAuth !== undefined
    || httpConfig?.authorization !== undefined
    || httpConfig?.bearerToken !== undefined
    || httpConfig?.bearerTokenFile !== undefined
    || httpConfig?.oauth2 !== undefined;
  if (hasStackitKey && hasHttpAuthentication) {
    throw new TypeError(context + ' service-account-key authentication cannot be combined with HTTP authentication');
  }
  if (httpConfig?.tlsConfig && protocol !== 'https:') {
    throw new TypeError(context + '.http_config.tls_config requires an HTTPS endpoint');
  }
  return httpConfig;
}

export function parseKumaSdConfig(record: Record<string, unknown>, context: string): KumaSdConfig {
  rejectUnsupportedKeys(record, [
    'server', 'client_id', 'refresh_interval', 'fetch_timeout', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  const server = asString(record.server, context + '.server');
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
    ? 15_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const fetchTimeoutMs = record.fetch_timeout === undefined
    ? 120_000
    : parseDuration(asString(record.fetch_timeout, context + '.fetch_timeout'));
  if (fetchTimeoutMs <= 0) {throw new RangeError(context + '.fetch_timeout must be positive');}
  const clientId = record.client_id === undefined ? '' : asString(record.client_id, context + '.client_id');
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
    throw new TypeError(context + '.http_config.tls_config requires an HTTPS server URL');
  }
  return Object.freeze({
    server: parsedServer.toString(),
    clientId,
    refreshIntervalMs,
    fetchTimeoutMs,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

function parseOciAuthentication(record: Record<string, unknown>, context: string) {
  const auth: OciSdConfig['auth'] = record.auth === undefined ? 'api_key' : asString(record.auth, context + '.auth') as OciSdConfig['auth'];
  if (auth !== 'api_key' && auth !== 'instance_principal') {
    throw new TypeError(context + '.auth must be api_key or instance_principal');
  }
  const tenancy = record.tenancy === undefined ? undefined : asString(record.tenancy, context + '.tenancy');
  const user = record.user === undefined ? undefined : asString(record.user, context + '.user');
  const fingerprint = record.fingerprint === undefined ? undefined : asString(record.fingerprint, context + '.fingerprint');
  const keyFile = record.key_file === undefined ? undefined : asString(record.key_file, context + '.key_file');
  const keyPassphrase = parseStringChoice(record, 'key_passphrase', 'key_passphrase_file', context);
  if (auth === 'api_key') {
    if (!tenancy?.trim()) {throw new TypeError(context + '.tenancy is required for api_key auth');}
    if (!user?.trim()) {throw new TypeError(context + '.user is required for api_key auth');}
    if (!fingerprint?.trim()) {throw new TypeError(context + '.fingerprint is required for api_key auth');}
    if (!keyFile?.trim()) {throw new TypeError(context + '.key_file is required for api_key auth');}
  } else if (tenancy !== undefined || user !== undefined || fingerprint !== undefined
    || keyFile !== undefined || keyPassphrase.inline !== undefined || keyPassphrase.file !== undefined) {
    throw new TypeError(context + '.instance_principal auth cannot be combined with api_key credential fields');
  }
  return {
    auth,
    ...optionalProperty('tenancy', tenancy),
    ...optionalProperty('user', user),
    ...optionalProperty('fingerprint', fingerprint),
    ...optionalProperty('keyFile', keyFile),
    ...optionalProperty('keyPassphrase', keyPassphrase.inline),
    ...optionalProperty('keyPassphraseFile', keyPassphrase.file),
  };
}

function parseOciCompartments(value: unknown, context: string): readonly string[] {
  const rawCompartments = value ?? [];
  if (!Array.isArray(rawCompartments)) {throw new TypeError(context + '.compartments must be a sequence');}
  return Object.freeze(rawCompartments.map((value, index) => {
    const compartment = asString(value, context + '.compartments[' + index + ']');
    if (!compartment.trim()) {throw new TypeError(context + '.compartments[' + index + '] must not be empty');}
    return compartment;
  }));
}

function parseOciHttpConfig(record: Record<string, unknown>, context: string) {
  const httpConfig = parseCloudHttpConfig(record, context);
  const hasHttpAuthentication = httpConfig?.basicAuth !== undefined
    || httpConfig?.authorization !== undefined
    || httpConfig?.bearerToken !== undefined
    || httpConfig?.bearerTokenFile !== undefined
    || httpConfig?.oauth2 !== undefined;
  if (hasHttpAuthentication) {
    throw new TypeError(context + ' uses OCI request signing; configure credentials with auth, tenancy, user, fingerprint, and key_file');
  }
  const reservedHeaders = new Set(['authorization', 'host', 'x-date']);
  for (const headerName of Object.keys(httpConfig?.httpHeaders ?? {})) {
    if (reservedHeaders.has(headerName.toLowerCase())) {
      throw new TypeError(context + '.http_config.http_headers cannot override the OCI signing header ' + headerName);
    }
  }
  return httpConfig;
}

export function parseOciSdConfig(record: Record<string, unknown>, context: string): OciSdConfig {
  rejectUnsupportedKeys(record, [
    'auth', 'tenancy', 'user', 'fingerprint', 'key_file', 'key_passphrase',
    'key_passphrase_file', 'region', 'compartments', 'port', 'refresh_interval',
    'http_config', ...inlineHttpConfigKeys,
  ], context);
  const authentication = parseOciAuthentication(record, context);
  const region = asString(record.region, context + '.region');
  if (!region.trim()) {throw new TypeError(context + '.region must not be empty');}
  const compartments = parseOciCompartments(record.compartments, context);
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer between 0 and 65535');
  }
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}

  const httpConfig = parseOciHttpConfig(record, context);
  return Object.freeze({
    ...authentication,
    region,
    compartments,
    port,
    refreshIntervalMs,
    ...optionalProperty('httpConfig', httpConfig),
  });
}
