# Changelog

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
