import { DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES, parseByteSize, type PrometheusConfig } from '../config/index.js';
import type { RelabelConfig } from '../relabeling/index.js';
import { formatConfigBytes, formatConfigDuration } from './http-config-format.js';

function normalizedConfigKey(key: string): string {
  return key.replaceAll(/[_-]/gu, '').toLowerCase();
}

function configKeyWords(key: string): string {
  return key
    .replaceAll(/([A-Z]+)([A-Z][a-z])/gu, '$1_$2')
    .replaceAll(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replaceAll(/[_-]+/gu, '_')
    .toLowerCase();
}

function isConfigSecretKey(key: string, urlParameter = false): boolean {
  const normalizedKey = configKeyWords(key);
  return /(?:^|_)(?:password|passwd|passphrase|token|secret|credentials?|authorization|signature)(?:_file(?:_path)?|_path)?$/u.test(normalizedKey)
    || /(?:^|_)key(?:_file(?:_path)?|_path|_id)?$/u.test(normalizedKey)
    || /^(?:cert|ca)(?:_file(?:_path)?|_path)?$/u.test(normalizedKey)
    || (urlParameter && /^(?:auth|sig)$/u.test(normalizedKey));
}

function isConfigUrlKey(key: string): boolean {
  const normalizedKey = configKeyWords(key);
  return /(?:^|_)(?:url|uri|endpoint|servers?)$/u.test(normalizedKey) || normalizedKey === 'metrics_path';
}

function redactConfigQueryParameters(value: string): string {
  const queryStart = value.indexOf('?');
  if (queryStart < 0) {return value;}
  const fragmentStart = value.indexOf('#', queryStart);
  const queryEnd = fragmentStart < 0 ? value.length : fragmentStart;
  const parameters = new URLSearchParams(value.slice(queryStart + 1, queryEnd));
  const redactedParameters = new URLSearchParams();
  let redacted = false;
  for (const [name, parameterValue] of parameters) {
    if (isConfigSecretKey(name, true)) {
      redactedParameters.append(name, '[REDACTED]');
      redacted = true;
    } else {
      redactedParameters.append(name, parameterValue);
    }
  }
  if (!redacted) {return value;}
  return value.slice(0, queryStart + 1)
    + redactedParameters.toString()
    + (fragmentStart < 0 ? '' : value.slice(fragmentStart));
}

function redactConfigUrl(value: string): string {
  const queryRedactedValue = redactConfigQueryParameters(value);
  let url: URL;
  try {
    url = new URL(queryRedactedValue);
  } catch {
    return queryRedactedValue;
  }
  if (!url.username && !url.password) {return queryRedactedValue;}
  url.username = '[REDACTED]';
  url.password = '[REDACTED]';
  return url.toString();
}

export function redactConfigSecrets(value: unknown, key = ''): unknown {
  const normalizedKey = normalizedConfigKey(key);
  if (isConfigSecretKey(key)) {
    return '[REDACTED]';
  }
  if (normalizedKey === 'headers' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return Object.fromEntries(Object.keys(value).map((header) => [header, '[REDACTED]']));
  }
  if (normalizedKey === 'httpheaders' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([header, configuration]) => {
      if (typeof configuration !== 'object' || configuration === null || Array.isArray(configuration)) {
        return [header, '[REDACTED]'];
      }
      const record = configuration as Record<string, unknown>;
      return [header, Object.fromEntries(Object.entries(record).map(([field, entries]) => [
        field,
        field === 'files' || !Array.isArray(entries) ? entries : entries.map(() => '[REDACTED]'),
      ]))];
    }));
  }
  if (normalizedKey === 'proxyconnectheader' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([header, entries]) => [
      header,
      Array.isArray(entries) ? entries.map(() => '[REDACTED]') : '[REDACTED]',
    ]));
  }
  if (isConfigUrlKey(key) && typeof value === 'string') {
    return redactConfigUrl(value);
  }
  if (Array.isArray(value)) {return value.map((item) => redactConfigSecrets(item, key));}
  if (typeof value !== 'object' || value === null) {return value;}
  return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [
    childKey,
    redactConfigSecrets(childValue, childKey),
  ]));
}

function configSourceRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function normalizedScrapeConfigSource(
  job: PrometheusConfig['scrapeConfigs'][number],
  source: unknown,
): Record<string, unknown> {
  const sourceJob = configSourceRecord(source);
  const result = { ...sourceJob };
  const setIfActive = (name: string, value: unknown, active: boolean): void => {
    if (active) {result[name] = value;}
    else {delete result[name];}
  };

  Object.assign(result, {
    job_name: job.jobName,
    scrape_interval: formatConfigDuration(job.scrapeIntervalMs),
    scrape_timeout: formatConfigDuration(job.scrapeTimeoutMs),
    metrics_path: job.metricsPath,
    scheme: job.scheme,
    honor_timestamps: job.honorTimestamps,
    enable_compression: job.enableCompression,
    scrape_protocols: job.scrapeProtocols,
    metric_name_validation_scheme: job.metricNameValidationScheme,
    metric_name_escaping_scheme: job.metricNameEscapingScheme,
  });
  setIfActive('honor_labels', job.honorLabels, job.honorLabels);
  setIfActive('track_timestamps_staleness', job.trackTimestampsStaleness, job.trackTimestampsStaleness);
  result.extra_scrape_metrics = job.extraScrapeMetrics;
  result.scrape_native_histograms = job.scrapeNativeHistograms;
  result.convert_classic_histograms_to_nhcb = job.convertClassicHistogramsToNHCB;
  result.always_scrape_classic_histograms = job.alwaysScrapeClassicHistograms;
  setIfActive('body_size_limit', formatConfigBytes(job.bodySizeLimitBytes), job.bodySizeLimitBytes > 0);
  setIfActive('sample_limit', job.sampleLimit, job.sampleLimit > 0);
  setIfActive('target_limit', job.targetLimit, job.targetLimit > 0);
  setIfActive('keep_dropped_targets', job.keepDroppedTargets, job.keepDroppedTargets > 0);
  setIfActive('label_limit', job.labelLimit, job.labelLimit > 0);
  setIfActive('label_name_length_limit', job.labelNameLengthLimit, job.labelNameLengthLimit > 0);
  setIfActive('label_value_length_limit', job.labelValueLengthLimit, job.labelValueLengthLimit > 0);
  setIfActive('native_histogram_bucket_limit', job.nativeHistogramBucketLimit, job.nativeHistogramBucketLimit > 0);
  setIfActive('native_histogram_min_bucket_factor', job.nativeHistogramMinBucketFactor, job.nativeHistogramMinBucketFactor > 0);
  if (job.scrapeFailureLogFile) {result.scrape_failure_log_file = job.scrapeFailureLogFile;}
  else {delete result.scrape_failure_log_file;}
  if (job.fallbackScrapeProtocol !== undefined) {result.fallback_scrape_protocol = job.fallbackScrapeProtocol;}
  else {delete result.fallback_scrape_protocol;}
  if (job.params !== undefined && Object.keys(job.params).length > 0) {result.params = job.params;}
  else {delete result.params;}
  if (job.staticConfigs.length > 0) {
    result.static_configs = job.staticConfigs.map((config) => ({
      targets: config.targets,
      ...(Object.keys(config.labels).length === 0 ? {} : { labels: config.labels }),
    }));
  } else {
    delete result.static_configs;
  }
  if (job.relabelConfigs.length > 0) {
    result.relabel_configs = job.relabelConfigs.map(relabelConfigToApi);
  } else {
    delete result.relabel_configs;
  }
  if (job.metricRelabelConfigs.length > 0) {
    result.metric_relabel_configs = job.metricRelabelConfigs.map(relabelConfigToApi);
  } else {
    delete result.metric_relabel_configs;
  }
  return result;
}

