import { parseRelabelConfigs } from "../relabeling/index.js";
import { validateLabelName } from "../model/labels.js";
import { parseDuration } from "../util/duration.js";
import { type AlertmanagerConfig, type RemoteWriteQueueConfig, type RemoteWriteConfig, type RemoteReadConfig, type OtlpTranslationStrategy, type OtlpConfig } from './config-runtime-types.js';
import { defaultConfig } from './config-source-state.js';
import { asRecord, asString, asBoolean, parseLabelMap, rejectUnsupportedKeys, optionalProperty } from './config-basic-parsers.js';
import {
  httpClientConfigKeys,
  inlineHttpClientConfigFields,
  parseHttpClientConfigFromRecord,
} from './config-http-parsers.js';
import { parseStaticConfigs } from './config-static-discovery-parsers.js';
import { parseServiceDiscoveryConfigs, serviceDiscoveryConfigKeys } from './config-consul-kubernetes-parsers.js';

export function parseAlertmanagerConfigs(value: unknown): readonly AlertmanagerConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError('alerting.alertmanagers must be a sequence');}
  return Object.freeze(value.map((input, index): AlertmanagerConfig => {
    const context = `alerting.alertmanagers[${index}]`;
    const record = asRecord(input, context);
    rejectUnsupportedKeys(record, [
      'api_version', 'path_prefix', 'scheme', 'timeout', 'http_config', 'static_configs', 'relabel_configs',
      ...serviceDiscoveryConfigKeys, ...httpClientConfigKeys,
    ], context);
    const apiVersion = record.api_version ?? 'v2';
    if (apiVersion !== 'v2') {throw new TypeError(`${context}.api_version must be v2`);}
    const scheme = record.scheme ?? 'http';
    if (scheme !== 'http' && scheme !== 'https') {throw new TypeError(`${context}.scheme must be http or https`);}
    const pathPrefix = record.path_prefix === undefined ? '/' : asString(record.path_prefix, `${context}.path_prefix`);
    if (!pathPrefix.startsWith('/') || pathPrefix.includes('?') || pathPrefix.includes('#')) {
      throw new TypeError(`${context}.path_prefix must be an absolute URL path`);
    }
    const timeoutMs = record.timeout === undefined
      ? 10_000
      : parseDuration(asString(record.timeout, `${context}.timeout`));
    if (timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new RangeError(`${context}.timeout must be greater than 0ms and no more than 2147483647ms`);
    }

    const configName = `alertmanagers[${index}]`;
    const staticConfigs = parseStaticConfigs(record.static_configs, configName, 'alerting', true);
    const inlineHttpConfig = inlineHttpClientConfigFields(record);
    if (record.http_config !== undefined && Object.keys(inlineHttpConfig).length > 0) {
      throw new TypeError(`${context}.http_config cannot be combined with top-level HTTP client settings`);
    }
    const httpConfig = parseHttpClientConfigFromRecord(
      record,
      inlineHttpConfig,
      `${context}.http_config`,
      context,
    );
    return Object.freeze({
      apiVersion,
      pathPrefix,
      scheme,
      timeoutMs,
      ...(httpConfig === undefined ? {} : { httpConfig }),
      staticConfigs: Object.freeze(staticConfigs),
      relabelConfigs: parseRelabelConfigs(record.relabel_configs, `${context}.relabel_configs`),
      ...parseServiceDiscoveryConfigs(record, configName, 'alerting'),
    });
  }));
}

export const DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES = 16_777_216;
export const DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES = 67_108_864;

export const defaultRemoteWriteQueueConfig: RemoteWriteQueueConfig = Object.freeze({
  minShards: 1,
  maxShards: 50,
  retryOnHttp429: false,
  capacity: 10_000,
  maxMemoryBytes: DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES,
  maxInFlightBytes: DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES,
  maxDiskBytes: 1_073_741_824,
  maxSamplesPerSend: 2_000,
  batchSendDeadlineMs: 5_000,
  sampleAgeLimitMs: 0,
  shardByLabels: Object.freeze([]),
  minBackoffMs: 30,
  maxBackoffMs: 5_000,
});

export function parseRemoteWriteHeaders(value: unknown, context: string): Readonly<Record<string, string>> {
  if (value === undefined) {return Object.freeze({});}
  const record = asRecord(value, context);
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(record)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) {throw new TypeError(`${context} contains an invalid header name`);}
    if (typeof headerValue !== 'string' || /[\r\n]/u.test(headerValue)) {
      throw new TypeError(`${context}.${name} must be a header-safe string`);
    }
    const normalizedName = name.toLowerCase();
    if (['content-type', 'content-encoding', 'content-length', 'user-agent', 'x-prometheus-remote-write-version'].includes(normalizedName)) {
      throw new TypeError(`${context}.${name} is set by the remote write protocol`);
    }
    headers[name] = headerValue;
  }
  return Object.freeze(headers);
}

