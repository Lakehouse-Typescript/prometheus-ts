import type { RuntimeMetricData } from './http-runtime-metrics.js';

type RemoteWriteMetrics = NonNullable<
  RuntimeMetricData['remoteWriteMetrics']
>;

function renderRemoteWriteRequestMetrics(
  remoteWriteMetrics: RemoteWriteMetrics,
): readonly string[] {
  return [
    '# HELP prometheus_remote_storage_samples_failed_total ' +
    'Number of samples which failed on send to remote ' +
    'storage, non-recoverable errors.',
    '# TYPE prometheus_remote_storage_samples_failed_total counter',
    'prometheus_remote_storage_samples_failed_total ' +
    `${remoteWriteMetrics.failedSamples}`,
    '# HELP prometheus_remote_storage_samples_dropped_total ' +
    'Number of samples intentionally dropped because a ' +
    'remote write queue reached its disk limit.',
    '# TYPE prometheus_remote_storage_samples_dropped_total counter',
    'prometheus_remote_storage_samples_dropped_total ' +
    `${remoteWriteMetrics.droppedSamples}`,
    '# HELP ' +
    'prometheus_remote_storage_exemplars_dropped_total ' +
    'Number of exemplars intentionally dropped because a ' +
    'remote write queue reached its disk limit.',
    '# TYPE prometheus_remote_storage_exemplars_dropped_total counter',
    'prometheus_remote_storage_exemplars_dropped_total ' +
    `${remoteWriteMetrics.droppedExemplars}`,
    '# HELP ' +
    'prometheus_remote_storage_requests_dropped_total ' +
    'Number of requests intentionally dropped because a ' +
    'remote write queue reached its disk limit.',
    '# TYPE prometheus_remote_storage_requests_dropped_total counter',
    'prometheus_remote_storage_requests_dropped_total ' +
    `${remoteWriteMetrics.droppedRequests}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_enqueue_failures_total ' +
    'Number of remote write batches that could not be ' +
    'persisted to the queue journal.',
    '# TYPE prometheus_remote_storage_queue_enqueue_failures_total counter',
    'prometheus_remote_storage_queue_enqueue_failures_total ' +
    `${remoteWriteMetrics.enqueueFailures}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_enqueue_batches_total ' +
    'Number of remote write enqueue batches written to ' +
    'destination journals.',
    '# TYPE prometheus_remote_storage_queue_enqueue_batches_total counter',
    'prometheus_remote_storage_queue_enqueue_batches_total ' +
    `${remoteWriteMetrics.enqueueBatches}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_enqueue_requests_total ' +
    'Number of remote write requests durably queued.',
    '# TYPE prometheus_remote_storage_queue_enqueue_requests_total counter',
    'prometheus_remote_storage_queue_enqueue_requests_total ' +
    `${remoteWriteMetrics.enqueuedRequests}`,
  ];
}

function renderRemoteWriteJournalMetrics(
  remoteWriteMetrics: RemoteWriteMetrics,
): readonly string[] {
  return [
    '# HELP ' +
    'prometheus_remote_storage_queue_enqueue_write_duration' +
    '_seconds Time spent writing and syncing remote write ' +
    'enqueue batches.',
    '# TYPE ' +
    'prometheus_remote_storage_queue_enqueue_write_duration' +
    '_seconds summary',
    'prometheus_remote_storage_queue_enqueue_write_duration' +
    '_seconds_sum ' +
    `${remoteWriteMetrics.enqueueWriteDurationSecondsSum}`,
    'prometheus_remote_storage_queue_enqueue_write_duration' +
    '_seconds_count ' +
    `${remoteWriteMetrics.enqueueWriteDurationCount}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_journal_recoveries_tot' +
    'al Number of remote write queue journals recovered ' +
    'since process start.',
    '# TYPE prometheus_remote_storage_queue_journal_recoveries_total counter',
    'prometheus_remote_storage_queue_journal_recoveries_tot' +
    'al ' +
    `${remoteWriteMetrics.journalRecoveries}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_journal_recovered_reco' +
    'rds_total Number of valid remote write journal records ' +
    'restored during recovery.',
    '# TYPE ' +
    'prometheus_remote_storage_queue_journal_recovered_reco' +
    'rds_total counter',
    'prometheus_remote_storage_queue_journal_recovered_reco' +
    'rds_total ' +
    `${remoteWriteMetrics.journalRecoveredRecords}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_journal_corrupt_record' +
    's_total Number of invalid remote write journal records ' +
    'found during recovery.',
    '# TYPE ' +
    'prometheus_remote_storage_queue_journal_corrupt_record' +
    's_total counter',
    'prometheus_remote_storage_queue_journal_corrupt_record' +
    's_total ' +
    `${remoteWriteMetrics.journalCorruptRecords}`,
    '# HELP ' +
    'prometheus_remote_storage_remotestorage_number_of_fail' +
    'ed_samples_total Number of samples dropped by remote ' +
    'write endpoints.',
    '# TYPE ' +
    'prometheus_remote_storage_remotestorage_number_of_fail' +
    'ed_samples_total counter',
    'prometheus_remote_storage_remotestorage_number_of_fail' +
    'ed_samples_total ' +
    `${remoteWriteMetrics.failedSamples}`,
  ];
}