function normalizedRemoteWriteConfigSource(
  config: PrometheusConfig['remoteWriteConfigs'][number],
  source: unknown,
): Record<string, unknown> {
  const result = { ...configSourceRecord(source) };
  Object.assign(result, {
    url: config.url,
    remote_timeout: formatConfigDuration(config.timeoutMs),
    protobuf_message: config.protobufMessage,
    mode: config.mode,
    send_exemplars: config.sendExemplars,
    send_native_histograms: config.sendNativeHistograms,
    convert_nhcb_to_classic: config.convertNHCBToClassic ?? false,
    metadata_config: {
      ...configSourceRecord(result.metadata_config),
      send: config.sendMetadata,
    },
    queue_config: {
      ...configSourceRecord(result.queue_config),
      capacity: config.queueConfig.capacity,
      max_memory_bytes: config.queueConfig.maxMemoryBytes ?? DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES,
      max_disk_bytes: config.queueConfig.maxDiskBytes,
      max_samples_per_send: config.queueConfig.maxSamplesPerSend,
      min_backoff: formatConfigDuration(config.queueConfig.minBackoffMs),
      max_backoff: formatConfigDuration(config.queueConfig.maxBackoffMs),
    },
  });
  if (config.name === undefined) {delete result.name;}
  else {result.name = config.name;}
  if (Object.keys(config.headers).length > 0) {result.headers = config.headers;}
  else {delete result.headers;}
  if (config.writeRelabelConfigs.length > 0) {
    result.write_relabel_configs = config.writeRelabelConfigs.map(relabelConfigToApi);
  } else {
    delete result.write_relabel_configs;
  }
  return result;
}

function normalizedRemoteReadConfigSource(
  config: PrometheusConfig['remoteReadConfigs'][number],
  source: unknown,
): Record<string, unknown> {
  const result = { ...configSourceRecord(source) };
  Object.assign(result, {
    url: config.url,
    remote_timeout: formatConfigDuration(config.timeoutMs),
    read_recent: config.readRecent,
    filter_external_labels: config.filterExternalLabels,
  });
  if (config.name === undefined) {delete result.name;}
  else {result.name = config.name;}
  if (Object.keys(config.requiredMatchers).length > 0) {result.required_matchers = config.requiredMatchers;}
  else {delete result.required_matchers;}
  if (Object.keys(config.headers).length > 0) {result.headers = config.headers;}
  else {delete result.headers;}
  return result;
}

function normalizedAlertmanagerConfigSource(
  config: PrometheusConfig['alertmanagerConfigs'][number],
  source: unknown,
): Record<string, unknown> {
  const result = { ...configSourceRecord(source) };
  Object.assign(result, {
    api_version: config.apiVersion,
    path_prefix: config.pathPrefix,
    scheme: config.scheme,
    timeout: formatConfigDuration(config.timeoutMs),
  });
  if (config.staticConfigs.length > 0) {
    result.static_configs = config.staticConfigs.map((staticConfig) => ({
      targets: staticConfig.targets,
      ...(Object.keys(staticConfig.labels).length === 0 ? {} : { labels: staticConfig.labels }),
    }));
  } else {
    delete result.static_configs;
  }
  if (config.relabelConfigs.length > 0) {
    result.relabel_configs = config.relabelConfigs.map(relabelConfigToApi);
  } else {
    delete result.relabel_configs;
  }
  return result;
}

function normalizedTracingTlsConfigSource(
  config: NonNullable<PrometheusConfig['tracing']['tlsConfig']>,
  source: unknown,
): Record<string, unknown> {
  const result = { ...configSourceRecord(source) };
  const setOptional = (name: string, value: string | undefined): void => {
    if (value === undefined) {delete result[name];}
    else {result[name] = value;}
  };
  setOptional('ca', config.ca);
  setOptional('ca_file', config.caFile);
  setOptional('cert', config.cert);
  setOptional('cert_file', config.certFile);
  setOptional('key', config.key);
  setOptional('key_file', config.keyFile);
  setOptional('server_name', config.serverName);
  setOptional('min_version', config.minVersion);
  setOptional('max_version', config.maxVersion);
  result.insecure_skip_verify = config.insecureSkipVerify;
  return result;
}