export function parseRemoteReadHeaders(value: unknown, context: string): Readonly<Record<string, string>> {
  if (value === undefined) {return Object.freeze({});}
  const record = asRecord(value, context);
  const headers: Record<string, string> = {};
  const names = new Set<string>();
  const reserved = new Set([
    'accept', 'accept-encoding', 'content-encoding', 'content-length', 'content-type', 'host',
    'transfer-encoding', 'user-agent', 'x-prometheus-remote-read-version', 'authorization',
  ]);
  for (const [name, headerValue] of Object.entries(record)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) {throw new TypeError(`${context} contains an invalid header name`);}
    if (typeof headerValue !== 'string' || /[\r\n]/u.test(headerValue)) {
      throw new TypeError(`${context}.${name} must be a header-safe string`);
    }
    const normalizedName = name.toLowerCase();
    if (reserved.has(normalizedName)) {throw new TypeError(`${context}.${name} is set by the remote read protocol`);}
    if (names.has(normalizedName)) {throw new TypeError(`${context} contains duplicate header ${JSON.stringify(name)}`);}
    names.add(normalizedName);
    headers[name] = headerValue;
  }
  return Object.freeze(headers);
}

export function parseRemoteReadConfigs(value: unknown): readonly RemoteReadConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError('remote_read must be a sequence');}
  const names = new Set<string>();
  const identities = new Set<string>();
  return Object.freeze(value.map((input, index): RemoteReadConfig => {
    const context = `remote_read[${index}]`;
    const record = asRecord(input, context);
    rejectUnsupportedKeys(record, [
      'name', 'url', 'required_matchers', 'remote_timeout', 'headers', 'read_recent',
      'filter_external_labels', 'http_config', ...httpClientConfigKeys,
    ], context);
    const name = record.name === undefined ? undefined : asString(record.name, `${context}.name`);
    if (name !== undefined && names.has(name)) {throw new TypeError(`Duplicate remote read name ${JSON.stringify(name)}`);}
    if (name !== undefined) {names.add(name);}
    const url = asString(record.url, `${context}.url`);
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new TypeError(`${context}.url must be an absolute HTTP or HTTPS URL`);
    }
    if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || !parsedUrl.hostname
      || parsedUrl.username || parsedUrl.password || parsedUrl.hash) {
      throw new TypeError(`${context}.url must be an absolute HTTP or HTTPS URL without credentials or a fragment`);
    }
    const identity = name ?? parsedUrl.toString();
    if (identities.has(identity)) {throw new TypeError(`Duplicate remote read identity ${JSON.stringify(identity)}`);}
    identities.add(identity);
    const timeoutMs = record.remote_timeout === undefined
      ? 60_000
      : parseDuration(asString(record.remote_timeout, `${context}.remote_timeout`));
    if (timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new RangeError(`${context}.remote_timeout must be positive and no more than 2147483647ms`);
    }
    const inlineHttpConfig = inlineHttpClientConfigFields(record);
    if (record.http_config !== undefined && Object.keys(inlineHttpConfig).length > 0) {
      throw new TypeError(`${context}.http_config cannot be combined with top-level HTTP client settings`);
    }
    const httpConfig = parseHttpClientConfigFromRecord(
      record,
      inlineHttpConfig,
      `${context}.http_config`,
      context,
    );
    if (httpConfig?.tlsConfig && parsedUrl.protocol !== 'https:') {
      throw new TypeError(`${context}.http_config.tls_config requires an https URL`);
    }
    const requiredMatchers = parseLabelMap(record.required_matchers, `${context}.required_matchers`);
    for (const labelName of Object.keys(requiredMatchers)) {validateLabelName(labelName);}
    return Object.freeze({
      ...(name === undefined ? {} : { name }),
      url: parsedUrl.toString(),
      timeoutMs,
      requiredMatchers,
      readRecent: asBoolean(record.read_recent, false, `${context}.read_recent`),
      filterExternalLabels: asBoolean(record.filter_external_labels, true, `${context}.filter_external_labels`),
      headers: parseRemoteReadHeaders(record.headers, `${context}.headers`),
      ...(httpConfig === undefined ? {} : { httpConfig }),
    });
  }));
}

