import { readFile, readdir } from 'node:fs/promises';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { QueryExecutionContext } from '../storage/interfaces.js';
import type { TimeSeriesDatabase } from '../tsdb/database.js';
import type { ScrapeManager } from '../scrape/manager.js';
import type { PromQLQueryEngine } from '../promql/engine.js';
import type { RuleManager } from '../rules/manager.js';
import type { AlertmanagerNotifier } from '../notifier/index.js';
import type { RemoteReadManager } from '../remote/read-manager.js';
import type { RemoteWriteManager } from '../remote/write-manager.js';
import type { OtlpMetricsReceiver } from '../otlp/index.js';
import type { WalReplayStatus } from '../tsdb/wal-replay-status.js';
import type { StatusNotifications } from './notifications.js';
import type { EventLoopMetrics } from './event-loop-metrics.js';
import { renderRuntimeMetricText } from './http-runtime-metric-output.js';

export const startedAt = Date.now() - Math.round(process.uptime() * 1_000);
export const processStartSeconds = startedAt / 1_000;
export type HttpRequestCounters = Map<string, Map<number, number>>;
export type HttpRequestDurationCounters = Map<string, { count: number; sum: number; buckets: number[] }>;
export const httpRequestDurationBoundsSeconds = Object.freeze([0.1, 0.2, 0.4, 1, 3, 8, 20, 60, 120]);

function environmentBuildMetadata(name: string): string {
  return process.env[name]?.trim() || 'unknown';
}

export type RuntimeMetricData = Readonly<{
  buildInfo: ReturnType<typeof buildInformation>;
  standardBuildInfoLabelText: string;
  httpRequestSamples: readonly string[];
  httpRequestDurationSamples: readonly string[];
  stats: Awaited<ReturnType<TimeSeriesDatabase['statsAsync']>>;
  headStorageBackingBytes: ReturnType<TimeSeriesDatabase['headStorageBackingBytes']>;
  queryPreparationMetrics: ReturnType<PromQLQueryEngine['getQueryPreparationMetrics']> | undefined;
  walReplayStatus: WalReplayStatus | undefined;
  blockIndexDecodedSeriesCache: ReturnType<TimeSeriesDatabase['blockIndexDecodedSeriesCache']>;
  blockIndexDecodedSymbolCache: ReturnType<TimeSeriesDatabase['blockIndexDecodedSymbolCache']>;
  compactionMetrics: ReturnType<TimeSeriesDatabase['compactionMetrics']>;
  processStartSeconds: number;
  processCpuSeconds: number;
  processResidentMemoryBytes: number;
  uptimeSeconds: number;
  platformProcessMetrics: readonly string[];
  eventLoopMetrics: EventLoopMetrics;
  queryLog: Readonly<{ enabled: boolean; failures: number }> | undefined;
  templateMetrics: Readonly<{ expansions: number; failures: number }>;
  queryCostMetrics: ReturnType<PromQLQueryEngine['getQueryCostMetrics']> | undefined;
  querySamplesMetrics: ReturnType<PromQLQueryEngine['getQueryCostMetrics']>['querySamples'] | undefined;
  scrapeMetrics: ReturnType<ScrapeManager['getMetrics']> | undefined;
  notificationMetrics: ReturnType<AlertmanagerNotifier['getMetrics']> | undefined;
  statusNotificationMetrics:
    ReturnType<StatusNotifications['getMetrics']> | undefined;
  remoteWriteMetrics: ReturnType<RemoteWriteManager['getMetrics']> | undefined;
  remoteReadMetrics: ReturnType<RemoteReadManager['getMetrics']> | undefined;
  otlpMetrics: ReturnType<OtlpMetricsReceiver['getMetrics']> | undefined;
}>;

export function buildInformation(version: string | undefined): Readonly<{
  version: string;
  revision: string;
  branch: string;
  buildUser: string;
  buildDate: string;
  goVersion: string;
}> {
  return Object.freeze({
    version: version ?? PROMETHEUS_TS_VERSION,
    revision: environmentBuildMetadata('PROMETHEUS_TS_REVISION'),
    branch: environmentBuildMetadata('PROMETHEUS_TS_BRANCH'),
    buildUser: environmentBuildMetadata('PROMETHEUS_TS_BUILD_USER'),
    buildDate: environmentBuildMetadata('PROMETHEUS_TS_BUILD_DATE'),
    goVersion: '',
  });
}

