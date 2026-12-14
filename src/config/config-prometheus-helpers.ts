import { parseRelabelConfigs } from '../relabeling/index.js';
import { validateLabelName } from '../model/labels.js';
import { parseDuration } from '../util/duration.js';
import { type PrometheusConfigOptions, type ScrapeProtocol, supportedScrapeProtocols, defaultScrapeProtocols, startTimestampScrapeProtocols } from './config-discovery-types.js';
import { type ScrapeConfig, type PrometheusConfig } from './config-runtime-types.js';
import { defaultConfig } from './config-source-state.js';
import {
  asRecord,
  asString,
  asBoolean,
  parseLabelMap,
  rejectUnsupportedKeys,
  parseScrapeParams,
  parseScrapeProtocolList,
  parseScrapeProtocol,
  parseMetricNameValidationScheme,
  defaultMetricNameEscapingScheme,
  parseMetricNameEscapingScheme,
  parseByteSize,
  parseNonNegativeLimit,
  parseNonNegativeFloat,
} from './config-basic-parsers.js';
import { httpClientConfigKeys, inlineHttpClientConfigFields, parseHttpClientConfigFromRecord } from './config-http-parsers.js';
import { parseStaticConfigs } from './config-static-discovery-parsers.js';
import { parseServiceDiscoveryConfigs, serviceDiscoveryConfigKeys } from './config-consul-kubernetes-parsers.js';

type ConfigSections = Readonly<{
  root: Record<string, unknown>;
  global: Record<string, unknown>;
  storage: Record<string, unknown>;
  tsdb: Record<string, unknown>;
  retention: Record<string, unknown>;
  exemplars: Record<string, unknown>;
  alerting: Record<string, unknown>;
}>;

type GlobalSettings = Readonly<{
  globalScrapeNativeHistograms: boolean;
  globalAlwaysScrapeClassicHistograms: boolean;
  globalConvertClassicHistogramsToNHCB: boolean;
  globalExtraScrapeMetrics: boolean;
  globalScrapeProtocols: readonly ScrapeProtocol[] | undefined;
  globalMetricNameValidationScheme: ReturnType<typeof parseMetricNameValidationScheme>;
  globalMetricNameEscapingScheme: ReturnType<typeof parseMetricNameEscapingScheme>;
  globalBodySizeLimitBytes: number;
  globalSampleLimit: number;
  globalTargetLimit: number;
  globalKeepDroppedTargets: number;
  globalLabelLimit: number;
  globalLabelNameLengthLimit: number;
  globalLabelValueLengthLimit: number;
  scrapeIntervalMs: number;
  scrapeTimeoutMs: number;
  evaluationIntervalMs: number;
  ruleQueryOffsetMs: number;
  queryMaxSeries: number;
  queryMaxSamplesRead: number;
  queryMaxDurationMs: number | undefined;
  queryLogFile: string | undefined;
  scrapeFailureLogFile: string | undefined;
}>;

type StorageSettings = Pick<
  PrometheusConfig,
  'retentionTimeMs' | 'retentionSizeBytes' | 'outOfOrderTimeWindowMs' | 'maxExemplars'
>;

type ScrapeProtocolSettings = Pick<
  ScrapeConfig,
  'scrapeProtocols' | 'scrapeProtocolsWithNativeHistograms' | 'scrapeProtocolsWithoutNativeHistograms' | 'fallbackScrapeProtocol'
>;

type ScrapeMetricNameSettings = Pick<ScrapeConfig, 'metricNameValidationScheme' | 'metricNameEscapingScheme'>;

