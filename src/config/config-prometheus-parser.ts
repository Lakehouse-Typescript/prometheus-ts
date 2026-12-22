import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parsePrometheusYaml as parseYaml } from '../util/prometheus-yaml.js';
import { parseRelabelConfigs } from '../relabeling/index.js';
import { resolveFilePatterns } from '../util/glob.js';
import { type PrometheusConfigOptions } from './config-discovery-types.js';
import { type PrometheusConfig } from './config-runtime-types.js';
import {
  scrapeConfigSources,
  scrapeConfigBaseDirectories,
  prometheusConfigSources,
} from './config-source-state.js';
import { asRecord, rejectUnsupportedKeys } from './config-basic-parsers.js';
import { parseTracingConfig } from './config-http-parsers.js';
import { resolveHttpClientFiles } from './config-http-files.js';
import {
  parseAlertmanagerConfigs,
  parseRemoteReadConfigs,
  parseOtlpConfig,
} from './config-remote-parsers.js';
import { parseRemoteWriteConfigs } from './config-remote-write-parsers.js';
import {
  parseConfigSections,
  parseGlobalSettings,
  parseStorageSettings,
  parseScrapeConfigs,
  parseStringList,
  parseGlobalExternalLabels,
} from './config-prometheus-helpers.js';

export function parsePrometheusConfig(
  input: unknown,
  options: PrometheusConfigOptions = {},
): PrometheusConfig {
  const sections = parseConfigSections(input);
  const { root, global, retention, tsdb, exemplars, alerting } = sections;
  const globalSettings = parseGlobalSettings(global, options);
  const storageSettings = parseStorageSettings(tsdb, retention, exemplars);
  const sourceByJob = new Map<string, Readonly<Record<string, unknown>>>();
  const scrapeConfigs = parseScrapeConfigs(
    root.scrape_configs,
    global,
    globalSettings,
    options,
    sourceByJob,
  );
  const ruleFiles = parseStringList(root.rule_files, 'rule_files');
  const scrapeConfigFiles = parseStringList(
    root.scrape_config_files,
    'scrape_config_files',
  );
  const externalLabels = parseGlobalExternalLabels(
    global,
    globalSettings.globalMetricNameValidationScheme,
  );
  const config: PrometheusConfig = Object.freeze({
    scrapeIntervalMs: globalSettings.scrapeIntervalMs,
    scrapeTimeoutMs: globalSettings.scrapeTimeoutMs,
    evaluationIntervalMs: globalSettings.evaluationIntervalMs,
    ruleQueryOffsetMs: globalSettings.ruleQueryOffsetMs,
    ...storageSettings,
    queryMaxSeries: globalSettings.queryMaxSeries,
    queryMaxSamplesRead: globalSettings.queryMaxSamplesRead,
    extraScrapeMetrics: globalSettings.globalExtraScrapeMetrics,
    ...(globalSettings.queryMaxDurationMs === undefined ||
    globalSettings.queryMaxDurationMs === 0
      ? {}
      : { queryMaxDurationMs: globalSettings.queryMaxDurationMs }),
    ...(globalSettings.queryLogFile === undefined
      ? {}
      : { queryLogFile: globalSettings.queryLogFile }),
    ...(globalSettings.scrapeFailureLogFile === undefined
      ? {}
      : { scrapeFailureLogFile: globalSettings.scrapeFailureLogFile }),
    outOfOrderTimeWindowMs: storageSettings.outOfOrderTimeWindowMs,
    maxExemplars: storageSettings.maxExemplars,
    metricNameValidationScheme: globalSettings.globalMetricNameValidationScheme,
    externalLabels,
    alertmanagerConfigs: parseAlertmanagerConfigs(alerting.alertmanagers),
    remoteWriteConfigs: parseRemoteWriteConfigs(root.remote_write),
    remoteReadConfigs: parseRemoteReadConfigs(root.remote_read),
    tracing: parseTracingConfig(root.tracing),
    otlp: parseOtlpConfig(root.otlp),
    alertRelabelConfigs: parseRelabelConfigs(
      alerting.alert_relabel_configs,
      'alerting.alert_relabel_configs',
    ),
    ruleFiles: Object.freeze(ruleFiles),
    scrapeConfigFiles: Object.freeze(scrapeConfigFiles),
    scrapeConfigs: Object.freeze(scrapeConfigs),
  });
  scrapeConfigSources.set(config, sourceByJob);
  prometheusConfigSources.set(config, structuredClone(root));
  return config;
}

type LoadedScrapeConfigFiles = Readonly<{
  scrapeConfigs: PrometheusConfig['scrapeConfigs'][number][];
  scrapeConfigSourcesByJob: Map<
    string,
    Readonly<Record<string, unknown>>
  >;
  scrapeConfigDirectories: Map<string, string>;
}>;

