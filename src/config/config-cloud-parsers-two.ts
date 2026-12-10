import { parseDuration } from "../util/duration.js";
import { type OpenStackSdConfig, type PuppetDbSdConfig, type UyuniSdConfig, type OvhCloudSdConfig } from './config-discovery-types.js';
import { asString, asBoolean, rejectUnsupportedKeys, optionalString, optionalNonEmptyString, optionalProperty, parseStringChoice } from './config-basic-parsers.js';
import { parseAlertmanagerTlsConfig, parseHttpClientConfigFromRecord } from './config-http-parsers.js';
import { inlineHttpConfigKeys, ovhCloudApiEndpoints } from './config-aws-parsers.js';

function parseOpenStackIdentityEndpoint(value: unknown, context: string): string | undefined {
  const identityEndpoint = optionalString(value, context + '.identity_endpoint');
  if (identityEndpoint === undefined) {return undefined;}
  let parsed: URL;
  try {
    parsed = new URL(identityEndpoint);
  } catch {
    throw new TypeError(context + '.identity_endpoint must be an absolute HTTP or HTTPS URL');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname
    || parsed.username.length > 0 || parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new TypeError(context + '.identity_endpoint must be an absolute HTTP or HTTPS URL without credentials, query, or fragment');
  }
  return identityEndpoint;
}

function parseOpenStackRole(value: unknown, context: string): OpenStackSdConfig['role'] {
  const role = asString(value, context + '.role');
  if (role !== 'instance' && role !== 'hypervisor' && role !== 'loadbalancer') {
    throw new TypeError(context + '.role must be instance, hypervisor, or loadbalancer');
  }
  return role;
}

function parseOpenStackAvailability(value: unknown, context: string): OpenStackSdConfig['availability'] {
  const availability = value === undefined ? 'public' : asString(value, context + '.availability');
  if (availability !== 'public' && availability !== 'admin' && availability !== 'internal') {
    throw new TypeError(context + '.availability must be public, admin, or internal');
  }
  return availability;
}

function parseOpenStackPort(value: unknown, context: string): number {
  const port = value === undefined ? 80 : value;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer from 1 to 65535');
  }
  return port;
}

function openStackOptionalFields(
  record: Record<string, unknown>,
  context: string,
  identityEndpoint: string | undefined,
  password: ReturnType<typeof parseStringChoice>,
  applicationCredentialSecret: ReturnType<typeof parseStringChoice>,
  tlsConfig: OpenStackSdConfig['tlsConfig'],
): Partial<OpenStackSdConfig> {
  return {
    ...optionalProperty('identityEndpoint', identityEndpoint),
    ...optionalProperty('username', optionalNonEmptyString(record, 'username', context)),
    ...optionalProperty('userId', optionalNonEmptyString(record, 'userid', context)),
    ...optionalProperty('password', password.inline),
    ...optionalProperty('passwordFile', password.file),
    ...optionalProperty('projectName', optionalNonEmptyString(record, 'project_name', context)),
    ...optionalProperty('projectId', optionalNonEmptyString(record, 'project_id', context)),
    ...optionalProperty('domainName', optionalNonEmptyString(record, 'domain_name', context)),
    ...optionalProperty('domainId', optionalNonEmptyString(record, 'domain_id', context)),
    ...optionalProperty('applicationCredentialName', optionalNonEmptyString(record, 'application_credential_name', context)),
    ...optionalProperty('applicationCredentialId', optionalNonEmptyString(record, 'application_credential_id', context)),
    ...optionalProperty('applicationCredentialSecret', applicationCredentialSecret.inline),
    ...optionalProperty('applicationCredentialSecretFile', applicationCredentialSecret.file),
    ...optionalProperty('tlsConfig', tlsConfig),
  };
}

