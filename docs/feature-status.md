# Supported features

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

Look up supported protocols, storage formats, and PromQL features here.
For a running instance, check `/api/v1/features` for its active capabilities.
To enable optional features, pass their names as a comma-separated list:

```sh
prometheus --config.file=prometheus.yml \
  --enable-feature=exemplar-storage,promql-per-step-stats
```

Use the [quick start](../README.md#quick-start) to build and configure the
server.

On this page

- [Scraping and discovery](#scraping-and-discovery)
- [Storage and ingestion](#storage-and-ingestion)
- [Metric metadata and start timestamps](#metric-metadata-and-start-timestamps)
- [PromQL](#promql)

## Scraping and discovery

| Area | Support |
| --- | --- |
| Scrape formats | Prometheus protobuf, Prometheus text 0.0.4 and 1.0.0, OpenMetrics 0.0.1 and 1.0.0. The `openmetrics2` feature adds [OpenMetrics 2.0 and its release candidate](practices/openmetrics2.md). |
| Negotiation | Ordered protocol preferences and UTF-8 name escaping. Gzip by default, with Zstandard available through `zstd-scrape`. |
| Discovery | Static, file, DNS, HTTP, containers, registries, and cloud providers. [Provider index](discovery.md) |
| Relabeling | Ordered target and metric relabeling with RE2 expressions. [Scrape configuration](configuration.md#scrape-metrics) |
| Histograms | Classic histograms, standard exponential native histograms, and native histograms with custom buckets. [Scrape options](configuration.md#collect-histograms-and-metadata) |

## Storage and ingestion

| Area | Support |
| --- | --- |
| Local TSDB | Indexed head, native Prometheus write-ahead log (WAL), and Prometheus-compatible blocks with XOR, XOR2, and native histogram chunks. [Architecture](architecture.md) |
| TSDB retention and maintenance | Two-hour head cuts, retention-bounded exponential block compaction, time and size retention, WAL checkpoints, and opt-in snapshots and deletions. [Architecture](architecture.md#storage-lifecycle) · [Configuration](configuration.md#set-storage-retention) · [Admin endpoints](api.md#manage-stored-data) |
| Remote Write | 1.0 and 2.0 over Snappy-compressed protobuf. Outbound requests are journaled per destination. To receive writes at `/api/v1/write`, set `--web.enable-remote-write-receiver`. [Remote Write](practices/remote_write.md) |
| Remote Read | 1.0 raw samples or streamed XOR, XOR2, and native histogram chunks. Queries and rules can combine remote and local data. [Remote Read](practices/remote_read.md) |
| OTLP metrics | HTTP protobuf and JSON, resource and scope translation, and opt-in delta modes. [OpenTelemetry metrics](practices/otlp.md) |
| Exemplars | `exemplar-storage` enables the WAL-replayed circular buffer. `storage.exemplars.max_exemplars` defaults to `100000`. Set `0` to turn off the local buffer. Query with `/api/v1/query_exemplars`. |
| Federation | `/federate` selects current samples with repeated `match[]` selectors and adds external labels. Supports Prometheus text, protobuf encodings, and opt-in OpenMetrics 2.0. |
| Head snapshot | `memory-snapshot-on-shutdown` saves the retained server head, metadata, exemplars, and WAL position. Startup validates the snapshot and replays later records. |

The TSDB reads Prometheus blocks in the data directory and blocks in the
server's `blocks/` directory. When both layouts contain blocks, the library's
`blockDirectory` option selects the desired directory. Native histogram chunks
include custom buckets, and the reader also handles the older local encoding.

## Metric metadata and start timestamps

Scrapes, Remote Write, OTLP, and recording rules contribute metric-family
metadata to the TSDB. Query `/api/v1/metadata` to see stored variants. Use
`metric`, `limit`, or `limit_per_metric` to narrow the result. Query
`/api/v1/targets/metadata` for metadata with the scrape target's labels.

Use `--enable-feature=type-and-unit-labels` to store queryable `__type__` and
`__unit__` labels from scrapes, Remote Write 2.0, OTLP, and recording rules.
For example, `{__type__="counter",__unit__="seconds"}` selects counters
measured in seconds. PromQL applies metric-name behavior to the new labels.
For float samples, `rate()` and `increase()` use type labels for counter
annotations, or use conventional metric name suffixes when the flag is off.
Remote Write 2.0 can derive outgoing metadata from the labels.

Start timestamps are the start of a metric's current accumulation. The
flags below control how `prometheus-ts` collects, stores, and queries them.
Pass one or more with `--enable-feature`, separated by commas.

| Feature flag | Effect |
| --- | --- |
| `st-storage` | Persists sample start timestamps, including those received through Prometheus protobuf, OpenMetrics 1.0, and Remote Write 2.0. |
| `created-timestamp-zero-ingestion` | Reads start timestamps from protobuf or OpenMetrics `_created` samples and writes zero-valued samples at the start time when storage can accept them. It also handles start timestamps on received Remote Write samples. |
| `st-synthesis` | Adds start timestamps to cumulative scrape metrics. |
| `use-start-timestamps` | Uses stored timestamps in `rate()`, `irate()`, `increase()`, and `resets()`. Also enable `promql-experimental-functions` to query `start_timestamp()`. |

The ingestion flags prefer protobuf when the scrape protocol order is
implicit. The instant and range APIs accept the
`X-Prometheus-Use-Start-Timestamps: true` or `false` header to override the
query setting for a single request.

Synthesis supports counters, summaries, and histograms. The first observation
sets the baseline, subsequent values are normalized to it, and a reset begins
a new baseline.

## PromQL

PromQL supports instant and range selectors, vector matching, aggregations,
subqueries, and float and native histogram samples. Subquery timestamps
align to the Unix epoch. When you omit a resolution, the server uses
`global.evaluation_interval`. Selectors and subqueries support fixed `@`
timestamps, `@ start()`, `@ end()`, and relative offsets.

| Feature | Usage |
| --- | --- |
| UTF-8 names | PromQL accepts unquoted Unicode and dotted names by default. |
| Literals | Single-quoted, double-quoted, and raw backtick strings. Decimal and hexadecimal numbers can use digit separators. Durations can combine ordered units. |
| Duration expressions | Use arithmetic in range selectors, subquery ranges and resolutions, and offsets, such as `rate(http_requests_total[5m * 2])`. Bare numbers are seconds. |
| Extended selectors | `anchored` uses the latest sample in the lookback window when available and the final sample in the range. It works with `rate`, `increase`, `delta`, `changes`, and `resets`. `smoothed` interpolates for `rate`, `increase`, `delta`, and instant selectors. |
| Bitwise operators | `bitand`, `bitor`, and `bitxor` accept scalar or vector float operands that are exact non-negative integers through `2^53 - 1`. |
| Native histogram operations | Includes compatible arithmetic, rates, quantiles and fractions, count and sum, variance and deviation, presence and over-time functions, and `count_values`. The `</` and `>/` operators trim buckets at a scalar or float-vector threshold. |

Grouping and vector-matching labels follow the same unquoted label-name
syntax as selectors.

### Opt-in query features

The formatter quotes names outside the legacy syntax by default. Set
`promql-unquoted-utf8-names` to print Unicode and dotted names as identifiers.

| Feature flag | What it enables |
| --- | --- |
| `promql-experimental-functions` | `info()` label enrichment, `limitk()` and `limit_ratio()` sampling, query-window functions such as `step()` and `range()`, and experimental histogram, sorting, smoothing, and range statistics functions. |
| `promql-binop-fill-modifiers` | `fill(value)`, `fill_left(value)`, and `fill_right(value)` after the vector matching and grouping modifiers. |
| `promql-delayed-name-removal` | Keeps `__name__` available during intermediate evaluation so `label_replace` and `label_join` can rewrite metric names. |
| `promql-native-histograms-as-classic` | Projects native histograms with custom buckets into cumulative `_bucket` samples with `le` labels, plus `_sum` and `_count`. Works in queries, rules, and Remote Read. Use `--query.convert-classic-histograms-from=nhcb` to select the default conversion kind explicitly. |
| `promql-per-step-stats`, `query-cost`, `search-api` | Query statistics, estimates and limits, and indexed search. [HTTP API](api.md#query-over-http) |

Instant and range evaluation can report native histogram annotations, such
as monotonicity repairs in `histogram_quantile`. The HTTP API puts them in
`warnings` and `infos`. TypeScript callers can use `onAnnotation`.
