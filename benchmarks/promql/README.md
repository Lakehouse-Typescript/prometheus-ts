# PromQL performance comparison

This benchmark compares the TypeScript query engine with the upstream Prometheus
Go query engine from `v3.16.0`
(`e2e28adeee2c5883d000fc82aca6008cfbf7e96d`). Its workloads cover instant
selectors, label matchers, range functions, aggregations, label functions,
vector joins, and classic histogram queries. They follow Prometheus query
benchmark categories.

Both engines receive the same deterministic fixture: 3,900 series with 241
samples per series, 15-second spacing, 300 instances, API and worker jobs, route
and status labels, and classic histogram buckets. Fixture creation and storage
writes happen before query timing. Each workload gets warm-up, calibrated
batches, seven timed trials, and a median latency per operation. The comparison
checks result counts and value sums, prints all 30 cases, counts wins, and
reports the geometric-mean speedup.

Run the comparison from the repository root:

```sh
node benchmarks/promql/run-compare.mjs
```

The runner fetches the pinned upstream tag into a temporary directory. Set
`PROMETHEUS_GO_DIR` to a local `v3.16.0` checkout to reuse it across runs.

Use `PROMQL_BENCH_TARGET_MS` to set the target duration for each trial and
`PROMQL_BENCH_TRIALS` to change the trial count. For example:

```sh
PROMQL_BENCH_TARGET_MS=150 PROMQL_BENCH_TRIALS=9 \
  node benchmarks/promql/run-compare.mjs
```

The comparison measures PromQL evaluation with local storage reads. The
TypeScript runner uses the asynchronous prepared query API used by server
requests; the Go runner creates and executes a standard engine query for each
request. Both runtimes use a matching fixture, and the output includes
per-workload latencies for focused profiling.