export function parseOpenStackSdConfig(record: Record<string, unknown>, context: string): OpenStackSdConfig {
  rejectUnsupportedKeys(record, [
    'identity_endpoint', 'username', 'userid', 'password', 'password_file', 'project_name', 'project_id',
    'domain_name', 'domain_id', 'application_credential_name', 'application_credential_id',
    'application_credential_secret', 'application_credential_secret_file', 'role', 'region',
    'refresh_interval', 'port', 'all_tenants', 'availability', 'tls_config',
  ], context);
  const identityEndpoint = parseOpenStackIdentityEndpoint(record.identity_endpoint, context);
  const role = parseOpenStackRole(record.role, context);
  const region = asString(record.region, context + '.region');
  if (region.trim().length === 0) {throw new TypeError(context + '.region must not be empty');}
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const port = parseOpenStackPort(record.port, context);
  const availability = parseOpenStackAvailability(record.availability, context);
  if (record.domain_name !== undefined && record.domain_id !== undefined) {
    throw new TypeError(context + ' must configure at most one of domain_name and domain_id');
  }
  const password = parseStringChoice(record, 'password', 'password_file', context);
  const applicationCredentialSecret = parseStringChoice(
    record,
    'application_credential_secret',
    'application_credential_secret_file',
    context,
  );
  const tlsConfig = record.tls_config === undefined
    ? undefined
    : parseAlertmanagerTlsConfig(record.tls_config, context + '.tls_config');
  return Object.freeze({
    ...openStackOptionalFields(record, context, identityEndpoint, password, applicationCredentialSecret, tlsConfig),
    role,
    region,
    refreshIntervalMs,
    port,
    allTenants: asBoolean(record.all_tenants, false, context + '.all_tenants'),
    availability,
  });
}

export function parsePuppetDbSdConfig(record: Record<string, unknown>, context: string): PuppetDbSdConfig {
  rejectUnsupportedKeys(record, [
    'url', 'query', 'include_parameters', 'refresh_interval', 'port', 'http_config', ...inlineHttpConfigKeys,
  ], context);
  const url = asString(record.url, context + '.url');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new TypeError(context + '.url must be an absolute HTTP or HTTPS URL');
  }
  if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')
    || !parsedUrl.hostname
    || parsedUrl.username.length > 0
    || parsedUrl.password.length > 0
    || parsedUrl.search.length > 0
    || parsedUrl.hash.length > 0) {
    throw new TypeError(context + '.url must be an absolute HTTP or HTTPS URL without credentials, query, or fragment');
  }
  const query = asString(record.query, context + '.query');
  if (query.trim().length === 0) {throw new TypeError(context + '.query must not be empty');}
  const refreshIntervalMs = record.refresh_interval === undefined
    ? 60_000
    : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
  if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
  const port = record.port === undefined ? 80 : record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(context + '.port must be an integer from 1 to 65535');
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
  if (httpConfig?.tlsConfig && parsedUrl.protocol !== 'https:') {
    throw new TypeError(context + '.http_config.tls_config requires an HTTPS URL');
  }
  return Object.freeze({
    url: parsedUrl.toString(),
    query,
    includeParameters: asBoolean(record.include_parameters, false, context + '.include_parameters'),
    refreshIntervalMs,
    port,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseUyuniSdConfig(record: Record<string, unknown>, context: string): UyuniSdConfig {
  rejectUnsupportedKeys(record, [
    'server', 'username', 'password', 'entitlement', 'separator', 'refresh_interval',
    'http_config', ...inlineHttpConfigKeys,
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
  const username = asString(record.username, context + '.username');
  const password = asString(record.password, context + '.password');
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
  if (httpConfig?.tlsConfig && parsedServer.protocol !== 'https:') {
    throw new TypeError(context + '.http_config.tls_config requires an HTTPS server URL');
  }
  return Object.freeze({
    server: parsedServer.toString(),
    username,
    password,
    entitlement: record.entitlement === undefined
      ? 'monitoring_entitled'
      : asString(record.entitlement, context + '.entitlement'),
    separator: record.separator === undefined ? ',' : asString(record.separator, context + '.separator'),
    refreshIntervalMs,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}

export function parseOvhCloudSdConfig(record: Record<string, unknown>, context: string): OvhCloudSdConfig {
  rejectUnsupportedKeys(record, [
    'endpoint', 'application_key', 'application_secret', 'consumer_key', 'refresh_interval', 'service',
    'http_config', ...inlineHttpConfigKeys,
  ], context);
  const endpoint = record.endpoint === undefined ? 'ovh-eu' : asString(record.endpoint, context + '.endpoint');
  if (ovhCloudApiEndpoints[endpoint] === undefined) {
    throw new TypeError(context + '.endpoint must be one of ' + Object.keys(ovhCloudApiEndpoints).join(', '));
  }
  const applicationKey = asString(record.application_key, context + '.application_key');
  const applicationSecret = asString(record.application_secret, context + '.application_secret');
  const consumerKey = asString(record.consumer_key, context + '.consumer_key');
  const service = asString(record.service, context + '.service');
  if (service !== 'vps' && service !== 'dedicated_server') {
    throw new TypeError(context + '.service must be vps or dedicated_server');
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
  return Object.freeze({
    endpoint: ovhCloudApiEndpoints[endpoint] as string,
    applicationKey,
    applicationSecret,
    consumerKey,
    refreshIntervalMs,
    service,
    ...(httpConfig === undefined ? {} : { httpConfig }),
  });
}
