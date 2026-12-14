import { parseDuration } from "../util/duration.js";
import { type TracingConfig, type HttpHeaderConfig, type HttpOAuth2Config, type AlertmanagerTlsConfig, type HttpClientConfig } from './config-runtime-types.js';
import { defaultConfig } from './config-source-state.js';
import { asRecord, asString, asBoolean, parseLabelMap, rejectUnsupportedKeys, optionalString, parseNonNegativeFloat, parseStringChoice } from './config-basic-parsers.js';

export const httpClientConfigKeys = Object.freeze([
  'basic_auth', 'authorization', 'bearer_token', 'bearer_token_file', 'oauth2', 'tls_config',
  'follow_redirects', 'enable_http2', 'proxy_url', 'no_proxy', 'proxy_from_environment',
  'proxy_connect_header', 'http_headers',
]);

export function inlineHttpClientConfigFields(
  record: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return Object.fromEntries(httpClientConfigKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
}

export function parseAlertmanagerTlsConfig(value: unknown, context: string): AlertmanagerTlsConfig {
  const record = asRecord(value, context);
  rejectUnsupportedKeys(record, [
    'ca', 'ca_file', 'cert', 'cert_file', 'key', 'key_file', 'server_name',
    'insecure_skip_verify', 'min_version', 'max_version',
  ], context);
  const ca = parseStringChoice(record, 'ca', 'ca_file', context);
  const cert = parseStringChoice(record, 'cert', 'cert_file', context);
  const key = parseStringChoice(record, 'key', 'key_file', context);
  const hasCert = (cert.inline ?? cert.file) !== undefined;
  const hasKey = (key.inline ?? key.file) !== undefined;
  if (hasCert !== hasKey) {
    throw new TypeError(`${context}.cert and ${context}.key must be configured together`);
  }
  const minVersion = record.min_version;
  const maxVersion = record.max_version;
  const validVersions = ['TLS10', 'TLS11', 'TLS12', 'TLS13'] as const;
  if (minVersion !== undefined && !validVersions.includes(minVersion as typeof validVersions[number])) {
    throw new TypeError(`${context}.min_version must be TLS10, TLS11, TLS12, or TLS13`);
  }
  if (maxVersion !== undefined && !validVersions.includes(maxVersion as typeof validVersions[number])) {
    throw new TypeError(`${context}.max_version must be TLS10, TLS11, TLS12, or TLS13`);
  }
  const versionOrder = new Map(validVersions.map((version, index) => [version, index]));
  if (minVersion !== undefined && maxVersion !== undefined
    && versionOrder.get(minVersion as typeof validVersions[number])! > versionOrder.get(maxVersion as typeof validVersions[number])!) {
    throw new RangeError(`${context}.min_version must not exceed max_version`);
  }
  const serverName = record.server_name === undefined ? undefined : asString(record.server_name, `${context}.server_name`);
  return Object.freeze({
    ...(ca.inline === undefined ? {} : { ca: ca.inline }),
    ...(ca.file === undefined ? {} : { caFile: ca.file }),
    ...(cert.inline === undefined ? {} : { cert: cert.inline }),
    ...(cert.file === undefined ? {} : { certFile: cert.file }),
    ...(key.inline === undefined ? {} : { key: key.inline }),
    ...(key.file === undefined ? {} : { keyFile: key.file }),
    ...(serverName === undefined ? {} : { serverName }),
    insecureSkipVerify: asBoolean(record.insecure_skip_verify, false, `${context}.insecure_skip_verify`),
    ...(minVersion === undefined ? {} : { minVersion: minVersion as typeof validVersions[number] }),
    ...(maxVersion === undefined ? {} : { maxVersion: maxVersion as typeof validVersions[number] }),
  });
}

function parseTracingHeaders(value: unknown): Readonly<Record<string, string>> {
  const headersRecord = value === undefined ? {} : asRecord(value, 'tracing.headers');
  const headers: Record<string, string> = {};
  const normalizedHeaders = new Set<string>();
  const reservedHeaders = new Set([
    'content-encoding', 'content-length', 'content-type', 'grpc-accept-encoding', 'grpc-encoding', 'host', 'te', 'user-agent',
  ]);
  for (const [name, headerValue] of Object.entries(headersRecord)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) {throw new TypeError('tracing.headers contains an invalid header name');}
    if (typeof headerValue !== 'string' || /[\r\n]/u.test(headerValue)) {
      throw new TypeError(`tracing.headers.${name} must be a header-safe string`);
    }
    const normalizedName = name.toLowerCase();
    if (normalizedHeaders.has(normalizedName)) {
      throw new TypeError(`tracing.headers contains duplicate header ${JSON.stringify(name)}`);
    }
    if (reservedHeaders.has(normalizedName)) {
      throw new TypeError(`tracing.headers.${name} is set by the OTLP protocol`);
    }
    normalizedHeaders.add(normalizedName);
    headers[name] = headerValue;
  }
  return Object.freeze(headers);
}

