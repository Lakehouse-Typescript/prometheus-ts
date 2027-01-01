# Trace Prometheus requests and queries

[Project overview](../../README.md) · [Quick start](../../README.md#quick-start) · [CLI](../../README.md#command-line) · [Features](../../FEATURES.md)

Send traces to an OpenTelemetry Collector to follow HTTP requests and the
PromQL evaluations they trigger. Requests accept W3C `traceparent` and
`tracestate` headers. PromQL evaluations inside a request run as child spans.
With [query logging](../configuration.md#log-queries-and-scrape-diagnostics)
enabled, use the `traceID` and `spanID` fields to match a log entry to its trace.

## Connect a collector

Trace export starts when `tracing.endpoint` points to a collector. Configure the endpoint and sampling fraction in `prometheus.yml`:

```yaml
tracing:
  client_type: grpc
  endpoint: localhost:4317
  sampling_fraction: 0.1
  insecure: true
  compression: gzip
  timeout: 10s
  headers:
    authorization: Bearer collector-token
```

| Setting | Effect |
| --- | --- |
| `client_type` | OTLP over `grpc` (default) or `http` with protobuf. |
| `endpoint` | Collector host and port. HTTP endpoints can include a path. |
| `insecure` | Set `true` for a local collector using unencrypted transport. Secure transport is the default. |
| `sampling_fraction` | Sample this fraction of root traces, from `0` through `1`. Child spans respect the parent sampling decision. |
| `compression` | Set `gzip` to compress exported spans. |

## Configure TLS

For a collector with a private certificate authority or mutual TLS, configure TLS files relative to the main configuration file:

```yaml
tracing:
  client_type: http
  endpoint: collector.example.net:4318
  sampling_fraction: 0.25
  tls_config:
    ca_file: certs/collector-ca.pem
    cert_file: certs/prometheus-client.pem
    key_file: certs/prometheus-client-key.pem
    server_name: collector.example.net
```

## Reload and flush traces

The tracing configuration reloads with the main configuration. Exporters batch spans, honor the configured timeout, and flush during shutdown. The `/api/v1/status/config` response redacts configured header values.

See the [Prometheus tracing configuration](https://prometheus.io/docs/prometheus/latest/configuration/configuration/) and the [OTLP trace exporter specification](https://opentelemetry.io/docs/specs/otel/protocol/exporter/) for collector setup and protocol details.
