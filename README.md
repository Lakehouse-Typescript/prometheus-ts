# Prometheus TypeScript - Collect metrics and evaluate alerts with PromQL

Monitor a service from Node.js. Collect its metrics, query them with PromQL and
send alerts to Alertmanager. You can run the full server or embed the query
engine in your app.

[![Build](https://github.com/Lakehouse-Typescript/prometheus-ts/actions/workflows/build.yml/badge.svg)](https://github.com/Lakehouse-Typescript/prometheus-ts/actions/workflows/build.yml)

Node.js 22.19+ · [`prometheus-ts` on npm][npm-package] ·
[Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features][features] · [Ecosystem][ecosystem] ·
[Apache 2.0](LICENSE)

## Install

```sh
npm install prometheus-ts
```

## Quick start

Monitor Prometheus and check the first scrape with `up{job="prometheus"}`. Save this as `prometheus.yml` to collect
the server’s own metrics every 15 seconds.

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: prometheus
    static_configs:
      - targets: ['127.0.0.1:9090']
```

Check the file with `promtool`, then start Prometheus.

```sh
npx promtool check config prometheus.yml
npx prometheus --config.file=prometheus.yml --web.listen-address=127.0.0.1:9090
```

After the first scrape, try `up{job="prometheus"}` on the
[query page](http://127.0.0.1:9090/query). A `1` means the scrape succeeded.
[Targets](http://127.0.0.1:9090/targets) shows when it ran.

## Decide when to retry a PromQL query

If the engine is busy, wait a little longer between retries and stay within the
caller’s deadline. If the query reaches the sample limit, shorten its time range
or increase the step. The
[embedded API guide](docs/embedded.md#decide-when-to-retry-a-promql-query)
explains which strategy fits each case.

## Command line

After `npm run build`, use `node dist/main.js --help` for options or `node dist/main.js --version` to check the version. The installed command is `prometheus`.

Use `npx promtool --help` for configuration and rule checks. The [traced search example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/traced-search.md) pairs Prometheus measurements with request traces and a dashboard.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `prometheus`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

Run `npm run` to list the other tools. For example, `npm run --silent cli:promtool -- --help` shows the options for `promtool`.

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `prometheus` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/prometheus" --version
```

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
