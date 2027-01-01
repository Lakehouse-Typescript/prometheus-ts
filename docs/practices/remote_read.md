# Remote Read

[Project overview](../../README.md) · [Quick start](../../README.md#quick-start) · [CLI](../../README.md#command-line) · [Features](../../FEATURES.md)

Use Remote Read to query historical metrics from another server. PromQL
queries and rules can combine the remote samples with the local database.

## Configure a destination

Add the remote endpoint to `prometheus.yml`. This example reads from a
long-term store for queries that include `tenant="production"`.

```yaml
global:
  external_labels:
    cluster: production

remote_read:
  - name: long_term_metrics
    url: https://metrics.example.net/api/v1/read
    remote_timeout: 1m
    required_matchers:
      tenant: production
    read_recent: false
    filter_external_labels: true
    basic_auth:
      username: prometheus
      password_file: /etc/prometheus/remote-read-password
    tls_config:
      ca_file: /etc/prometheus/remote-read-ca.pem
```

| Setting | Effect |
| --- | --- |
| `name` | Optional unique name for the endpoint. |
| `remote_timeout` | Deadline per request, `1m` by default. |
| `required_matchers` | Query the endpoint only when the selector contains all listed equality matchers. |
| `read_recent` | Defaults to `false` and reads remote data before the earliest local sample. Set `true` to read recent remote data as well. |
| `filter_external_labels` | Default `true`; adds global labels to selectors. |
| `headers` | Set custom request headers. |
| HTTP client | Auth, OAuth2, TLS, HTTP/2, redirects, and proxies. |

When enabled, external labels added to selectors are removed from returned
series.

[Reload the configuration](../configuration.md#reload-and-check-readiness)
to update the endpoints. Reload validates credential and certificate files.
`/api/v1/status/config` masks configured headers and secrets.

## Query behavior

Remote Read accepts float samples and native histograms as raw samples or as
streamed XOR, XOR2, and native histogram chunks. A query batches selector
windows per endpoint, requests them concurrently, and merges the results
with local samples by labels and timestamp. Local samples take precedence
for duplicate timestamps. The PromQL deadline also cancels outstanding
remote requests.

A query combines the results from each selected endpoint. The response includes all available results
and a warning for each endpoint that returned an error.

Check `/metrics` for remote endpoint and query counts, returned series and
samples, request duration, and failures. Raw sample responses support up to
100,000 time series, 1,000,000 samples, 10,000 labels per series, and
2,000,000 series labels. Their encoded payload limit is 128 MiB. Streamed
responses use frames targeted at 1 MiB, with a maximum of 16 MiB per frame.
The client applies its response limits when decoding incoming data.

For the protocol and configuration fields, see the [Remote Read API](https://prometheus.io/docs/prometheus/latest/querying/remote_read_api/) and [Prometheus configuration reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#remote_read).
