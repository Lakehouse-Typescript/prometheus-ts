import type { RuntimeMetricData } from './http-runtime-metrics.js';

function renderHeadStorageMetrics(
  headStorageBackingBytes: RuntimeMetricData['headStorageBackingBytes'],
): readonly string[] {
  if (!headStorageBackingBytes) {
    return [];
  }
  return [
    '# HELP prometheus_tsdb_head_sample_store_backing_bytes ' +
      'Allocated bytes for active head sample-store ' +
      'typed arrays and compact native histogram ' +
      'bucket buffers.',
    '# TYPE prometheus_tsdb_head_sample_store_backing_bytes gauge',
    'prometheus_tsdb_head_sample_store_backing_bytes ' +
      `${headStorageBackingBytes.sampleStore}`,
    '# HELP prometheus_tsdb_head_packed_index_backing_bytes ' +
      'Allocated bytes for packed active head ' +
      'series-index buffers.',
    '# TYPE prometheus_tsdb_head_packed_index_backing_bytes gauge',
    'prometheus_tsdb_head_packed_index_backing_bytes ' +
      `${headStorageBackingBytes.packedIndexes}`,
  ];
}

function renderHeadAndPreparationMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const { stats, queryPreparationMetrics } = data;
  return [
    '# HELP prometheus_tsdb_head_series Current number of ' +
    'series in the TSDB head.',
    '# TYPE prometheus_tsdb_head_series gauge',
    `prometheus_tsdb_head_series ${stats.headSeries}`,
    '# HELP prometheus_tsdb_head_samples Current number of ' +
    'samples in the TSDB head.',
    '# TYPE prometheus_tsdb_head_samples gauge',
    `prometheus_tsdb_head_samples ${stats.headSamples}`,
    ...renderHeadStorageMetrics(data.headStorageBackingBytes),
    ...(queryPreparationMetrics
      ? [
          '# HELP prometheus_tsdb_query_preparation_units_in_flight ' +
            'Estimated units reserved by query preparation, evaluation, HTTP ' +
            'result streaming, and rule or template result processing.',
          '# TYPE prometheus_tsdb_query_preparation_units_in_flight gauge',
          'prometheus_tsdb_query_preparation_units_in_flight ' +
            `${queryPreparationMetrics.inFlightUnits}`,
          '# HELP prometheus_tsdb_query_preparation_units_limit ' +
            'Shared estimated query resource-unit limit.',
          '# TYPE prometheus_tsdb_query_preparation_units_limit gauge',
          'prometheus_tsdb_query_preparation_units_limit ' +
            `${queryPreparationMetrics.unitsLimit}`,
          '# HELP ' +
          'prometheus_tsdb_query_preparation_reservation_failures' +
          '_total ' +
            'Query resource-unit reservations rejected ' +
            'by the shared limit.',
          '# TYPE ' +
          'prometheus_tsdb_query_preparation_reservation_failures' +
          '_total ' +
            'counter',
          'prometheus_tsdb_query_preparation_reservation_failures_total ' +
            `${queryPreparationMetrics.reservationFailures}`,
        ]
      : []),
  ];
}

function renderWalAndExemplarMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const { stats, walReplayStatus } = data;
  return [
    '# HELP prometheus_tsdb_wal_recovery_repairs_total ' +
    'Number of WAL corruption recovery operations completed ' +
    'since process start.',
    '# TYPE prometheus_tsdb_wal_recovery_repairs_total counter',
    'prometheus_tsdb_wal_recovery_repairs_total ' +
    `${walReplayStatus?.corruptionRecoveryCount ?? 0}`,
    '# HELP ' +
    'prometheus_tsdb_wal_metadata_source_sidecar_recoveries' +
    '_total Number of WAL metadata source sidecars ' +
    'recovered from WAL metadata after validation failure.',
    '# TYPE ' +
    'prometheus_tsdb_wal_metadata_source_sidecar_recoveries' +
    '_total counter',
    'prometheus_tsdb_wal_metadata_source_sidecar_recoveries' +
    '_total ' +
    `${walReplayStatus?.metadataSourceSidecarRecoveryCount ?? 0}`,
    '# HELP ' +
    'prometheus_tsdb_wal_metadata_source_sidecar_write_fail' +
    'ures_total Number of metadata source sidecar updates ' +
    'that failed after WAL metadata was synced.',
    '# TYPE ' +
    'prometheus_tsdb_wal_metadata_source_sidecar_write_fail' +
    'ures_total counter',
    'prometheus_tsdb_wal_metadata_source_sidecar_write_fail' +
    'ures_total ' +
    `${walReplayStatus?.metadataSourceSidecarWriteFailureCount ?? 0}`,
    '# HELP prometheus_tsdb_exemplars Current number of ' +
    'exemplars in the in-memory buffer.',
    '# TYPE prometheus_tsdb_exemplars gauge',
    `prometheus_tsdb_exemplars ${stats.exemplarCount}`,
  ];
}