function normalizedTracingConfigSource(config: PrometheusConfig['tracing'], source: unknown): Record<string, unknown> {
  const result = { ...configSourceRecord(source) };
  Object.assign(result, {
    client_type: config.clientType,
    endpoint: config.endpoint,
    sampling_fraction: config.samplingFraction,
    insecure: config.insecure,
    headers: config.headers,
    timeout: formatConfigDuration(config.timeoutMs),
  });
  if (config.compression === undefined) {delete result.compression;}
  else {result.compression = config.compression;}
  if (config.tlsConfig === undefined) {delete result.tls_config;}
  else {result.tls_config = normalizedTracingTlsConfigSource(config.tlsConfig, result.tls_config);}
  return result;
}

function normalizedOtlpConfigSource(config: PrometheusConfig['otlp'], source: unknown): Record<string, unknown> {
  return {
    ...configSourceRecord(source),
    translation_strategy: config.translationStrategy,
    promote_resource_attributes: config.promoteResourceAttributes,
    promote_all_resource_attributes: config.promoteAllResourceAttributes,
    ignore_resource_attributes: config.ignoreResourceAttributes,
    keep_identifying_resource_attributes: config.keepIdentifyingResourceAttributes,
    convert_histograms_to_nhcb: config.convertHistogramsToNHCB,
    promote_scope_metadata: config.promoteScopeMetadata,
    label_name_underscore_sanitization: config.labelNameUnderscoreSanitization,
    label_name_preserve_multiple_underscores: config.labelNamePreserveMultipleUnderscores,
  };
}

export function normalizedPrometheusConfigSource(
  config: PrometheusConfig,
  source: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const result = source === undefined ? {} : structuredClone(source) as Record<string, unknown>;
  result.global = normalizeGlobalConfig(config, result.global);
  result.storage = normalizeStorageConfig(config, result.storage);
  normalizeFileConfigs(result, config);
  normalizeScrapeConfigs(result, config, source);
  normalizeRemoteConfigs(result, config);
  normalizeAlertingConfig(result, config);
  result.tracing = normalizedTracingConfigSource(config.tracing, result.tracing);
  result.otlp = normalizedOtlpConfigSource(config.otlp, result.otlp);
  return result;
}

function normalizeGlobalConfig(config: PrometheusConfig, source: unknown): Record<string, unknown> {
  const sourceGlobal = configSourceRecord(source);
  const requestedScheme = sourceGlobal.metric_name_escaping_scheme;
  let metricNameEscapingScheme = 'allow-utf-8';
  if (typeof requestedScheme === 'string') {metricNameEscapingScheme = requestedScheme;}
  else if (config.metricNameValidationScheme === 'legacy') {metricNameEscapingScheme = 'underscores';}
  const global: Record<string, unknown> = {
    ...sourceGlobal,
    scrape_interval: formatConfigDuration(config.scrapeIntervalMs),
    scrape_timeout: formatConfigDuration(config.scrapeTimeoutMs),
    evaluation_interval: formatConfigDuration(config.evaluationIntervalMs),
    metric_name_validation_scheme: config.metricNameValidationScheme,
    metric_name_escaping_scheme: metricNameEscapingScheme,
    scrape_native_histograms: sourceGlobal.scrape_native_histograms ?? false,
    extra_scrape_metrics: config.extraScrapeMetrics,
    ...(Object.keys(config.externalLabels).length === 0 ? {} : { external_labels: config.externalLabels }),
    ...(config.ruleQueryOffsetMs === 0 ? {} : { rule_query_offset: formatConfigDuration(config.ruleQueryOffsetMs) }),
    ...(config.queryMaxSeries === 0 ? {} : { query_max_series: config.queryMaxSeries }),
    ...(config.queryMaxSamplesRead === 0 ? {} : { query_max_samples_read: config.queryMaxSamplesRead }),
    ...(config.queryMaxDurationMs === undefined || config.queryMaxDurationMs === 0
      ? {}
      : { query_max_duration: formatConfigDuration(config.queryMaxDurationMs) }),
    ...(config.queryLogFile ? { query_log_file: config.queryLogFile } : {}),
    ...(config.scrapeFailureLogFile ? { scrape_failure_log_file: config.scrapeFailureLogFile } : {}),
  };
  clearDefaultGlobalOptions(global, config);
  return global;
}

