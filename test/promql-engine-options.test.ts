import { expect, test } from 'vitest';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const storage: Queryable = {
  selectInstant: () => [], selectRange: () => [], selectSeries: () => [],
  labelNames: () => [], labelValues: () => [],
};

test('exposes configured query options and executes both request kinds', async () => {
  const engine = new PromQLQueryEngine(storage, {
    lookbackDeltaMs: 10_000, maxSamplesPerQuery: 100,
    queryTimeoutMs: 5_000, maxConcurrentQueries: 2,
    enableExperimentalFunctions: true, enableUnquotedUTF8Names: true,
    enablePromQLBinopFillModifiers: true, enableDelayedNameRemoval: true,
    enableTypeAndUnitLabels: true, enableNativeHistogramsAsClassic: true,
    enableQueryCost: true, enablePerStepStats: true, enableSearchApi: true,
    queryMaxSeries: 10, queryMaxSamplesRead: 20, queryMaxDurationMs: 3_000,
    defaultSubqueryStepMs: 500, useStartTimestamps: true,
  });
  expect(engine).toMatchObject({
    lookbackDeltaMs: 10_000, maxSamplesPerQuery: 100,
    queryTimeoutMs: 5_000, maxConcurrentQueries: 2,
    enableExperimentalFunctions: true, enableUnquotedUTF8Names: true,
    enablePromQLBinopFillModifiers: true, enableDelayedNameRemoval: true,
    enableTypeAndUnitLabels: true, enableNativeHistogramsAsClassic: true,
    enableQueryCost: true, enablePerStepStats: true, enableSearchApi: true,
    queryMaxSeries: 10, queryMaxSamplesRead: 20, queryMaxDurationMs: 3_000,
    defaultSubqueryStepMs: 500, useStartTimestamps: true,
  });
  const instant = await engine.query({
    kind: 'instant', query: '1 + 2', timestampMs: 0,
  });
  expect(instant).toEqual({ kind: 'scalar', value: 3 });
  const range = { kind: 'range', query: '1 + 2',
    startMs: 0, endMs: 1_000, stepMs: 1_000 } as const;
  expect(await engine.query(range))
    .toEqual(engine.evaluateRange('1 + 2', 0, 1_000, 1_000));
  expect(engine.getQueryDurationLimit()).toBe(3_000);
  expect(engine.getQueryDurationReason()).toBe('max_duration');
  expect(engine.getQueryDurationReason({ timeoutMs: 100 })).toBe('timeout');
  engine.recordQueryTimeout('timeout');
  engine.recordQueryTimeout('max_duration');
  expect(engine.getQueryCostMetrics().rejected.max_duration).toBe(1);
  expect(engine.getQueryPreparationMetrics()).toBeDefined();
  expect(await engine.estimateQueryCostAsync('1 + 2', 0)).toBeDefined();
});

test('validates query limits and rejects disabled cost estimation', async () => {
  for (const options of [
    { maxSamplesPerQuery: 0 }, { queryTimeoutMs: 0 },
    { defaultSubqueryStepMs: 0 }, { queryMaxSeries: -1 },
    { queryMaxSamplesRead: -1 }, { queryMaxDurationMs: -1 },
  ]) {
    expect(() => new PromQLQueryEngine(storage, options)).toThrow(RangeError);
  }
  const engine = new PromQLQueryEngine(storage);
  await expect(engine.estimateQueryCostAsync('1', 0))
    .rejects.toThrow('Query cost estimation requires');
});