function validateTracingEndpoint(
  endpoint: string,
  clientType: TracingConfig['clientType'],
  insecure: boolean,
): void {
  if (endpoint === '') {return;}
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//iu.test(endpoint);
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(hasScheme ? endpoint : `${insecure ? 'http' : 'https'}://${endpoint}`);
  } catch {
    throw new TypeError('tracing.endpoint must be a host and port or an absolute HTTP URL');
  }
  const invalidEndpoint = (parsedEndpoint.protocol !== 'http:' && parsedEndpoint.protocol !== 'https:')
    || !parsedEndpoint.hostname || parsedEndpoint.username || parsedEndpoint.password
    || parsedEndpoint.hash || (clientType === 'grpc' && parsedEndpoint.pathname !== '/');
  if (invalidEndpoint) {
    throw new TypeError('tracing.endpoint must be a host and port without credentials, a fragment, or a gRPC path');
  }
  if (hasScheme && (parsedEndpoint.protocol === 'http:') !== insecure) {
    throw new TypeError('tracing.endpoint scheme must match tracing.insecure');
  }
  if (clientType === 'http' && parsedEndpoint.search) {
    throw new TypeError('tracing.endpoint must not contain a query string');
  }
}

export function parseTracingConfig(value: unknown): TracingConfig {
  if (value === undefined) {return defaultConfig.tracing;}
  const record = asRecord(value, 'tracing');
  rejectUnsupportedKeys(record, [
    'client_type', 'endpoint', 'sampling_fraction', 'insecure', 'headers', 'compression', 'timeout', 'tls_config',
  ], 'tracing');

  const clientType = record.client_type === undefined ? 'grpc' : asString(record.client_type, 'tracing.client_type');
  if (clientType !== 'grpc' && clientType !== 'http') {
    throw new TypeError('tracing.client_type must be grpc or http');
  }
  const endpoint = record.endpoint === undefined ? '' : asString(record.endpoint, 'tracing.endpoint');
  if (endpoint !== '' && endpoint.trim() !== endpoint) {
    throw new TypeError('tracing.endpoint must not contain surrounding whitespace');
  }
  const insecure = asBoolean(record.insecure, false, 'tracing.insecure');
  const samplingFraction = parseNonNegativeFloat(record.sampling_fraction, 0, 'tracing.sampling_fraction');
  if (samplingFraction > 1) {throw new RangeError('tracing.sampling_fraction must not exceed 1');}
  const timeoutMs = record.timeout === undefined
    ? 10_000
    : parseDuration(asString(record.timeout, 'tracing.timeout'));
  if (timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('tracing.timeout must be positive and no more than 2147483647ms');
  }
  let compression: 'gzip' | undefined;
  if (record.compression !== undefined) {
    const configuredCompression = asString(record.compression, 'tracing.compression');
    if (configuredCompression !== 'gzip') {throw new TypeError('tracing.compression must be gzip');}
    compression = configuredCompression;
  }

  const headers = parseTracingHeaders(record.headers);

  const tlsConfig = record.tls_config === undefined
    ? undefined
    : parseAlertmanagerTlsConfig(record.tls_config, 'tracing.tls_config');
  if (insecure && tlsConfig !== undefined) {
    throw new TypeError('tracing.tls_config cannot be combined with tracing.insecure');
  }
  validateTracingEndpoint(endpoint, clientType, insecure);

  return Object.freeze({
    clientType,
    endpoint,
    samplingFraction,
    insecure,
    headers,
    ...(compression === undefined ? {} : { compression }),
    timeoutMs,
    ...(tlsConfig === undefined ? {} : { tlsConfig }),
  });
}

