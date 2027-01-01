# PromQL performance comparison

This benchmark compares the TypeScript query engine with the upstream Prometheus
Go query engine from `v3.17.0` (`09044a3c117f4690a75518ae0ef591a9c7181939`). Its
workloads cover instant selectors, label matchers, range functions,
aggregations, label functions, vector joins, and classic histogram queries. They
follow Prometheus query benchmark categories.

Both engines receive the same deterministic fixture: 3,900 series with 241
samples per series, 15-second spacing, 300 instances, API and worker jobs, route
and status labels, and classic histogram buckets. Fixture creation and storage
writes happen before query timing. Each workload gets warm-up, calibrated
batches, seven timed trials, and a median latency per operation. The comparison
checks result counts and value sums, prints all 31 cases, counts wins, and
reports the geometric-mean speedup.

Run the comparison from the repository root:

```sh
node benchmarks/promql/run-compare.mjs
```

The runner fetches the pinned upstream tag into a temporary directory. Set
`PROMETHEUS_GO_DIR` to a local `v3.17.0` checkout to reuse it across runs.

Use `PROMQL_BENCH_TARGET_MS` to set the target duration for each trial and
`PROMQL_BENCH_TRIALS` to change the trial count. For example:

```sh
PROMQL_BENCH_TARGET_MS=150 PROMQL_BENCH_TRIALS=9 \
  node benchmarks/promql/run-compare.mjs
```

To compare the five-minute and 30-minute quantile windows locally, run the
TypeScript benchmark with the same 15-second scrape interval and 121 steps.

```sh
PROMQL_BENCH_FILTER=quantile-over-time \
  node --import tsx benchmarks/promql/run-typescript.ts
```

The comparison measures PromQL evaluation with local storage reads. The
TypeScript runner uses the asynchronous prepared query API used by server
requests; the Go runner creates and executes a standard engine query for each
request. Both runtimes use a matching fixture, and the output includes
per-workload latencies for focused profiling.

## Upstream compatibility suite

Run the pinned Prometheus v3.17.0 query fixtures with

```sh
npm run test:promql-upstream
```

The pinned fixtures are available in `test/fixtures/promql-upstream-v3.17.0`.
The runner verifies each SHA-256 checksum against `upstream-manifest.json`.
Set `PROMQL_UPSTREAM_DIR` to use another directory of verified fixtures.
The same cases run in the test suite and contribute to coverage.

The CI gate compares results with `upstream-baseline.json`. The baseline
records known compatibility differences by fixture line and error fingerprint.
The gate passes when each difference matches a baseline entry. Resolved entries are reported so they can
be removed. Set `PROMQL_UPSTREAM_STRICT=1` to require every case to pass.
`PROMQL_UPSTREAM_FILTER` selects fixture filenames and `PROMQL_UPSTREAM_REPORT`
writes the full diagnostic report as JSON.

The runner covers instant and range results, expected errors, ordering,
annotations and native histogram values. The fixture adapter supplies in-memory
storage and converts classic histogram fixtures to native buckets.

## HTTP query latency

Run the local HTTP comparison with

```sh
node --import tsx benchmarks/promql/run-http.ts
```

The benchmark seeds 1,000 series with 60 samples each, warms both paths and
reports median latency over nine trials. HTTP measurements include response
serialization and local network transport.
