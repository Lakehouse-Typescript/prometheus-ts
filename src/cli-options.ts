import { hostname } from 'node:os';
import { isIP } from 'node:net';
import { parseCliTokens, type ParsedCliTokens } from './cli-option-tokens.js';
import { parseByteSize } from './config/index.js';
import type { ListenAddress } from './server/http.js';
import { MAX_OTLP_REQUEST_BYTES } from './otlp/receiver.js';
import { MAX_REMOTE_READ_REQUEST_BYTES } from './remote/read-types.js';
import { parseDuration } from './util/duration.js';
import { compilePrometheusRegex } from './util/prometheus-regex.js';
import { isLogLevel, type LogLevel } from './util/logger.js';

export type CliOptions = Readonly<{
  logLevel: LogLevel;
  configFile: string;
  storagePath: string;
  agent: boolean;
  agentStoragePath: string;
  agentRetentionMinMs: number;
  agentRetentionMaxMs: number;
  listenAddresses: readonly ListenAddress[];
  externalUrl: string;
  externalUrlExplicit: boolean;
  routePrefix: string;
  statusFlags: Readonly<Record<string, string>>;
  webConfigFile: string | undefined;
  queryTimeoutMs: number;
  queryMaxSamples: number;
  queryMaxConcurrency: number;
  queryMaxInFlightSamples: number;
  rulesMaxConcurrentEvals: number;
  rulesAlertResendDelayMs: number;
  webSearchMaxLimit: number;
  webMaxNotificationSubscribers: number;
  remoteReadMaxRequestBytes: number;
  otlpMaxRequestBytes: number;
  otlpMaxConcurrentRequests: number;
  webCorsOrigin: string;
  consoleTemplatesPath: string;
  consoleLibrariesPath: string;
  userAssetsPath: string | undefined;
  outOfOrderWindowMs: number | undefined;
  retentionDurationMs: number | undefined;
  retentionSizeBytes: number | undefined;
  enableRemoteWriteReceiver: boolean;
  enableExemplarStorage: boolean;
  enableMemorySnapshotOnShutdown: boolean;
  enableAdminApi: boolean;
  enableOtlpReceiver: boolean;
  enableOtlpDeltaToCumulative: boolean;
  enableOtlpNativeDeltaIngestion: boolean;
  enableConcurrentRuleEval: boolean;
  enableLifecycle: boolean;
  enableExperimentalFunctions: boolean;
  enableUnquotedUTF8Names: boolean;
  enablePromQLBinopFillModifiers: boolean;
  enableDelayedNameRemoval: boolean;
  enableNativeHistogramsAsClassic: boolean;
  enableQueryCost: boolean;
  enablePerStepStats: boolean;
  enableSearchApi: boolean;
  enableOpenMetrics2: boolean;
  enableZstdScrape: boolean;
  enableMetadataRelabeling: boolean;
  enableTypeAndUnitLabels: boolean;
  enableAutoRecordingMetadata: boolean;
  synthesizeStartTimestamps: boolean;
  useStartTimestamps: boolean;
  storeStartTimestamps: boolean;
  createdTimestampZeroIngestion: boolean;
  version: boolean;
  help: boolean;
}>;

export function parseListenAddress(value: string): ListenAddress {
  const separator = value.lastIndexOf(':');
  if (separator < 1) {
    throw new TypeError(`Invalid listen address ${JSON.stringify(value)}`);
  }
  let host = value.slice(0, separator);
  const portText = value.slice(separator + 1);
  const startsBracket = host.startsWith('[');
  const endsBracket = host.endsWith(']');
  if (startsBracket !== endsBracket) {
    throw new TypeError(`Invalid listen address ${JSON.stringify(value)}`);
  }
  const bracketed = startsBracket && endsBracket;
  if (bracketed) {
    host = host.slice(1, -1);
  }
  const invalidIpHost = (bracketed || host.includes(':')) && isIP(host) !== 6;
  if (host.length === 0 || invalidIpHost) {
    throw new TypeError(`Invalid listen address ${JSON.stringify(value)}`);
  }
  const port = Number(portText);
  if (!/^[0-9]+$/u.test(portText) || !Number.isInteger(port) || port > 65_535) {
    throw new RangeError(`Invalid port ${JSON.stringify(portText)}`);
  }
  return { host, port };
}

