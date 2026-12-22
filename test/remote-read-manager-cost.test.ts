import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  RemoteReadManager,
} from '../src/remote/read-manager-implementation.js';
import type { PreparedRemoteQuery } from '../src/remote/read-manager-types.js';
import type { RemoteReadQueryResults } from '../src/remote/read-types.js';
import type { QueryExecutionContext } from '../src/storage/interfaces.js';
import type { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('prepares local queries without calculating remote read boundaries',
  async () => {
    const result = {};
    const prepareQuery = vi.fn(async () => result);
    const startTime = vi.fn();
    const manager = new RemoteReadManager(
      { prepareQuery, startTime } as unknown as TimeSeriesDatabase,
    );
    const context = {
      checkTimeout: vi.fn(),
    } as unknown as QueryExecutionContext;
    const selectors = [{ start: 0, end: 1_000, matchers: [] }];
    expect(await manager.prepareQuery(selectors, context)).toBe(result);
    expect(prepareQuery).toHaveBeenCalledWith(selectors, context);
    expect(startTime).not.toHaveBeenCalled();
  });

test('estimates costs with the best available prepared query capability',
  async () => {
    const selectors = [{ start: 0, end: 1_000, matchers: [] }];
    const context = {
      checkTimeout: vi.fn(),
    } as unknown as QueryExecutionContext;
    const asyncCost = { seriesTouched: 1, samplesRead: 10 };
    const syncCost = { seriesTouched: 2, samplesRead: 20 };
    const localCost = { seriesTouched: 3, samplesRead: 30 };
    const estimateQueryCostAsync = vi.fn(async () => asyncCost);
    const estimateQueryCost = vi.fn(() => syncCost);
    const localEstimate = vi.fn(() => localCost);
    const prepareQuery = vi.fn()
      .mockResolvedValueOnce({ estimateQueryCostAsync, estimateQueryCost })
      .mockResolvedValueOnce({ estimateQueryCost })
      .mockResolvedValueOnce({});
    const database = { prepareQuery, estimateQueryCost: localEstimate };
    const manager = new RemoteReadManager(
      database as unknown as TimeSeriesDatabase,
    );

    expect(await manager.estimateQueryCostAsync(selectors, context))
      .toEqual(asyncCost);
    expect(await manager.estimateQueryCostAsync(selectors, context))
      .toEqual(syncCost);
    expect(await manager.estimateQueryCostAsync(selectors, context))
      .toEqual(localCost);
    expect(manager.estimateQueryCost(selectors, context)).toEqual(localCost);
    for (const method of [
      prepareQuery, estimateQueryCostAsync, estimateQueryCost,
    ]) {
      expect(method).toHaveBeenCalledWith(selectors, context);
    }
    expect(localEstimate).toHaveBeenCalledTimes(2);
  });

test('processes large remote results with cancellation and accurate counts',
  async () => {
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests' },
      { name: 'cluster', value: 'west' },
    ]);
    const dense = Array.from({ length: 4_096 }, (_, index) =>
      createSample({ labels, timestamp: index, value: index }));
    const others = Array.from({ length: 513 }, (_, index) => {
      const seriesLabels = normalizeLabels([
        { name: '__name__', value: 'requests' },
        { name: 'instance', value: String(index) },
      ]);
      return { labels: seriesLabels, samples: [createSample({
        labels: seriesLabels, timestamp: 1, value: 1,
      })] };
    });
    const results: RemoteReadQueryResults = [[{ labels, samples: dense },
      ...others]];
    const queries: PreparedRemoteQuery[] = [{
      query: { start: 0, end: 5_000, matchers: [] },
      stripLabelNames: new Set(['cluster']),
    }];
    const manager = new RemoteReadManager({} as TimeSeriesDatabase);
    const operations = manager as unknown as {
      recordEndpointResults(
        results: RemoteReadQueryResults, context: QueryExecutionContext,
      ): Promise<void>;
      prepareEndpointResults(
        results: RemoteReadQueryResults, queries: PreparedRemoteQuery[],
        context: QueryExecutionContext,
      ): Promise<readonly {
        labels: typeof labels;
        samples: readonly unknown[];
      }[]>;
    };
    const context = { checkTimeout: () => undefined } as unknown as
      QueryExecutionContext;
    await operations.recordEndpointResults(results, context);
    expect(manager.getMetrics()).toMatchObject({ series: 514, samples: 4_609 });
    const prepared = await operations.prepareEndpointResults(
      results, queries, context,
    );
    expect(prepared).toHaveLength(514);
    expect(prepared[0]?.samples).toHaveLength(4_096);
    expect(prepared[0]?.labels).toEqual([
      { name: '__name__', value: 'requests' },
    ]);

    const reason = new Error('remote result processing cancelled');
    for (const operation of [
      (cancelled: QueryExecutionContext) =>
        operations.recordEndpointResults(results, cancelled),
      (cancelled: QueryExecutionContext) =>
        operations.prepareEndpointResults(results, queries, cancelled),
    ]) {
      let cancelled = false;
      setImmediate(() => {cancelled = true;});
      const cancellation = { checkTimeout: () => {
        if (cancelled) {throw reason;}
      } } as unknown as QueryExecutionContext;
      await expect(operation(cancellation)).rejects.toBe(reason);
    }
  });