export function parseConfigSections(input: unknown): ConfigSections {
  const root = asRecord(input, 'Prometheus configuration');
  rejectUnsupportedKeys(root, [
    'global', 'rule_files', 'scrape_config_files', 'scrape_configs', 'alerting',
    'remote_write', 'remote_read', 'tracing', 'otlp', 'storage',
  ], 'Prometheus configuration');
  const global = root.global === undefined ? {} : asRecord(root.global, 'global');
  const storage = root.storage === undefined ? {} : asRecord(root.storage, 'storage');
  rejectUnsupportedKeys(storage, ['tsdb', 'exemplars'], 'storage');
  const tsdb = storage.tsdb === undefined ? {} : asRecord(storage.tsdb, 'storage.tsdb');
  rejectUnsupportedKeys(tsdb, ['retention', 'out_of_order_time_window'], 'storage.tsdb');
  const retention = tsdb.retention === undefined ? {} : asRecord(tsdb.retention, 'storage.tsdb.retention');
  rejectUnsupportedKeys(retention, ['time', 'size'], 'storage.tsdb.retention');
  const exemplars = storage.exemplars === undefined ? {} : asRecord(storage.exemplars, 'storage.exemplars');
  rejectUnsupportedKeys(exemplars, ['max_exemplars'], 'storage.exemplars');
  const alerting = root.alerting === undefined ? {} : asRecord(root.alerting, 'alerting');
  rejectUnsupportedKeys(alerting, ['alertmanagers', 'alert_relabel_configs'], 'alerting');
  return { root, global, storage, tsdb, retention, exemplars, alerting };
}

export function parseGlobalSettings(
  global: Record<string, unknown>,
  options: PrometheusConfigOptions,
): GlobalSettings {
  rejectUnsupportedKeys(global, [
    'scrape_interval', 'scrape_timeout', 'evaluation_interval', 'rule_query_offset', 'external_labels',
    'query_log_file', 'scrape_failure_log_file', 'body_size_limit', 'sample_limit', 'target_limit',
    'keep_dropped_targets', 'label_limit', 'label_name_length_limit', 'label_value_length_limit',
    'extra_scrape_metrics', 'scrape_native_histograms', 'always_scrape_classic_histograms',
    'convert_classic_histograms_to_nhcb', 'scrape_protocols', 'metric_name_validation_scheme',
    'metric_name_escaping_scheme', 'query_max_series', 'query_max_samples_read', 'query_max_duration',
  ], 'global');
  const globalScrapeNativeHistograms = asBoolean(global.scrape_native_histograms, false, 'global.scrape_native_histograms');
  const globalAlwaysScrapeClassicHistograms = asBoolean(
    global.always_scrape_classic_histograms,
    false,
    'global.always_scrape_classic_histograms',
  );
  const globalConvertClassicHistogramsToNHCB = asBoolean(
    global.convert_classic_histograms_to_nhcb,
    false,
    'global.convert_classic_histograms_to_nhcb',
  );
  const globalExtraScrapeMetrics = asBoolean(global.extra_scrape_metrics, false, 'global.extra_scrape_metrics');
  const globalScrapeProtocols = parseScrapeProtocolList(global.scrape_protocols, 'global.scrape_protocols', options.enableOpenMetrics2);
  const globalMetricNameValidationScheme = parseMetricNameValidationScheme(
    global.metric_name_validation_scheme,
    'global.metric_name_validation_scheme',
  );
  const globalMetricNameEscapingScheme = parseMetricNameEscapingScheme(
    global.metric_name_escaping_scheme,
    'global.metric_name_escaping_scheme',
    defaultMetricNameEscapingScheme(globalMetricNameValidationScheme),
  );
  validateMetricNameSettings(globalMetricNameValidationScheme, globalMetricNameEscapingScheme);
  const globalBodySizeLimitBytes = global.body_size_limit === undefined
    ? 0
    : parseByteSize(global.body_size_limit, 'global.body_size_limit');
  const globalSampleLimit = parseNonNegativeLimit(global.sample_limit, 0, 'global.sample_limit');
  const globalTargetLimit = parseNonNegativeLimit(global.target_limit, 0, 'global.target_limit');
  const globalKeepDroppedTargets = parseNonNegativeLimit(global.keep_dropped_targets, 0, 'global.keep_dropped_targets');
  const globalLabelLimit = parseNonNegativeLimit(global.label_limit, 0, 'global.label_limit');
  const globalLabelNameLengthLimit = parseNonNegativeLimit(global.label_name_length_limit, 0, 'global.label_name_length_limit');
  const globalLabelValueLengthLimit = parseNonNegativeLimit(global.label_value_length_limit, 0, 'global.label_value_length_limit');
  const scrapeIntervalMs = parseInterval(global.scrape_interval, defaultConfig.scrapeIntervalMs, 'global.scrape_interval');
  // Like Prometheus, an unset timeout is the default timeout clamped to the scrape interval.
  const scrapeTimeoutMs = parseInterval(
    global.scrape_timeout,
    Math.min(defaultConfig.scrapeTimeoutMs, scrapeIntervalMs),
    'global.scrape_timeout',
  );
  const evaluationIntervalMs = parseInterval(global.evaluation_interval, defaultConfig.evaluationIntervalMs, 'global.evaluation_interval');
  const ruleQueryOffsetMs = global.rule_query_offset === undefined
    ? defaultConfig.ruleQueryOffsetMs
    : parseDuration(asString(global.rule_query_offset, 'global.rule_query_offset'));
  const queryMaxSeries = parseNonNegativeLimit(global.query_max_series, 0, 'global.query_max_series');
  const queryMaxSamplesRead = parseNonNegativeLimit(global.query_max_samples_read, 0, 'global.query_max_samples_read');
  const queryMaxDurationMs = parseOptionalDuration(global.query_max_duration, 'global.query_max_duration');
  const queryLogFile = parseOptionalString(global.query_log_file, 'global.query_log_file');
  const scrapeFailureLogFile = parseOptionalString(global.scrape_failure_log_file, 'global.scrape_failure_log_file');
  validateIntervals(scrapeIntervalMs, scrapeTimeoutMs, evaluationIntervalMs);
  return {
    globalScrapeNativeHistograms,
    globalAlwaysScrapeClassicHistograms,
    globalConvertClassicHistogramsToNHCB,
    globalExtraScrapeMetrics,
    globalScrapeProtocols,
    globalMetricNameValidationScheme,
    globalMetricNameEscapingScheme,
    globalBodySizeLimitBytes,
    globalSampleLimit,
    globalTargetLimit,
    globalKeepDroppedTargets,
    globalLabelLimit,
    globalLabelNameLengthLimit,
    globalLabelValueLengthLimit,
    scrapeIntervalMs,
    scrapeTimeoutMs,
    evaluationIntervalMs,
    ruleQueryOffsetMs,
    queryMaxSeries,
    queryMaxSamplesRead,
    queryMaxDurationMs,
    queryLogFile,
    scrapeFailureLogFile,
  };
}