export function formatListenAddress(address: ListenAddress): string {
  const host = address.host.includes(':') ? `[${address.host}]` : address.host;
  return `${host}:${address.port}`;
}

function parseExternalUrl(
  value: string | undefined,
  listenAddress: ListenAddress,
): URL {
  const input = value || `http://${hostname()}:${listenAddress.port}/`;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TypeError(
      '--web.external-url must be an absolute HTTP or HTTPS URL',
    );
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TypeError(
      '--web.external-url must be an HTTP or ' +
        'HTTPS URL without credentials, query, ' +
        'or fragment',
    );
  }
  url.pathname = url.pathname.replace(/\/+$/u, '') || '/';
  return url;
}

function parseRoutePrefix(value: string | undefined, externalUrl: URL): string {
  if (value === undefined || value === '') {
    return externalUrl.pathname.replace(/\/+$/u, '') || '/';
  }
  if (value.includes('?') || value.includes('#') || value.includes('\\')) {
    throw new TypeError(
      '--web.route-prefix must be a URL path ' +
        'without a query, fragment, or ' +
        'backslash',
    );
  }
  const input = value.startsWith('/') ? value : `/${value}`;
  let url: URL;
  try {
    url = new URL(input, 'http://localhost');
  } catch {
    throw new TypeError('--web.route-prefix must be a URL path');
  }
  if (url.origin !== 'http://localhost' || url.search || url.hash) {
    throw new TypeError(
      '--web.route-prefix must be a URL path without a query or fragment',
    );
  }
  for (const segment of input.split('/')) {
    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      throw new TypeError(
        '--web.route-prefix must contain valid URL path encoding',
      );
    }
    if (decodedSegment === '.' || decodedSegment === '..') {
      throw new TypeError('--web.route-prefix cannot contain dot segments');
    }
  }
  return url.pathname.replace(/\/+$/u, '') || '/';
}

function formatExternalUrl(url: URL): string {
  return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
}

export function resolveExternalUrlForTls(
  externalUrl: string,
  externalUrlExplicit: boolean,
  tlsEnabled: boolean,
): string {
  if (externalUrlExplicit || !tlsEnabled) {
    return externalUrl;
  }
  const url = new URL(externalUrl);
  url.protocol = 'https:';
  return formatExternalUrl(url);
}

function formatCliDuration(milliseconds: number): string {
  for (const [unit, factor] of [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
    ['s', 1_000],
    ['ms', 1],
  ] as const) {
    if (milliseconds % factor === 0) {
      return `${milliseconds / factor}${unit}`;
    }
  }
  return `${milliseconds}ms`;
}

type CliFeatures = ReturnType<typeof parseCliFeatures>;