function renderRemoteWriteBufferMetrics(
  remoteWriteMetrics: RemoteWriteMetrics,
): readonly string[] {
  return [
    '# HELP prometheus_remote_storage_samples_total Number ' +
    'of samples successfully sent to remote write ' +
    'endpoints.',
    '# TYPE prometheus_remote_storage_samples_total counter',
    `prometheus_remote_storage_samples_total ${remoteWriteMetrics.sentSamples}`,
    '# HELP prometheus_remote_storage_samples_pending ' +
    'Number of samples waiting for remote write delivery.',
    '# TYPE prometheus_remote_storage_samples_pending gauge',
    'prometheus_remote_storage_samples_pending ' +
    `${remoteWriteMetrics.pendingSamples}`,
    '# HELP prometheus_remote_storage_pending_requests ' +
    'Number of remote write requests waiting for delivery.',
    '# TYPE prometheus_remote_storage_pending_requests gauge',
    'prometheus_remote_storage_pending_requests ' +
    `${remoteWriteMetrics.pendingRequests}`,
    '# HELP prometheus_remote_storage_queue_memory_items ' +
    'Number of samples, histograms, exemplars, and ' +
    'metadata-only requests whose bodies are held in queue ' +
    'memory.',
    '# TYPE prometheus_remote_storage_queue_memory_items gauge',
    'prometheus_remote_storage_queue_memory_items ' +
    `${remoteWriteMetrics.pendingMemoryItems}`,
    '# HELP prometheus_remote_storage_queue_memory_samples ' +
    'Samples and histograms currently resident in remote ' +
    'write queue request bodies.',
    '# TYPE prometheus_remote_storage_queue_memory_samples gauge',
    'prometheus_remote_storage_queue_memory_samples ' +
    `${remoteWriteMetrics.pendingMemorySamples}`,
    '# HELP prometheus_remote_storage_queue_capacity ' +
    'Combined sample capacity for configured remote write ' +
    'queues.',
    '# TYPE prometheus_remote_storage_queue_capacity gauge',
    'prometheus_remote_storage_queue_capacity ' +
    `${remoteWriteMetrics.queueCapacity}`,
    '# HELP prometheus_remote_storage_queue_memory_bytes ' +
    'Serialized bytes held in pending remote write queue ' +
    'request buffers.',
    '# TYPE prometheus_remote_storage_queue_memory_bytes gauge',
    'prometheus_remote_storage_queue_memory_bytes ' +
    `${remoteWriteMetrics.pendingMemoryBytes}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_in_flight_request_byte' +
    's Serialized payload bytes in remote write requests ' +
    'currently being sent; this includes bodies already ' +
    'counted in queue memory.',
    '# TYPE prometheus_remote_storage_queue_in_flight_request_bytes gauge',
    'prometheus_remote_storage_queue_in_flight_request_byte' +
    's ' +
    `${remoteWriteMetrics.inFlightRequestBytes}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_in_flight_request_bytes_' +
    'limit ' +
    'Combined transient request memory budget for configured ' +
    'remote write queues.',
    '# TYPE ' +
    'prometheus_remote_storage_queue_in_flight_request_bytes_' +
    'limit gauge',
    'prometheus_remote_storage_queue_in_flight_request_bytes_' +
    'limit ' +
    `${remoteWriteMetrics.inFlightRequestBytesLimit}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_memory_bytes_limit ' +
    'Combined pending request buffer byte budget for ' +
    'configured remote write queues.',
    '# TYPE prometheus_remote_storage_queue_memory_bytes_limit gauge',
    'prometheus_remote_storage_queue_memory_bytes_limit ' +
    `${remoteWriteMetrics.memoryBytesLimit}`,
  ];
}

function renderRemoteWriteMetadataMetrics(
  remoteWriteMetrics: RemoteWriteMetrics,
): readonly string[] {
  return [
    '# HELP ' +
    'prometheus_remote_storage_queue_metadata_catalog_famil' +
    'ies Metric families retained in stateless Remote Write ' +
    '2.0 metadata caches across configured endpoints.',
    '# TYPE prometheus_remote_storage_queue_metadata_catalog_families gauge',
    'prometheus_remote_storage_queue_metadata_catalog_famil' +
    'ies ' +
    `${remoteWriteMetrics.metadataCatalogFamilies}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_metadata_catalog_entri' +
    'es Metric metadata variants retained in stateless ' +
    'Remote Write 2.0 caches across configured endpoints.',
    '# TYPE prometheus_remote_storage_queue_metadata_catalog_entries gauge',
    'prometheus_remote_storage_queue_metadata_catalog_entri' +
    'es ' +
    `${remoteWriteMetrics.metadataCatalogEntries}`,
    '# HELP prometheus_remote_storage_queue_pending_bytes ' +
    'Serialized bytes for remote write requests waiting for ' +
    'delivery.',
    '# TYPE prometheus_remote_storage_queue_pending_bytes gauge',
    'prometheus_remote_storage_queue_pending_bytes ' +
    `${remoteWriteMetrics.pendingJournalBytes}`,
    '# HELP prometheus_remote_storage_queue_disk_bytes ' +
    'Bytes currently used by remote write queue journals.',
    '# TYPE prometheus_remote_storage_queue_disk_bytes gauge',
    'prometheus_remote_storage_queue_disk_bytes ' +
    `${remoteWriteMetrics.journalBytes}`,
    '# HELP ' +
    'prometheus_remote_storage_queue_disk_bytes_limit ' +
    'Configured maximum size, in bytes, of remote write ' +
    'queue journals.',
    '# TYPE prometheus_remote_storage_queue_disk_bytes_limit gauge',
    'prometheus_remote_storage_queue_disk_bytes_limit ' +
    `${remoteWriteMetrics.journalBytesLimit}`,
    '# HELP ' +
    'prometheus_remote_storage_retried_requests_total ' +
    'Number of remote write request retries.',
    '# TYPE prometheus_remote_storage_retried_requests_total counter',
    'prometheus_remote_storage_retried_requests_total ' +
    `${remoteWriteMetrics.retriedRequests}`,
    '# HELP prometheus_remote_storage_remotestorage_total ' +
    'Number of configured remote write endpoints.',
    '# TYPE prometheus_remote_storage_remotestorage_total gauge',
    'prometheus_remote_storage_remotestorage_total ' +
    `${remoteWriteMetrics.endpoints}`,  ];
}