async function loadScrapeConfigFiles(
  root: Record<string, unknown>,
  config: PrometheusConfig,
  directory: string,
  options: PrometheusConfigOptions = {},
): Promise<LoadedScrapeConfigFiles> {
  const scrapeConfigs = [...config.scrapeConfigs];
  const scrapeConfigSourcesByJob = new Map(scrapeConfigSources.get(config)!);
  const scrapeConfigDirectories = new Map(
    scrapeConfigs.map((job) => [job.jobName, directory]),
  );
  const scrapeConfigOrigins = new Map(
    scrapeConfigs.map((job) => [job.jobName, 'main config file']),
  );

  for (const pattern of config.scrapeConfigFiles) {
    const files = await resolveFilePatterns(directory, [pattern]);
    for (const file of files) {
      const fileSource = await readFile(file, 'utf8');
      const fileConfig = asRecord(
        parseYaml(fileSource),
        `scrape config file ${file}`,
      );
      rejectUnsupportedKeys(
        fileConfig,
        ['scrape_configs'],
        `scrape config file ${file}`,
      );
      let parsedFileConfig: PrometheusConfig;
      try {
        parsedFileConfig = parsePrometheusConfig(
          {
            ...(root.global === undefined ? {} : { global: root.global }),
            scrape_configs: fileConfig.scrape_configs ?? [],
          },
          options,
        );
      } catch (error) {
        throw new TypeError(
          'error parsing scrape config file ' +
            `${file}` +
            ': ' +
            `${(error as Error).message}`,
          { cause: error },
        );
      }
      for (const job of parsedFileConfig.scrapeConfigs) {
        const firstOrigin = scrapeConfigOrigins.get(job.jobName);
        if (firstOrigin !== undefined) {
          throw new TypeError(
            'found multiple scrape configs with job ' +
              'name ' +
              `${JSON.stringify(job.jobName)}` +
              ', first found in ' +
              `${firstOrigin}`,
          );
        }
        scrapeConfigOrigins.set(job.jobName, JSON.stringify(file));
        scrapeConfigDirectories.set(job.jobName, dirname(file));
        scrapeConfigs.push(job);
        const jobSource = scrapeConfigSources
          .get(parsedFileConfig)
          ?.get(job.jobName);
        if (jobSource !== undefined) {
          scrapeConfigSourcesByJob.set(job.jobName, jobSource);
        }
      }
    }
  }
  return {
    scrapeConfigs,
    scrapeConfigSourcesByJob,
    scrapeConfigDirectories,
  };
}

function resolveConfigFilePaths(
  config: PrometheusConfig,
  directory: string,
  scrapeConfigs: PrometheusConfig['scrapeConfigs'][number][],
  scrapeConfigDirectories: Map<string, string>,
): PrometheusConfig {
  return Object.freeze({
    ...config,
    remoteWriteConfigs: Object.freeze(
      config.remoteWriteConfigs.map((remote) =>
        Object.freeze({
          ...remote,
          ...(remote.httpConfig === undefined
            ? {}
            : {
                httpConfig: resolveHttpClientFiles(
                  remote.httpConfig,
                  directory,
                ),
              }),
        }),
      ),
    ),
    remoteReadConfigs: Object.freeze(
      config.remoteReadConfigs.map((remote) =>
        Object.freeze({
          ...remote,
          ...(remote.httpConfig === undefined
            ? {}
            : {
                httpConfig: resolveHttpClientFiles(
                  remote.httpConfig,
                  directory,
                ),
              }),
        }),
      ),
    ),
    ...(config.queryLogFile === undefined
      ? {}
      : { queryLogFile: resolve(directory, config.queryLogFile) }),
    tracing: Object.freeze({
      ...config.tracing,
      ...(config.tracing.tlsConfig === undefined
        ? {}
        : {
            tlsConfig: Object.freeze({
              ...config.tracing.tlsConfig,
              ...(config.tracing.tlsConfig.caFile === undefined
                ? {}
                : {
                    caFile: resolve(directory, config.tracing.tlsConfig.caFile),
                  }),
              ...(config.tracing.tlsConfig.certFile === undefined
                ? {}
                : {
                    certFile: resolve(
                      directory,
                      config.tracing.tlsConfig.certFile,
                    ),
                  }),
              ...(config.tracing.tlsConfig.keyFile === undefined
                ? {}
                : {
                    keyFile: resolve(
                      directory,
                      config.tracing.tlsConfig.keyFile,
                    ),
                  }),
            }),
          }),
    }),
    ...(config.scrapeFailureLogFile === undefined
      ? {}
      : {
          scrapeFailureLogFile: resolve(directory, config.scrapeFailureLogFile),
        }),
    scrapeConfigs: Object.freeze(
      scrapeConfigs.map((job) =>
        Object.freeze({
          ...job,
          ...(job.scrapeFailureLogFile === undefined
            ? {}
            : {
                scrapeFailureLogFile: resolve(
                  scrapeConfigDirectories.get(job.jobName)!,
                  job.scrapeFailureLogFile,
                ),
              }),
        }),
      ),
    ),
  });
}

export async function loadPrometheusConfig(
  path: string,
  options: PrometheusConfigOptions = {},
): Promise<PrometheusConfig> {
  const source = await readFile(path, 'utf8');
  const root = asRecord(parseYaml(source), 'Prometheus configuration');
  const config = parsePrometheusConfig(root, options);
  const directory = dirname(resolve(path));
  const loadedFiles = await loadScrapeConfigFiles(
    root,
    config,
    directory,
    options,
  );
  const resolved = resolveConfigFilePaths(
    config,
    directory,
    loadedFiles.scrapeConfigs,
    loadedFiles.scrapeConfigDirectories,
  );
  scrapeConfigSources.set(resolved, loadedFiles.scrapeConfigSourcesByJob);
  scrapeConfigBaseDirectories.set(
    resolved,
    loadedFiles.scrapeConfigDirectories,
  );
  prometheusConfigSources.set(resolved, structuredClone(root));
  return resolved;
}