function parseInterval(value: unknown, fallback: number, context: string): number {
  return value === undefined ? fallback : parseDuration(asString(value, context));
}

function parseOptionalDuration(value: unknown, context: string): number | undefined {
  return value === undefined ? undefined : parseDuration(asString(value, context));
}

function parseOptionalString(value: unknown, context: string): string | undefined {
  return value === undefined ? undefined : asString(value, context);
}

function validateMetricNameSettings(
  validationScheme: GlobalSettings['globalMetricNameValidationScheme'],
  escapingScheme: GlobalSettings['globalMetricNameEscapingScheme'],
): void {
  if (validationScheme === 'legacy' && escapingScheme === 'allow-utf-8') {
    throw new TypeError('global.metric_name_escaping_scheme allow-utf-8 requires metric_name_validation_scheme utf8');
  }
}

function validateIntervals(scrapeIntervalMs: number, scrapeTimeoutMs: number, evaluationIntervalMs: number): void {
  if (scrapeIntervalMs <= 0 || scrapeTimeoutMs <= 0 || evaluationIntervalMs <= 0) {
    throw new RangeError('Prometheus intervals must be positive');
  }
  if (scrapeTimeoutMs > scrapeIntervalMs) {throw new RangeError('global.scrape_timeout must not exceed global.scrape_interval');}
}