function parseCliFeatures(values: Map<string, string>) {
  const enabledFeatures = new Set(
    (values.get('enable-feature') ?? '')
      .split(',')
      .map((feature) => feature.trim())
      .filter(Boolean),
  );
  const logLevel = values.get('log.level') ?? 'info';
  if (!isLogLevel(logLevel)) {
    throw new TypeError(
      '--log.level must be one of error, warn, info, or debug',
    );
  }
  const supportedFeatures = new Set([
    'promql-experimental-functions',
    'promql-duration-expr',
    'promql-unquoted-utf8-names',
    'promql-binop-fill-modifiers',
    'promql-delayed-name-removal',
    'promql-native-histograms-as-classic',
    'query-cost',
    'promql-per-step-stats',
    'search-api',
    'use-start-timestamps',
    'st-storage',
    'st-synthesis',
    'created-timestamp-zero-ingestion',
    'concurrent-rule-eval',
    'otlp-deltatocumulative',
    'otlp-native-delta-ingestion',
    'openmetrics2',
    'zstd-scrape',
    'metadata-relabeling',
    'type-and-unit-labels',
    'auto-recording-metadata',
    'exemplar-storage',
    'memory-snapshot-on-shutdown',
  ]);
  const unsupportedFeature = [...enabledFeatures].find(
    (feature) => !supportedFeatures.has(feature),
  );
  if (unsupportedFeature) {
    throw new TypeError(
      `Unsupported feature ${JSON.stringify(unsupportedFeature)}`,
    );
  }
  const enableOtlpDeltaToCumulative = enabledFeatures.has(
    'otlp-deltatocumulative',
  );
  const enableOtlpNativeDeltaIngestion = enabledFeatures.has(
    'otlp-native-delta-ingestion',
  );
  if (enableOtlpDeltaToCumulative && enableOtlpNativeDeltaIngestion) {
    throw new TypeError(
      '--enable-feature=otlp-deltatocumulativ' +
        'e and --enable-feature=otlp-native-del' +
        'ta-ingestion cannot be enabled ' +
        'together',
    );
  }
  const histogramConversionKind = values.get(
    'query.convert-classic-histograms-from',
  );
  const enableNativeHistogramsAsClassic = enabledFeatures.has(
    'promql-native-histograms-as-classic',
  );
  if (
    values.has('query.convert-classic-histograms-from') &&
    !histogramConversionKind
  ) {
    throw new TypeError('--query.convert-classic-histograms-from must be nhcb');
  }
  if (
    histogramConversionKind !== undefined &&
    histogramConversionKind !== 'nhcb'
  ) {
    throw new TypeError(
      '--query.convert-classic-histograms-from only supports nhcb',
    );
  }
  if (
    histogramConversionKind !== undefined &&
    !enableNativeHistogramsAsClassic
  ) {
    throw new TypeError(
      '--query.convert-classic-histograms-fro' +
        'm requires --enable-feature=promql-nat' +
        'ive-histograms-as-classic',
    );
  }
  return {
    logLevel,
    enabledFeatures,
    enableOtlpDeltaToCumulative,
    enableOtlpNativeDeltaIngestion,
    histogramConversionKind,
    enableNativeHistogramsAsClassic,
  };
}
type CliNumericOptions = ReturnType<typeof parseCliNumericOptions>;

function parsePositiveSafeInteger(
  values: Map<string, string>,
  name: string,
  defaultValue: number,
): number {
  const value = Number(values.get(name) ?? defaultValue);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`--${name} must be a positive safe integer`);
  }
  return value;
}

function parseCliNumericOptions(values: Map<string, string>) {
  const queryTimeoutMs = parseDuration(values.get('query.timeout') ?? '2m');
  if (queryTimeoutMs <= 0) {
    throw new TypeError('--query.timeout must be positive');
  }
  const queryMaxSamples = Number(values.get('query.max-samples') ?? 50_000_000);
  if (!Number.isSafeInteger(queryMaxSamples) || queryMaxSamples <= 0) {
    throw new TypeError('--query.max-samples must be a positive safe integer');
  }
  const queryMaxConcurrency = Number(values.get('query.max-concurrency') ?? 20);
  if (!Number.isSafeInteger(queryMaxConcurrency) || queryMaxConcurrency <= 0) {
    throw new TypeError(
      '--query.max-concurrency must be a positive safe integer',
    );
  }
  const queryMaxInFlightSamples = Number(
    values.get('query.max-in-flight-samples') ?? 0,
  );
  if (
    !Number.isSafeInteger(queryMaxInFlightSamples) ||
    queryMaxInFlightSamples < 0
  ) {
    throw new TypeError(
      '--query.max-in-flight-samples must be ' +
        'a non-negative safe integer; 0 selects ' +
        'automatic sizing',
    );
  }
  const rulesMaxConcurrentEvals = Number(
    values.get('rules.max-concurrent-evals') ?? 4,
  );
  if (
    !Number.isSafeInteger(rulesMaxConcurrentEvals) ||
    rulesMaxConcurrentEvals <= 0
  ) {
    throw new TypeError(
      '--rules.max-concurrent-evals must be a positive safe integer',
    );
  }
  const rulesAlertResendDelayMs = parseDuration(
    values.get('rules.alert.resend-delay') ?? '1m',
  );
  if (rulesAlertResendDelayMs <= 0) {
    throw new TypeError(
      '--rules.alert.resend-delay must be a positive duration',
    );
  }
  const webSearchMaxLimit = Number(
    values.get('web.search.max-limit') ?? 10_000,
  );
  if (!Number.isSafeInteger(webSearchMaxLimit) || webSearchMaxLimit < 0) {
    throw new TypeError(
      '--web.search.max-limit must be a non-negative safe integer',
    );
  }
  const webMaxNotificationSubscribers = Number(
    values.get('web.max-notifications-subscribers') ?? 16,
  );
  if (
    !Number.isSafeInteger(webMaxNotificationSubscribers) ||
    webMaxNotificationSubscribers < 0
  ) {
    throw new TypeError(
      '--web.max-notifications-subscribers must be a non-negative safe integer',
    );
  }
  const remoteReadMaxRequestBytes = parsePositiveSafeInteger(
    values,
    'web.remote-read.max-request-bytes',
    MAX_REMOTE_READ_REQUEST_BYTES,
  );
  const otlpMaxRequestBytes = parsePositiveSafeInteger(
    values,
    'web.otlp.max-request-bytes',
    MAX_OTLP_REQUEST_BYTES,
  );
  const otlpMaxConcurrentRequests = parsePositiveSafeInteger(
    values,
    'web.otlp.max-concurrent-requests',
    2,
  );
  return {
    queryTimeoutMs,
    queryMaxSamples,
    queryMaxConcurrency,
    queryMaxInFlightSamples,
    rulesMaxConcurrentEvals,
    rulesAlertResendDelayMs,
    webSearchMaxLimit,
    webMaxNotificationSubscribers,
    remoteReadMaxRequestBytes,
    otlpMaxRequestBytes,
    otlpMaxConcurrentRequests,
  };
}
type CliWebOptions = ReturnType<typeof parseCliWebOptions>;

