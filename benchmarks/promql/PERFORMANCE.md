# Query performance

Build the project and run the benchmark from the repository root.

```sh
npm run build
node --expose-gc benchmarks/promql/run-performance.mjs \
  --series 10000 --samples 46 --runs 10 --scrape-ms 2000 \
  --time-step-ms 1 --transport both --gc-stages
```

The benchmark seeds a local TSDB, appends synthetic scrapes and measures direct
and HTTP queries. The JSON includes p50 and p95 latency, CPU usage, garbage
collection, event-loop delay, memory and scrape scheduling. Use `--scrape-ms 0`
to pause ingestion and `--time-step-ms 0` to measure repeated timestamps.
Choose individual workloads with
`--workloads tiny,regex,sum,topk,count,histogram,range`.

For Grafana panels, use `--workloads graph,rates,grouped,vector`. These
measure raw samples, per-series rates, rates summed by job and an instant
vector. Add `--stats` to collect query statistics. For peak memory comparisons,
run each workload in a fresh process with the same series and sample counts.

```sh
node --expose-gc benchmarks/promql/run-performance.mjs \
  --series 4000 --samples 46 --runs 7 --scrape-ms 0 \
  --transport http --workloads rates --gc-stages
```

Use `--workloads changes` to measure `changes(http_requests_total[1m])`
over 31 overlapping windows. With 61 samples per series, 4,300 series
exceed 262,144 input samples. Use `--scrape-ms 0` for a fixed dataset.

Use `--workloads absent,first,last --samples 181 --scrape-ms 0` for
31 overlapping five-minute windows. Each window contains 150 scrapes.
The absence check matches a populated metric, so it can stop at the
first series with a sample in the window.

Use `--profile` for inclusive preparation, parsing and evaluation timings.
It also measures result conversion and streaming JSON encoding into a local
sink for each workload. Profiling adds overhead. Run without it for latency
comparisons. With
`--heap-snapshot /tmp/prom`, the benchmark writes seed and query heap snapshots.
Use `--gc-stages` with `node --expose-gc` to capture memory after collection.

Run a sequential scale ramp with fixed sample history and a timed query mix.

```sh
node benchmarks/promql/run-scale.mjs --build dist \
  --series 10000,25000,50000,100000 --samples 16 \
  --duration-ms 10000 --max-rss-mib 3072
```

Each stage runs in a fresh process. The RSS threshold is checked after each
seed scrape and query. The ramp stops when a stage exceeds it or reports an error. The
timed mix finishes its active query before stopping. Scrape counts include
scheduled slots missed while the event loop was busy.

## Grafana data source check

Use an unpacked Grafana OSS release with its bundled Prometheus data source.
The local check starts both servers on loopback, seeds two counters and a
trace, then verifies Grafana's health check, graph frames, instant total,
variable values, series limit and exemplars. It uses temporary storage for
both servers and cleans up on exit. Grafana 13.0.0 is the reference release.

```sh
npm run build
GRAFANA_HOME=/path/to/grafana node benchmarks/promql/run-grafana.mjs
```

## Engineering options

These are design judgments on a 0–100 scale. The total weights expected
performance 40%, correctness confidence 30%, implementation ease 20% and
maintainability 10%.

| Approach | Performance | Correctness | Ease | Maintenance | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Query preparation and timestamp fast paths | 95 | 92 | 90 | 90 | 93 |
| Incremental selector caching | 88 | 82 | 65 | 76 | 80 |
| Parallel query execution | 78 | 85 | 55 | 70 | 75 |
| Head storage layout changes | 90 | 78 | 35 | 55 | 72 |