export function parseStorageSettings(
  tsdb: Record<string, unknown>,
  retention: Record<string, unknown>,
  exemplars: Record<string, unknown>,
): StorageSettings {
  const retentionTimeMs = retention.time === undefined
    ? defaultConfig.retentionTimeMs
    : parseDuration(asString(retention.time, 'storage.tsdb.retention.time'));
  const retentionSizeBytes = retention.size === undefined
    ? defaultConfig.retentionSizeBytes!
    : parseByteSize(retention.size, 'storage.tsdb.retention.size');
  const outOfOrderTimeWindowMs = tsdb.out_of_order_time_window === undefined
    ? defaultConfig.outOfOrderTimeWindowMs
    : parseDuration(asString(tsdb.out_of_order_time_window, 'storage.tsdb.out_of_order_time_window'));
  const maxExemplars = exemplars.max_exemplars === undefined ? defaultConfig.maxExemplars : exemplars.max_exemplars;
  if (typeof maxExemplars !== 'number' || !Number.isSafeInteger(maxExemplars) || maxExemplars < 0) {
    throw new RangeError('storage.exemplars.max_exemplars must be a non-negative safe integer');
  }
  return { retentionTimeMs, retentionSizeBytes, outOfOrderTimeWindowMs, maxExemplars };
}

function parseScrapeProtocolSettings(
  record: Record<string, unknown>,
  jobName: string,
  globalSettings: GlobalSettings,
  scrapeNativeHistograms: boolean,
  options: PrometheusConfigOptions,
): ScrapeProtocolSettings {
  const configuredProtocols = parseScrapeProtocolList(
    record.scrape_protocols,
    `${jobName}.scrape_protocols`,
    options.enableOpenMetrics2,
  ) ?? globalSettings.globalScrapeProtocols;
  const fallback = options.preferStartTimestampProtocols ? startTimestampScrapeProtocols : defaultScrapeProtocols;
  const protocolsWithHistograms = configuredProtocols ?? (options.preferStartTimestampProtocols
    ? startTimestampScrapeProtocols
    : supportedScrapeProtocols);
  const protocolsWithoutHistograms = configuredProtocols ?? fallback;
  const scrapeProtocols = scrapeNativeHistograms ? protocolsWithHistograms : protocolsWithoutHistograms;
  const fallbackScrapeProtocol = parseScrapeProtocol(
    record.fallback_scrape_protocol,
    `${jobName}.fallback_scrape_protocol`,
    options.enableOpenMetrics2,
  );
  return {
    scrapeProtocols,
    scrapeProtocolsWithNativeHistograms: protocolsWithHistograms,
    scrapeProtocolsWithoutNativeHistograms: protocolsWithoutHistograms,
    ...(fallbackScrapeProtocol === undefined ? {} : { fallbackScrapeProtocol }),
  };
}

function parseScrapeMetricNameSettings(
  record: Record<string, unknown>,
  jobName: string,
  global: Record<string, unknown>,
  globalSettings: GlobalSettings,
): ScrapeMetricNameSettings {
  const metricNameValidationScheme = parseMetricNameValidationScheme(
    record.metric_name_validation_scheme ?? globalSettings.globalMetricNameValidationScheme,
    `${jobName}.metric_name_validation_scheme`,
  );
  const metricNameEscapingScheme = parseMetricNameEscapingScheme(
    record.metric_name_escaping_scheme,
    `${jobName}.metric_name_escaping_scheme`,
    record.metric_name_escaping_scheme === undefined && global.metric_name_escaping_scheme === undefined
      ? defaultMetricNameEscapingScheme(metricNameValidationScheme)
      : globalSettings.globalMetricNameEscapingScheme,
  );
  if (metricNameValidationScheme === 'legacy' && metricNameEscapingScheme === 'allow-utf-8') {
    throw new TypeError(`${jobName}.metric_name_escaping_scheme allow-utf-8 requires metric_name_validation_scheme utf8`);
  }
  return { metricNameValidationScheme, metricNameEscapingScheme };
}

