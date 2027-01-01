# Configuration

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

Start with the [quickstart configuration](../README.md#quick-start) to scrape
the server's own metrics. The server reads settings from three places.

- **Scrape jobs, rules, retention, and remote endpoints**. `prometheus.yml` via
  `--config.file`
- **Listener, storage directory, and feature flags**. Server command line
- **Incoming TLS, Basic Auth, and web rate limits**. `web.yml` via
  `--web.config.file`

See the [annotated `prometheus.yml`](../prometheus.yml.example) for more
examples.

On this page

- [Scrape metrics](#scrape-metrics)
- [Set storage retention](#set-storage-retention)
- [Run in Agent mode](#run-in-agent-mode)
- [Configure web access](#configure-web-access)
- [Reload and check readiness](#reload-and-check-readiness)
- [Troubleshoot a scrape](#troubleshoot-a-scrape)
- [Log queries and scrape diagnostics](#log-queries-and-scrape-diagnostics)

## Scrape metrics

Suppose you have an exporter listening on port 9100. Add the `node` job to the
existing `scrape_configs` list in `prometheus.yml` to fetch its `/metrics`
endpoint every 30 seconds.

```yaml
scrape_configs:
  - job_name: node
    scrape_interval: 30s
    static_configs:
      - targets: ['127.0.0.1:9100']
```

The global scrape interval and timeout default to `1m` and `10s`. Each job
inherits these settings and can override them. Keep the timeout within the
interval.

Targets start on stable, evenly distributed offsets within each configured
scrape interval, so larger pools spread their requests across the interval.

Validate and reload the file, then look for `node` on the **Targets** page or
query `up{job="node"}`. A value of `1` means the last scrape succeeded.
[Reload instructions](#reload-and-check-readiness)

To monitor a local Marquez server, add a second job using the same structure.
Set `job_name` to `marquez` and the target to `127.0.0.1:5001`, the default
admin listener. Prometheus reads `/metrics` over HTTP. After reloading, check
`up{job="marquez"}`. Once Marquez has received an OpenLineage event, query
`marquez_lineage_events_total{job="marquez"}` for counts by event type and result.

### Configure each target

- **Where targets come from**. `static_configs` for known addresses or a
  [service discovery provider](discovery.md).
- **The endpoint to scrape**. `scheme: https` for HTTPS and `metrics_path` to
  set the path.
- **Which targets to scrape and how to label them**. `relabel_configs` runs
  before the request.
- **Which samples to keep and how to label them**. `metric_relabel_configs` runs
  before storage.

For example, add this to the `node` job to drop the `go_goroutines` metric
before storage:

```yaml
metric_relabel_configs:
  - source_labels: [__name__]
    regex: go_goroutines
    action: drop
```

Inspect labels before and after target relabeling with the
[discovery check](discovery.md#inspect-a-job).

### Split jobs into files

```yaml
scrape_config_files:
  - scrape/*.yml
```

Each fragment contains a `scrape_configs` list. Patterns resolve relative to the
main configuration. Included jobs follow inline jobs in match order. A
fragment's file and credential paths resolve from that fragment's directory. For
target addresses managed outside the server, use
[file-based discovery](discovery.md#file-based-service-discovery).

### Customize target requests

- **`params`**. Query parameters. Each key takes a list of values. Relabeling
  with `__param_<name>` replaces the first value and keeps the rest.
- **`__scrape_interval__`, `__scrape_timeout__`**. Positive per-target durations
  set through target relabeling. The timeout must fit within the interval.
- **`__unix_socket__`**. Routes HTTP or HTTPS over a Unix domain socket. An
  empty `__address__` uses `localhost` for the URL.
- **`honor_timestamps`**. Uses exporter timestamps by default. Set `false` to
  use scrape time.
- **`track_timestamps_staleness`**. Set `true` to mark timestamped series stale
  when they disappear or the target goes offline. The default is `false`.
- **`metric_name_validation_scheme`**. Uses `utf8` by default. Choose `legacy`
  for traditional name characters. Jobs inherit the global setting.
- **`metric_name_escaping_scheme`**. Selects the spelling requested from an
  exporter. The default is `allow-utf-8` with UTF-8 validation and `underscores`
  with legacy validation.

Configure authentication, OAuth2, TLS, HTTP/2, redirects, proxies, and custom
headers directly on a scrape job.

```yaml
scrape_configs:
  - job_name: secured-application
    scheme: https
    static_configs:
      - targets: ['metrics.example.net:9443']
    bearer_token_file: /etc/prometheus/application-token
    tls_config:
      ca_file: /etc/prometheus/application-ca.pem
```

### Limit scrape size

- **`body_size_limit`**. Uncompressed response size. Use a unit such as `100MB`.
- **`sample_limit`**. Samples accepted after metric relabeling.
- **`target_limit`**. Targets kept after target relabeling. An over-limit pool
  stays visible with `up=0` until the count returns within the limit.
- **`keep_dropped_targets`**. Dropped targets retained for inspection. Set `0`
  to keep all of them.
- **`label_limit`, `label_name_length_limit`, `label_value_length_limit`**.
  Label count and UTF-8 label name or value length, checked after metric
  relabeling.

Scrapes advertise gzip by default. Add `--enable-feature=zstd-scrape` to
advertise Zstandard as well. Set `enable_compression: false` on a job to request
an uncompressed response. Size limits apply after decompression.

### Collect histograms and metadata

Set `scrape_native_histograms: true` to ingest native histograms. Configure
`scrape_protocols` to control protocol preference. For OpenMetrics 2.0, enable
the feature and add the protocol to the list.
[OpenMetrics 2.0](practices/openmetrics2.md)

Set `convert_classic_histograms_to_nhcb: true` to store classic histograms as
native histograms with custom bucket boundaries. Set
`always_scrape_classic_histograms: true` to keep the original bucket, sum, and
count series alongside the native histogram. Native samples take precedence for
the same series. For per-target overrides, relabel
`__scrape_native_histograms__`, `__convert_classic_histograms_to_nhcb__`, or
`__always_scrape_classic_histograms__`.

Use `native_histogram_bucket_limit` to cap bucket counts and
`native_histogram_min_bucket_factor` to tune exponential bucket resolution.
Exponential histograms merge buckets to fit the configured limits and the TSDB
schema maximum. Custom histograms keep their boundaries and must fit the hard
bucket cap. A bucket limit of `0` leaves the count unrestricted. Watch
`prometheus_target_scrapes_exceeded_native_histogram_bucket_limit_total` for
scrapes rejected by the cap.

Use `--enable-feature=metadata-relabeling` to expose `__type__`, `__unit__`, and
`__help__` as virtual labels during `metric_relabel_configs`. The updated
metadata is stored under the relabeled metric family and is available to the
metadata API and Remote Write 2.0. For querying stored type and unit labels, see
[supported features](feature-status.md#metric-metadata-and-start-timestamps).

## Set storage retention

Server mode stores local data in `./data` by default. Set `--storage.tsdb.path`
to choose another directory. Configure block retention by age, total block size,
or both:

```yaml
storage:
  tsdb:
    retention:
      time: 15d
      size: 80GB
```

Age defaults to `15d`. Set `time: 0s` to turn off age-based retention. The size
limit is optional. When either policy reaches its limit, storage removes the
oldest eligible blocks. The size budget includes persisted blocks and the
write-ahead log (WAL). The active head remains available as the WAL grows.

Run one server process per TSDB path. The server holds an operating system
lock while the path is open and removes its `LOCK` record on clean shutdown.
Linux also shares the directory lock used by Prometheus. Startup can recover
the current lock format after a crashed process. If startup reports an older
lock or an interrupted `.recovery` marker, confirm its owner has stopped before
removing the reported marker.

The server reads blocks in the data directory or its `blocks/` subdirectory.
For a directory containing both layouts, set `blockDirectory` explicitly when
opening `TimeSeriesDatabase` through the library API.

The flags `--storage.tsdb.retention.time` and `--storage.tsdb.retention.size`
override their YAML equivalents. `storage.tsdb.out_of_order_time_window` sets
the allowed age of out-of-order samples, with a default of `0s`.
`--storage.tsdb.out-of-order-time-window` overrides that value.

## Run in Agent mode

Use Agent mode for an instance dedicated to scraping and forwarding samples.
Configure a
[Remote Write destination](practices/remote_write.md#configure-a-destination) in
`prometheus.yml`, then start the Agent:

```sh
prometheus --agent --config.file=prometheus.yml \
  --storage.agent.path=./data-agent
```

The Agent UI shows targets, configuration, and runtime status. Run PromQL and
rules on the server that receives the forwarded data. The Agent stores samples
in one-minute WAL shards and keeps the latest sample per series in memory.
Acknowledgements across all destinations advance retention.

- **`--storage.agent.path`**. `data-agent`
- **`--storage.agent.retention.min-time`**. `5m`
- **`--storage.agent.retention.max-time`**. `4h`

## Configure web access

The default listener is `0.0.0.0:9090`. Use `--web.listen-address` to bind a
specific interface. Repeat the flag to add listeners for the same UI, API, and
runtime state.

Each listener accepts up to 1,024 connections by default. Applications using
`createPrometheusHttpServer` can set `maxConnections` to a positive integer.
Shutdown allows active connections up to five seconds to finish.

### Serve behind a reverse proxy

```sh
prometheus \
  --config.file=prometheus.yml \
  --web.external-url=https://metrics.example.net/prometheus
```

The URL path sets the default route prefix, so the UI, API, `/metrics`, and
health routes are served under `/prometheus`. Set `--web.route-prefix` when the
proxy forwards to a different path on the server. UI navigation uses that route
prefix. Alert templates and the API description use the public URL.

### Configure TLS and authentication

Set `--web.config.file=web.yml` to configure HTTPS, client certificate policies
and SAN checks, HTTP/2, bcrypt Basic Auth, response security headers, and
request rate limits. For HTTPS, save a file like this and point the paths at
your certificate and private key:

```yaml
tls_server_config:
  cert_file: certs/server.pem
  key_file: certs/server-key.pem
```

Certificate paths resolve from `web.yml`. Validate it before starting the
server:

```sh
promtool check web-config web.yml
prometheus --config.file=prometheus.yml --web.config.file=web.yml
```

The server reloads TLS material, client authentication policies, credentials,
headers, and rate limits while running. To add Basic Auth over HTTPS, put a
bcrypt password hash under each username in `basic_auth_users`. Basic Auth
allows 30 failed attempts per client address per minute and up to eight checks
from one address at a time, with up to 32 authentication checks across the
server. The `rate_limit` setting adds a server-wide request budget.

For browser API access, set `--web.cors.origin` to an RE2 expression matching
the complete origin. It defaults to `.*`. For example, set
`--web.cors.origin='https://grafana\.example\.com'` to allow a single origin.

Set request body ceilings for the Remote Read and OTLP receivers with these
flags. Each ceiling applies to the compressed request body and to the decoded
payload:

- **`--web.remote-read.max-request-bytes`**. `33554432` | Remote Read body
- **`--web.otlp.max-request-bytes`**. `8388608` | OTLP metrics body
- **`--web.otlp.max-concurrent-requests`**. `2` | Concurrent OTLP requests

## Reload and check readiness

Check the configuration from a built checkout before reloading.

```sh
promtool check config prometheus.yml
```

Send `SIGHUP` to the running server process to reload the configuration and
rules. If you started it with `--web.enable-lifecycle`, you can also reload over
HTTP.

```sh
curl -fsS -X POST http://127.0.0.1:9090/-/reload
```

Reload checks the candidate configuration, rules, discovery inputs, credentials,
and TLS material before applying the new settings. With the lifecycle flag,
`POST` or `PUT /-/quit` requests graceful shutdown.

Use `GET` or `HEAD /-/healthy` to check process health and `/-/ready` to check
readiness. For startup progress, check
[`/api/v1/status/walreplay`](api.md#inspect-server-status).

## Troubleshoot a scrape

Open **Targets** to check the endpoint and health. For the last scrape error,
read `lastError` in `/api/v1/targets`.

- **Find a job**. Check `/api/v1/scrape_pools` for the loaded job names.
  Validate and reload the configuration.
- **Check active targets**. Inspect the discovered and dropped targets
  to see whether discovery or target relabeling filtered them out.
- **Restore target connectivity**. Use the last scrape error to check the URL, timeout,
  credentials, or scrape limits. `up=0` identifies a scrape error.
- **Find a metric when `up` is `1`**. Check whether the exporter exposes it
  and whether `metric_relabel_configs` keeps it. Compare
  `scrape_samples_scraped` with `scrape_samples_post_metric_relabeling`.
- **Confirm a configuration change**. Check `reloadConfigSuccess` at
  `/api/v1/status/runtimeinfo` and look for a reload error in the server log.

[Inspect targets over HTTP](api.md#inspect-targets) ·
[Inspect discovery from the command line](discovery.md#inspect-a-job)

<a id="log-queries-and-scrape-failures"></a>

## Log queries and scrape diagnostics

Enable JSON Lines logging for query evaluations, failed scrapes, or both:

```yaml
global:
  query_log_file: queries.jsonl
  scrape_failure_log_file: scrape-failures.jsonl

scrape_configs:
  - job_name: api
    scrape_failure_log_file: api-scrape-failures.jsonl
    static_configs:
      - targets: ['localhost:8080']
```

Query records include the PromQL expression, evaluation time or range, and
execution timing. HTTP queries include client context, and rule queries include
the rule file and group. With [tracing](practices/tracing.md), query logs also
carry trace and span IDs. Scrape error logs record the time, job, address, and
error, including append errors. Each job can use its own diagnostic log. Reloading
reopens the files for log rotation.

Use `/metrics` or `/api/v1/status/self_metrics` to inspect
`prometheus_engine_query_log_enabled`,
`prometheus_engine_query_log_failures_total`,
`prometheus_target_scrape_failure_log_enabled`, and
`prometheus_target_scrape_failure_log_failures_total`.

### Inspect scrape metrics

Each target reports `up`, `scrape_duration_seconds`, `scrape_samples_scraped`,
`scrape_samples_post_metric_relabeling`, and `scrape_series_added`. Set
`extra_scrape_metrics: true` globally or per job to expose
`scrape_timeout_seconds`, `scrape_sample_limit`, and `scrape_body_size_bytes`.
Body size is measured after decompression. A body over the limit records `-1`,
and other failed scrapes record `0`.

The server's `/metrics` endpoint reports `prometheus_http_requests_total` and
the per-handler `prometheus_http_request_duration_seconds` histogram, along with
process and TSDB metrics. Use `/api/v1/status/self_metrics` to read these
runtime metrics as Prometheus metric families.