function clearDefaultGlobalOptions(global: Record<string, unknown>, config: PrometheusConfig): void {
  if (Object.keys(config.externalLabels).length === 0) {delete global.external_labels;}
  if (config.ruleQueryOffsetMs === 0) {delete global.rule_query_offset;}
  if (config.queryMaxSeries === 0) {delete global.query_max_series;}
  if (config.queryMaxSamplesRead === 0) {delete global.query_max_samples_read;}
  if (config.queryMaxDurationMs === undefined || config.queryMaxDurationMs === 0) {delete global.query_max_duration;}
  if (!config.queryLogFile) {delete global.query_log_file;}
  if (!config.scrapeFailureLogFile) {delete global.scrape_failure_log_file;}
  if (global.always_scrape_classic_histograms === false) {delete global.always_scrape_classic_histograms;}
  if (global.convert_classic_histograms_to_nhcb === false) {delete global.convert_classic_histograms_to_nhcb;}
  clearZeroGlobalLimits(global);
  clearZeroBodySizeLimit(global);
}

function clearZeroGlobalLimits(global: Record<string, unknown>): void {
  for (const name of [
    'sample_limit', 'target_limit', 'label_limit', 'label_name_length_limit', 'label_value_length_limit',
    'keep_dropped_targets',
  ]) {
    if (global[name] === 0) {delete global[name];}
  }
}

function clearZeroBodySizeLimit(global: Record<string, unknown>): void {
  const limit = global.body_size_limit;
  if (typeof limit === 'string' && parseByteSize(limit, 'global.body_size_limit') === 0) {
    delete global.body_size_limit;
  }
}

function normalizeStorageConfig(config: PrometheusConfig, source: unknown): Record<string, unknown> {
  const sourceStorage = configSourceRecord(source);
  const sourceTsdb = configSourceRecord(sourceStorage.tsdb);
  const retention = normalizeRetentionConfig(config, sourceTsdb.retention);
  const tsdb = normalizeTsdbConfig(config, sourceTsdb, retention);
  return {
    ...sourceStorage,
    tsdb,
    exemplars: {
      ...configSourceRecord(sourceStorage.exemplars),
      max_exemplars: config.maxExemplars,
    },
  };
}

function normalizeRetentionConfig(config: PrometheusConfig, source: unknown): Record<string, unknown> {
  const retention = {
    ...configSourceRecord(source),
    time: formatConfigDuration(config.retentionTimeMs),
    ...(config.retentionSizeBytes === undefined || config.retentionSizeBytes === 0
      ? {}
      : { size: formatConfigBytes(config.retentionSizeBytes) }),
  };
  if (config.retentionSizeBytes === undefined || config.retentionSizeBytes === 0) {delete retention.size;}
  return retention;
}

function normalizeTsdbConfig(
  config: PrometheusConfig,
  source: Record<string, unknown>,
  retention: Record<string, unknown>,
): Record<string, unknown> {
  const tsdb = {
    ...source,
    retention,
    ...(config.outOfOrderTimeWindowMs === 0
      ? {}
      : { out_of_order_time_window: formatConfigDuration(config.outOfOrderTimeWindowMs) }),
  };
  if (config.outOfOrderTimeWindowMs === 0) {delete tsdb.out_of_order_time_window;}
  return tsdb;
}

