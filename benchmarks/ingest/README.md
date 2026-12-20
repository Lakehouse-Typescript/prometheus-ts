# Ingest benchmark

Run the head-storage benchmark with

```sh
npm run bench:ingest
```

The benchmark seeds 300,000 series, then measures 10,000 additional samples. Set
`INGEST_SERIES`, `INGEST_SAMPLES` and `INGEST_BATCH_SIZE` to customize the
workload. The database uses a temporary directory that is removed after the run.

Set `INGEST_SAMPLES_PER_SERIES` to seed a history for each series, and
`INGEST_VARY_VALUES=1` to use changing sample values. For example,

```sh
INGEST_SERIES=50000 INGEST_SAMPLES_PER_SERIES=30 \
  INGEST_VARY_VALUES=1 npm run bench:ingest
```

The output includes seed and steady-state throughput, process memory changes,
and allocated head sample and index backing bytes. The backing figures cover
typed storage allocations. Process memory also includes labels, series metadata
and runtime overhead. The seeded backing bytes per sample include the packed
sample store and indexes before the measured writes.