export type HttpProxySettings = Readonly<{
  proxyUrl?: string;
  noProxy?: string;
  proxyFromEnvironment: boolean;
  proxyConnectHeader: Readonly<Record<string, readonly string[]>>;
}>;

export function parseHttpProxySettings(record: Record<string, unknown>, context: string): HttpProxySettings {
  let proxyUrl: string | undefined;
  if (record.proxy_url !== undefined) {
    const text = asString(record.proxy_url, `${context}.proxy_url`);
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new TypeError(`${context}.proxy_url must be an absolute HTTP, HTTPS, or SOCKS5 URL`);
    }
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname || url.hash || url.search) {
      throw new TypeError(`${context}.proxy_url must be an absolute HTTP, HTTPS, or SOCKS5 URL without a query or fragment`);
    }
    proxyUrl = url.toString();
  }
  const noProxy = optionalString(record.no_proxy, `${context}.no_proxy`);
  const proxyFromEnvironment = asBoolean(record.proxy_from_environment, false, `${context}.proxy_from_environment`);
  const proxyConnectHeaderRecord = record.proxy_connect_header === undefined
    ? {}
    : asRecord(record.proxy_connect_header, `${context}.proxy_connect_header`);
  const proxyConnectHeader: Record<string, readonly string[]> = {};
  for (const [name, value] of Object.entries(proxyConnectHeaderRecord)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) {
      throw new TypeError(`${context}.proxy_connect_header contains an invalid header name`);
    }
    if (!Array.isArray(value)) {throw new TypeError(`${context}.proxy_connect_header.${name} must be a sequence`);}
    proxyConnectHeader[name] = Object.freeze(value.map((entry, index) => {
      if (typeof entry !== 'string' || /[\r\n]/u.test(entry)) {
        throw new TypeError(`${context}.proxy_connect_header.${name}[${index}] must be a header-safe string`);
      }
      return entry;
    }));
  }
  if (Object.keys(proxyConnectHeader).length > 0 && proxyUrl === undefined) {
    throw new TypeError(`${context}.proxy_connect_header requires proxy_url`);
  }
  return Object.freeze({
    ...(proxyUrl === undefined ? {} : { proxyUrl }),
    ...(noProxy === undefined ? {} : { noProxy }),
    proxyFromEnvironment,
    proxyConnectHeader: Object.freeze(proxyConnectHeader),
  });
}