export function renderRemoteWriteMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const { remoteWriteMetrics } = data;
  if (!remoteWriteMetrics) {
    return [];
  }
  return [
    ...renderRemoteWriteRequestMetrics(remoteWriteMetrics),
    ...renderRemoteWriteJournalMetrics(remoteWriteMetrics),
    ...renderRemoteWriteBufferMetrics(remoteWriteMetrics),
    ...renderRemoteWriteMetadataMetrics(remoteWriteMetrics),
  ];
}

export function renderRemoteReadMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const { remoteReadMetrics } = data;
  if (!remoteReadMetrics) {
    return [];
  }
  return [
    '# HELP prometheus_remote_storage_read_endpoints Number ' +
    'of configured remote read endpoints.',
    '# TYPE prometheus_remote_storage_read_endpoints gauge',
    `prometheus_remote_storage_read_endpoints ${remoteReadMetrics.endpoints}`,
    '# HELP prometheus_remote_storage_read_queries_total ' +
    'Number of queries sent to remote read endpoints.',
    '# TYPE prometheus_remote_storage_read_queries_total counter',
    `prometheus_remote_storage_read_queries_total ${remoteReadMetrics.queries}`,
    '# HELP prometheus_remote_storage_read_errors_total ' +
    'Number of remote read query failures.',
    '# TYPE prometheus_remote_storage_read_errors_total counter',
    `prometheus_remote_storage_read_errors_total ${remoteReadMetrics.errors}`,
    '# HELP prometheus_remote_storage_read_series_total ' +
    'Number of time series returned by remote read ' +
    'endpoints.',
    '# TYPE prometheus_remote_storage_read_series_total counter',
    `prometheus_remote_storage_read_series_total ${remoteReadMetrics.series}`,
    '# HELP prometheus_remote_storage_read_samples_total ' +
    'Number of samples returned by remote read endpoints.',
    '# TYPE prometheus_remote_storage_read_samples_total counter',
    `prometheus_remote_storage_read_samples_total ${remoteReadMetrics.samples}`,
    '# HELP ' +
    'prometheus_remote_storage_read_request_duration_second' +
    's_sum Cumulative duration of remote read requests.',
    '# TYPE ' +
    'prometheus_remote_storage_read_request_duration_second' +
    's_sum counter',
    'prometheus_remote_storage_read_request_duration_second' +
    's_sum ' +
    `${remoteReadMetrics.requestDurationSeconds}`,
  ];
}

