# Receive OpenTelemetry metrics

[Project overview](../../README.md) · [Quick start](../../README.md#quick-start) · [CLI](../../README.md#command-line) · [Features](../../FEATURES.md)

[Enable the receiver](#enable-the-receiver) · [Configure translation](#configure-translation) · [Metrics and temporality](#metrics-and-temporality) · [Protocol references](#protocol-references)

Send metrics from an OpenTelemetry SDK or Collector over HTTP. The receiver
translates them into Prometheus samples and stores them alongside scraped
metrics, so you can query them with PromQL.

## Enable the receiver

Start the server with the receiver enabled:

```sh
prometheus --config.file=prometheus.yml --web.enable-otlp-receiver
```

Set your exporter's metrics endpoint to
`http://127.0.0.1:9090/api/v1/otlp/v1/metrics` and select `http/protobuf` or
`http/json`. For SDKs that support environment variables, pick the URL that
matches the variable you set.

- **`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`**.
  `http://127.0.0.1:9090/api/v1/otlp/v1/metrics`
- **`OTEL_EXPORTER_OTLP_ENDPOINT`**. `http://127.0.0.1:9090/api/v1/otlp` when
  the SDK appends `/v1/metrics` automatically

The receiver accepts gzip-compressed requests. It responds in the request's
encoding and reports rejected data point counts in partial-success responses.

## Configure translation

The `otlp` section controls metric and label naming and resource attributes:

```yaml
otlp:
  translation_strategy: UnderscoreEscapingWithSuffixes
  promote_resource_attributes: [cloud.region, service.namespace]
  keep_identifying_resource_attributes: false
  convert_histograms_to_nhcb: false
  promote_scope_metadata: false
  label_name_underscore_sanitization: true
  label_name_preserve_multiple_underscores: true
```

`UnderscoreEscapingWithSuffixes` is the default. It normalizes metric and label
names for Prometheus and appends unit and metric-type suffixes where
appropriate. `UnderscoreEscapingWithoutSuffixes`, `NoUTF8EscapingWithSuffixes`,
and `NoTranslation` provide alternative naming behavior.

By default, resource attributes are represented in `target_info`;
`service.name`, `service.namespace`, and `service.instance.id` also identify
`job` and `instance`. Promote selected attributes into each metric's labels with
`promote_resource_attributes`. Set `promote_all_resource_attributes: true` to
promote every resource attribute, and use `ignore_resource_attributes` to keep
selected attributes in `target_info`. These two options work together. Set
`keep_identifying_resource_attributes: true` to retain the identifying service
attributes in `target_info` as well.

Set `promote_scope_metadata: true` to attach instrumentation scope name,
version, schema URL, and attributes as `otel_scope_*` labels. The default label
sanitization makes names compatible with common Prometheus label conventions
while preserving repeated underscores.

## Metrics and temporality

The receiver translates gauges and sums into float samples, histograms into
classic histogram series by default, exponential histograms into Prometheus
native histograms, and summaries into `_sum`, `_count`, and quantile series.
Metric descriptions and units are retained as metadata. Exemplars preserve trace
and span identifiers and filtered attributes.

OTLP cumulative sums and histograms are accepted by default. For delta
temporality, choose one mode per process:

- **`otlp-native-delta-ingestion`**. Use `sum_over_time(delta_metric[range])` to
  add the received deltas. Divide by the window duration in seconds for a
  per-second value.
- **`otlp-deltatocumulative`**. Use cumulative functions such as `rate()` and
  `increase()` on the converted stream.

Native delta ingestion stores each delta directly and marks its metric metadata
type as `unknown`.

```sh
prometheus --config.file=prometheus.yml \
  --web.enable-otlp-receiver \
  --enable-feature=otlp-native-delta-ingestion
```

Enable `st-storage` to retain OTLP start timestamps with samples. Enable
`use-start-timestamps` to use those timestamps in supported PromQL functions.

Enable stateful delta conversion when you want delta temporality converted into
cumulative series:

```sh
prometheus --config.file=prometheus.yml \
  --web.enable-otlp-receiver \
  --enable-feature=otlp-deltatocumulative
```

The converter keeps bounded state for delta sums, explicit histograms, and
exponential histograms. It tracks contiguous intervals per resource, scope,
metric, and data point attributes. Exponential histogram deltas merge at the
finest shared scale supported by Prometheus storage (up to scale 8). This
preserves bucket populations when consecutive intervals cover distant values.
For an explicit histogram with an empty list of finite bounds, a count-only interval
contributes its full count to the next interval's single `+Inf` bucket.

Set `convert_histograms_to_nhcb: true` to store explicit histograms as native
histograms with custom boundaries. Query the metric directly for heatmap
cells. For an `order.duration` histogram in seconds, use
`histogram_count(order_duration_seconds)` for the observation count and
`histogram_sum(order_duration_seconds)` for total time.

The receiver accepts requests up to 8 MiB by default, including after gzip
decompression. Set `--web.otlp.max-request-bytes` to choose another byte
ceiling. Up to two requests are processed concurrently; configure this with
`--web.otlp.max-concurrent-requests`. Request, error, accepted datapoint,
rejected datapoint, and cumulative request-duration metrics are exposed at
`/metrics` as `prometheus_otlp_receiver_*` series.

## Protocol references

- [Prometheus OTLP guide](https://prometheus.io/docs/guides/opentelemetry/)
- [OTLP specification](https://opentelemetry.io/docs/specs/otlp/)
- [OpenTelemetry metrics data model](https://opentelemetry.io/docs/specs/otel/metrics/data-model/)
- [OTLP metrics protobuf schema](https://github.com/open-telemetry/opentelemetry-proto/blob/main/opentelemetry/proto/metrics/v1/metrics.proto)