function parseScrapeConfig(
  record: Record<string, unknown>,
  jobName: string,
  global: Record<string, unknown>,
  settings: GlobalSettings,
  options: PrometheusConfigOptions,
): ScrapeConfig {
  rejectUnsupportedKeys(record, [
    'job_name', 'scrape_interval', 'scrape_timeout', 'scrape_protocols',
    'fallback_scrape_protocol', 'body_size_limit', 'sample_limit', 'target_limit',
    'keep_dropped_targets', 'label_limit', 'label_name_length_limit', 'label_value_length_limit',
    'native_histogram_bucket_limit', 'native_histogram_min_bucket_factor', 'scheme', 'metrics_path',
    'params', 'honor_labels', 'honor_timestamps', 'track_timestamps_staleness', 'scrape_native_histograms',
    'convert_classic_histograms_to_nhcb', 'always_scrape_classic_histograms', 'extra_scrape_metrics',
    'enable_compression', 'metric_name_validation_scheme', 'metric_name_escaping_scheme',
    'scrape_failure_log_file', 'http_config', 'relabel_configs', 'metric_relabel_configs', 'static_configs',
    ...serviceDiscoveryConfigKeys,
    ...httpClientConfigKeys,
  ], `scrape_configs.${jobName}`);
  const interval = parseInterval(record.scrape_interval, settings.scrapeIntervalMs, `${jobName}.scrape_interval`);
  const timeout = parseInterval(record.scrape_timeout, Math.min(settings.scrapeTimeoutMs, interval), `${jobName}.scrape_timeout`);
  if (interval <= 0 || timeout <= 0 || timeout > interval) {
    throw new RangeError(`Scrape timeout for ${jobName} must be positive and no longer than its interval`);
  }
  const scheme = record.scheme ?? 'http';
  if (scheme !== 'http' && scheme !== 'https') {throw new TypeError(`${jobName}.scheme must be http or https`);}
  const metricsPath = record.metrics_path === undefined ? '/metrics' : asString(record.metrics_path, `${jobName}.metrics_path`);
  if (!metricsPath.startsWith('/')) {throw new TypeError(`${jobName}.metrics_path must start with '/'`);}
  const scrapeFailureLogFile = parseOptionalString(record.scrape_failure_log_file, `${jobName}.scrape_failure_log_file`);
  const extraScrapeMetrics = asBoolean(record.extra_scrape_metrics, settings.globalExtraScrapeMetrics, `${jobName}.extra_scrape_metrics`);
  const scrapeNativeHistograms = asBoolean(record.scrape_native_histograms, settings.globalScrapeNativeHistograms, `${jobName}.scrape_native_histograms`);
  const convertClassicHistogramsToNHCB = asBoolean(
    record.convert_classic_histograms_to_nhcb,
    settings.globalConvertClassicHistogramsToNHCB,
    `${jobName}.convert_classic_histograms_to_nhcb`,
  );
  const alwaysScrapeClassicHistograms = asBoolean(
    record.always_scrape_classic_histograms,
    settings.globalAlwaysScrapeClassicHistograms,
    `${jobName}.always_scrape_classic_histograms`,
  );
  const protocolSettings = parseScrapeProtocolSettings(record, jobName, settings, scrapeNativeHistograms, options);
  const metricNameSettings = parseScrapeMetricNameSettings(record, jobName, global, settings);
  return Object.freeze({
    jobName,
    ...(scrapeFailureLogFile === undefined ? {} : { scrapeFailureLogFile }),
    extraScrapeMetrics,
    scheme,
    metricsPath,
    params: parseScrapeParams(record.params, `${jobName}.params`),
    scrapeIntervalMs: interval,
    scrapeTimeoutMs: timeout,
    honorTimestamps: asBoolean(record.honor_timestamps, true, `${jobName}.honor_timestamps`),
    trackTimestampsStaleness: asBoolean(record.track_timestamps_staleness, false, `${jobName}.track_timestamps_staleness`),
    honorLabels: asBoolean(record.honor_labels, false, `${jobName}.honor_labels`),
    scrapeNativeHistograms,
    convertClassicHistogramsToNHCB,
    alwaysScrapeClassicHistograms,
    nativeHistogramBucketLimit: parseNonNegativeLimit(record.native_histogram_bucket_limit, 0, `${jobName}.native_histogram_bucket_limit`),
    nativeHistogramMinBucketFactor: parseNonNegativeFloat(record.native_histogram_min_bucket_factor, 0, `${jobName}.native_histogram_min_bucket_factor`),
    ...protocolSettings,
    ...metricNameSettings,
    enableCompression: asBoolean(record.enable_compression, true, `${jobName}.enable_compression`),
    bodySizeLimitBytes: record.body_size_limit === undefined
      ? settings.globalBodySizeLimitBytes
      : parseByteSize(record.body_size_limit, `${jobName}.body_size_limit`),
    sampleLimit: parseNonNegativeLimit(record.sample_limit, settings.globalSampleLimit, `${jobName}.sample_limit`),
    targetLimit: parseNonNegativeLimit(record.target_limit, settings.globalTargetLimit, `${jobName}.target_limit`),
    keepDroppedTargets: parseNonNegativeLimit(record.keep_dropped_targets, settings.globalKeepDroppedTargets, `${jobName}.keep_dropped_targets`),
    labelLimit: parseNonNegativeLimit(record.label_limit, settings.globalLabelLimit, `${jobName}.label_limit`),
    labelNameLengthLimit: parseNonNegativeLimit(record.label_name_length_limit, settings.globalLabelNameLengthLimit, `${jobName}.label_name_length_limit`),
    labelValueLengthLimit: parseNonNegativeLimit(record.label_value_length_limit, settings.globalLabelValueLengthLimit, `${jobName}.label_value_length_limit`),
    ...(() => {
      const inlineHttpConfig = inlineHttpClientConfigFields(record);
      if (record.http_config !== undefined && Object.keys(inlineHttpConfig).length > 0) {
        throw new TypeError(`scrape_configs.${jobName}.http_config cannot be combined with top-level HTTP client settings`);
      }
      const httpConfig = parseHttpClientConfigFromRecord(
        record,
        inlineHttpConfig,
        `scrape_configs.${jobName}.http_config`,
        `scrape_configs.${jobName}`,
      );
      return httpConfig === undefined ? {} : { httpConfig };
    })(),
    relabelConfigs: parseRelabelConfigs(record.relabel_configs, `${jobName}.relabel_configs`),
    metricRelabelConfigs: parseRelabelConfigs(record.metric_relabel_configs, `${jobName}.metric_relabel_configs`),
    staticConfigs: parseStaticConfigs(record.static_configs, jobName),
    ...parseServiceDiscoveryConfigs(record, jobName),
  });
}