export function renderOtlpMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const { otlpMetrics } = data;
  return [
    ...(otlpMetrics
      ? [
          '# HELP prometheus_otlp_receiver_requests_total Number ' +
          'of OTLP metrics requests received.',
          '# TYPE prometheus_otlp_receiver_requests_total counter',
          `prometheus_otlp_receiver_requests_total ${otlpMetrics.requests}`,
          '# HELP prometheus_otlp_receiver_errors_total Number of ' +
          'OTLP metrics requests that failed.',
          '# TYPE prometheus_otlp_receiver_errors_total counter',
          `prometheus_otlp_receiver_errors_total ${otlpMetrics.errors}`,
          '# HELP ' +
          'prometheus_otlp_receiver_accepted_data_points_total ' +
          'Number of OTLP data points accepted into the TSDB.',
          '# TYPE prometheus_otlp_receiver_accepted_data_points_total counter',
          'prometheus_otlp_receiver_accepted_data_points_total ' +
          `${otlpMetrics.acceptedDataPoints}`,
          '# HELP ' +
          'prometheus_otlp_receiver_rejected_data_points_total ' +
          'Number of OTLP data points rejected during ' +
          'translation.',
          '# TYPE prometheus_otlp_receiver_rejected_data_points_total counter',
          'prometheus_otlp_receiver_rejected_data_points_total ' +
          `${otlpMetrics.rejectedDataPoints}`,
          '# HELP ' +
          'prometheus_otlp_receiver_request_duration_seconds_sum ' +
          'Cumulative duration of OTLP metrics requests.',
          '# TYPE ' +
          'prometheus_otlp_receiver_request_duration_seconds_sum ' +
          'counter',
          'prometheus_otlp_receiver_request_duration_seconds_sum ' +
          `${otlpMetrics.requestDurationSeconds}`,
        ]
      : []),
    '',
  ];
}

