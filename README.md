# Prometheus TypeScript — Metrics, PromQL and Alertmanager

Scrape metrics, store time series and evaluate PromQL in Node.js. Run the
monitoring server, send alerts to Alertmanager or embed the query engine in your
application.

[![Build](https://github.com/Lakehouse-Typescript/prometheus-ts/actions/workflows/build.yml/badge.svg)](https://github.com/Lakehouse-Typescript/prometheus-ts/actions/workflows/build.yml)

Node.js 22.19+ · [`prometheus-ts` on npm][npm-package] ·
[Quick start](#quick-start) · [Features][features] · [Ecosystem][ecosystem] ·
[Apache 2.0](LICENSE)

## Install

```sh
npm install prometheus-ts
```

## Quick start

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
A result of `1` confirms the scrape. See
[Targets](http://127.0.0.1:9090/targets) for scrape status.

## Decide when to retry a PromQL query

For a busy query engine, retry with backoff within the caller’s deadline. For a
sample limit, shorten the range or increase the step. The
[embedded API guide](docs/embedded.md) shows how to evaluate PromQL and choose
retry behavior.

## Guides

- [Server configuration](docs/configuration.md) and
  [service discovery](docs/discovery.md)
- [HTTP and TypeScript APIs](docs/api.md)
- [Recording and alerting rules](docs/rules.md)
- [Storage and capacity planning](docs/architecture.md#capacity-planning)
- [Command-line tools](docs/tools.md) and
  [supported features](docs/feature-status.md)

## Development

From a checkout, run `npm ci` and `npm run build`. Start the server with
`npm run dev -- --config.file=prometheus.yml`. See
[local checks](docs/embedded.md#development).

[npm-package]: https://www.npmjs.com/package/prometheus-ts

[features]:
https://github.com/Lakehouse-Typescript/prometheus-ts/blob/main/FEATURES.md

[ecosystem]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