export function parseOtlpConfig(value: unknown): OtlpConfig {
  if (value === undefined) {return defaultConfig.otlp;}
  const record = asRecord(value, 'otlp');
  rejectUnsupportedKeys(record, [
    'translation_strategy', 'promote_resource_attributes', 'promote_all_resource_attributes',
    'ignore_resource_attributes', 'keep_identifying_resource_attributes', 'convert_histograms_to_nhcb',
    'promote_scope_metadata', 'label_name_underscore_sanitization',
    'label_name_preserve_multiple_underscores',
  ], 'otlp');
  const translationStrategy = record.translation_strategy === undefined
    ? defaultConfig.otlp.translationStrategy
    : asString(record.translation_strategy, 'otlp.translation_strategy');
  const translationStrategies: readonly OtlpTranslationStrategy[] = [
    'UnderscoreEscapingWithSuffixes',
    'UnderscoreEscapingWithoutSuffixes',
    'NoUTF8EscapingWithSuffixes',
    'NoTranslation',
  ];
  if (!translationStrategies.includes(translationStrategy as OtlpTranslationStrategy)) {
    throw new TypeError(`otlp.translation_strategy must be one of ${translationStrategies.join(', ')}`);
  }
  const readAttributes = (key: string): readonly string[] => {
    const raw = record[key] ?? [];
    if (!Array.isArray(raw)) {throw new TypeError(`otlp.${key} must be a sequence`);}
    const seen = new Set<string>();
    return Object.freeze(raw.map((entry, index) => {
      const name = asString(entry, `otlp.${key}[${index}]`);
      if (seen.has(name)) {throw new TypeError(`otlp.${key} must not contain duplicate attribute ${JSON.stringify(name)}`);}
      seen.add(name);
      return name;
    }));
  };
  const promoteResourceAttributes = readAttributes('promote_resource_attributes');
  const ignoreResourceAttributes = readAttributes('ignore_resource_attributes');
  const promoteAllResourceAttributes = asBoolean(
    record.promote_all_resource_attributes,
    false,
    'otlp.promote_all_resource_attributes',
  );
  if (promoteAllResourceAttributes && promoteResourceAttributes.length > 0) {
    throw new TypeError('otlp.promote_all_resource_attributes cannot be combined with otlp.promote_resource_attributes');
  }
  if (ignoreResourceAttributes.length > 0 && !promoteAllResourceAttributes) {
    throw new TypeError('otlp.ignore_resource_attributes requires otlp.promote_all_resource_attributes');
  }
  return Object.freeze({
    translationStrategy: translationStrategy as OtlpTranslationStrategy,
    promoteResourceAttributes,
    promoteAllResourceAttributes,
    ignoreResourceAttributes,
    keepIdentifyingResourceAttributes: asBoolean(
      record.keep_identifying_resource_attributes,
      false,
      'otlp.keep_identifying_resource_attributes',
    ),
    convertHistogramsToNHCB: asBoolean(record.convert_histograms_to_nhcb, false, 'otlp.convert_histograms_to_nhcb'),
    promoteScopeMetadata: asBoolean(record.promote_scope_metadata, false, 'otlp.promote_scope_metadata'),
    labelNameUnderscoreSanitization: asBoolean(
      record.label_name_underscore_sanitization,
      true,
      'otlp.label_name_underscore_sanitization',
    ),
    labelNamePreserveMultipleUnderscores: asBoolean(
      record.label_name_preserve_multiple_underscores,
      true,
      'otlp.label_name_preserve_multiple_underscores',
    ),
  });
}

