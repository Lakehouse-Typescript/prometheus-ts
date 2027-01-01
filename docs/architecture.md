# Architecture

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Data flow](#data-flow) · [Storage lifecycle](#storage-lifecycle) · [Query execution](#query-execution) · [Find the implementation](#find-the-implementation) · [Upstream references](#upstream-references)

Scrapers and protocol receivers ingest samples. The local time-series database
(TSDB) stores them, PromQL reads them, recording rules write derived series, and
the notifier delivers alerts to Alertmanager.

Scrape targets use a target-specific interval phase mixed with a
process-specific offset, spreading requests across targets and replicas while
preserving each target's cadence.

## Data flow

```mermaid
flowchart LR
  Discovery[Service discovery] --> Scrape[Scrape and relabel]
  Scrape --> TSDB[Local TSDB]
  Receivers[Remote Write and OTLP receivers] --> TSDB
  TSDB --> PromQL[PromQL engine]
  RemoteRead[Remote Read sources] --> PromQL
  PromQL --> API[HTTP API and web UI]
  PromQL --> Rules[Recording and alerting rules]
  Rules -->|Recorded samples| TSDB
  Rules -->|Alerts| Alertmanager
  TSDB --> Sender[Remote Write queues]
  Sender --> Remote[Remote storage]
```

## Storage lifecycle

1. Appends enter an active head backed by fixed-size typed-array chunks and the
   write-ahead log (WAL). Numeric columns hold timestamps, values, start
   timestamps, and series IDs. Sealed chunks store timestamp offsets and compact
   series IDs when their ranges allow it, and share constant values. Packed
   flags track sample state, and larger native histograms use compact bucket
   arrays. Per-series row indexes use `Uint32Array` pages for 32-bit sample IDs
   and checkpointed delta-coded pages for larger IDs, preserving
   timestamp-ordered queries during out-of-order ingestion. The WAL uses
   Prometheus segments with 32 KiB pages and CRC32C- framed records for series,
   float and histogram samples, start timestamps, exemplars, and metadata.
2. Startup replays from the latest checkpoint. Replay supports Snappy and
   Zstandard WAL records. Opening an older store migrates its JSON WAL to native
   segments. A sidecar preserves the sources of metric metadata. Recovery
   preserves the original segment and later segments in a `.corrupt-*` directory
   with a `recovery.json` manifest before replaying the valid prefix.
3. Compaction writes mature two-hour head ranges as immutable blocks, then
   promotes mature ranges through retention-bounded exponential block levels.
   Sparse blocks can merge when their combined span fills a level, and older
   partial ranges can merge once a later range is available. Oversized aligned
   level-one imports are rewritten into base-duration blocks, while aligned
   higher-level blocks retain their merged ranges. Blocks contain indexes,
   tombstones, and XOR, XOR2, or native histogram chunks. Chunk segments are
   written to the temporary block in bounded 4 MiB batches and the block index
   is written incrementally. The completed files are synced before the block is
   promoted atomically. Time retention applies to blocks, and size retention
   includes the WAL when selecting blocks to remove. Head
   reconstruction yields between batches, and the replacement block and head
   views are installed together. `TimeSeriesDatabase.compact()` returns the
   created blocks with full series data by default; pass
   `{ includeSeries: false }` when a caller only needs block metadata, as the
   server maintenance loop does. Multi-window rewrites can group deduplicated
   head sample indexes into temporary per-window typed arrays, capped at
   2,097,152 indexes (16 MiB) and 4,096 windows. A block-time interval index
   selects blocks for rewrite windows with storage proportional to the retained
   block count. Deletion compaction groups equivalent selectors, merges their
   time ranges, and uses block postings for selective matches; a block scan
   evaluates all active selectors together when broad matchers are present.

### Capacity planning

Block-index series records, postings, and posting-table entries are read through
a fixed 64 KiB window, and posting references are validated in 64 KiB batches.
The symbol-table checksum is verified before its UTF-8 bytes and typed offsets
are retained. A 4 MiB process-wide cache holds decoded symbol strings. Startup
decodes one series record at a time to validate the index and calculate its time
range. Asynchronous selector reads decode matching records from disk, with an 8
MiB process-wide estimated cache for repeated posting lookups. The public
synchronous `series` view materializes on first access. The TSDB tracks unique
block label sets with length-delimited SHA-256 fingerprints in a compact
open-addressed index with typed-array keys and occurrence counts. Longer chunk
lists stay in packed numeric pages for query work, with standard chunk records
generated when callers inspect a series's chunk list. Queries read only the
chunks that overlap their selectors. Block reads keep at most 32 chunk-segment
files open per operation. Asynchronous query reads reuse a pool of eight 64 KiB
read-ahead windows per block read. Block-index parsing and checksum verification
yield in bounded batches. The active head stores samples in typed-array chunks
and compresses sample-index pages. Each series keeps up to eight sample indexes
inline, then grows through arrays into packed pages as its head history expands.
Native histogram metadata stays with the active head; integer and float bucket
arrays with at least eight buckets use compact 64-bit typed storage and expand
when read. A query reuses its prepared samples across evaluation steps, with
each selected chunk checked for its checksum and timestamp bounds before use. A
shared query resource-unit budget is sized from the V8 heap limit by default,
can be configured with `--query.max-in-flight-samples`, and is exposed through
self-metrics. It tracks prepared samples, instant and range result samples
through HTTP response streaming and rule and template processing, and
remote-read response buffering. Size the process heap for the samples held until
the next head compaction, active-series indexes, and expected concurrent query
work. Ingest rate, block duration, out-of-order window, series cardinality, and
histogram density shape that working set. `retention.size` budgets persisted
blocks and WAL files on disk, while `retention.time` sets the queryable history.

Run `npm run bench:head-query-cache` to measure sequential head reads beyond
the bounded query cache. Pass a sample count after `--` to change the workload.

The metrics endpoint reports allocated backing bytes for the active head's
sample-store buffers and packed series-index buffers. Pair these figures with
`process_resident_memory_bytes` for complete process sizing, including label
maps, mutable index IDs, JavaScript metadata, and native histogram arrays held
in JavaScript collections. It also reports typed-array backing bytes for the
packed numeric pages used by long chunk lists in persisted block indexes and the
retained UTF-8 bytes and offsets for block symbol tables. The decoded
block-series and symbol caches each report estimated bytes and their 8 MiB and 4
MiB budgets. The fingerprint index reports its typed-array backing bytes. Short
chunk lists stored as JavaScript objects and the page objects themselves are
included in the process resident memory figure.

## Query execution

The asynchronous instant and range APIs prepare selector data once, stream
selected series through storage iterators, and yield during vector
transformations, sorting, aggregation, histogram processing, and result
finalization. Range functions process series in bounded batches and checkpoint
long sample scans and statistics calculations. Their shared calculation path
keeps synchronous embedded evaluation immediate while the asynchronous APIs
yield between batches. HTTP queries, rule evaluations, and PromQL rule tests use
the asynchronous APIs so ingestion and scheduled work can progress while larger
queries complete.

TSDB locks follow resolved filesystem paths. The resolved data directory and,
when distinct, the resolved block directory each have one owning process. New
`LOCK` records include the process ID and host name. On Linux, they also record
the boot and PID namespace identity so startup can confirm the local runtime
before reclaiming a stopped process's lock. A clean shutdown removes the lock
files. If an interrupted recovery leaves a `.recovery` marker, confirm its owner
has stopped before removing the reported marker and reopening the directory. For
lock records that include only a process ID and host name, confirm ownership
across the systems that can access the directory before clearing `LOCK`.

The optional shutdown snapshot preserves the head and the WAL replay position in
a versioned, checksummed file. The next startup validates the position before
replaying subsequent records.
[Storage and ingestion](feature-status.md#storage-and-ingestion)

## Find the implementation

- **[`src/config`](../src/config) and [`src/cli.ts`](../src/cli.ts)**. YAML
  parsing, defaults, flag handling, startup, and runtime reload.
- **[`src/discovery`](../src/discovery), [`src/scrape`](../src/scrape), and
  [`src/relabeling`](../src/relabeling)**. Target sources, scrape scheduling,
  and target and sample relabeling.
- **[`src/model`](../src/model) and [`src/exposition`](../src/exposition)**.
  Labels, samples, histograms, protocol negotiation, and exposition codecs.
- **[`src/storage`](../src/storage) and [`src/tsdb`](../src/tsdb)**. Storage
  interfaces, the local database, WAL, and blocks.
- **[`src/promql`](../src/promql)**. Lexing, parsing, evaluation, query limits,
  and query annotations.
- **[`src/rules`](../src/rules) and [`src/notifier`](../src/notifier)**. Rule
  evaluation, alert state and templates, and delivery.
- **[`src/remote`](../src/remote), [`src/otlp`](../src/otlp), and
  [`src/tracing`](../src/tracing)**. Remote protocols, OTLP metric translation,
  and trace export.
- **[`src/server`](../src/server) and [`src/promtool.ts`](../src/promtool.ts)**.
  HTTP API, UI, and command-line inspection tools.

The model, exposition, and PromQL modules use portable APIs where
practical. The HTTP server and local TSDB use Node.js filesystem, networking,
and process APIs. [Public imports](api.md#choose-an-import)

## Upstream references

- [Prometheus architecture](https://prometheus.io/docs/introduction/overview/)
  and [docs](https://github.com/prometheus/prometheus/tree/main/documentation)
- [TSDB storage](https://prometheus.io/docs/prometheus/latest/storage/) and
  [native histograms](https://prometheus.io/docs/specs/native_histograms/)
- [PromQL basics](https://prometheus.io/docs/prometheus/latest/querying/basics/)
  and [HTTP API](https://prometheus.io/docs/prometheus/latest/querying/api/)
- [formats](https://prometheus.io/docs/instrumenting/exposition_formats/),
  [negotiation](https://prometheus.io/docs/instrumenting/content_negotiation/),
  [escaping](https://prometheus.io/docs/instrumenting/escaping_schemes/), and
  the
- [client model schema](https://github.com/prometheus/client_model)
- [Remote Read API]
  (https://prometheus.io/docs/prometheus/latest/querying/remote_read_api/),
  [protobufs](https://github.com/prometheus/prometheus/tree/main/prompb), and
  the [RW2.0 spec](https://prometheus.io/docs/specs/prw/remote_write_spec_2_0/)
