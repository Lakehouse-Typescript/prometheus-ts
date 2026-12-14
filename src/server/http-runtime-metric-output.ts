import type { RuntimeMetricData } from './http-runtime-metrics.js';
import {
  renderStorageMetrics,
} from './http-runtime-metric-output-storage.js';
import {
  renderQueryAndTargetMetrics,
} from './http-runtime-metric-output-query.js';
import {
  renderOtlpMetrics,
  renderRemoteReadMetrics,
  renderRemoteWriteMetrics,
} from './http-runtime-metric-output-remote.js';

function escapeMetricLabelValue(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('"', '\\"');
}
export function renderRuntimeMetricText(data: RuntimeMetricData): string {
  return [
    ...renderBuildAndRequestMetrics(data),
    ...renderStorageMetrics(data),
    ...renderProcessMetrics(data),
    ...renderQueryAndTargetMetrics(data),
    ...renderRemoteWriteMetrics(data),
    ...renderRemoteReadMetrics(data),
    ...renderOtlpMetrics(data),
    '',
  ].join('\n');
}

function renderBuildAndRequestMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const {
    buildInfo,
    standardBuildInfoLabelText,
    httpRequestSamples,
    httpRequestDurationSamples,
  } = data;
  return [
    '# HELP prometheus_build_info A metric with a constant ' +
    "'1' value labeled by version, revision, branch, " +
    'goversion from which Prometheus was built, and the ' +
    'goos and goarch for the build.',
    '# TYPE prometheus_build_info gauge',
    `prometheus_build_info{${standardBuildInfoLabelText}} 1`,
    '# HELP prometheus_ts_build_info Build information for prometheus-ts.',
    '# TYPE prometheus_ts_build_info gauge',
    'prometheus_ts_build_info{version="' +
    `${escapeMetricLabelValue(buildInfo.version)}` +
    '"} 1',
    '# HELP prometheus_http_requests_total Total number of HTTP requests.',
    '# TYPE prometheus_http_requests_total counter',
    ...httpRequestSamples,
    '# HELP prometheus_http_request_duration_seconds ' +
    'Histogram of latencies for HTTP requests.',
    '# TYPE prometheus_http_request_duration_seconds histogram',
    ...httpRequestDurationSamples,
  ];
}

function renderProcessMetrics(data: RuntimeMetricData): readonly string[] {
  const {
    processStartSeconds,
    processCpuSeconds,
    processResidentMemoryBytes,
    uptimeSeconds,
    platformProcessMetrics,
    eventLoopMetrics,
  } = data;
  return [
    '# HELP process_start_time_seconds Start time of the ' +
    'process since unix epoch in seconds.',
    '# TYPE process_start_time_seconds gauge',
    `process_start_time_seconds ${processStartSeconds}`,
    '# HELP process_cpu_seconds_total Total user and system ' +
    'CPU time spent in seconds.',
    '# TYPE process_cpu_seconds_total counter',
    `process_cpu_seconds_total ${processCpuSeconds}`,
    '# HELP process_resident_memory_bytes Resident memory size in bytes.',
    '# TYPE process_resident_memory_bytes gauge',
    `process_resident_memory_bytes ${processResidentMemoryBytes}`,
    '# HELP process_uptime_seconds Time since the process started in seconds.',
    '# TYPE process_uptime_seconds gauge',
    `process_uptime_seconds ${uptimeSeconds}`,
    ...platformProcessMetrics,
    ...eventLoopMetrics.exposition(),
  ];
}
