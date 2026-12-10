# Remote Write

Use `remote_write` to forward collected samples to another server. To accept
writes from another sender, [enable the receiver](#receive-samples).

## Configure a destination

Add a destination to `prometheus.yml`. Replace the URL with your receiver's
write endpoint. This uses Remote Write 1.0 by default.

```yaml
remote_write:
  - name: metrics_archive
    url: https://metrics.example.net/api/v1/write
```

[Reload the configuration](../configuration.md#reload-and-check-readiness)
and check the remote write metrics on `/metrics` for delivery progress.
For a server dedicated to scraping and forwarding, see
[Agent mode](../configuration.md#run-in-agent-mode).

### Set protocol, labels, and credentials

This example uses Remote Write 2.0, adds a `cluster` label, and reads the
receiver's credentials and CA certificate from files.

```yaml
global:
  external_labels:
    cluster: production

remote_write:
  - name: metrics_archive
    url: https://metrics.example.net/api/v1/write
    remote_timeout: 30s
    protobuf_message: io.prometheus.write.v2.Request
    send_exemplars: true
    send_native_histograms: true
    write_relabel_configs:
      - action: labeldrop
        regex: replica
    basic_auth:
      username: prometheus
      password_file: /etc/prometheus/remote-write-password
    tls_config:
      ca_file: /etc/prometheus/remote-write-ca.pem
    queue_config:
      capacity: 10000
      max_memory_bytes: 16777216
      max_disk_bytes: 1073741824
      max_samples_per_send: 2000
      min_backoff: 30ms
      max_backoff: 5s
```

- **Protocol.** `prometheus.WriteRequest` selects 1.0. Use
  `io.prometheus.write.v2.Request` for 2.0 and sample start timestamps.
- **Labels.** External labels fill in missing labels. `write_relabel_configs`
  run afterward, so they can change or filter the series sent to this receiver.
- **Metadata.** The sender includes metric metadata by default. Use
  `metadata_config.send: false` to disable it.

### Send NHCBs as classic histograms

For receivers that use classic histogram series, convert native histograms with
custom buckets at this destination:

```yaml
remote_write:
  - name: metrics_archive
    url: https://metrics.example.net/api/v1/write
    protobuf_message: io.prometheus.write.v2.Request
    send_native_histograms: true
    convert_nhcb_to_classic: true
```

The sender applies `write_relabel_configs` before conversion and emits
`_bucket`, `_count`, and `_sum` series. It tracks bucket layouts while running
so it can send stale markers for retired buckets and for sample type changes.
Layout history lives in process memory and begins again after a restart. Use
`mode: none` for a destination with this conversion enabled.

### Configure OAuth2, proxies, and headers

Set `basic_auth`, `authorization`, `bearer_token`, or `bearer_token_file` on
the destination or under `http_config`. Use `http_config` for OAuth2 client
credentials and JWT bearer grants, TLS, redirects, and HTTP or SOCKS5 proxies.
Set `enable_http2: true` for HTTP/2.

```yaml
remote_write:
  - name: metrics_archive
    url: https://metrics.example.net/api/v1/write
    http_config:
      oauth2:
        client_id: prometheus
        client_secret_file: /etc/prometheus/remote-write-secret
        token_url: https://auth.example.net/oauth2/token
        scopes: [metrics.write]
      enable_http2: true
      proxy_url: http://proxy.example.net:8080
      no_proxy: '.svc,.cluster.local'
      http_headers:
        X-Tenant-ID:
          values: [production]
```

Use `proxy_from_environment` to read standard proxy environment variables
and `no_proxy` to bypass matching hosts. With `proxy_url` set,
`proxy_connect_header` adds headers to tunnel requests. Configure custom
request headers with top-level `headers` or `http_config.http_headers`.
`/api/v1/status/config` masks configured header values and inline secrets.

## Queue and recovery

Each destination has one ordered worker. `queue_config.capacity` bounds the samples and histograms retained in pending request buffers, matching [Prometheus queue capacity semantics](https://prometheus.io/docs/practices/remote_write/#capacity). `queue_config.max_memory_bytes` independently caps the serialized request buffers retained in the queue and defaults to 16 MiB per destination; exemplars and metadata-only requests use this byte budget. Additional batches are fsynced to the destination journal and loaded from disk when they reach the front of the queue. The `/metrics` endpoint reports pending and resident samples, resident request items and bytes, the active request body size, and the sample, memory, and disk budgets. `prometheus_remote_storage_queue_in_flight_request_bytes` reports the payload bytes currently being sent; a body retained in queue memory is included in both byte gauges. Requests from one append are journaled in groups of up to 64 records and about 1 MiB, then synced before the append completes. `queue_config.max_disk_bytes` sets the maximum journal size per destination and defaults to 1 GiB. The queue exposes counters for requests and samples dropped at the disk budget and for enqueue failures; local appends are persisted in the TSDB before remote queue handling. Previously queued requests remain available for delivery. `max_samples_per_send` splits large append batches into protocol requests. Recoverable network and HTTP errors retry with exponential backoff between `min_backoff` and `max_backoff`; `Retry-After` is honored for HTTP 429 and retryable responses.

`max_samples_per_send` counts samples, histograms, and exemplars. Each exemplar is assigned to one request when a large append is split, and a same-series sample stays with its exemplars. Stateless Remote Write 2.0 requests include exemplars alongside same-series samples, and the queue reports unmatched exemplars with `prometheus_remote_storage_exemplars_dropped_total`.

The sender stores encoded requests and acknowledgements in the `remote-write/`
subdirectory of its storage path. Use `--storage.tsdb.path` for server mode
or `--storage.agent.path` for [Agent mode](../configuration.md#run-in-agent-mode).
The `name` field identifies a destination across configuration reloads and
defaults to the destination URL. Pending requests resume in order when the
same destination is loaded again.

On startup, valid journal records replay in order and the active journal is
rebuilt when recovery is needed. The source journal is preserved in a
`.corrupt-*` archive with a `recovery.json` manifest that records the affected
record count, up to 100 byte offsets, and the number of valid records restored.
Delivery remains at-least-once, so records without a
confirmed acknowledgement remain eligible for delivery. Journals with no
valid records are archived and reported for inspection.

The `/metrics` endpoint exposes pending requests and samples, serialized bytes
waiting for delivery, total journal disk usage and its configured limit,
delivered samples, retries, drops, enqueue batches, durably queued requests,
aggregate enqueue write duration, and metadata catalog family and variant
gauges for stateless Remote Write 2.0 across endpoints. Journal recovery
counters report recovered journals and restored records. Together, these
metrics help track queue capacity, disk use, recovery, and delivery health.

## Remote Write 2.0 modes

`mode: none` is the default. `mode: stateless` and `mode: stateless-st` select the corresponding Remote Write 2.0 receiver modes and require `io.prometheus.write.v2.Request`. The sender includes metric type metadata and native histograms when these modes are selected. If a metric type is unknown, it infers `counter` for names ending in `_total` and `gauge` otherwise, and marks the help text with the inference. In `stateless-st` mode, cumulative samples without a start timestamp are counted in `prometheus_remote_storage_samples_dropped_total` and skipped for remote delivery.

The sender retains known metadata from the TSDB startup catalog and later
appends, keeping metric types available across stateless request batches.

## Receive samples

Start a receiving server with the Remote Write endpoint enabled:

```sh
node dist/cli.js --config.file=prometheus.yml --web.enable-remote-write-receiver
```

Set the sender's `remote_write` URL to the receiver's base URL followed by
`/api/v1/write`. The endpoint accepts Remote Write 1.0 and 2.0 requests over
Snappy-compressed protobuf. Incoming floats and native histograms use the
same TSDB as scraped samples. Enable `exemplar-storage` to query received
exemplars and `st-storage` to persist received start timestamps.
[Storage and ingestion](../feature-status.md#storage-and-ingestion)

See the [Remote Write 1.0 specification](https://prometheus.io/docs/specs/prw/remote_write_spec/) and [Remote Write 2.0 specification](https://prometheus.io/docs/specs/prw/remote_write_spec_2_0/) for protocol details.
