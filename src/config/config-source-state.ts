import { type PrometheusConfig } from './config-runtime-types.js';

export const defaultConfig: PrometheusConfig = {
  scrapeIntervalMs: 60_000,
  scrapeTimeoutMs: 10_000,
  evaluationIntervalMs: 60_000,
  ruleQueryOffsetMs: 0,
  retentionTimeMs: 15 * 24 * 60 * 60 * 1_000,
  retentionSizeBytes: 0,
  queryMaxSeries: 0,
  queryMaxSamplesRead: 0,
  extraScrapeMetrics: false,
  outOfOrderTimeWindowMs: 0,
  maxExemplars: 100_000,
  metricNameValidationScheme: 'utf8',
  externalLabels: {},
  alertmanagerConfigs: [],
  remoteWriteConfigs: [],
  remoteReadConfigs: [],
  tracing: Object.freeze({
    clientType: 'grpc',
    endpoint: '',
    samplingFraction: 0,
    insecure: false,
    headers: Object.freeze({}),
    timeoutMs: 10_000,
  }),
  otlp: Object.freeze({
    translationStrategy: 'UnderscoreEscapingWithSuffixes',
    promoteResourceAttributes: Object.freeze([]),
    promoteAllResourceAttributes: false,
    ignoreResourceAttributes: Object.freeze([]),
    keepIdentifyingResourceAttributes: false,
    convertHistogramsToNHCB: false,
    promoteScopeMetadata: false,
    labelNameUnderscoreSanitization: true,
    labelNamePreserveMultipleUnderscores: true,
  }),
  alertRelabelConfigs: [],
  ruleFiles: [],
  scrapeConfigFiles: [],
  scrapeConfigs: [],
};

export const scrapeConfigSources = new WeakMap<PrometheusConfig, ReadonlyMap<string, Readonly<Record<string, unknown>>>>();

export const scrapeConfigBaseDirectories = new WeakMap<PrometheusConfig, ReadonlyMap<string, string>>();

export const prometheusConfigSources = new WeakMap<PrometheusConfig, Readonly<Record<string, unknown>>>();

export function getPrometheusConfigSource(config: PrometheusConfig): Readonly<Record<string, unknown>> | undefined {
  const source = prometheusConfigSources.get(config);
  return source === undefined ? undefined : structuredClone(source);
}

export function getScrapeConfigSource(
  config: PrometheusConfig,
  jobName: string,
): Readonly<Record<string, unknown>> | undefined {
  const source = scrapeConfigSources.get(config)?.get(jobName);
  return source === undefined ? undefined : structuredClone(source);
}

export function getScrapeConfigBaseDirectory(config: PrometheusConfig, jobName: string): string | undefined {
  return scrapeConfigBaseDirectories.get(config)?.get(jobName);
}