function normalizeFileConfigs(result: Record<string, unknown>, config: PrometheusConfig): void {
  if (config.ruleFiles.length > 0) {result.rule_files = config.ruleFiles;}
  else {delete result.rule_files;}
  if (config.scrapeConfigFiles.length > 0) {result.scrape_config_files = config.scrapeConfigFiles;}
  else {delete result.scrape_config_files;}
}

function normalizeScrapeConfigs(
  result: Record<string, unknown>,
  config: PrometheusConfig,
  source: Readonly<Record<string, unknown>> | undefined,
): void {
  if (source !== undefined) {
    const sourceJobs = Array.isArray(result.scrape_configs) ? result.scrape_configs : [];
    result.scrape_configs = sourceJobs.map((sourceJob) => {
      const name = configSourceRecord(sourceJob).job_name;
      const job = config.scrapeConfigs.find((candidate) => candidate.jobName === name);
      return job === undefined ? sourceJob : normalizedScrapeConfigSource(job, sourceJob);
    });
  } else if (config.scrapeConfigs.length > 0) {
    result.scrape_configs = config.scrapeConfigs.map((job) => normalizedScrapeConfigSource(job, undefined));
  }
}

function normalizeRemoteConfigs(result: Record<string, unknown>, config: PrometheusConfig): void {
  normalizeRemoteWriteConfigs(result, config);
  normalizeRemoteReadConfigs(result, config);
}

function normalizeRemoteWriteConfigs(result: Record<string, unknown>, config: PrometheusConfig): void {
  const sourceConfigs = Array.isArray(result.remote_write) ? result.remote_write : [];
  if (config.remoteWriteConfigs.length > 0) {
    result.remote_write = config.remoteWriteConfigs.map((remoteConfig, index) => (
      normalizedRemoteWriteConfigSource(remoteConfig, sourceConfigs[index])
    ));
  } else {
    delete result.remote_write;
  }
}

function normalizeRemoteReadConfigs(result: Record<string, unknown>, config: PrometheusConfig): void {
  const sourceConfigs = Array.isArray(result.remote_read) ? result.remote_read : [];
  if (config.remoteReadConfigs.length > 0) {
    result.remote_read = config.remoteReadConfigs.map((remoteConfig, index) => (
      normalizedRemoteReadConfigSource(remoteConfig, sourceConfigs[index])
    ));
  } else {
    delete result.remote_read;
  }
}

function normalizeAlertingConfig(result: Record<string, unknown>, config: PrometheusConfig): void {
  const alerting = { ...configSourceRecord(result.alerting) };
  normalizeAlertmanagerConfigs(alerting, config);
  if (config.alertRelabelConfigs.length > 0) {
    alerting.alert_relabel_configs = config.alertRelabelConfigs.map(relabelConfigToApi);
  } else {
    delete alerting.alert_relabel_configs;
  }
  if (Object.keys(alerting).length > 0) {result.alerting = alerting;}
  else {delete result.alerting;}
}

function normalizeAlertmanagerConfigs(alerting: Record<string, unknown>, config: PrometheusConfig): void {
  const sourceConfigs = Array.isArray(alerting.alertmanagers) ? alerting.alertmanagers : [];
  if (config.alertmanagerConfigs.length > 0) {
    alerting.alertmanagers = config.alertmanagerConfigs.map((alertmanager, index) => (
      normalizedAlertmanagerConfigSource(alertmanager, sourceConfigs[index])
    ));
  } else {
    delete alerting.alertmanagers;
  }
}

export function relabelConfigToApi(rule: RelabelConfig): Readonly<Record<string, unknown>> {
  return {
    action: rule.action,
    regex: rule.regex,
    replacement: rule.replacement,
    separator: rule.separator,
    ...(rule.sourceLabels.length === 0 ? {} : { source_labels: rule.sourceLabels }),
    ...(rule.targetLabel === undefined ? {} : { target_label: rule.targetLabel }),
    ...(rule.modulus === undefined ? {} : { modulus: rule.modulus }),
  };
}