function renderCompactionMetrics(
  compactionMetrics: RuntimeMetricData['compactionMetrics'],
): readonly string[] {
  return [
    '# HELP prometheus_tsdb_compactions_triggered_total ' +
    'Total number of triggered TSDB compaction operations.',
    '# TYPE prometheus_tsdb_compactions_triggered_total counter',
    'prometheus_tsdb_compactions_triggered_total ' +
    `${compactionMetrics.triggered}`,
    '# HELP prometheus_tsdb_compactions_failed_total Total ' +
    'number of TSDB compaction operations that failed.',
    '# TYPE prometheus_tsdb_compactions_failed_total counter',
    `prometheus_tsdb_compactions_failed_total ${compactionMetrics.failed}`,
    '# HELP prometheus_tsdb_compaction_in_progress Number ' +
    'of TSDB compaction operations currently in progress.',
    '# TYPE prometheus_tsdb_compaction_in_progress gauge',
    `prometheus_tsdb_compaction_in_progress ${compactionMetrics.inProgress}`,
    '# HELP prometheus_tsdb_compaction_duration_seconds ' +
    'Duration of completed and failed TSDB compaction runs.',
    '# TYPE prometheus_tsdb_compaction_duration_seconds histogram',
    ...compactionMetrics.durationBuckets.map(
      ({ upperBoundSeconds, count }) =>
        'prometheus_tsdb_compaction_duration_seconds_bucket{le="' +
        `${upperBoundSeconds}"} ${count}`,
    ),
    'prometheus_tsdb_compaction_duration_seconds_bucket{le="+Inf"} ' +
      `${compactionMetrics.durationCount}`,
    'prometheus_tsdb_compaction_duration_seconds_sum ' +
      `${compactionMetrics.durationSecondsSum}`,
    'prometheus_tsdb_compaction_duration_seconds_count ' +
      `${compactionMetrics.durationCount}`,
  ];
}

function renderPersistedBlockMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  const {
    stats,
    blockIndexDecodedSeriesCache,
    blockIndexDecodedSymbolCache,
  } = data;
  return [
    '# HELP prometheus_tsdb_blocks Number of persisted TSDB blocks.',
    '# TYPE prometheus_tsdb_blocks gauge',
    `prometheus_tsdb_blocks ${stats.blockCount}`,
    '# HELP prometheus_tsdb_block_samples Number of samples ' +
    'in persisted TSDB blocks.',
    '# TYPE prometheus_tsdb_block_samples gauge',
    `prometheus_tsdb_block_samples ${stats.blockSamples}`,
    '# HELP prometheus_tsdb_storage_blocks_bytes Number of ' +
    'bytes used by persisted TSDB blocks.',
    '# TYPE prometheus_tsdb_storage_blocks_bytes gauge',
    `prometheus_tsdb_storage_blocks_bytes ${stats.blockBytes}`,
    '# HELP ' +
    'prometheus_tsdb_block_index_packed_chunk_metadata_byte' +
    's Typed-array backing bytes for packed chunk metadata ' +
    'pages in persisted block indexes.',
    '# TYPE prometheus_tsdb_block_index_packed_chunk_metadata_bytes gauge',
    'prometheus_tsdb_block_index_packed_chunk_metadata_byte' +
    's ' +
    `${stats.blockIndexPackedChunkMetadataBytes}`,
    '# HELP prometheus_tsdb_block_index_symbol_table_bytes ' +
    'Retained UTF-8 bytes and typed-array offsets for ' +
    'compact persisted block symbol tables.',
    '# TYPE prometheus_tsdb_block_index_symbol_table_bytes gauge',
    'prometheus_tsdb_block_index_symbol_table_bytes ' +
    `${stats.blockIndexSymbolTableBytes}`,
    '# HELP ' +
    'prometheus_tsdb_block_series_fingerprint_backing_bytes ' +
    'Allocated byte-array backing for persisted block ' +
    'series SHA-256 fingerprints and occurrence counts.',
    '# TYPE prometheus_tsdb_block_series_fingerprint_backing_bytes gauge',
    'prometheus_tsdb_block_series_fingerprint_backing_bytes ' +
    `${stats.blockSeriesFingerprintBackingBytes}`,
    '# HELP ' +
    'prometheus_tsdb_block_index_decoded_series_cache_estim' +
    'ated_bytes Estimated retained bytes for decoded ' +
    'persisted block series metadata.',
    '# TYPE ' +
    'prometheus_tsdb_block_index_decoded_series_cache_estim' +
    'ated_bytes gauge',
    'prometheus_tsdb_block_index_decoded_series_cache_estim' +
    'ated_bytes ' +
    `${blockIndexDecodedSeriesCache.bytes}`,
    '# HELP ' +
    'prometheus_tsdb_block_index_decoded_series_cache_limit' +
    '_estimated_bytes Estimated byte limit for the decoded ' +
    'persisted block series metadata cache.',
    '# TYPE ' +
    'prometheus_tsdb_block_index_decoded_series_cache_limit' +
    '_estimated_bytes gauge',
    'prometheus_tsdb_block_index_decoded_series_cache_limit' +
    '_estimated_bytes ' +
    `${blockIndexDecodedSeriesCache.limitBytes}`,
    '# HELP ' +
    'prometheus_tsdb_block_index_decoded_symbol_cache_estim' +
    'ated_bytes Estimated retained bytes for decoded ' +
    'persisted block index symbols.',
    '# TYPE ' +
    'prometheus_tsdb_block_index_decoded_symbol_cache_estim' +
    'ated_bytes gauge',
    'prometheus_tsdb_block_index_decoded_symbol_cache_estim' +
    'ated_bytes ' +
    `${blockIndexDecodedSymbolCache.bytes}`,
    '# HELP ' +
    'prometheus_tsdb_block_index_decoded_symbol_cache_limit' +
    '_estimated_bytes Estimated byte limit for the decoded ' +
    'persisted block index symbol cache.',
    '# TYPE ' +
    'prometheus_tsdb_block_index_decoded_symbol_cache_limit' +
    '_estimated_bytes gauge',
    'prometheus_tsdb_block_index_decoded_symbol_cache_limit' +
    '_estimated_bytes ' +
    `${blockIndexDecodedSymbolCache.limitBytes}`,
    '# HELP prometheus_tsdb_retention_limit_seconds ' +
    'Configured time retention for persisted TSDB blocks.',
    '# TYPE prometheus_tsdb_retention_limit_seconds gauge',
    'prometheus_tsdb_retention_limit_seconds ' +
    `${stats.retentionDurationMs / 1_000}`,
    '# HELP prometheus_tsdb_retention_limit_bytes Maximum ' +
    'bytes retained in TSDB blocks; 0 disables size ' +
    'retention.',
    '# TYPE prometheus_tsdb_retention_limit_bytes gauge',
    `prometheus_tsdb_retention_limit_bytes ${stats.retentionSizeBytes}`,
    '# HELP prometheus_tsdb_size_retentions_total Number of ' +
    'compactions that removed blocks due to size retention.',
    '# TYPE prometheus_tsdb_size_retentions_total counter',
    `prometheus_tsdb_size_retentions_total ${stats.sizeRetentionsTotal}`,
    ...renderCompactionMetrics(data.compactionMetrics),
  ];
}

export function renderStorageMetrics(
  data: RuntimeMetricData,
): readonly string[] {
  return [
    ...renderHeadAndPreparationMetrics(data),
    ...renderWalAndExemplarMetrics(data),
    ...renderPersistedBlockMetrics(data),
  ];
}
