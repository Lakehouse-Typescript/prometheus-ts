# HTTP and TypeScript APIs

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

Use the HTTP API to query a running server or inspect its state. Use the
TypeScript modules to work directly with metric text, the local database,
and PromQL.

On this page

- [Query over HTTP](#query-over-http)
- [Set query limits](#set-query-limits)
- [Search metric and label names](#search-metric-and-label-names)
- [Inspect rules and alerts](#inspect-rules-and-alerts)
- [Inspect targets](#inspect-targets)
- [Inspect server status](#inspect-server-status)
- [Use the TypeScript API](#use-the-typescript-api)

## Query over HTTP

Use an instant query to evaluate an expression at one time. With the
[quickstart](../README.md#quick-start) running, check the self-scrape:

```sh
curl -fsSG 'http://127.0.0.1:9090/api/v1/query' \
  --data-urlencode 'query=up{job="prometheus"}'
```

After the first successful scrape, the response looks like this:

```json
{
  "status": "success",
  "data": {
    "resultType": "vector",
    "result": [
      {
        "metric": {
          "__name__": "up",
          "instance": "127.0.0.1:9090",
          "job": "prometheus"
        },
        "value": [1796623200, "1"]
      }
    ]
  }
}
```

Each `value` pair holds a Unix timestamp in seconds and a value encoded as
a string. An empty `result` array represents zero matching series at that time.

### Query a time range

A range query evaluates the expression repeatedly at a fixed step. This
example checks the last five minutes at 15-second steps:

```sh
end=$(date +%s)
curl -fsSG 'http://127.0.0.1:9090/api/v1/query_range' \
  --data-urlencode 'query=up{job="prometheus"}' \
  --data-urlencode "start=$((end - 300))" \
  --data-urlencode "end=$end" \
  --data-urlencode 'step=15s'
```

For this expression, the range query returns `resultType: "matrix"`. Each
series has a `values` array of timestamp and value pairs. The `start` and
`end` parameters accept Unix seconds or RFC 3339 timestamps, and `step`
accepts seconds or a duration such as `15s`.

Both endpoints accept form-encoded `POST` requests. For single-value
parameters, form fields take precedence over URL values. Set `timeout` in
seconds or as a duration, such as `2.5` or `2500ms`. Query responses include
`warnings` and `infos` when evaluation produces annotations.

### Link a histogram to a trace

Start the server with `--web.enable-otlp-receiver` and
`--enable-feature=exemplar-storage`. Send OTLP metrics to
`/api/v1/otlp/v1/metrics` in JSON or Protobuf. For a classic histogram,
each exemplar belongs to the first bucket whose upper bound includes the
measurement. A larger value belongs to the `+Inf` bucket.

```sh
curl -G http://127.0.0.1:9090/api/v1/query_exemplars \
  --data-urlencode 'query=search_duration_seconds_bucket{route="/similar"}'
```

Use `seriesLabels` to match the metric and bucket. Each exemplar has its
own timestamp, value and labels. Send `labels.trace_id` to the trace
viewer and use `labels.span_id` to select the operation.

With exemplar storage enabled, `appendWithExemplars` returns the number of
accepted exemplars. Retrying the latest exemplar for a series with the same
timestamp, value and labels keeps one copy, including after a restart.
Distinct trace IDs at the same millisecond each keep their own link.

The translator prioritizes the trace and span IDs supplied by OpenTelemetry.
It includes the filtered attributes when all label names and values together
fit in 128 Unicode code points. Longer annotations keep the measurement
and its trace context.

### Find related endpoints

| Task | Endpoint |
| --- | --- |
| Format an expression or inspect its AST | `/api/v1/format_query`, `/api/v1/parse_query` |
| List matching series or labels | `/api/v1/series`, `/api/v1/labels`, `/api/v1/label/{name}/values` |
| Inspect stored metric-family metadata | `/api/v1/metadata` |
| Find exemplars for a selector and time range | `/api/v1/query_exemplars` with [exemplar storage enabled](feature-status.md#storage-and-ingestion) |
| List active rule groups and alerts | `/api/v1/rules`, `/api/v1/alerts`, `/api/v1/alertmanagers` |
| Inspect enabled capabilities | `/api/v1/features` |

For request parameters and response schemas, read the [OpenAPI file](openapi.yaml)
or fetch `/api/v1/openapi.yaml` from a running server. It serves OpenAPI 3.1
by default. Add `?openapi_version=3.2` for 3.2.

The series and label-list endpoints accept inclusive `start` and `end`
timestamps; either bound may be omitted to query all data on that side. Set
`limit` to cap returned series, label names, or label values. A truncated list
includes a warning, and `limit=0` leaves the result uncapped.

`/api/v1/series` accepts one or more `match[]` selectors. Label-name and
label-value lookups can omit selectors to search all series. Use Prometheus
`U__` Values Escaping for label names that contain reserved characters.

## Inspect rules and alerts

`GET /api/v1/rules` returns loaded rule groups with evaluation health, timing,
timestamps, and errors. Each rule includes its expression, configured labels,
health, and evaluation status; alert rules also include their current state and
active alert details. Use `type=alert` or
`type=record` to select rule types. Repeat `rule_name[]`, `rule_group[]`, or
`file[]` to filter by multiple names, groups, or files. Repeat `match[]` to
select rules whose configured labels match any supplied label selector.
`exclude_alerts=true` returns alert rules without active alert instances.

Use `group_limit` with the returned `groupNextToken` to page through rule
groups. Group `interval` and `queryOffset` values are expressed in seconds.

### Inspect query work

`stats=true` returns timing and sample statistics in `data.stats`, including
`evalTotalTime` and `execQueueTime` in seconds. Start the server with
`--enable-feature=promql-per-step-stats` to use `stats=all` for per-step
sample counts. `totalQueryableSamplesPerStep` counts loaded samples in each
window. `samplesReadPerStep` counts newly seen points across overlapping
windows. Both arrays contain `[Unix seconds, count]` pairs. Each timestamp
identifies the evaluation step, including the first step at `start`.

## Set query limits

| Flag | Default | Applies to |
| --- | --- | --- |
| `--query.timeout` | `2m` | Wait time for a query slot plus storage preparation and evaluation. |
| `--query.max-samples` | `50000000` | Sample budget for one query, including range-selector inputs and returned samples. |
| `--query.max-concurrency` | `20` | Active queries across HTTP requests and rule evaluations. |
| `--query.max-in-flight-samples` | `auto` | Shared query resource budget. |

The automatic budget uses the smaller of `query.max-samples` and one unit
per 512 bytes of the V8 heap limit. Set `0` to select automatic sizing. A scalar
or result sample uses one unit, and a native histogram uses one plus one per
populated bucket. Each 1 KiB of label or remote-read buffering uses one unit.
HTTP results remain reserved during streaming. Rule and template consumers can
retain instant result units through processing.

The shared query resource budget is visible through the query-preparation
self-metrics, including current units, the configured limit, and rejected
reservation attempts. Preparing a series reserves units for its labels and
indexing according to their estimated size. The default prepared-series limit
is 100,000 per query. When active query work reaches the configured budget,
the server returns HTTP 503 with `errorType: "resource_limit"`; set a higher
explicit value to support larger concurrent query working sets.

`label_replace` and `label_join` support values up to 1,048,576 characters.
The query also has a 33,554,432-character transformation budget. Queries that
exceed either limit return an execution error.

For one query, `timeout` can shorten the server deadline. Set `limit` to cap
returned vector or matrix series. A truncated response includes a warning,
and `limit=0` removes the response cap. Set `lookback_delta` to a duration
such as `90s` or floating-point seconds such as `1.5`. Empty or zero values
use the server lookback. Query estimates honor the same lookback as execution.

With `--enable-feature=query-cost`, use `/api/v1/query_cost` or
`/api/v1/query_range_cost` for an estimate, or pass `cost=true` on a query to
include the estimate and measured `seriesTouched`, `samplesRead`, and
`peakSamples`. Native histograms contribute sample units according to their
populated buckets. Estimates are advisory. The response warns when `info()`
introduces reads that depend on labels discovered at runtime.

Set reloadable ceilings with `global.query_max_series`,
`global.query_max_samples_read`, and `global.query_max_duration`. The request
parameters `max_series`, `max_samples_read`, and `max_query_duration` can
lower those ceilings. An over-limit series or sample read returns HTTP 422
with `errorType: "cost_limit"`. A time ceiling returns a timeout response.
PromQL syntax errors return HTTP 400 with `errorType: "bad_data"`; evaluation
errors return HTTP 422 with `errorType: "execution"`.
Disconnecting cancels outstanding storage preparation and Remote Read work.

## Search metric and label names

Start the server with `--enable-feature=search-api` to search the local TSDB
index. The endpoints stream newline-delimited JSON followed by a pagination
record.

```sh
curl -fsSNG 'http://127.0.0.1:9090/api/v1/search/metric_names' \
  --data-urlencode 'search[]=up' \
  --data-urlencode 'sort_by=score' \
  --data-urlencode 'include_score=true' \
  --data-urlencode 'limit=20'
```

Use `/api/v1/search/label_names` to find labels and
`/api/v1/search/label_values?label=job` to find values for one label. Pass
`search_expr` for boolean combinations, `match[]` and
`start`/`end` to narrow candidates, and `batch_size` to control batching.
Metric-name search can attach active scrape metadata with
`include_metadata=true`. The default `--web.search.max-limit` is `10000`.
Set it to `0` to remove the cap.

## Inspect targets

Check the active targets for the quickstart job.

```sh
curl -fsSG 'http://127.0.0.1:9090/api/v1/targets' \
  --data-urlencode 'state=active' \
  --data-urlencode 'scrapePool=prometheus'
```

Look in `data.activeTargets` for `scrapeUrl`, `health`, and `lastError`.
[Troubleshoot a scrape](configuration.md#troubleshoot-a-scrape)

| Endpoint | What to look for |
| --- | --- |
| `/api/v1/targets` | Active or dropped targets, scrape health, and the last error. Filter with `state=active`, `state=dropped`, or `state=any`, and `scrapePool=<job_name>`. |
| `/api/v1/scrape_pools` | Loaded scrape job names. |
| `/api/v1/scrape_pools/config` | Resolved pool configuration with inline credentials masked. Pass `scrapePool=<job_name>`. |
| `/api/v1/targets/relabel_steps` | Resulting labels and keep/drop status after each rule. Pass `scrapePool` and pre-relabel `labels` as a JSON object. |
| `/api/v1/targets/metadata` | Metric metadata per target. Filter with `match_target`, `metric`, or `limit`. |

```sh
curl -fsSG 'http://127.0.0.1:9090/api/v1/targets/relabel_steps' \
  --data-urlencode 'scrapePool=prometheus' \
  --data-urlencode 'labels={"__address__":"127.0.0.1:9090","job":"prometheus"}'
```

## Inspect server status

| Endpoint | Response |
| --- | --- |
| `/-/healthy`, `/-/ready` | Process health and readiness. Supports `GET` and `HEAD`. |
| `/api/v1/status/buildinfo`, `/api/v1/status/runtimeinfo` | Build details, uptime, and configuration reload state. |
| `/api/v1/status/config`, `/api/v1/status/flags` | Loaded configuration and active flags. |
| `/api/v1/status/tsdb` | Head counts and metric and label cardinality rankings. `limit` defaults to `10` and accepts `0` through `10000`. |
| `/api/v1/status/tsdb/blocks` | Block time ranges, series/sample/chunk counts, compaction lineage, and format versions. |
| `/api/v1/status/walreplay` | WAL segment progress, including before the server becomes ready. |
| `/api/v1/status/self_metrics` | Runtime metrics in Prometheus ProtoJSON. Filter with the fully anchored `metric_name_pattern` RE2 expression. |
| `/api/v1/notifications`, `/api/v1/notifications/live` | Current startup, shutdown, and reload notices as JSON or Server-Sent Events. |

The build-info endpoint reads `revision`, `branch`, `buildUser`, and `buildDate`
from `PROMETHEUS_TS_REVISION`, `PROMETHEUS_TS_BRANCH`,
`PROMETHEUS_TS_BUILD_USER`, and `PROMETHEUS_TS_BUILD_DATE`. Unset values are
reported as `unknown`; the version uses the package version unless the server
options provide an override.

The live stream starts with active notices and sends `active: false` when a
notice clears. Set `--web.max-notifications-subscribers` to cap concurrent
streams. The default is `16`, and `0` keeps the JSON list available.

### Manage stored data

Start the server with `--web.enable-admin-api` to enable these `POST` and
`PUT` routes:

| Endpoint | Operation |
| --- | --- |
| `/api/v1/admin/tsdb/snapshot` | Creates a named snapshot under the TSDB directory's `snapshots/` directory. Pass `skip_head=true` to snapshot persisted blocks only. |
| `/api/v1/admin/tsdb/delete_series` | Deletes samples matching repeated `match[]` selectors and optional inclusive `start` and `end` timestamps. |
| `/api/v1/admin/tsdb/clean_tombstones` | Compacts previously deleted samples out of stored data. |

Snapshots include the deletion journal alongside persisted blocks. Run
`clean_tombstones` before taking a snapshot to rewrite blocks with deleted
samples removed.

## Use the TypeScript API

After [building from a checkout](../README.md#development), save
this as `query-metrics.mjs` in the repository root. It parses two samples,
stores them locally, and uses PromQL to total the request counts.

```js
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePrometheusText } from 'prometheus-ts/exposition';
import { PromQLQueryEngine } from 'prometheus-ts/promql';
import { TimeSeriesDatabase } from 'prometheus-ts/tsdb';

const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-'));
try {
  const database = await TimeSeriesDatabase.open({ directory });
  try {
    const timestamp = Date.now();
    const exposition = [
      'http_requests_total{method="GET"} 12',
      'http_requests_total{method="POST"} 3',
      '',
    ].join('\n');
    const samples = parsePrometheusText(exposition, { timestamp });
    await database.append(samples);

    const engine = new PromQLQueryEngine(database);
    const result = await engine.query({
      kind: 'instant',
      query: 'scalar(sum(http_requests_total))',
      timestampMs: timestamp,
    });
    if (result.kind === 'scalar') console.log(result.value);
  } finally {
    await database.close();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
```

`TimeSeriesDatabase.open` accepts `maxBlockDurationMs` to set the largest
compaction range; set it to at least `blockDurationMs`. The default two-hour
head range promotes through exponential levels up to 10% of the configured
retention, capped at 31 days. With time retention disabled, the maximum is 31
days. When an integration explicitly sets `blockDurationMs` without a maximum,
its blocks keep that configured duration.

The database accepts timestamps up to 10 minutes ahead of the current clock.
Set `maxFutureTimeMs` when opening the database to adjust this window.
Scrapes drop individual samples beyond the window and log the count. Remote
writes and direct appends return an error for a batch containing such a sample.
Opening the database removes WAL samples beyond the configured window during
recovery. Set the window before opening if those timestamps need to be kept.

Series deletion applies to the matching series and their stored time ranges
at deletion time. Later samples beyond those ranges and newly created series
remain available after tombstone cleanup.

Run `node query-metrics.mjs`. It prints `15` and removes the temporary
database. The TypeScript query API accepts instant and range requests with a
`kind` field. Its timestamp and step fields use milliseconds; HTTP numeric
timestamps use seconds. Pass `options.onAnnotation` to collect query
annotations in TypeScript.

`ScrapeManagerOptions.onDiscoveredGroups` receives a read-only snapshot of the
discovered target groups during reconciliation. The manager waits for an async
callback to finish. Run `manager.start()`, `manager.stop()`, or
`manager.reload()` after the callback completes. A lifecycle call made from
inside the callback returns a rejected promise with `TypeError`.

### Choose an import

| Import path | Use it for |
| --- | --- |
| `prometheus-ts` | Public APIs from the modules below. |
| `prometheus-ts/model` | Labels, samples, exemplars, and native histograms. |
| `prometheus-ts/exposition` | Parse and negotiate metric exposition formats. |
| `prometheus-ts/promql` | Parse, format, and evaluate PromQL. |
| `prometheus-ts/storage`, `prometheus-ts/tsdb` | Shared storage interfaces and the local Node.js database. |
| `prometheus-ts/config`, `prometheus-ts/discovery`, `prometheus-ts/relabeling`, `prometheus-ts/scrape` | Configure, discover, select, and scrape targets. |
| `prometheus-ts/rules`, `prometheus-ts/notifier` | Evaluate rules and deliver alerts. |
| `prometheus-ts/remote`, `prometheus-ts/otlp`, `prometheus-ts/tracing` | Remote Read and Write, receive OTLP metrics, and export traces. |
| `prometheus-ts/server` | Create the Node.js HTTP server. |
