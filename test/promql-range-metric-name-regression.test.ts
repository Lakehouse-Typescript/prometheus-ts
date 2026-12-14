import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createSample,
  isNativeHistogramSample,
  type Sample,
} from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

describe('PromQL range-function metric-name consistency', () => {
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

  test('keeps instant and range alert results consistent after reopening storage', async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-rate-name-'));
    database = await TimeSeriesDatabase.open({
      directory,
      blockDurationMs: 15_000,
      maxBlockDurationMs: 15_000,
    });
    const samples: Sample[] = [];
    for (const [metric, increase] of [
      ['failed_total', 12],
      ['delayed_total', 10],
    ] as const) {
      for (const warehouse of ['east', 'west']) {
        for (let step = 0; step <= 3; step += 1) {
          samples.push(
            createSample({
              labels: normalizeLabels([
                { name: '__name__', value: metric },
                { name: 'warehouse', value: warehouse },
              ]),
              timestamp: step * 15_000,
              value: step * increase,
            }),
          );
        }
      }
    }
    await database.append(samples);
    await database.compact();
    await database.close();
    database = await TimeSeriesDatabase.open({
      directory,
      blockDurationMs: 15_000,
      maxBlockDurationMs: 15_000,
    });

    const query =
      'sum by (__name__) (rate({__name__=~"failed_total|' +
        'delayed_total"}[45s])) > 2.5';
    const instant = new PromQLQueryEngine(database).evaluate(query, 45_000);
    const range = await new PromQLQueryEngine(database).evaluateRangeAsync(
      query,
      0,
      45_000,
      15_000,
    );

    expect(instant.kind).toBe('vector');
    if (instant.kind !== 'vector') {
      throw new TypeError('Expected an instant vector');
    }
    expect(instant.samples).toHaveLength(1);
    const instantSample = instant.samples[0];
    if (instantSample === undefined || isNativeHistogramSample(instantSample)) {
      throw new TypeError('Expected an instant float sample');
    }
    expect(instantSample.labels).toEqual([]);
    expect(instantSample.value).toBeCloseTo(2.9333333333, 8);

    expect(range.series).toHaveLength(1);
    const rangeSeries = range.series[0];
    if (rangeSeries === undefined) {
      throw new TypeError('Expected one range result series');
    }
    const rangeSample = rangeSeries.samples.at(-1);
    if (rangeSample === undefined || isNativeHistogramSample(rangeSample)) {
      throw new TypeError(
        'Expected a range float sample at the final timestamp',
      );
    }
    expect(rangeSeries.labels).toEqual([]);
    expect(rangeSample.timestamp).toBe(45_000);
    expect(rangeSample.value).toBeCloseTo(instantSample.value, 12);
  });
});
