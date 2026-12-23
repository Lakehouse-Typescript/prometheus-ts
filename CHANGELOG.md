# Changelog

## 0.5.0 — 2026-12-23

- Tracks Prometheus 3.17.0: the pinned upstream PromQL fixtures move to
  v3.17.0 and all 2,568 cases pass, including the new bitwise operators.
- Drops `__type__` and `__unit__` with the metric name in PromQL results, as
  Prometheus does whether or not type and unit labels are enabled.
- Matches Prometheus for `min_of`/`max_of` NaN handling, histogram statistics
  decoding, and rejecting `info(v, {})`.
- Prints queries that parse back unchanged: parenthesized offset expressions,
  `anchored`/`smoothed` on instant selectors, invalid UTF-8 escapes, signed
  `^` operands, and Prometheus-style aggregations such as `sum(x)`.
- Builds alert labels like Prometheus: group labels are templated, schema
  labels are removed, and `alertname` always names the rule.
- Validates static `__type__` relabel replacements and empty `labelmap`
  replacements.
- Keeps target metadata under post-relabel family names when
  `metric_relabel_configs` are set, and speeds up per-sample metadata lookup.
- Detects protobuf native histograms like Prometheus, keeps federated NHCB
  buckets cumulative after float rounding, and keeps Hetzner Cloud servers
  without a public IP.
- Includes promoted resource attributes in OTLP `target_info`, skips it when
  only identifying attributes exist, and records it as a gauge.

## 0.4.0 — 2026-12-22
- Improves storage lock recovery, alert delivery, query resource accounting,
  and Prometheus configuration compatibility.
- Preserves valid remote writes and local query results when individual
  samples or remote-read endpoints fail.

## 0.3.0 — 2026-12-20

- Adds benchmark suites for PromQL compatibility and TSDB ingestion.
- Improves query evaluation and block storage with cooperative processing and
  more efficient indexed-series access.
- Bounds remote-write memory use and compacts queued requests while preserving
  durable retry behavior.
- Improves remote-read, OTLP, histogram, and WAL error handling.
- Adds configuration and operational guidance for the new capabilities.

## 0.2.0 — 2026-12-12

- Expands PromQL support with UTF-8 and dotted names, extended selectors,
  duration expressions, and additional native histogram operations.
- Adds cooperative query evaluation, range-query fast paths, query statistics,
  and shared query resource limits.
- Improves TSDB storage with compact head indexes, typed-array sample chunks,
  native histogram storage, block compaction, and recovery handling.
- Adds Prometheus Remote Read and Remote Write protocol support, OTLP metrics
  ingestion, and request-size controls.
- Rejects nested lifecycle calls from discovery callbacks to prevent hangs.

## 0.1.0 — 2026-12-10

- Introduces a PromQL monitoring server for Node.js with a durable local time-series database.
- Adds target scraping, service discovery, recording and alerting rules, and Alertmanager delivery.
- Provides the `prometheus-ts` server command, `promtool` validation and TSDB commands, and TypeScript APIs.
- Includes configuration, API, storage, discovery, rule, and command-line guides.