export function parseRemoteWriteQueueConfig(value: unknown, context: string): RemoteWriteQueueConfig {
  if (value === undefined) {return defaultRemoteWriteQueueConfig;}
  const record = asRecord(value, context);
  rejectUnsupportedKeys(record, [
    'min_shards', 'max_shards', 'retry_on_http_429', 'capacity',
    'max_memory_bytes', 'max_in_flight_bytes', 'max_disk_bytes',
    'max_samples_per_send', 'batch_send_deadline', 'sample_age_limit', 'shard_by_labels', 'min_backoff', 'max_backoff',
  ], context);
  const integer = (key: string, fallback: number): number => {
    const candidate = record[key] ?? fallback;
    if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate <= 0) {
      throw new RangeError(`${context}.${key} must be a positive safe integer`);
    }
    return candidate;
  };
  const duration = (key: string, fallback: number): number => {
    const milliseconds = record[key] === undefined
      ? fallback
      : parseDuration(asString(record[key], `${context}.${key}`));
    if (milliseconds <= 0) {throw new RangeError(`${context}.${key} must be positive`);}
    return milliseconds;
  };
  const nonNegativeDuration = (key: string, fallback: number): number => {
    const milliseconds = record[key] === undefined
      ? fallback
      : parseDuration(asString(record[key], `${context}.${key}`));
    if (milliseconds < 0) {throw new RangeError(`${context}.${key} must not be negative`);}
    return milliseconds;
  };
  const minBackoffMs = duration('min_backoff', defaultRemoteWriteQueueConfig.minBackoffMs);
  const maxBackoffMs = duration('max_backoff', defaultRemoteWriteQueueConfig.maxBackoffMs);
  if (minBackoffMs > maxBackoffMs) {throw new RangeError(`${context}.min_backoff must not exceed max_backoff`);}
  const maxShards = integer('max_shards', defaultRemoteWriteQueueConfig.maxShards!);
  if (maxShards > 256) {throw new RangeError(`${context}.max_shards must not exceed 256`);}
  const minShards = integer('min_shards', defaultRemoteWriteQueueConfig.minShards!);
  if (minShards > maxShards) {throw new RangeError(`${context}.min_shards must not exceed max_shards`);}
  const shardByLabelsValue = record.shard_by_labels;
  if (shardByLabelsValue !== undefined && !Array.isArray(shardByLabelsValue)) {
    throw new TypeError(`${context}.shard_by_labels must be a sequence`);
  }
  const shardByLabels = (shardByLabelsValue ?? []).map((entry, index) => {
    const name = asString(entry, `${context}.shard_by_labels[${index}]`);
    validateLabelName(name);
    return name;
  });
  const seenShardByLabels = new Set<string>();
  for (const name of shardByLabels) {
    if (seenShardByLabels.has(name)) {
      throw new TypeError(`${context}.shard_by_labels contains duplicate label name ${JSON.stringify(name)}`);
    }
    seenShardByLabels.add(name);
  }
  shardByLabels.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  return Object.freeze({
    minShards,
    maxShards,
    retryOnHttp429: asBoolean(record.retry_on_http_429, defaultRemoteWriteQueueConfig.retryOnHttp429, `${context}.retry_on_http_429`),
    capacity: integer('capacity', defaultRemoteWriteQueueConfig.capacity),
    maxMemoryBytes: integer(
      'max_memory_bytes',
      defaultRemoteWriteQueueConfig.maxMemoryBytes ?? DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES,
    ),
    maxInFlightBytes: integer(
      'max_in_flight_bytes',
      defaultRemoteWriteQueueConfig.maxInFlightBytes ?? DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES,
    ),
    maxDiskBytes: integer('max_disk_bytes', defaultRemoteWriteQueueConfig.maxDiskBytes),
    maxSamplesPerSend: integer('max_samples_per_send', defaultRemoteWriteQueueConfig.maxSamplesPerSend),
    batchSendDeadlineMs: duration(
      'batch_send_deadline',
      defaultRemoteWriteQueueConfig.batchSendDeadlineMs!,
    ),
    sampleAgeLimitMs: nonNegativeDuration(
      'sample_age_limit',
      defaultRemoteWriteQueueConfig.sampleAgeLimitMs!,
    ),
    shardByLabels: Object.freeze(shardByLabels),
    minBackoffMs,
    maxBackoffMs,
  });
}

type RemoteWriteIdentity = Readonly<{ name?: string; url: URL }>;

function parseRemoteWriteIdentity(
  record: Record<string, unknown>,
  context: string,
  names: Set<string>,
  identities: Set<string>,
): RemoteWriteIdentity {
  const name = record.name === undefined ? undefined : asString(record.name, `${context}.name`);
  if (name !== undefined && names.has(name)) {throw new TypeError(`Duplicate remote write name ${JSON.stringify(name)}`);}
  if (name !== undefined) {names.add(name);}
  const url = new URL(asString(record.url, `${context}.url`));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`${context}.url must use http or https`);
  }
  if (url.username || url.password) {throw new TypeError(`${context}.url credentials must be configured with http_config`);}
  const identity = name ?? url.toString();
  if (identities.has(identity)) {throw new TypeError(`Duplicate remote write queue identity ${JSON.stringify(identity)}`);}
  identities.add(identity);
  return { ...optionalProperty('name', name), url };
}

