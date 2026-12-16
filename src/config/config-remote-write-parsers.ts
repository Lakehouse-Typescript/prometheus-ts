import { parseRelabelConfigs } from '../relabeling/index.js';
import { validateLabelName } from '../model/labels.js';
import { parseDuration } from '../util/duration.js';
import {
  type RemoteWriteQueueConfig,
  type RemoteWriteConfig,
} from './config-runtime-types.js';
import {
  asRecord,
  asString,
  asBoolean,
  rejectUnsupportedKeys,
  optionalProperty,
} from './config-basic-parsers.js';
import {
  httpClientConfigKeys,
  inlineHttpClientConfigFields,
  parseHttpClientConfigFromRecord,
} from './config-http-parsers.js';

export const DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES = 16_777_216;
export const DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES = 67_108_864;

export const defaultRemoteWriteQueueConfig: RemoteWriteQueueConfig =
  Object.freeze({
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

export function parseRemoteWriteHeaders(
  value: unknown,
  context: string,
): Readonly<Record<string, string>> {
  if (value === undefined) {
    return Object.freeze({});
  }
  const record = asRecord(value, context);
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(record)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) {
      throw new TypeError(`${context} contains an invalid header name`);
    }
    if (typeof headerValue !== 'string' || /[\r\n]/u.test(headerValue)) {
      throw new TypeError(`${context}.${name} must be a header-safe string`);
    }
    const normalizedName = name.toLowerCase();
    if (
      [
        'content-type',
        'content-encoding',
        'content-length',
        'user-agent',
        'x-prometheus-remote-write-version',
      ].includes(normalizedName)
    ) {
      throw new TypeError(
        `${context}.${name} is set by the remote write protocol`,
      );
    }
    headers[name] = headerValue;
  }
  return Object.freeze(headers);
}

