# Prometheus TypeScript — Metrics, PromQL, and alerts

Scrape Prometheus metrics, run PromQL queries, and send alerts to Alertmanager from a TypeScript server. Store time series on disk in Node.js and record query results as new metrics.

[![Build](https://github.com/Lakehouse-Typescript/prometheus-ts/actions/workflows/build.yml/badge.svg)](https://github.com/Lakehouse-Typescript/prometheus-ts/actions/workflows/build.yml)

Node.js 22.19+ · [`prometheus-ts` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quick-start) · [Query retries](#decide-when-to-retry-a-promql-query) · [Features](https://github.com/Lakehouse-Typescript/prometheus-ts/blob/main/FEATURES.md) · [Guides](#guides) ·
[Development](#development) · [License](#license)

## Install

The installed command is `prometheus`. Its aliases are `prometheus-ts` and `prometheus-typescript`.

Install the package in your project with Node.js 22.19 or later:

```sh
npm install prometheus-ts
```

Use `prometheus` to run the server and `promtool` to check configuration
and data. To evaluate PromQL over your own samples, follow the
[embedded query example](#quick-start).

## Quick start

### Evaluate PromQL in process

Save this as `queue.mts` and run `node --experimental-strip-types queue.mts`.
At 1,000 milliseconds the store returns a queue depth of 12. The query
converts the one-sample vector to a scalar and doubles it to 24.

The storage callback uses milliseconds. For an instant query it accepts a
sample at the evaluation time and excludes one exactly a lookback window
earlier. With several samples per series, return the newest matching sample
in that interval.

The engine limits evaluation to 100 samples per query. A larger range or
finer step can use more of that budget.

```ts
import { PromQLQueryEngine } from 'prometheus-ts/promql';
import { createSample, matchesLabels } from 'prometheus-ts/model';
import type { Queryable } from 'prometheus-ts/storage';

const sample = createSample({
  labels: [{ name: '__name__', value: 'queue_depth' }], timestamp: 1000, value: 12,
});
const storage: Queryable = {
  selectInstant(matchers, time, lookback) {
    return matchesLabels(sample.labels, matchers) && sample.timestamp <= time && sample.timestamp > time - lookback
      ? [sample] : [];
  },
  selectRange: () => [], selectSeries: () => [], labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(storage, { maxSamplesPerQuery: 100 });
console.log(await engine.query({ kind: 'instant', query: 'scalar(queue_depth) * 2', timestampMs: 1000 }));
// { kind: 'scalar', value: 24 }
```

### Run the monitoring server

Create `prometheus.yml`. This example scrapes the server's own metrics every 15
seconds.

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: prometheus
    static_configs:
      - targets: ['127.0.0.1:9090']
```

Check the configuration and start the server with the package commands.

```sh
npx promtool check config prometheus.yml
npx prometheus --config.file=prometheus.yml --web.listen-address=127.0.0.1:9090
```

Run `up{job="prometheus"}` on the [query page](http://127.0.0.1:9090/query).
A result of `1` means the scrape succeeded. The server metric
`prometheus_target_scrape_iterations_missed_total` counts scheduled scrapes
skipped while processing or waiting. See
[Targets](http://127.0.0.1:9090/targets) for scrape status.

## Guides

- [Server configuration](docs/configuration.md) and [service discovery](docs/discovery.md)
- [HTTP and TypeScript APIs](docs/api.md)
- [Recording and alerting rules](docs/rules.md)
- [Storage and capacity planning](docs/architecture.md#capacity-planning)
- [Command-line tools](docs/tools.md) and [supported features](docs/feature-status.md)

## Decide when to retry a PromQL query

| Error | What to change |
| --- | --- |
| `PromQLQuerySampleLimitError` | Reduce evaluation samples with a shorter range or a larger step. |
| `PromQLQueryCostLimitError` | Inspect `limitName` and `limit`. Narrow selectors for `max_series` or reduce the read window for `max_samples_read`. |
| `PromQLQueryResourceLimitError` | Shared capacity is busy. Retry with backoff when other queries finish, within the caller's deadline. |
| `PromQLQueryTimeoutError` | Check `reason` and `timeoutMs`. Reduce work before retrying a query that regularly hits its deadline. |

For example, `maxSamplesPerQuery` bounds the evaluation sample budget.
An identical retry with the same input and budget will face the same ceiling.

## Resource cleanup

Declare shared resources first with `await using`. TypeScript releases them
in reverse order as the scope ends. The remote read and write managers
call `stop()`, the tracing manager calls `shutdown()` and the query log
calls `close()`.

## Narrow caught errors

Import `isPromQLQueryCostLimitError` from `prometheus-ts/errors`.
`isPromQLQueryCostLimitError(error, 'max_samples_read')` narrows
`error.limitName` to `'max_samples_read'`. Pass several values to match any of
them, or just `error` to match the class.

## Development

Use Node.js 22.19 or later to work from a checkout. Run `npm ci`, `npm run lint`,
`npm test`, and `npm run build`. Start the server from source with
`npm run dev -- --config.file=prometheus.yml`. See the
[architecture guide](docs/architecture.md) for the source layout.

### Check range query limits

Query a rotated exemplar buffer and combine overlapping label matchers. The
range tests check cancellation during a large read and count unique series
when applying the limit.

```sh
npx --no-install vitest run test/tsdb-range-queries.test.ts
```

## License

[Apache License 2.0](LICENSE)

[lh-pkg]: https://www.npmjs.com/package/prometheus-ts
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
