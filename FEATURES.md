# Prometheus TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line)

## Collect metrics

- Configure scrape jobs and discover targets as services change.
- Store time series on disk and query recorded samples through the server.
- [Link a histogram to a trace](docs/api.md#link-a-histogram-to-a-trace).

## Evaluate PromQL

- Run instant or range queries against a storage provider in a TypeScript process.
- Set evaluation budgets and distinguish sample limits from timeouts and capacity limits.

## Automate monitoring

- Evaluate recording rules to turn query results into new metrics.
- Evaluate alerting rules and forward alerts to Alertmanager.

[Quick start](README.md#quick-start) · [Decide when to retry a PromQL query](README.md#decide-when-to-retry-a-promql-query) · [Configuration](docs/configuration.md) · [Rules](docs/rules.md)