export function parseRemoteWriteQueueConfig(
  value: unknown,
  context: string,
): RemoteWriteQueueConfig {
  if (value === undefined) {
    return defaultRemoteWriteQueueConfig;
  }
  const record = asRecord(value, context);
  rejectUnsupportedKeys(
    record,
    [
      'min_shards',
      'max_shards',
      'retry_on_http_429',
      'capacity',
      'max_memory_bytes',
      'max_in_flight_bytes',
      'max_disk_bytes',
      'max_samples_per_send',
      'batch_send_deadline',
      'sample_age_limit',
      'shard_by_labels',
      'min_backoff',
      'max_backoff',
    ],
    context,
  );
  const integer = (key: string, fallback: number): number => {
    const candidate = record[key] ?? fallback;
    if (
      typeof candidate !== 'number' ||
      !Number.isSafeInteger(candidate) ||
      candidate <= 0
    ) {
      throw new RangeError(`${context}.${key} must be a positive safe integer`);
    }
    return candidate;
  };
  const duration = (key: string, fallback: number): number => {
    const milliseconds =
      record[key] === undefined
        ? fallback
        : parseDuration(asString(record[key], `${context}.${key}`));
    if (milliseconds <= 0) {
      throw new RangeError(`${context}.${key} must be positive`);
    }
    return milliseconds;
  };
  const nonNegativeDuration = (key: string, fallback: number): number => {
    const milliseconds =
      record[key] === undefined
        ? fallback
        : parseDuration(asString(record[key], `${context}.${key}`));
    if (milliseconds < 0) {
      throw new RangeError(`${context}.${key} must not be negative`);
    }
    return milliseconds;
  };
  const minBackoffMs = duration(
    'min_backoff',
    defaultRemoteWriteQueueConfig.minBackoffMs,
  );
  const maxBackoffMs = duration(
    'max_backoff',
    defaultRemoteWriteQueueConfig.maxBackoffMs,
  );
  if (minBackoffMs > maxBackoffMs) {
    throw new RangeError(`${context}.min_backoff must not exceed max_backoff`);
  }
  const maxShards = integer(
    'max_shards',
    defaultRemoteWriteQueueConfig.maxShards!,
  );
  if (maxShards > 256) {
    throw new RangeError(`${context}.max_shards must not exceed 256`);
  }
  const minShards = integer(
    'min_shards',
    defaultRemoteWriteQueueConfig.minShards!,
  );
  if (minShards > maxShards) {
    throw new RangeError(`${context}.min_shards must not exceed max_shards`);
  }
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
      throw new TypeError(
        `${context}` +
          '.shard_by_labels contains duplicate ' +
          'label name ' +
          `${JSON.stringify(name)}`,
      );
    }
    seenShardByLabels.add(name);
  }
  shardByLabels.sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)),
  );
  return Object.freeze({
    minShards,
    maxShards,
    retryOnHttp429: asBoolean(
      record.retry_on_http_429,
      defaultRemoteWriteQueueConfig.retryOnHttp429 ?? false,
      `${context}.retry_on_http_429`,
    ),
    capacity: integer('capacity', defaultRemoteWriteQueueConfig.capacity),
    maxMemoryBytes: integer(
      'max_memory_bytes',
      defaultRemoteWriteQueueConfig.maxMemoryBytes ??
        DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES,
    ),
    maxInFlightBytes: integer(
      'max_in_flight_bytes',
      defaultRemoteWriteQueueConfig.maxInFlightBytes ??
        DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES,
    ),
    maxDiskBytes: integer(
      'max_disk_bytes',
      defaultRemoteWriteQueueConfig.maxDiskBytes,
    ),
    maxSamplesPerSend: integer(
      'max_samples_per_send',
      defaultRemoteWriteQueueConfig.maxSamplesPerSend,
    ),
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
  const name =
    record.name === undefined
      ? undefined
      : asString(record.name, `${context}.name`);
  if (name !== undefined && names.has(name)) {
    throw new TypeError(`Duplicate remote write name ${JSON.stringify(name)}`);
  }
  if (name !== undefined) {
    names.add(name);
  }
  const url = new URL(asString(record.url, `${context}.url`));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`${context}.url must use http or https`);
  }
  if (url.username || url.password) {
    throw new TypeError(
      `${context}.url credentials must be configured with http_config`,
    );
  }
  const identity = name ?? url.toString();
  if (identities.has(identity)) {
    throw new TypeError(
      `Duplicate remote write queue identity ${JSON.stringify(identity)}`,
    );
  }
  identities.add(identity);
  return { ...optionalProperty('name', name), url };
}

