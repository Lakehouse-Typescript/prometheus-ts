# Embedded PromQL queries and resource limits

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Evaluate PromQL in process](#evaluate-promql-in-process) · [Decide when to retry a PromQL query](#decide-when-to-retry-a-promql-query)

## Evaluate PromQL in process

Save this as `queue.mts` and run `node --experimental-strip-types queue.mts`.
At 1,000 milliseconds the store returns a queue depth of 12. The query
converts the one-sample vector to a scalar and doubles it to 24.

The storage callback uses milliseconds. For an instant query it accepts a
sample at the evaluation time and excludes one exactly a lookback window
earlier. With several samples per series, return the newest matching sample
in that interval.

The engine limits evaluation to 100 samples per query. A larger range or
finer step can use more of that budget.

```ts
import { PromQLQueryEngine } from 'prometheus-ts/promql';
import { createSample, matchesLabels } from 'prometheus-ts/model';
import type { Queryable } from 'prometheus-ts/storage';

const sample = createSample({
  labels: [{ name: '__name__', value: 'queue_depth' }], timestamp: 1000, value: 12,
});
const storage: Queryable = {
  selectInstant(matchers, time, lookback) {
    return matchesLabels(sample.labels, matchers) && sample.timestamp <= time && sample.timestamp > time - lookback
      ? [sample] : [];
  },
  selectRange: () => [], selectSeries: () => [], labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(storage, { maxSamplesPerQuery: 100 });
console.log(await engine.query({ kind: 'instant', query: 'scalar(queue_depth) * 2', timestampMs: 1000 }));
// { kind: 'scalar', value: 24 }
```

## Decide when to retry a PromQL query

| Error | What to change |
| --- | --- |
| `PromQLQuerySampleLimitError` | Reduce evaluation samples with a shorter range or a larger step. |
| `PromQLQueryCostLimitError` | Inspect `limitName` and `limit`. Narrow selectors for `max_series` or reduce the read window for `max_samples_read`. |
| `PromQLQueryResourceLimitError` | Shared capacity is busy. Retry with backoff when other queries finish, within the caller's deadline. |
| `PromQLQueryTimeoutError` | Check `reason` and `timeoutMs`. Reduce work before retrying a query that regularly hits its deadline. |

For example, `maxSamplesPerQuery` bounds the evaluation sample budget.
An identical retry with the same input and budget will face the same ceiling.

## Resource cleanup

Declare shared resources first with `await using`. TypeScript releases them
in reverse order as the scope ends. The remote read and write managers
call `stop()`, the tracing manager calls `shutdown()` and the query log
calls `close()`.

## Narrow caught errors

Import `isPromQLQueryCostLimitError` from `prometheus-ts/errors`.
`isPromQLQueryCostLimitError(error, 'max_samples_read')` narrows
`error.limitName` to `'max_samples_read'`. Pass several values to match any of
them, or just `error` to match the class.

## Development

Use Node.js 22.19 or later to work from a checkout. Run `npm ci`, `npm run lint`,
`npm test`, and `npm run build`. Start the server from source with
`npm run dev -- --config.file=prometheus.yml`. See the
[architecture guide](architecture.md) for the source layout.

### Check range query limits

Query a rotated exemplar buffer and combine overlapping label matchers. The
range tests check cancellation during a large read and count unique series
when applying the limit.

```sh
npx --no-install vitest run test/tsdb-range-queries.test.ts
```