export function escapeMetricLabelValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
}

async function renderLinuxProcessMetrics(): Promise<readonly string[]> {
  if (process.platform !== 'linux') {return Object.freeze([]);}
  try {
    const [status, limits] = await Promise.all([
      readFile('/proc/self/status', 'utf8'),
      readFile('/proc/self/limits', 'utf8'),
    ]);
    const descriptors = await readdir('/proc/self/fd');
    const virtualMemoryKilobytes = /^VmSize:\s+(\d+)\s+kB$/mu.exec(status)?.[1];
    const maxOpenFiles = /^Max open files\s+(\d+)\s+/mu.exec(limits)?.[1];
    const maxVirtualMemoryBytes = /^Max address space\s+(\d+)\s+\S+\s+bytes$/mu.exec(limits)?.[1];
    const processThreads = /^Threads:\s+(\d+)$/mu.exec(status)?.[1];
    const metrics: string[] = [];
    if (virtualMemoryKilobytes !== undefined) {
      const virtualMemoryBytes = Number(virtualMemoryKilobytes) * 1_024;
      if (Number.isFinite(virtualMemoryBytes)) {
        metrics.push(
          '# HELP process_virtual_memory_bytes Virtual memory size in bytes.',
          '# TYPE process_virtual_memory_bytes gauge',
          `process_virtual_memory_bytes ${virtualMemoryBytes}`,
        );
      }
    }
    metrics.push(
      '# HELP process_open_fds Number of open file descriptors.',
      '# TYPE process_open_fds gauge',
      `process_open_fds ${descriptors.length}`,
    );
    if (maxOpenFiles !== undefined) {
      metrics.push(
        '# HELP process_max_fds Maximum number of open file descriptors.',
        '# TYPE process_max_fds gauge',
        `process_max_fds ${maxOpenFiles}`,
      );
    }
    if (maxVirtualMemoryBytes !== undefined) {
      const maxVirtualMemory = Number(maxVirtualMemoryBytes);
      if (Number.isFinite(maxVirtualMemory)) {
        metrics.push(
          '# HELP process_virtual_memory_max_bytes Maximum amount of virtual memory available in bytes.',
          '# TYPE process_virtual_memory_max_bytes gauge',
          `process_virtual_memory_max_bytes ${maxVirtualMemory}`,
        );
      }
    }
    if (processThreads !== undefined) {
      const threadCount = Number(processThreads);
      if (Number.isSafeInteger(threadCount) && threadCount >= 0) {
        metrics.push(
          '# HELP process_threads Number of OS threads in the process.',
          '# TYPE process_threads gauge',
          `process_threads ${threadCount}`,
        );
      }
    }
    return Object.freeze(metrics);
  } catch {
    return Object.freeze([]);
  }
}