function parseCliWebOptions(
  values: Map<string, string>,
  listenAddressValues: readonly string[],
) {
  const webCorsOrigin = values.get('web.cors.origin') ?? '.*';
  try {
    compilePrometheusRegex(webCorsOrigin);
  } catch (error) {
    throw new TypeError(
      '--web.cors.origin must be a valid RE2 ' +
        'expression: ' +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const listenAddresses = (
    listenAddressValues.length > 0 ? listenAddressValues : ['0.0.0.0:9090']
  ).map(parseListenAddress);
  const externalUrlValue = values.get('web.external-url');
  const externalUrlExplicit =
    externalUrlValue !== undefined && externalUrlValue !== '';
  const externalUrl = parseExternalUrl(externalUrlValue, listenAddresses[0]!);
  const routePrefix = parseRoutePrefix(
    values.get('web.route-prefix'),
    externalUrl,
  );
  const agentRetentionMinMs = parseDuration(
    values.get('storage.agent.retention.min-time') ?? '5m',
  );
  let agentRetentionMaxMs = parseDuration(
    values.get('storage.agent.retention.max-time') ?? '4h',
  );
  if (agentRetentionMinMs <= 0 || agentRetentionMaxMs <= 0) {
    throw new TypeError('Agent retention durations must be positive');
  }
  if (agentRetentionMaxMs < agentRetentionMinMs) {
    agentRetentionMaxMs = agentRetentionMinMs;
  }
  return {
    webCorsOrigin,
    listenAddresses,
    externalUrl,
    externalUrlExplicit,
    routePrefix,
    agentRetentionMinMs,
    agentRetentionMaxMs,
  };
}
function createStatusFlags(
  raw: ParsedCliTokens,
  features: CliFeatures,
  numeric: CliNumericOptions,
  web: CliWebOptions,
): Readonly<Record<string, string>> {
  const { values, flags } = raw;
  const { logLevel, histogramConversionKind, enableNativeHistogramsAsClassic } =
    features;
  const {
    queryMaxSamples,
    queryMaxConcurrency,
    queryMaxInFlightSamples,
    rulesMaxConcurrentEvals,
    webSearchMaxLimit,
    webMaxNotificationSubscribers,
    remoteReadMaxRequestBytes,
    otlpMaxRequestBytes,
    otlpMaxConcurrentRequests,
  } = numeric;
  const {
    webCorsOrigin,
    listenAddresses,
    externalUrl,
    routePrefix,
    agentRetentionMaxMs,
  } = web;
  return Object.freeze({
    'log.level': logLevel,
    agent: String(flags.has('agent')),
    'config.file': values.get('config.file') ?? 'prometheus.yml',
    'storage.tsdb.path': values.get('storage.tsdb.path') ?? 'data',
    'storage.agent.path': values.get('storage.agent.path') ?? 'data-agent',
    'storage.agent.retention.min-time':
      values.get('storage.agent.retention.min-time') ?? '5m',
    'storage.agent.retention.max-time': formatCliDuration(agentRetentionMaxMs),
    'storage.tsdb.out-of-order-time-window':
      values.get('storage.tsdb.out-of-order-time-window') ?? '0s',
    'storage.tsdb.retention.time':
      values.get('storage.tsdb.retention.time') ?? '15d',
    'storage.tsdb.retention.size':
      values.get('storage.tsdb.retention.size') ?? '0B',
    'query.timeout': values.get('query.timeout') ?? '2m',
    'query.max-samples': String(queryMaxSamples),
    'query.max-concurrency': String(queryMaxConcurrency),
    'query.max-in-flight-samples':
      queryMaxInFlightSamples === 0 ? 'auto' : String(queryMaxInFlightSamples),
    'rules.max-concurrent-evals': String(rulesMaxConcurrentEvals),
    'rules.alert.resend-delay': values.get('rules.alert.resend-delay') ?? '1m',
    'web.listen-address': listenAddresses.map(formatListenAddress).join(','),
    'web.external-url': formatExternalUrl(externalUrl),
    'web.route-prefix': routePrefix,
    'web.config.file': values.get('web.config.file') ?? '',
    'web.console.templates': values.get('web.console.templates') ?? 'consoles',
    'web.console.libraries':
      values.get('web.console.libraries') ?? 'console_libraries',
    'web.user-assets': values.get('web.user-assets') ?? '',
    'web.search.max-limit': String(webSearchMaxLimit),
    'web.max-notifications-subscribers': String(webMaxNotificationSubscribers),
    'web.remote-read.max-request-bytes': String(remoteReadMaxRequestBytes),
    'web.otlp.max-request-bytes': String(otlpMaxRequestBytes),
    'web.otlp.max-concurrent-requests': String(otlpMaxConcurrentRequests),
    'web.cors.origin': webCorsOrigin,
    'web.enable-remote-write-receiver': String(
      flags.has('web.enable-remote-write-receiver'),
    ),
    'web.enable-admin-api': String(flags.has('web.enable-admin-api')),
    'web.enable-otlp-receiver': String(flags.has('web.enable-otlp-receiver')),
    'web.enable-lifecycle': String(flags.has('web.enable-lifecycle')),
    'query.convert-classic-histograms-from': enableNativeHistogramsAsClassic
      ? (histogramConversionKind ?? 'nhcb')
      : '',
    'enable-feature': values.get('enable-feature') ?? '',
  });
}
function buildCliOptions(
  raw: ParsedCliTokens,
  features: CliFeatures,
  numeric: CliNumericOptions,
  web: CliWebOptions,
  statusFlags: Readonly<Record<string, string>>,
): CliOptions {
  const { values, flags } = raw;
  const {
    logLevel,
    enabledFeatures,
    enableOtlpDeltaToCumulative,
    enableOtlpNativeDeltaIngestion,
    histogramConversionKind,
    enableNativeHistogramsAsClassic,
  } = features;
  const {
    queryTimeoutMs,
    queryMaxSamples,
    queryMaxConcurrency,
    queryMaxInFlightSamples,
    rulesMaxConcurrentEvals,
    rulesAlertResendDelayMs,
    webSearchMaxLimit,
    webMaxNotificationSubscribers,
    remoteReadMaxRequestBytes,
    otlpMaxRequestBytes,
    otlpMaxConcurrentRequests,
  } = numeric;
  const {
    webCorsOrigin,
    listenAddresses,
    externalUrl,
    externalUrlExplicit,
    routePrefix,
    agentRetentionMinMs,
    agentRetentionMaxMs,
  } = web;
  return {
    logLevel,
    configFile: values.get('config.file') ?? 'prometheus.yml',
    storagePath: values.get('storage.tsdb.path') ?? 'data',
    agent: flags.has('agent'),
    agentStoragePath: values.get('storage.agent.path') ?? 'data-agent',
    agentRetentionMinMs,
    agentRetentionMaxMs,
    listenAddresses: Object.freeze(listenAddresses),
    externalUrl: formatExternalUrl(externalUrl),
    externalUrlExplicit,
    routePrefix,
    statusFlags,
    webConfigFile: values.get('web.config.file') || undefined,
    queryTimeoutMs,
    queryMaxSamples,
    queryMaxConcurrency,
    queryMaxInFlightSamples,
    rulesMaxConcurrentEvals,
    rulesAlertResendDelayMs,
    webSearchMaxLimit,
    webMaxNotificationSubscribers,
    remoteReadMaxRequestBytes,
    otlpMaxRequestBytes,
    otlpMaxConcurrentRequests,
    webCorsOrigin,
    consoleTemplatesPath: values.get('web.console.templates') ?? 'consoles',
    consoleLibrariesPath:
      values.get('web.console.libraries') ?? 'console_libraries',
    userAssetsPath: values.get('web.user-assets') || undefined,
    outOfOrderWindowMs: values.has('storage.tsdb.out-of-order-time-window')
      ? parseDuration(values.get('storage.tsdb.out-of-order-time-window')!)
      : undefined,
    retentionDurationMs: values.has('storage.tsdb.retention.time')
      ? parseDuration(values.get('storage.tsdb.retention.time')!)
      : undefined,
    retentionSizeBytes: values.has('storage.tsdb.retention.size')
      ? parseByteSize(
          values.get('storage.tsdb.retention.size')!,
          '--storage.tsdb.retention.size',
        )
      : undefined,
    enableRemoteWriteReceiver: flags.has('web.enable-remote-write-receiver'),
    enableExemplarStorage: enabledFeatures.has('exemplar-storage'),
    enableMemorySnapshotOnShutdown: enabledFeatures.has(
      'memory-snapshot-on-shutdown',
    ),
    enableAdminApi: flags.has('web.enable-admin-api'),
    enableOtlpReceiver: flags.has('web.enable-otlp-receiver'),
    enableOtlpDeltaToCumulative,
    enableOtlpNativeDeltaIngestion,
    enableConcurrentRuleEval: enabledFeatures.has('concurrent-rule-eval'),
    enableLifecycle: flags.has('web.enable-lifecycle'),
    enableExperimentalFunctions: enabledFeatures.has(
      'promql-experimental-functions',
    ),
    enableUnquotedUTF8Names: enabledFeatures.has('promql-unquoted-utf8-names'),
    enablePromQLBinopFillModifiers: enabledFeatures.has(
      'promql-binop-fill-modifiers',
    ),
    enableDelayedNameRemoval: enabledFeatures.has(
      'promql-delayed-name-removal',
    ),
    enableNativeHistogramsAsClassic:
      enableNativeHistogramsAsClassic &&
      (histogramConversionKind === undefined ||
        histogramConversionKind === 'nhcb'),
    enableQueryCost: enabledFeatures.has('query-cost'),
    enablePerStepStats: enabledFeatures.has('promql-per-step-stats'),
    enableSearchApi: enabledFeatures.has('search-api'),
    enableOpenMetrics2: enabledFeatures.has('openmetrics2'),
    enableZstdScrape: enabledFeatures.has('zstd-scrape'),
    enableMetadataRelabeling: enabledFeatures.has('metadata-relabeling'),
    enableTypeAndUnitLabels: enabledFeatures.has('type-and-unit-labels'),
    enableAutoRecordingMetadata: enabledFeatures.has('auto-recording-metadata'),
    synthesizeStartTimestamps: enabledFeatures.has('st-synthesis'),
    useStartTimestamps: enabledFeatures.has('use-start-timestamps'),
    storeStartTimestamps: enabledFeatures.has('st-storage'),
    createdTimestampZeroIngestion: enabledFeatures.has(
      'created-timestamp-zero-ingestion',
    ),
    version: flags.has('version'),
    help: flags.has('help'),
  };
}
export function parseCliArguments(args: readonly string[]): CliOptions {
  const raw = parseCliTokens(args);
  const features = parseCliFeatures(raw.values);
  const numeric = parseCliNumericOptions(raw.values);
  const web = parseCliWebOptions(raw.values, raw.listenAddressValues);
  const statusFlags = createStatusFlags(raw, features, numeric, web);
  return buildCliOptions(raw, features, numeric, web, statusFlags);
}