export function parseHttpHeaders(value: unknown, context: string): Readonly<Record<string, HttpHeaderConfig>> {
  if (value === undefined) {return Object.freeze({});}
  const record = asRecord(value, context);
  const reserved = new Set([
    'accept', 'accept-encoding', 'authorization', 'connection', 'content-encoding', 'content-length',
    'content-type', 'host', 'transfer-encoding', 'user-agent', 'x-prometheus-refresh-interval-seconds',
    'x-prometheus-remote-write-version', 'proxy-authorization',
  ]);
  const headers: Record<string, HttpHeaderConfig> = {};
  const names = new Set<string>();
  for (const [name, rawConfig] of Object.entries(record)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) {throw new TypeError(`${context} contains an invalid header name`);}
    const normalizedName = name.toLowerCase();
    if (reserved.has(normalizedName)) {throw new TypeError(`${context}.${name} is set by the Prometheus protocol`);}
    if (names.has(normalizedName)) {throw new TypeError(`${context} contains duplicate header ${JSON.stringify(name)}`);}
    names.add(normalizedName);
    const headerContext = `${context}.${name}`;
    const config = asRecord(rawConfig, headerContext);
    rejectUnsupportedKeys(config, ['values', 'secrets', 'files'], headerContext);
    const strings = (field: 'values' | 'secrets' | 'files'): readonly string[] => {
      const entries = config[field] ?? [];
      if (!Array.isArray(entries)) {throw new TypeError(`${headerContext}.${field} must be a sequence`);}
      return Object.freeze(entries.map((entry, index) => {
        if (typeof entry !== 'string' || (field === 'files' && entry.length === 0) || /[\r\n]/u.test(entry)) {
          throw new TypeError(`${headerContext}.${field}[${index}] must be a header-safe string`);
        }
        return entry;
      }));
    };
    const header = Object.freeze({ values: strings('values'), secrets: strings('secrets'), files: strings('files') });
    if (header.values.length + header.secrets.length + header.files.length === 0) {
      throw new TypeError(`${headerContext} must configure at least one value, secret, or file`);
    }
    headers[name] = header;
  }
  return Object.freeze(headers);
}

export function parseHttpOAuth2Config(value: unknown, context: string): HttpOAuth2Config {
  const record = asRecord(value, context);
  rejectUnsupportedKeys(record, [
    'client_id', 'grant_type', 'client_secret', 'client_secret_file', 'client_certificate_key',
    'client_certificate_key_file', 'client_certificate_key_id', 'signature_algorithm', 'iss', 'audience',
    'claims', 'scopes', 'token_url', 'endpoint_params', 'tls_config', 'proxy_url', 'no_proxy',
    'proxy_from_environment', 'proxy_connect_header',
  ], context);
  const clientId = asString(record.client_id, `${context}.client_id`);
  const secret = parseStringChoice(record, 'client_secret', 'client_secret_file', context);
  const signingKey = parseStringChoice(record, 'client_certificate_key', 'client_certificate_key_file', context);
  const grantType = parseOAuthGrantType(record.grant_type, signingKey, context);
  const signatureAlgorithm = parseOAuthSignatureAlgorithm(record.signature_algorithm, context);
  const tokenUrl = parseOAuthTokenUrl(record.token_url, context);
  const scopes = parseOAuthScopes(record.scopes, context);
  const endpointParams = parseLabelMap(record.endpoint_params, `${context}.endpoint_params`);
  const claims = parseLabelMap(record.claims, `${context}.claims`);
  const tlsConfig = record.tls_config === undefined
    ? undefined
    : parseAlertmanagerTlsConfig(record.tls_config, `${context}.tls_config`);
  if (tlsConfig && tokenUrl.protocol !== 'https:') {
    throw new TypeError(`${context}.tls_config requires an https token_url`);
  }
  const proxy = parseHttpProxySettings(record, context);
  return Object.freeze({
    clientId,
    grantType,
    signatureAlgorithm,
    claims,
    scopes,
    tokenUrl: tokenUrl.toString(),
    endpointParams,
    ...oauth2OptionalFields(record, context, secret, signingKey, tlsConfig, proxy),
  });
}

