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
seed scrape and query. The ramp stops when a stage exceeds it or fails. The
timed mix finishes its active query before stopping. Scrape counts include
scheduled slots missed while the event loop was busy.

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