export async function renderRuntimeMetrics(
  database: TimeSeriesDatabase,
  notifier: AlertmanagerNotifier | undefined,
  remoteWriteManager: RemoteWriteManager | undefined,
  remoteReadManager: RemoteReadManager | undefined,
  otlpReceiver: OtlpMetricsReceiver | undefined,
  scrapeManager: ScrapeManager | undefined,
  queryEngine: PromQLQueryEngine | undefined,
  statusNotifications: StatusNotifications | undefined,
  queryLogMetrics: (() => Readonly<{ enabled: boolean; failures: number }>) | undefined,
  ruleManager: RuleManager | undefined,
  walReplayStatus: WalReplayStatus | undefined,
  httpRequestCounters: HttpRequestCounters,
  httpRequestDurationCounters: HttpRequestDurationCounters,
  version: string | undefined,
  eventLoopMetrics: EventLoopMetrics,
  context?: QueryExecutionContext,
): Promise<string> {
  const stats = await database.statsAsync(context);
  const headStorageBackingBytes = database.headStorageBackingBytes();
  const blockIndexDecodedSeriesCache = database.blockIndexDecodedSeriesCache();
  const blockIndexDecodedSymbolCache = database.blockIndexDecodedSymbolCache();
  const buildInfo = buildInformation(version);
  let buildArch: string = process.arch;
  if (process.arch === 'x64') {buildArch = 'amd64';}
  else if (process.arch === 'ia32') {buildArch = '386';}
  const buildOs = process.platform === 'win32' ? 'windows' : process.platform;
  const standardBuildInfoLabelText = [
    ['branch', buildInfo.branch],
    ['goarch', buildArch],
    ['goos', buildOs],
    ['goversion', buildInfo.goVersion],
    ['revision', buildInfo.revision],
    ['tags', ''],
    ['version', buildInfo.version],
  ].map(([name, value]) => `${name}="${escapeMetricLabelValue(value!)}"`).join(',');
  const compactionMetrics = database.compactionMetrics();
  const uptimeSeconds = process.uptime();
  const notificationMetrics = notifier?.getMetrics();
  const remoteWriteMetrics = remoteWriteManager?.getMetrics();
  const remoteReadMetrics = remoteReadManager?.getMetrics();
  const otlpMetrics = otlpReceiver?.getMetrics();
  const scrapeMetrics = scrapeManager?.getMetrics();
  const queryCostMetrics = queryEngine?.enableQueryCost ? queryEngine.getQueryCostMetrics() : undefined;
  const queryPreparationMetrics = queryEngine?.getQueryPreparationMetrics();
  const querySamplesMetrics = queryEngine?.enablePerStepStats ? queryEngine.getQueryCostMetrics().querySamples : undefined;
  const statusNotificationMetrics = statusNotifications?.getMetrics();
  const queryLog = queryLogMetrics?.();
  const templateMetrics = ruleManager?.getTemplateMetrics() ?? { expansions: 0, failures: 0 };
  const processCpuUsage = process.cpuUsage();
  const processCpuSeconds = (processCpuUsage.user + processCpuUsage.system) / 1_000_000;
  const processResidentMemoryBytes = process.memoryUsage().rss;
  const platformProcessMetrics = await renderLinuxProcessMetrics();
  const httpRequestSamples = [...httpRequestCounters.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([handler, codes]) => [...codes.entries()]
      .sort(([left], [right]) => left - right)
      .map(([code, count]) => `prometheus_http_requests_total{handler="${escapeMetricLabelValue(handler)}",code="${code}"} ${count}`));
  const httpRequestDurationSamples = [...httpRequestDurationCounters.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([handler, histogram]) => {
      const handlerLabel = `handler="${escapeMetricLabelValue(handler)}"`;
      return [
        ...httpRequestDurationBoundsSeconds.map((bound, index) =>
          `prometheus_http_request_duration_seconds_bucket{${handlerLabel},le="${bound}"} ${histogram.buckets[index] ?? 0}`),
        `prometheus_http_request_duration_seconds_bucket{${handlerLabel},le="+Inf"} ${histogram.count}`,
        `prometheus_http_request_duration_seconds_sum{${handlerLabel}} ${histogram.sum}`,
        `prometheus_http_request_duration_seconds_count{${handlerLabel}} ${histogram.count}`,
      ];
    });
  const runtimeMetricData: RuntimeMetricData = {
    buildInfo,
    standardBuildInfoLabelText,
    httpRequestSamples,
    httpRequestDurationSamples,
    stats,
    headStorageBackingBytes,
    queryPreparationMetrics,
    walReplayStatus,
    blockIndexDecodedSeriesCache,
    blockIndexDecodedSymbolCache,
    compactionMetrics,
    processStartSeconds,
    processCpuSeconds,
    processResidentMemoryBytes,
    uptimeSeconds,
    platformProcessMetrics,
    eventLoopMetrics,
    queryLog,
    templateMetrics,
    queryCostMetrics,
    querySamplesMetrics,
    scrapeMetrics,
    notificationMetrics,
    statusNotificationMetrics,
    remoteWriteMetrics,
    remoteReadMetrics,
    otlpMetrics,
  };
  return renderRuntimeMetricText(runtimeMetricData);
}
