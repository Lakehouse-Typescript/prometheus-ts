import { parseDuration } from '../util/duration.js';
import {
  type HttpSdConfig,
  type ConsulSdConfig,
} from './config-discovery-types.js';
import {
  asRecord,
  asString,
  asBoolean,
  parseLabelMap,
  rejectUnsupportedKeys,
  optionalString,
  optionalNonEmptyString,
  optionalProperty,
} from './config-basic-parsers.js';
import {
  httpClientConfigKeys,
  inlineHttpClientConfigFields,
  parseHttpClientConfigFromRecord,
} from './config-http-parsers.js';

export function parseHttpSdConfigs(
  value: unknown,
  jobName: string,
  contextPrefix = 'scrape_configs',
): readonly HttpSdConfig[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(
      `${contextPrefix}.${jobName}.http_sd_configs must be a sequence`,
    );
  }
  return Object.freeze(
    value.map((input, index): HttpSdConfig => {
      const context = `${contextPrefix}.${jobName}.http_sd_configs[${index}]`;
      const record = asRecord(input, context);
      const directHttpConfig = inlineHttpClientConfigFields(record);
      rejectUnsupportedKeys(
        record,
        [
          'url',
          'refresh_interval',
          'http_config',
          ...Object.keys(directHttpConfig),
        ],
        context,
      );
      if (
        record.http_config !== undefined &&
        Object.keys(directHttpConfig).length > 0
      ) {
        throw new TypeError(`${context} mixes nested and inline HTTP settings`);
      }
      const urlText = asString(record.url, `${context}.url`);
      let url: URL;
      try {
        url = new URL(urlText);
      } catch {
        throw new TypeError(
          `${context}.url must be an absolute HTTP or HTTPS URL`,
        );
      }
      if (
        (url.protocol !== 'http:' && url.protocol !== 'https:') ||
        !url.hostname
      ) {
        throw new TypeError(
          `${context}.url must be an absolute HTTP or HTTPS URL`,
        );
      }
      if (url.username || url.password || url.hash) {
        throw new TypeError(
          `${context}.url must not include credentials or a fragment`,
        );
      }
      const refreshIntervalMs =
        record.refresh_interval === undefined
          ? 60_000
          : parseDuration(
              asString(record.refresh_interval, `${context}.refresh_interval`),
            );
      if (refreshIntervalMs <= 0) {
        throw new RangeError(`${context}.refresh_interval must be positive`);
      }
      const httpConfig = parseHttpClientConfigFromRecord(
        record,
        directHttpConfig,
        `${context}.http_config`,
        context,
      );
      if (httpConfig?.tlsConfig && url.protocol !== 'https:') {
        const tlsContext =
          record.http_config === undefined
            ? `${context}.tls_config`
            : `${context}.http_config.tls_config`;
        throw new TypeError(`${tlsContext} requires an https URL`);
      }
      return Object.freeze({
        url: url.toString(),
        refreshIntervalMs,
        ...(httpConfig === undefined ? {} : { httpConfig }),
      });
    }),
  );
}

function parseConsulServer(record: Record<string, unknown>, context: string) {
  const schemeText =
    record.scheme === undefined
      ? 'http'
      : asString(record.scheme, context + '.scheme');
  if (schemeText !== 'http' && schemeText !== 'https') {
    throw new TypeError(context + '.scheme must be http or https');
  }
  const schemeValue = schemeText as ConsulSdConfig['scheme'];
  const server =
    record.server === undefined
      ? 'localhost:8500'
      : asString(record.server, context + '.server');
  let parsedServer: URL;
  try {
    parsedServer = new URL(
      server.includes('://') ? server : schemeValue + '://' + server,
    );
  } catch {
    throw new TypeError(
      context + '.server must be a host with an optional port',
    );
  }
  if (
    (parsedServer.protocol !== 'http:' && parsedServer.protocol !== 'https:') ||
    parsedServer.username !== '' ||
    parsedServer.password !== '' ||
    parsedServer.pathname !== '/' ||
    parsedServer.search !== '' ||
    parsedServer.hash !== ''
  ) {
    throw new TypeError(
      context + '.server must be an HTTP or HTTPS host with an optional port',
    );
  }
  const effectiveScheme = parsedServer.protocol.slice(0, -1);
  if (effectiveScheme !== schemeValue && server.includes('://')) {
    throw new TypeError(
      context + '.server URL scheme must match ' + context + '.scheme',
    );
  }
  return { schemeValue, parsedServer };
}

function parseConsulList(
  value: unknown,
  key: 'services' | 'tags',
  context: string,
): readonly string[] {
  if (value === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(value)) {
    throw new TypeError(context + '.' + key + ' must be a sequence');
  }
  return Object.freeze(
    value.map((entry, index) =>
      asString(entry, context + '.' + key + '[' + index + ']'),
    ),
  );
}