function parseOAuthGrantType(
  value: unknown,
  signingKey: ReturnType<typeof parseStringChoice>,
  context: string,
): 'client_credentials' | 'urn:ietf:params:oauth:grant-type:jwt-bearer' {
  const grantType = value === undefined ? 'client_credentials' : asString(value, `${context}.grant_type`);
  const supported = ['client_credentials', 'urn:ietf:params:oauth:grant-type:jwt-bearer'] as const;
  if (!supported.includes(grantType as typeof supported[number])) {
    throw new TypeError(`${context}.grant_type must be client_credentials or urn:ietf:params:oauth:grant-type:jwt-bearer`);
  }
  const hasSigningKey = (signingKey.inline ?? signingKey.file) !== undefined;
  if (grantType === 'urn:ietf:params:oauth:grant-type:jwt-bearer' && !hasSigningKey) {
    throw new TypeError(`${context}.client_certificate_key or client_certificate_key_file is required for JWT bearer grant`);
  }
  if (grantType !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' && hasSigningKey) {
    throw new TypeError(`${context}.client_certificate_key settings require the JWT bearer grant`);
  }
  return grantType as typeof supported[number];
}

function parseOAuthSignatureAlgorithm(value: unknown, context: string): 'RS256' | 'RS384' | 'RS512' {
  const algorithm = value === undefined ? 'RS256' : asString(value, `${context}.signature_algorithm`);
  const supported = ['RS256', 'RS384', 'RS512'] as const;
  if (!supported.includes(algorithm as typeof supported[number])) {
    throw new TypeError(`${context}.signature_algorithm must be RS256, RS384, or RS512`);
  }
  return algorithm as typeof supported[number];
}