function parseRemoteWriteSettings(record: Record<string, unknown>, context: string) {
  const timeoutMs = record.remote_timeout === undefined
    ? 30_000
    : parseDuration(asString(record.remote_timeout, `${context}.remote_timeout`));
  if (timeoutMs <= 0 || timeoutMs > 2_147_483_647) {throw new RangeError(`${context}.remote_timeout must be positive and no more than 2147483647ms`);}
  const protobufMessageValue = record.protobuf_message ?? 'prometheus.WriteRequest';
  if (protobufMessageValue !== 'prometheus.WriteRequest' && protobufMessageValue !== 'io.prometheus.write.v2.Request') {
    throw new TypeError(`${context}.protobuf_message must be prometheus.WriteRequest or io.prometheus.write.v2.Request`);
  }
  const protobufMessage = protobufMessageValue as RemoteWriteConfig['protobufMessage'];
  const modeValue = record.mode ?? 'none';
  if (modeValue !== 'none' && modeValue !== 'stateless' && modeValue !== 'stateless-st') {
    throw new TypeError(`${context}.mode must be none, stateless, or stateless-st`);
  }
  const mode = modeValue as RemoteWriteConfig['mode'];
  if (mode !== 'none' && protobufMessage !== 'io.prometheus.write.v2.Request') {
    throw new TypeError(`${context}.mode ${JSON.stringify(mode)} requires io.prometheus.write.v2.Request`);
  }
  const sendNativeHistograms = asBoolean(record.send_native_histograms, mode !== 'none', `${context}.send_native_histograms`);
  if (mode !== 'none' && !sendNativeHistograms) {
    throw new TypeError(`${context}.send_native_histograms must be true for mode ${JSON.stringify(mode)}`);
  }
  const convertNHCBToClassic = asBoolean(record.convert_nhcb_to_classic, false, `${context}.convert_nhcb_to_classic`);
  if (mode !== 'none' && convertNHCBToClassic) {
    throw new TypeError(`${context}.convert_nhcb_to_classic cannot be enabled when remote_write mode is ${JSON.stringify(mode)}`);
  }
  const metadataConfig = record.metadata_config === undefined ? {} : asRecord(record.metadata_config, `${context}.metadata_config`);
  rejectUnsupportedKeys(metadataConfig, ['send'], `${context}.metadata_config`);
  const sendMetadata = asBoolean(metadataConfig.send, true, `${context}.metadata_config.send`);
  if (mode !== 'none' && !sendMetadata) {
    throw new TypeError(`${context}.metadata_config.send must be true for mode ${JSON.stringify(mode)}`);
  }
  return { timeoutMs, protobufMessage, mode, sendNativeHistograms, convertNHCBToClassic, sendMetadata };
}

function parseRemoteWriteHttpConfig(record: Record<string, unknown>, context: string, protocol: string) {
  const directHttpConfig = inlineHttpClientConfigFields(record);
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(`${context}.http_config cannot be combined with top-level HTTP client settings`);
  }
  const httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    `${context}.http_config`,
    `${context}.http_config`,
  );
  if (httpConfig?.tlsConfig && protocol !== 'https:') {
    throw new TypeError(`${context}.tls_config requires an https URL`);
  }
  return httpConfig;
}

function parseRemoteWriteConfig(
  input: unknown,
  index: number,
  names: Set<string>,
  identities: Set<string>,
): RemoteWriteConfig {
  const context = `remote_write[${index}]`;
  const record = asRecord(input, context);
  rejectUnsupportedKeys(record, [
    'name', 'url', 'remote_timeout', 'protobuf_message', 'mode', 'send_exemplars',
    'send_native_histograms', 'convert_nhcb_to_classic', 'write_relabel_configs', 'queue_config', 'headers',
    'http_config', 'metadata_config', ...httpClientConfigKeys,
  ], context);
  const identity = parseRemoteWriteIdentity(record, context, names, identities);
  const settings = parseRemoteWriteSettings(record, context);
  const httpConfig = parseRemoteWriteHttpConfig(record, context, identity.url.protocol);
  return Object.freeze({
    ...identity,
    url: identity.url.toString(),
    ...settings,
    sendExemplars: asBoolean(record.send_exemplars, false, `${context}.send_exemplars`),
    headers: parseRemoteWriteHeaders(record.headers, `${context}.headers`),
    ...optionalProperty('httpConfig', httpConfig),
    writeRelabelConfigs: parseRelabelConfigs(record.write_relabel_configs, `${context}.write_relabel_configs`),
    queueConfig: parseRemoteWriteQueueConfig(record.queue_config, `${context}.queue_config`),
  });
}

export function parseRemoteWriteConfigs(value: unknown): readonly RemoteWriteConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError('remote_write must be a sequence');}
  const names = new Set<string>();
  const identities = new Set<string>();
  return Object.freeze(value.map((input, index) => parseRemoteWriteConfig(input, index, names, identities)));
}