function parseConsulFields(record: Record<string, unknown>, context: string) {
  const pathPrefix =
    record.path_prefix === undefined
      ? ''
      : optionalString(record.path_prefix, context + '.path_prefix')!;
  if (/[?#]/u.test(pathPrefix)) {
    throw new TypeError(
      context + '.path_prefix must not include a query or fragment',
    );
  }
  const services = parseConsulList(record.services, 'services', context);
  const tags = parseConsulList(record.tags, 'tags', context);
  const nodeMeta = parseLabelMap(record.node_meta, context + '.node_meta');
  const filter = optionalString(record.filter, context + '.filter');
  const healthFilter = optionalString(
    record.health_filter,
    context + '.health_filter',
  );
  const tagSeparator =
    record.tag_separator === undefined
      ? ','
      : optionalString(record.tag_separator, context + '.tag_separator')!;
  const allowStale = asBoolean(
    record.allow_stale,
    true,
    context + '.allow_stale',
  );
  const refreshIntervalMs =
    record.refresh_interval === undefined
      ? 30_000
      : parseDuration(
          asString(record.refresh_interval, context + '.refresh_interval'),
        );
  if (refreshIntervalMs <= 0) {
    throw new RangeError(context + '.refresh_interval must be positive');
  }
  return {
    pathPrefix,
    ...optionalProperty(
      'token',
      optionalNonEmptyString(record, 'token', context),
    ),
    ...optionalProperty(
      'datacenter',
      optionalNonEmptyString(record, 'datacenter', context),
    ),
    ...optionalProperty(
      'namespace',
      optionalNonEmptyString(record, 'namespace', context),
    ),
    ...optionalProperty(
      'partition',
      optionalNonEmptyString(record, 'partition', context),
    ),
    services,
    ...optionalProperty('filter', filter),
    ...optionalProperty('healthFilter', healthFilter),
    tags,
    nodeMeta,
    tagSeparator,
    allowStale,
    refreshIntervalMs,
  };
}

function parseConsulHttpConfig(
  record: Record<string, unknown>,
  context: string,
  scheme: string,
  username: string | undefined,
  password: string | undefined,
) {
  const directHttpConfig = inlineHttpClientConfigFields(record);
  const hasDirectHttpConfig = Object.keys(directHttpConfig).length > 0;
  if (record.http_config !== undefined && hasDirectHttpConfig) {
    throw new TypeError(`${context} mixes nested and inline HTTP settings`);
  }
  let httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    context + '.http_config',
    context,
  );
  const hasHttpAuthentication = [
    httpConfig?.basicAuth,
    httpConfig?.authorization,
    httpConfig?.bearerToken,
    httpConfig?.bearerTokenFile,
    httpConfig?.oauth2,
  ].some((value) => value !== undefined);
  if (
    (record.http_config !== undefined || hasDirectHttpConfig) &&
    (username !== undefined || password !== undefined) &&
    hasHttpAuthentication
  ) {
    throw new TypeError(
      `${context} username/password ` +
        'cannot be combined with authentication in http_config',
    );
  }
  if (username !== undefined || password !== undefined) {
    httpConfig = Object.freeze({
      ...(httpConfig ?? {
        followRedirects: true,
        proxyFromEnvironment: false,
        proxyConnectHeader: Object.freeze({}),
        httpHeaders: Object.freeze({}),
      }),
      basicAuth: Object.freeze({
        ...(username === undefined ? {} : { username }),
        ...(password === undefined ? {} : { password }),
      }),
    });
  }
  if (httpConfig?.tlsConfig && scheme !== 'https') {
    const tlsContext =
      record.http_config === undefined
        ? context + '.tls_config'
        : context + '.http_config.tls_config';
    throw new TypeError(tlsContext + ' requires scheme https');
  }
  return httpConfig;
}

function parseConsulSdConfig(
  input: unknown,
  index: number,
  jobName: string,
  contextPrefix: string,
): ConsulSdConfig {
  const context =
    contextPrefix + '.' + jobName + '.consul_sd_configs[' + index + ']';
  const record = asRecord(input, context);
  rejectUnsupportedKeys(
    record,
    [
      'server',
      'path_prefix',
      'token',
      'datacenter',
      'namespace',
      'partition',
      'scheme',
      'username',
      'password',
      'services',
      'filter',
      'health_filter',
      'tags',
      'node_meta',
      'tag_separator',
      'allow_stale',
      'refresh_interval',
      'http_config',
      ...httpClientConfigKeys,
    ],
    context,
  );
  const { schemeValue, parsedServer } = parseConsulServer(record, context);
  const fields = parseConsulFields(record, context);
  const username = optionalString(record.username, context + '.username');
  const password = optionalString(record.password, context + '.password');
  const httpConfig = parseConsulHttpConfig(
    record,
    context,
    schemeValue,
    username,
    password,
  );
  if (
    fields.token !== undefined &&
    (httpConfig?.authorization !== undefined ||
      httpConfig?.bearerToken !== undefined ||
      httpConfig?.bearerTokenFile !== undefined ||
      httpConfig?.oauth2 !== undefined)
  ) {
    throw new TypeError(
      context +
        '.token cannot be combined with authorization, ' +
        'bearer_token, or oauth2 in HTTP client settings',
    );
  }

  return Object.freeze({
    server: parsedServer.host,
    ...fields,
    scheme: schemeValue,
    ...optionalProperty('httpConfig', httpConfig),
  });
}

export function parseConsulSdConfigs(
  value: unknown,
  jobName: string,
  contextPrefix = 'scrape_configs',
): readonly ConsulSdConfig[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(
      contextPrefix + '.' + jobName + '.consul_sd_configs must be a sequence',
    );
  }
  return Object.freeze(
    value.map((input, index) =>
      parseConsulSdConfig(input, index, jobName, contextPrefix),
    ),
  );
}
