import type { RuntimeMetricData } from './http-runtime-metrics.js';

function renderTargetPoolMetrics(
  pools: NonNullable<RuntimeMetricData['scrapeMetrics']>['pools'],
): readonly string[] {
  return [
    '# HELP prometheus_target_scrape_pool_target_limit ' +
    'Maximum number of targets allowed in each scrape pool.',
    '# TYPE prometheus_target_scrape_pool_target_limit gauge',
    ...pools.map(
      (pool) =>
        'prometheus_target_scrape_pool_target_limit{scrape_job=' +
        JSON.stringify(pool.jobName) +
        '} ' +
        pool.targetLimit,
    ),
    '# HELP prometheus_target_scrape_pool_targets Current ' +
    'number of targets in each scrape pool.',
    '# TYPE prometheus_target_scrape_pool_targets gauge',
    ...pools.map(
      (pool) =>
        'prometheus_target_scrape_pool_targets{scrape_job=' +
        JSON.stringify(pool.jobName) +
        '} ' +
        pool.targets,
    ),
  ];
}

function renderQueryEngineMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const {
    queryLog,
    templateMetrics,
    queryCostMetrics,
    querySamplesMetrics,
  } = data;
  return [
    ...(queryLog
      ? [
          '# HELP prometheus_engine_query_log_enabled Whether the ' +
          'query log is enabled.',
          '# TYPE prometheus_engine_query_log_enabled gauge',
          `prometheus_engine_query_log_enabled ${queryLog.enabled ? 1 : 0}`,
          '# HELP prometheus_engine_query_log_failures_total ' +
          'Number of queries that could not be written to the ' +
          'query log.',
          '# TYPE prometheus_engine_query_log_failures_total counter',
          `prometheus_engine_query_log_failures_total ${queryLog.failures}`,
        ]
      : []),
    '# HELP prometheus_template_text_expansions_total The ' +
    'total number of template text expansions.',
    '# TYPE prometheus_template_text_expansions_total counter',
    `prometheus_template_text_expansions_total ${templateMetrics.expansions}`,
    '# HELP ' +
    'prometheus_template_text_expansion_failures_total The ' +
    'total number of template text expansion failures.',
    '# TYPE prometheus_template_text_expansion_failures_total counter',
    'prometheus_template_text_expansion_failures_total ' +
    `${templateMetrics.failures}`,
    ...(queryCostMetrics
      ? [
          '# HELP prometheus_engine_query_rejected_total Number ' +
          'of queries rejected by query cost limits.',
          '# TYPE prometheus_engine_query_rejected_total counter',
          ...Object.entries(queryCostMetrics.rejected).map(
            ([reason, count]) =>
              'prometheus_engine_query_rejected_total{reason=' +
              `${JSON.stringify(reason)}` +
              '} ' +
              `${count}`,
          ),
          ...renderQueryCostHistogram(
            'prometheus_engine_query_series_touched',
            'Per-query number of unique series touched across selectors.',
            queryCostMetrics.seriesTouched,
          ),
          ...renderQueryCostHistogram(
            'prometheus_engine_query_samples_read',
            'Per-query number of samples read in engine sample units.',
            queryCostMetrics.samplesRead,
          ),
        ]
      : []),
    ...(querySamplesMetrics
      ? [
          '# HELP prometheus_engine_query_samples_total Total ' +
          'number of samples loaded by all PromQL queries, ' +
          'counting full range-vector windows at every evaluation ' +
          'step.',
          '# TYPE prometheus_engine_query_samples_total counter',
          `prometheus_engine_query_samples_total ${querySamplesMetrics.total}`,
          '# HELP prometheus_engine_query_samples_read_total ' +
          'Total number of distinct sample points read by all ' +
          'PromQL queries.',
          '# TYPE prometheus_engine_query_samples_read_total counter',
          'prometheus_engine_query_samples_read_total ' +
          `${querySamplesMetrics.samplesRead}`,
        ]
      : []),
  ];
}

function renderScrapeAndNotificationMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const { scrapeMetrics, notificationMetrics, statusNotificationMetrics } =
    data;
  return [
    ...(scrapeMetrics ? [
        ...renderTargetPoolMetrics(scrapeMetrics.pools),
        '# HELP ' +
        'prometheus_target_scrape_pool_exceeded_target_limit_to' +
        'tal Number of target limit exceedances during target ' +
        'synchronization.',
        '# TYPE prometheus_target_scrape_pool_exceeded_target_' +
        'limit_total counter',
        'prometheus_target_scrape_pool_exceeded_target_limit_total ' +
          scrapeMetrics.exceededTargetLimitTotal,
        '# HELP ' +
        'prometheus_target_scrapes_exceeded_native_histogram_bu' +
        'cket_limit_total Number of scrapes rejected because ' +
        'native histogram bucket limits could not be satisfied.',
        '# TYPE ' +
        'prometheus_target_scrapes_exceeded_native_histogram_bu' +
        'cket_limit_total counter',
        'prometheus_target_scrapes_exceeded_native_histogram_' +
        'bucket_limit_total ' +
          scrapeMetrics.exceededNativeHistogramBucketLimitTotal,
        '# HELP prometheus_target_scrape_iterations_missed_total ' +
          'Number of scheduled scrape iterations missed while processing ' +
          'or waiting.',
        '# TYPE prometheus_target_scrape_iterations_missed_total counter',
        'prometheus_target_scrape_iterations_missed_total ' +
          (scrapeMetrics.scrapeIterationsMissedTotal ?? 0),
        '# HELP ' +
        'prometheus_target_scrape_start_timestamp_synthesis_out' +
        '_of_order_total Number of cumulative scraped samples ' +
        'skipped because synthesis requires ordered samples.',
        '# TYPE ' +
        'prometheus_target_scrape_start_timestamp_synthesis_out' +
        '_of_order_total counter',
        'prometheus_target_scrape_start_timestamp_synthesis_out_' +
        'of_order_total ' +
          scrapeMetrics.startTimestampSynthesisOutOfOrderTotal,
        '# HELP prometheus_target_scrape_failure_log_enabled ' +
        'Whether scrape failure logging is enabled.',
        '# TYPE prometheus_target_scrape_failure_log_enabled gauge',
        'prometheus_target_scrape_failure_log_enabled ' +
        `${scrapeMetrics.scrapeFailureLogEnabled ? 1 : 0}`,
        '# HELP ' +
        'prometheus_target_scrape_failure_log_failures_total ' +
        'Number of scrape failures that could not be written to ' +
        'the scrape failure log.',
        '# TYPE prometheus_target_scrape_failure_log_failures_total counter',
        'prometheus_target_scrape_failure_log_failures_total ' +
        `${scrapeMetrics.scrapeFailureLogFailuresTotal}`,
    ] : []),
    ...(notificationMetrics
      ? [
          '# HELP ' +
          'prometheus_notifications_alertmanagers_discovered ' +
          'Number of configured Alertmanager endpoints.',
          '# TYPE prometheus_notifications_alertmanagers_discovered gauge',
          'prometheus_notifications_alertmanagers_discovered ' +
          `${notificationMetrics.alertmanagers}`,
          '# HELP prometheus_notifications_sent_total Number of ' +
          'successful Alertmanager requests.',
          '# TYPE prometheus_notifications_sent_total counter',
          `prometheus_notifications_sent_total ${notificationMetrics.sent}`,
          '# HELP prometheus_notifications_errors_total Number of ' +
          'failed Alertmanager requests.',
          '# TYPE prometheus_notifications_errors_total counter',
          `prometheus_notifications_errors_total ${notificationMetrics.errors}`,
          '# HELP prometheus_notifications_alerts Current firing ' +
          'alerts queued for delivery.',
          '# TYPE prometheus_notifications_alerts gauge',
          `prometheus_notifications_alerts ${notificationMetrics.activeAlerts}`,
          '# HELP prometheus_notifications_resolved_alerts ' +
          'Resolved alerts retained for delivery.',
          '# TYPE prometheus_notifications_resolved_alerts gauge',
          'prometheus_notifications_resolved_alerts ' +
          `${notificationMetrics.resolvedAlerts}`,
        ]
      : []),
    ...(statusNotificationMetrics ? [
        '# HELP prometheus_api_notification_active_subscribers ' +
        'Current number of live notification subscribers.',
        '# TYPE prometheus_api_notification_active_subscribers gauge',
        'prometheus_api_notification_active_subscribers ' +
        `${statusNotificationMetrics.activeSubscribers}`,
        '# HELP prometheus_api_notification_updates_sent_total ' +
        'Number of notification updates offered to live ' +
        'subscribers.',
        '# TYPE prometheus_api_notification_updates_sent_total counter',
        'prometheus_api_notification_updates_sent_total ' +
        `${statusNotificationMetrics.updatesSentTotal}`,
        '# HELP ' +
        'prometheus_api_notification_updates_dropped_total ' +
        'Number of notification updates dropped for full ' +
        'subscriber queues.',
        '# TYPE prometheus_api_notification_updates_dropped_total counter',
        'prometheus_api_notification_updates_dropped_total ' +
          `${statusNotificationMetrics.updatesDroppedTotal}`,
    ] : []),
  ];
}

export function renderQueryAndTargetMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  return [
    ...renderQueryEngineMetrics(data),
    ...renderScrapeAndNotificationMetrics(data),
  ];
}

function renderQueryCostHistogram(
  name: string,
  help: string,
  histogram: Readonly<{
    count: number;
    sum: number;
    buckets: readonly number[];
  }>,
): readonly string[] {
  const bounds = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000];
  return [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} histogram`,
    ...bounds.map(
      (bound, index) =>
        `${name}_bucket{le="${bound}"} ${histogram.buckets[index] ?? 0}`,
    ),
    `${name}_bucket{le="+Inf"} ${histogram.count}`,
    `${name}_sum ${histogram.sum}`,
    `${name}_count ${histogram.count}`,
  ];
}