function parseRemoteWriteSettings(
  record: Record<string, unknown>,
  context: string,
) {
  const timeoutMs =
    record.remote_timeout === undefined
      ? 30_000
      : parseDuration(
          asString(record.remote_timeout, `${context}.remote_timeout`),
        );
  if (timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError(
      `${context}` +
        '.remote_timeout must be positive and ' +
        'no more than 2147483647ms',
    );
  }
  const protobufMessageValue =
    record.protobuf_message ?? 'prometheus.WriteRequest';
  if (
    protobufMessageValue !== 'prometheus.WriteRequest' &&
    protobufMessageValue !== 'io.prometheus.write.v2.Request'
  ) {
    throw new TypeError(
      `${context}` +
        '.protobuf_message must be ' +
        'prometheus.WriteRequest or ' +
        'io.prometheus.write.v2.Request',
    );
  }
  const protobufMessage =
    protobufMessageValue as RemoteWriteConfig['protobufMessage'];
  const modeValue = record.mode ?? 'none';
  if (
    modeValue !== 'none' &&
    modeValue !== 'stateless' &&
    modeValue !== 'stateless-st'
  ) {
    throw new TypeError(
      `${context}.mode must be none, stateless, or stateless-st`,
    );
  }
  const mode = modeValue as RemoteWriteConfig['mode'];
  if (mode !== 'none' && protobufMessage !== 'io.prometheus.write.v2.Request') {
    throw new TypeError(
      `${context}` +
        '.mode ' +
        `${JSON.stringify(mode)}` +
        ' requires io.prometheus.write.v2.Reque' +
        'st',
    );
  }
  const sendNativeHistograms = asBoolean(
    record.send_native_histograms,
    mode !== 'none',
    `${context}.send_native_histograms`,
  );
  if (mode !== 'none' && !sendNativeHistograms) {
    throw new TypeError(
      `${context}` +
        '.send_native_histograms must be true ' +
        'for mode ' +
        `${JSON.stringify(mode)}`,
    );
  }
  const convertNHCBToClassic = asBoolean(
    record.convert_nhcb_to_classic,
    false,
    `${context}.convert_nhcb_to_classic`,
  );
  if (mode !== 'none' && convertNHCBToClassic) {
    throw new TypeError(
      `${context}` +
        '.convert_nhcb_to_classic cannot be ' +
        'enabled when remote_write mode is ' +
        `${JSON.stringify(mode)}`,
    );
  }
  const metadataConfig =
    record.metadata_config === undefined
      ? {}
      : asRecord(record.metadata_config, `${context}.metadata_config`);
  rejectUnsupportedKeys(metadataConfig, ['send'], `${context}.metadata_config`);
  const sendMetadata = asBoolean(
    metadataConfig.send,
    true,
    `${context}.metadata_config.send`,
  );
  if (mode !== 'none' && !sendMetadata) {
    throw new TypeError(
      `${context}` +
        '.metadata_config.send must be true for ' +
        'mode ' +
        `${JSON.stringify(mode)}`,
    );
  }
  return {
    timeoutMs,
    protobufMessage,
    mode,
    sendNativeHistograms,
    convertNHCBToClassic,
    sendMetadata,
  };
}

function parseRemoteWriteHttpConfig(
  record: Record<string, unknown>,
  context: string,
  protocol: string,
) {
  const directHttpConfig = inlineHttpClientConfigFields(record);
  if (
    record.http_config !== undefined &&
    Object.keys(directHttpConfig).length > 0
  ) {
    throw new TypeError(
      `${context}` +
        '.http_config cannot be combined with ' +
        'top-level HTTP client settings',
    );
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
  rejectUnsupportedKeys(
    record,
    [
      'name',
      'url',
      'remote_timeout',
      'protobuf_message',
      'mode',
      'send_exemplars',
      'send_native_histograms',
      'convert_nhcb_to_classic',
      'write_relabel_configs',
      'queue_config',
      'headers',
      'http_config',
      'metadata_config',
      ...httpClientConfigKeys,
    ],
    context,
  );
  const identity = parseRemoteWriteIdentity(record, context, names, identities);
  const settings = parseRemoteWriteSettings(record, context);
  const httpConfig = parseRemoteWriteHttpConfig(
    record,
    context,
    identity.url.protocol,
  );
  return Object.freeze({
    ...identity,
    url: identity.url.toString(),
    ...settings,
    sendExemplars: asBoolean(
      record.send_exemplars,
      false,
      `${context}.send_exemplars`,
    ),
    headers: parseRemoteWriteHeaders(record.headers, `${context}.headers`),
    ...optionalProperty('httpConfig', httpConfig),
    writeRelabelConfigs: parseRelabelConfigs(
      record.write_relabel_configs,
      `${context}.write_relabel_configs`,
    ),
    queueConfig: parseRemoteWriteQueueConfig(
      record.queue_config,
      `${context}.queue_config`,
    ),
  });
}

export function parseRemoteWriteConfigs(
  value: unknown,
): readonly RemoteWriteConfig[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError('remote_write must be a sequence');
  }
  const names = new Set<string>();
  const identities = new Set<string>();
  return Object.freeze(
    value.map((input, index) =>
      parseRemoteWriteConfig(input, index, names, identities),
    ),
  );
}
