import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { parsePromQL } from '../src/promql/parser.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

describe('PromQL query preparation resource coverage', () => {
  let directory: string | undefined;
  let database: TimeSeriesDatabase | undefined;

  afterEach(async () => {
    await database?.close();
    database = undefined;
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
    directory = undefined;
  });

  test('releases prepared and result resource leases on every path', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-query-resource-coverage-'),
    );
    database = await TimeSeriesDatabase.open({ directory });
    const sample = createSample({
      labels: normalizeLabels([{ name: '__name__', value: 'resource_metric' }]),
      timestamp: 1_000,
      value: 1,
    });
    const engine = new PromQLQueryEngine(database, {
      maxSamplesPerQuery: 1_000,
    });
    const originalPrepareQuery = database.prepareQuery.bind(database);
    let releaseAfterPreparation: (() => void) | undefined;
    const prepareQuery = vi
      .spyOn(database, 'prepareQuery')
      .mockImplementation(async (selectors, context) => {
        context.onSamplePrepared?.(sample);
        expect(() => context.onPreparedSampleUnits?.(0)).toThrow(
          'positive safe integer',
        );
        expect(() => context.onPreparedSampleUnits?.(1_000)).toThrow(
          'configured sample limit',
        );

        const releaseZeroBytes = context.reservePreparedQueryBytes?.(0);
        releaseZeroBytes?.();
        expect(() => context.reservePreparedQueryBytes?.(-1)).toThrow(
          'non-negative safe integer',
        );
        releaseAfterPreparation = context.reservePreparedQueryBytes?.(1_024);

        const byteLease = context.createPreparedQueryByteLease?.();
        expect(byteLease).toBeDefined();
        byteLease!.reserve(0);
        byteLease!.reserve(1);
        byteLease!.reserve(1_023);
        byteLease!.reserve(1);
        expect(() => byteLease!.reserve(Number.NaN)).toThrow(
          'non-negative safe integer',
        );
        expect(() => byteLease!.reserve(Number.MAX_SAFE_INTEGER)).toThrow(
          'non-negative safe integer',
        );
        byteLease!.release();
        byteLease!.release();
        expect(() => byteLease!.reserve(1)).toThrow('already finished');

        return originalPrepareQuery(selectors, context);
      });

    const preparation = (engine as any).runtime.queryPreparation;
    const prepared = await preparation.prepareQueryable(
      parsePromQL('1'),
      1_000,
      1_000,
      1_000,
      'timeout',
      0,
    );
    expect(prepareQuery).toHaveBeenCalledOnce();
    prepared.reserveQueryResultUnits(2);
    prepared.reserveQueryResultSample(sample);
    const releaseResult = prepared.transferQueryResultLease();
    expect(() => prepared.transferQueryResultLease()).toThrow('unavailable');
    prepared.releasePreparedSamples();
    prepared.releasePreparedSamples();
    releaseAfterPreparation!();
    releaseAfterPreparation!();
    releaseResult();
    releaseResult();
    expect(() => prepared.reserveQueryResultUnits(1)).toThrow(
      'already finished',
    );

    const releasedBeforeTransfer = await preparation.prepareQueryable(
      parsePromQL('1'), 1_000, 1_000, 1_000, 'timeout', 0,
    );
    releasedBeforeTransfer.releasePreparedSamples();
    expect(() => releasedBeforeTransfer.transferQueryResultLease()).toThrow(
      'unavailable',
    );
  });

  test('transfers and releases the no-series absent result lease', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-absent-resource-coverage-'),
    );
    database = await TimeSeriesDatabase.open({ directory });
    const engine = new PromQLQueryEngine(database);
    let releaseResult: (() => void) | undefined;
    const result = await engine.evaluateAsync('absent(missing_metric)', 1_000, {
      onInstantResultLease: (release) => {releaseResult = release;},
    });
    expect(result.kind).toBe('vector');
    expect(releaseResult).toBeDefined();
    releaseResult!();
    releaseResult!();

    await expect(engine.evaluateAsync('absent(missing_metric)', 1_000, {
      onInstantResultLease: () => {throw new Error('lease callback rejected');},
    })).rejects.toThrow('lease callback rejected');
  });

  test('releases range result resources when the consumer rejects them',
    async () => {
      directory = await mkdtemp(
        join(tmpdir(), 'prometheus-ts-range-resource-'),
      );
      database = await TimeSeriesDatabase.open({ directory });
      const engine = new PromQLQueryEngine(database);
      let releaseResult: (() => void) | undefined;
      const result = await engine.evaluateRangeAsync(
        'absent(missing_metric)', 1_000, 2_000, 1_000, {
          onRangeResultLease: (release) => {releaseResult = release;},
        },
      );
      expect(result.series).toHaveLength(1);
      expect(result.series[0]?.samples).toHaveLength(2);
      expect(releaseResult).toBeDefined();
      releaseResult!();
      releaseResult!();
      const failure = new Error('range consumer failed');
      await expect(engine.evaluateRangeAsync(
        'absent(missing_metric)', 1_000, 2_000, 1_000, {
          onRangeResultLease: () => {throw failure;},
        },
      )).rejects.toBe(failure);
    });
});