export function parseScrapeConfigs(
  value: unknown,
  global: Record<string, unknown>,
  settings: GlobalSettings,
  options: PrometheusConfigOptions,
  sourceByJob: Map<string, Readonly<Record<string, unknown>>>,
): readonly ScrapeConfig[] {
  const rawConfigs = value ?? [];
  if (!Array.isArray(rawConfigs)) {throw new TypeError('scrape_configs must be a sequence');}
  const jobs = new Set<string>();
  return rawConfigs.map((input, index) => {
    const record = asRecord(input, `scrape_configs[${index}]`);
    const jobName = asString(record.job_name, `scrape_configs[${index}].job_name`);
    if (jobs.has(jobName)) {throw new TypeError(`Duplicate scrape job name ${JSON.stringify(jobName)}`);}
    jobs.add(jobName);
    sourceByJob.set(jobName, structuredClone(record));
    return parseScrapeConfig(record, jobName, global, settings, options);
  });
}

export function parseStringList(value: unknown, key: 'rule_files' | 'scrape_config_files'): string[] {
  const rawFiles = value ?? [];
  if (!Array.isArray(rawFiles)) {throw new TypeError(`${key} must be a sequence`);}
  return rawFiles.map((file, index) => asString(file, `${key}[${index}]`));
}

export function parseGlobalExternalLabels(global: Record<string, unknown>, validationScheme: GlobalSettings['globalMetricNameValidationScheme']): Readonly<Record<string, string>> {
  const labels = parseLabelMap(global.external_labels, 'global.external_labels');
  for (const name of Object.keys(labels)) {validateLabelName(name, validationScheme);}
  return labels;
}
