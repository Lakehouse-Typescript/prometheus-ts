# Command line

Run the examples from the repository root after building the project.
[Development instructions](../README.md#development)

| Entry point | From a checkout | Installed binary |
| --- | --- | --- |
| Server | `node dist/cli.js --help` | `prometheus-ts --help` |
| Tools | `node dist/promtool.js --help` | `promtool --help` |

On this page

- [Validate configuration and inspect targets](#validate-and-inspect-configuration)
- [Validate metric text](#validate-metric-text)
- [Test rules](#test-rules)
- [Inspect local storage](#inspect-and-export-local-data)
- [Import and export OpenMetrics](#import-and-export-openmetrics)
- [Query a running server](#query-a-running-server)

## Validate and inspect configuration

Use the quickstart configuration to check the file and inspect the
`prometheus` job. [Quickstart](../README.md#quick-start)

```sh
node dist/promtool.js check config prometheus.yml
node dist/promtool.js check service-discovery prometheus.yml prometheus --timeout 10s
```

The config check reports the number of loaded scrape jobs. The discovery
check prints JSON with the discovered labels, the labels after relabeling,
and any target errors. It observes one job for `30s` by default. Set
`--timeout` to change the observation window. [Service discovery](discovery.md)

To validate a web config, run `node dist/promtool.js check web-config web.yml`.

### Validate metric text

Pass a path to an exposition file, or pass `-` to read from standard input.

```sh
node dist/promtool.js check metrics metrics.txt
printf 'http_requests_total 12\n' | node dist/promtool.js check metrics -
```

For OpenMetrics 2.0, pass `--enable-feature=openmetrics2` to `check config`
when the config lists OpenMetrics 2.0 protocols, or to `check metrics` to
validate a 2.0 exposition. [OpenMetrics 2.0](practices/openmetrics2.md)

## Test rules

Use the sample rule and fixture to try both commands. [Rule group and fixture](rules.md#test-the-rule-group)

```sh
node dist/promtool.js check rules self-rules.yml
node dist/promtool.js test rules self-rules.test.yml --run self-monitoring --debug
```

Tests use the Prometheus `promtool test rules` format. A test loads rule files
relative to the fixture, expands timed input series, and compares expected
alert labels and annotations, PromQL values, and native histograms.

| Fixture setting | Purpose |
| --- | --- |
| `evaluation_interval` | Sets the rule evaluation step. |
| `group_eval_order` | Orders rule groups at each step. |
| `fuzzy_compare` | Accepts a one-ULP difference in float results. |

Each test group can set a sample interval and a start timestamp. Use `--run`
to select named groups, `--debug` for group timings, and
`--ignore-unknown-fields` to allow extra fixture fields. Pass the matching
feature flags for rules that use [opt-in evaluation features](feature-status.md#promql).

## Inspect and export local data

`tsdb list` and `tsdb analyze` accept a TSDB directory or the directory
holding its block IDs. The default path is `data`. Use `tsdb dump` to see
samples in the write-ahead log (WAL) as well as samples in persisted blocks.

```sh
node dist/promtool.js tsdb list ./data --human-readable
node dist/promtool.js tsdb list ./data --json
node dist/promtool.js tsdb analyze ./data --extended --limit 25
node dist/promtool.js tsdb dump ./data --match 'up{job="prometheus"}'
```

- **List.** See each block's time range, counts, and on-disk size. Use
  `--human-readable` for UTC times and binary sizes, or `--json` for scripts.
- **Analyze.** Inspect the newest block's cardinality and series churn, or
  pass a block ULID. Use `--match` to focus on a selector, `--limit` to size
  each ranking, and `--extended` for chunk distributions and encoded sizes.
- **Dump.** Read samples from blocks and the WAL. Use `--min-time` and
  `--max-time` in milliseconds and repeat `--match` to combine selectors.
  The default `prom` format includes float and native histogram samples.
  Use `--format seriesjson` for one JSON label set per series.

### Import and export OpenMetrics

```sh
node dist/promtool.js tsdb dump-openmetrics ./data --match 'up' > metrics.om
node dist/promtool.js tsdb create-blocks-from openmetrics metrics.om ./imported-data \
  --label cluster=eu-west --human-readable
```

`dump-openmetrics` exports metadata, associated exemplars, and sample
timestamps in Unix seconds. It accepts the same time bounds and selectors as
`dump`. Import expects explicit sample timestamps and a `# EOF` marker.
It groups samples into aligned two-hour blocks and retains metadata and
exemplars. Repeat `--label NAME=VALUE` to attach or replace labels.
File input is read incrementally. Use `-` as the input path to read from
standard input. The importer sorts samples in a temporary SQLite database
under the output directory, so allow space for the input, temporary database,
and generated blocks. The temporary database is removed when the import
finishes or reports an error. If the process is terminated, remove its
`.promtool-backfill-*` directory after confirming the import has stopped.
The streaming API can set `temporaryDirectory` to use another disk.

Pass `--enable-feature=openmetrics2` for 2.0 import or export.
[OpenMetrics 2.0](practices/openmetrics2.md)

## Query a running server

```sh
node dist/promtool.js query instant 'sum by (job) (up)'
end=$(date +%s)
node dist/promtool.js query range 'up' "$((end - 300))" "$end" 15s
```

Both commands print JSON from the Prometheus HTTP API. They use
`http://127.0.0.1:9090` by default. Pass `--server URL` to query a different
server. Range arguments are start and end in Unix seconds or RFC 3339 format,
followed by the step duration. [HTTP query examples](api.md#query-over-http)