function parseOAuthTokenUrl(value: unknown, context: string): URL {
  const text = asString(value, `${context}.token_url`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new TypeError(`${context}.token_url must be an absolute HTTP or HTTPS URL`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname
    || url.username || url.password || url.hash) {
    throw new TypeError(`${context}.token_url must be an absolute HTTP or HTTPS URL without credentials or a fragment`);
  }
  return url;
}

function parseOAuthScopes(value: unknown, context: string): readonly string[] {
  const scopes = value ?? [];
  if (!Array.isArray(scopes)) {throw new TypeError(`${context}.scopes must be a sequence`);}
  return Object.freeze(scopes.map((scope, index) => asString(scope, `${context}.scopes[${index}]`)));
}

function oauth2OptionalFields(
  record: Record<string, unknown>,
  context: string,
  secret: ReturnType<typeof parseStringChoice>,
  signingKey: ReturnType<typeof parseStringChoice>,
  tlsConfig: AlertmanagerTlsConfig | undefined,
  proxy: HttpProxySettings,
): Partial<HttpOAuth2Config> {
  return {
    ...(secret.inline === undefined ? {} : { clientSecret: secret.inline }),
    ...(secret.file === undefined ? {} : { clientSecretFile: secret.file }),
    ...(signingKey.inline === undefined ? {} : { clientCertificateKey: signingKey.inline }),
    ...(signingKey.file === undefined ? {} : { clientCertificateKeyFile: signingKey.file }),
    ...(record.client_certificate_key_id === undefined ? {} : {
      clientCertificateKeyId: asString(record.client_certificate_key_id, `${context}.client_certificate_key_id`),
    }),
    ...(record.iss === undefined ? {} : { issuer: asString(record.iss, `${context}.iss`) }),
    ...(record.audience === undefined ? {} : { audience: asString(record.audience, `${context}.audience`) }),
    ...(tlsConfig === undefined ? {} : { tlsConfig }),
    ...(proxy.proxyUrl === undefined ? {} : { proxyUrl: proxy.proxyUrl }),
    ...(proxy.noProxy === undefined ? {} : { noProxy: proxy.noProxy }),
    ...(record.proxy_from_environment === undefined ? {} : { proxyFromEnvironment: proxy.proxyFromEnvironment }),
    ...(Object.keys(proxy.proxyConnectHeader).length === 0 ? {} : { proxyConnectHeader: proxy.proxyConnectHeader }),
  };
}

export function parseHttpClientConfigFromRecord(
  record: Readonly<Record<string, unknown>>,
  directHttpConfig: Readonly<Record<string, unknown>>,
  httpConfigContext: string,
  directContext: string,
): HttpClientConfig | undefined {
  if (record.http_config !== undefined) {
    return parseHttpClientConfig(record.http_config, httpConfigContext);
  }
  if (Object.keys(directHttpConfig).length > 0) {
    return parseHttpClientConfig(directHttpConfig, directContext);
  }
  return undefined;
}

export function parseHttpClientConfig(value: unknown, context: string): HttpClientConfig {
  const record = asRecord(value, context);
  rejectUnsupportedKeys(record, [
    ...httpClientConfigKeys,
  ], context);

  let basicAuth: HttpClientConfig['basicAuth'];
  if (record.basic_auth !== undefined) {
    const basicContext = `${context}.basic_auth`;
    const basic = asRecord(record.basic_auth, basicContext);
    rejectUnsupportedKeys(basic, ['username', 'username_file', 'password', 'password_file'], basicContext);
    const username = parseStringChoice(basic, 'username', 'username_file', basicContext);
    const password = parseStringChoice(basic, 'password', 'password_file', basicContext);
    basicAuth = Object.freeze({
      ...(username.inline === undefined ? {} : { username: username.inline }),
      ...(username.file === undefined ? {} : { usernameFile: username.file }),
      ...(password.inline === undefined ? {} : { password: password.inline }),
      ...(password.file === undefined ? {} : { passwordFile: password.file }),
    });
  }

  let authorization: HttpClientConfig['authorization'];
  if (record.authorization !== undefined) {
    const authContext = `${context}.authorization`;
    const auth = asRecord(record.authorization, authContext);
    rejectUnsupportedKeys(auth, ['type', 'credentials', 'credentials_file'], authContext);
    const credentials = parseStringChoice(auth, 'credentials', 'credentials_file', authContext);
    authorization = Object.freeze({
      type: auth.type === undefined ? 'Bearer' : asString(auth.type, `${authContext}.type`),
      ...(credentials.inline === undefined ? {} : { credentials: credentials.inline }),
      ...(credentials.file === undefined ? {} : { credentialsFile: credentials.file }),
    });
  }

  const bearerToken = parseStringChoice(record, 'bearer_token', 'bearer_token_file', context);
  const oauth2 = record.oauth2 === undefined ? undefined : parseHttpOAuth2Config(record.oauth2, `${context}.oauth2`);
  const authMethodCount = Number(basicAuth !== undefined) + Number(authorization !== undefined)
    + Number(bearerToken.inline !== undefined || bearerToken.file !== undefined) + Number(oauth2 !== undefined);
  if (authMethodCount > 1) {
    throw new TypeError(`${context} must configure only one of basic_auth, authorization, bearer_token, or oauth2`);
  }

  const tlsConfig = record.tls_config === undefined
    ? undefined
    : parseAlertmanagerTlsConfig(record.tls_config, `${context}.tls_config`);
  const proxy = parseHttpProxySettings(record, context);
  const followRedirects = asBoolean(record.follow_redirects, true, `${context}.follow_redirects`);
  const enableHttp2 = record.enable_http2 === undefined
    ? undefined
    : asBoolean(record.enable_http2, true, `${context}.enable_http2`);
  const httpHeaders = parseHttpHeaders(record.http_headers, `${context}.http_headers`);
  return Object.freeze({
    ...(basicAuth === undefined ? {} : { basicAuth }),
    ...(authorization === undefined ? {} : { authorization }),
    ...(bearerToken.inline === undefined ? {} : { bearerToken: bearerToken.inline }),
    ...(bearerToken.file === undefined ? {} : { bearerTokenFile: bearerToken.file }),
    ...(oauth2 === undefined ? {} : { oauth2 }),
    ...(tlsConfig === undefined ? {} : { tlsConfig }),
    followRedirects,
    ...(enableHttp2 === undefined ? {} : { enableHttp2 }),
    ...proxy,
    httpHeaders,
  });
}
