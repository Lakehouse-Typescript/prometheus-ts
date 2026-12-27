import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import {
  CUSTOM_BUCKET_SCHEMA,
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type { Expression } from '../src/promql/ast.js';
import {
  PromQLQueryConcurrencyLimiter,
  PromQLQueryCostMetrics,
  PromQLQueryCostLimitError,
  PromQLQueryEngine,
  PromQLQueryTimeoutError,
  type PromQLQueryEngineOptions,
} from '../src/promql/engine.js';
import { parsePromQL } from '../src/promql/parser.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

function floatSample(
  metric: string,
  timestamp: number,
  value: number,
  labels: Readonly<Record<string, string>> = {},
  startTimestamp?: number,
): Sample {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: metric },
      ...Object.entries(labels).map(([name, labelValue]) => ({
        name,
        value: labelValue,
      })),
    ]),
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value,
  });
}

const nativeHistogram: NativeHistogramInput = {
  representation: 'integer',
  schema: 0,
  count: 12n,
  sum: 4,
  zeroCount: 2n,
  zeroThreshold: 0.5,
  negativeSpans: [{ offset: -2, length: 2 }],
  positiveSpans: [{ offset: 0, length: 2 }],
  customValues: [],
  counterResetHint: 'unknown',
  negativeDeltas: [1n, 1n],
  positiveDeltas: [2n, 3n],
};

describe('PromQL query execution', () => {
  let directory: string;
  let database: TimeSeriesDatabase;
  let engine: PromQLQueryEngine;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-engine-'));
    database = await TimeSeriesDatabase.open({
      directory,
      storeStartTimestamps: true,
    });
    const samples: Sample[] = [
      floatSample('temperature_celsius', 1_000, 2, {
        job: 'api',
        room: 'living',
      }),
      floatSample('temperature_celsius', 2_000, 4, {
        job: 'api',
        room: 'living',
      }),
      floatSample('temperature_celsius', 3_000, 6, {
        job: 'api',
        room: 'living',
      }),
      floatSample('temperature_celsius', 3_000, 3, {
        job: 'worker',
        room: 'rack',
      }),
      floatSample('requests_total', 1_000, 10, { job: 'api' }, 500),
      floatSample('requests_total', 2_000, 15, { job: 'api' }, 500),
      floatSample('requests_total', 3_000, 20, { job: 'api' }, 500),
      floatSample('up', 3_000, 1, { job: 'api', instance: 'one' }),
      floatSample('down', 3_000, 0, { job: 'api', instance: 'one' }),
      floatSample('left_metric', 3_000, 5, { job: 'api', instance: 'one' }),
      floatSample('right_metric', 3_000, 2, {
        job: 'api',
        instance: 'one',
        team: 'infra',
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 1, {
        job: 'api',
        le: '0.1',
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 3, {
        job: 'api',
        le: '0.5',
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 4, {
        job: 'api',
        le: '+Inf',
      }),
      floatSample('target_info', 3_000, 1, {
        job: 'api',
        instance: 'one',
        team: 'infra',
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'native_latency' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
    ];
    await database.append(samples);
    engine = new PromQLQueryEngine(database);
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  test('evaluates scalars, strings, selectors, matchers, modifiers and absent series', () => {
    expect(engine.evaluate('2 + 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(engine.evaluate('"ready"', 3_000)).toEqual({
      kind: 'string',
      value: 'ready',
    });
    expect(
      engine.evaluate('temperature_celsius{job="api"}', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 6, timestamp: 3_000 }],
    });
    expect(
      engine.evaluate('temperature_celsius{room=~"liv.*"}', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 6 }],
    });
    expect(
      engine.evaluate('temperature_celsius offset 1s', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 4, timestamp: 2_000 }],
    });
    expect(engine.evaluate('temperature_celsius @ 2', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 4, timestamp: 2_000 }],
    });
    expect(
      engine.evaluateRange('temperature_celsius @ start()', 1_000, 3_000, 1_000)
        .series,
    ).toHaveLength(1);
    expect(
      engine.evaluateRange('temperature_celsius @ end()', 1_000, 3_000, 1_000)
        .series,
    ).toHaveLength(2);
    expect(
      engine.evaluate('absent(missing_metric{job="api"})', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1, labels: [{ name: 'job', value: 'api' }] }],
    });
    expect(engine.evaluate('absent(up)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(() => engine.evaluate('absent(1)', 3_000)).toThrow(
      'expects an instant vector',
    );
    expect(() => engine.evaluate('rate(up)', 3_000)).toThrow(
      'expects a range vector',
    );
    expect(
      engine.evaluate('absent_over_time(missing_metric[1m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(
      engine.evaluate('absent_over_time(requests_total[1m])', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
  });

  test('covers subquery validation, empty windows, nested budgets, and delayed name markers', () => {
    const selector = parsePromQL('up');
    const subquery = (
      expression: Expression,
      rangeMs = 2_000,
      stepMs: number | undefined = 1_000,
      offsetMs = 0,
    ): Expression => ({
      kind: 'subquery',
      expression,
      rangeMs,
      ...(stepMs === undefined ? {} : { stepMs }),
      offsetMs,
    });

    expect(() => engine.evaluate(subquery(selector, 0), 3_000)).toThrow(
      'Subquery range must be a positive millisecond integer',
    );
    expect(() => engine.evaluate(subquery(selector, 2_000, 0), 3_000)).toThrow(
      'Subquery resolution must be a positive millisecond integer',
    );
    expect(() =>
      engine.evaluate(
        subquery(selector, 1_000, 1_000, 1),
        -Number.MAX_SAFE_INTEGER,
      ),
    ).toThrow('Subquery window exceeds the safe timestamp range');
    expect(() =>
      engine.evaluate(subquery({ kind: 'number', value: 1 }), 3_000),
    ).toThrow('A subquery requires an instant vector expression');

    const defaultResolution = new PromQLQueryEngine(database, {
      defaultSubqueryStepMs: 60_000,
    });
    const defaultStepSubquery: Expression = {
      kind: 'subquery',
      expression: selector,
      rangeMs: 2_000,
      offsetMs: 0,
    };
    expect(
      defaultResolution.evaluate(defaultStepSubquery, 3_000),
    ).toMatchObject({ kind: 'matrix', series: [] });

    const nested = subquery({
      kind: 'call',
      name: 'sum_over_time',
      arguments: [subquery(selector)],
    });
    const limited = new PromQLQueryEngine(database, { maxSamplesPerQuery: 3 });
    expect(limited.evaluate(nested, 3_000).kind).toBe('matrix');
    expect(() =>
      engine.evaluate(
        {
          kind: 'subquery',
          expression: selector,
          rangeMs: Number.MAX_SAFE_INTEGER,
          stepMs: 1,
          offsetMs: 0,
        },
        3_000,
      ),
    ).toThrow('configured subquery evaluation limit');

    const delayed = new PromQLQueryEngine(database, {
      enableDelayedNameRemoval: true,
    });
    expect(
      delayed.evaluate(subquery(parsePromQL('abs(up)'), 2_000, 1_000), 3_000)
        .kind,
    ).toBe('matrix');
  });

  test('interpolates smoothed instant selectors across float and histogram samples', async () => {
    const histogramLabels = normalizeLabels([
      { name: '__name__', value: 'smoothed_histogram' },
      { name: 'job', value: 'api' },
    ]);
    const mixedLabels = normalizeLabels([
      { name: '__name__', value: 'mixed_smoothed' },
      { name: 'job', value: 'api' },
    ]);
    await database.append([
      createNativeHistogramSample({
        labels: histogramLabels,
        timestamp: 1_000,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: histogramLabels,
        timestamp: 3_000,
        histogram: {
          ...nativeHistogram,
          count: 14n,
          sum: 6,
          positiveDeltas: [2n, 4n],
        },
      }),
      createSample({ labels: mixedLabels, timestamp: 1_000, value: 1 }),
      createNativeHistogramSample({
        labels: mixedLabels,
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      floatSample('one_sided_smoothed', 3_000, 9),
    ]);
    expect(
      engine.evaluate('temperature_celsius{room="living"} smoothed', 2_500),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 5, timestamp: 2_500 })],
    });
    expect(
      engine.evaluate('temperature_celsius{room="living"} smoothed', 2_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 4, timestamp: 2_000 })],
    });
    expect(engine.evaluate('smoothed_histogram smoothed', 2_000)).toMatchObject(
      {
        kind: 'vector',
        samples: [
          expect.objectContaining({ kind: 'histogram', timestamp: 2_000 }),
        ],
      },
    );
    expect(engine.evaluate('mixed_smoothed smoothed', 2_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(engine.evaluate('one_sided_smoothed smoothed', 2_000)).toMatchObject(
      { kind: 'vector', samples: [] },
    );
    expect(() =>
      engine.evaluate('temperature_celsius smoothed', Number.MAX_SAFE_INTEGER),
    ).toThrow('Smoothed selector time window exceeds the safe timestamp range');
  });

  test('evaluates vector math, comparisons, set operators, matching and fill features', () => {
    expect(engine.evaluate('temperature_celsius + 2', 3_000)).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 8 }),
        expect.objectContaining({ value: 5 }),
      ]),
    });
    expect(engine.evaluate('+temperature_celsius', 3_000).kind).toBe('vector');
    expect(engine.evaluate('temperature_celsius > 4', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 6 }],
    });
    expect(
      engine.evaluate('temperature_celsius > bool 4', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 1 }),
        expect.objectContaining({ value: 0 }),
      ]),
    });
    expect(engine.evaluate('up and down', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(engine.evaluate('up unless down', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    for (const query of [
      '1 == bool 1',
      '1 != bool 1',
      '1 > bool 0',
      '1 < bool 2',
      '1 >= bool 1',
      '1 <= bool 1',
      '1 == bool 2',
      '1 != bool 2',
      '1 > bool 2',
      '1 < bool 1',
      '1 >= bool 2',
      '1 <= bool 0',
    ]) {
      expect(engine.evaluate(query, 3_000).kind, query).toBe('scalar');
    }
    expect(engine.evaluate('up or right_metric', 3_000)).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({
          labels: expect.arrayContaining([{ name: 'team', value: 'infra' }]),
        }),
      ]),
    });
    expect(
      engine.evaluate(
        'left_metric + on(job, instance) group_left(team) right_metric',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [
        {
          value: 7,
          labels: expect.arrayContaining([{ name: 'team', value: 'infra' }]),
        },
      ],
    });
    expect(() =>
      engine.evaluate('left_metric + fill(0) right_metric', 3_000),
    ).toThrow('require the promql-binop-fill-modifiers feature');
    const fillEngine = new PromQLQueryEngine(database, {
      enablePromQLBinopFillModifiers: true,
    });
    expect(
      fillEngine.evaluate(
        'left_metric + on(job, instance) fill(0) right_metric',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 7 }],
    });
  });

  test('removes ignored and absent included labels from one-to-one and group-left results', async () => {
    await database.append([
      floatSample('left_without_include', 3_000, 5, {
        job: 'api',
        instance: 'missing-include',
        team: 'left',
      }),
      floatSample('right_without_include', 3_000, 2, {
        job: 'api',
        instance: 'missing-include',
      }),
    ]);

    const ignored = engine.evaluate(
      'left_metric > ignoring(team) right_metric',
      3_000,
    );
    expect(ignored).toMatchObject({
      kind: 'vector',
      samples: [expect.anything()],
    });
    if (ignored.kind === 'vector') {
      expect(
        ignored.samples[0]?.labels.some(({ name }) => name === 'team'),
      ).toBe(false);
    }

    const groupLeft = engine.evaluate(
      'left_without_include + on(job, ' +
        'instance) group_left(team) ' +
        'right_without_include',
      3_000,
    );
    expect(groupLeft).toMatchObject({
      kind: 'vector',
      samples: [expect.anything()],
    });
    if (groupLeft.kind === 'vector') {
      expect(
        groupLeft.samples[0]?.labels.some(({ name }) => name === 'team'),
      ).toBe(false);
    }
  });

  test('covers scalar and reversed matching operators', async () => {
    const histogramArithmeticAnnotations: string[] = [];
    expect(engine.evaluate('5 - 2', 3_000)).toEqual({
      kind: 'scalar',
      value: 3,
    });
    expect(engine.evaluate('8 / 2', 3_000)).toEqual({
      kind: 'scalar',
      value: 4,
    });
    expect(engine.evaluate('8 % 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 2,
    });
    expect(engine.evaluate('8 * 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 24,
    });
    expect(engine.evaluate('2 ^ 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 8,
    });
    expect(engine.evaluate('7 bitand 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 3,
    });
    expect(engine.evaluate('4 bitor 1', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(engine.evaluate('6 bitxor 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(engine.evaluate('5 atan2 2', 3_000)).toEqual({
      kind: 'scalar',
      value: Math.atan2(5, 2),
    });
    expect(engine.evaluate('(-1) ^ (1 / 0)', 3_000)).toEqual({
      kind: 'scalar',
      value: 1,
    });
    expect(engine.evaluate('2 atan2 3', 3_000)).toEqual({
      kind: 'scalar',
      value: Math.atan2(2, 3),
    });
    expect(engine.evaluate('6 bitand 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 2,
    });
    expect(engine.evaluate('6 bitor 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 7,
    });
    expect(engine.evaluate('6 bitxor 3', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(engine.evaluate('1.5 bitand 1', 3_000)).toMatchObject({
      kind: 'scalar',
      value: Number.NaN,
    });
    expect(engine.evaluate('1 </ 2', 3_000)).toMatchObject({
      kind: 'scalar',
      value: Number.NaN,
    });
    expect(engine.evaluate('1 != bool 2', 3_000)).toEqual({
      kind: 'scalar',
      value: 1,
    });
    expect(() => engine.evaluate('1 == 1', 3_000)).toThrow('must use BOOL');
    expect(engine.evaluate('temperature_celsius / 2', 3_000).kind).toBe(
      'vector',
    );
    expect(engine.evaluate('2 / temperature_celsius', 3_000).kind).toBe(
      'vector',
    );
    expect(engine.evaluate('2 < bool temperature_celsius', 3_000).kind).toBe(
      'vector',
    );
    expect(engine.evaluate('temperature_celsius < 0', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(engine.evaluate('10 < temperature_celsius', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(engine.evaluate('temperature_celsius </ 2', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(engine.evaluate('2 >/ temperature_celsius', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(engine.evaluate('native_latency * 2', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(engine.evaluate('2 * native_latency', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('(1 / 0) * native_latency', 3_000, {
        onAnnotation: ({ message }) =>
          histogramArithmeticAnnotations.push(message),
      }),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(histogramArithmeticAnnotations).toEqual([]);
    expect(engine.evaluate('native_latency + 2', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });

    await database.append([
      floatSample('right_metric', 3_000, 4, {
        job: 'api',
        instance: 'one',
        team: 'ops',
      }),
    ]);
    expect(() =>
      engine.evaluate(
        'left_metric + on(job, instance) group_left right_metric',
        3_000,
      ),
    ).toThrow(
      'on the right hand-side of the operation',
    );
    const groupRight = engine.evaluate(
      'left_metric + on(job, instance) group_right right_metric',
      3_000,
    );
    expect(groupRight).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({
          value: 7,
          labels: expect.arrayContaining([{ name: 'team', value: 'infra' }]),
        }),
        expect.objectContaining({
          value: 9,
          labels: expect.arrayContaining([{ name: 'team', value: 'ops' }]),
        }),
      ]),
    });
    await database.append([
      floatSample('left_metric', 3_000, 10, { job: 'api', instance: 'two' }),
      floatSample('other_right', 3_000, 4, {
        job: 'api',
        instance: 'one',
        team: 'infra',
      }),
    ]);
    expect(() =>
      engine.evaluate('left_metric + on(job) group_right right_metric', 3_000),
    ).toThrow(
      'on the left hand-side of the operation',
    );
    expect(() =>
      engine.evaluate(
        'left_metric + on(job, instance) ' +
          'group_right {__name__=~"right_metric|o' +
          'ther_right"}',
        3_000,
      ),
    ).toThrow('Vector matching produced duplicate result labels');
  });

  test('joins info metrics by identity, honors selectors, and rejects conflicts', async () => {
    await database.append([
      floatSample('up', 3_000, 1, { job: 'cron', instance: 'two' }),
      floatSample('target_info', 4_000, 1, {
        job: 'api',
        instance: 'one',
        team: 'infra',
        version: 'v2',
      }),
    ]);
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });

    expect(() => engine.evaluate('info(up)', 3_000)).toThrow(
      'requires the promql-experimental-functions feature',
    );
    const enriched = experimental.evaluate('info(up)', 4_000);
    expect(enriched).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({
          labels: expect.arrayContaining([
            { name: 'team', value: 'infra' },
            { name: 'version', value: 'v2' },
          ]),
        }),
        expect.objectContaining({
          labels: expect.arrayContaining([{ name: 'instance', value: 'two' }]),
        }),
      ]),
    });
    expect(
      experimental.evaluate('info(up, {team="infra"})', 4_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [
        expect.objectContaining({
          labels: expect.arrayContaining([{ name: 'team', value: 'infra' }]),
        }),
      ],
    });
    expect(
      experimental.evaluate('info(up, {team="missing"})', 4_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      experimental.evaluate('info(up, {__name__="up"})', 4_000),
    ).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({
          labels: expect.arrayContaining([{ name: 'job', value: 'api' }]),
        }),
        expect.objectContaining({
          labels: expect.arrayContaining([{ name: 'job', value: 'cron' }]),
        }),
      ]),
    });
    expect(
      experimental.evaluate(
        'info(temperature_celsius, {version="missing"})',
        4_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      experimental.evaluate('info(up, {version!="missing"})', 4_000).kind,
    ).toBe('vector');
    const parsedInfo = parsePromQL('info(up)');
    const rangeSelector = parsePromQL('up[1m]');
    if (parsedInfo.kind !== 'call') {
      throw new Error('Expected info call expression');
    }
    expect(() =>
      experimental.evaluate(
        {
          ...parsedInfo,
          arguments: [parsedInfo.arguments[0]!, rangeSelector],
        },
        4_000,
      ),
    ).toThrow('instant label selector');
    expect(() => experimental.evaluate('info(up[1m])', 4_000)).toThrow(
      'expects an instant vector',
    );

    await database.append([
      floatSample('app_info', 4_000, 1, {
        job: 'api',
        instance: 'one',
        team: 'ops',
      }),
    ]);
    expect(() =>
      experimental.evaluate('info(up, {__name__=~".+_info"})', 4_000),
    ).toThrow('conflicting label: team');
  });

  test('rejects same-timestamp and native histogram info series', async () => {
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    await database.append([
      floatSample('target_info', 3_000, 1, {
        job: 'api',
        instance: 'one',
        team: 'ops',
      }),
    ]);
    expect(() => experimental.evaluate('info(up)', 3_000)).toThrow(
      'conflicting target_info series',
    );

    await database.append([
      floatSample('up', 5_000, 1, { job: 'cron', instance: 'two' }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'target_info' },
          { name: 'job', value: 'cron' },
          { name: 'instance', value: 'two' },
        ]),
        timestamp: 5_000,
        histogram: nativeHistogram,
      }),
    ]);
    expect(() =>
      experimental.evaluate('info(up, {job="cron"})', 5_000),
    ).toThrow('info series must contain float samples');
  });

  test('handles info matcher filtering, missing identities, and existing data labels', () => {
    const input = floatSample('up', 3_000, 1, {
      job: 'api',
      instance: 'one',
      team: 'client',
    });
    const infoSamples = [
      floatSample('target_info', 3_000, 1, {
        job: 'api',
        instance: 'one',
        team: 'infra',
        version: 'v1',
      }),
      floatSample('other_info', 3_000, 1, {
        job: 'api',
        instance: 'one',
        team: 'infra',
        version: 'ignored',
      }),
      floatSample('target_info', 3_000, 1, { team: 'infra' }),
      createSample({
        labels: normalizeLabels([{ name: 'team', value: 'infra' }]),
        timestamp: 3_000,
        value: 1,
      }),
    ];
    const storage = {
      selectInstant: (
        matchers: readonly { name: string; operator: string; value: string }[],
      ) =>
        matchers.some(
          ({ name, value }) => name === '__name__' && value === 'up',
        )
          ? [input]
          : infoSamples,
      selectRange: () => [],
      selectSeries: () => [],
      labelNames: () => [],
      labelValues: () => [],
    } as unknown as TimeSeriesDatabase;
    const experimental = new PromQLQueryEngine(storage, {
      enableExperimentalFunctions: true,
    });

    expect(experimental.evaluate('info(up)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [
        expect.objectContaining({
          labels: expect.arrayContaining([
            { name: 'team', value: 'client' },
            { name: 'version', value: 'v1' },
          ]),
        }),
      ],
    });
    expect(experimental.evaluate('info(up, {__name__=""})', 3_000).kind).toBe(
      'vector',
    );
  });

  test('covers histogram vector matching, fill values, and cardinality checks', async () => {
    await database.append([
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'native_right' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'incompatible_right' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: {
          representation: 'integer', schema: -53, count: 2n, sum: 1,
          zeroCount: 0n, zeroThreshold: 0, negativeSpans: [],
          positiveSpans: [{ offset: 0, length: 2 }], negativeDeltas: [],
          positiveDeltas: [1n, 0n], customValues: [1],
          counterResetHint: 'unknown',
        },
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: 'job', value: 'api' },
          { name: 'instance', value: 'one' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      floatSample('native_threshold', 3_000, 1, { job: 'api' }),
      floatSample('left_metric', 3_000, 10, { job: 'api', instance: 'two' }),
      floatSample('right_metric', 3_000, 20, {
        job: 'api',
        instance: 'three',
        team: 'infra',
      }),
    ]);
    const annotations: { level: string; message: string }[] = [];
    expect(
      engine.evaluate('native_latency + on(job) native_right', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('native_latency == bool on(job) native_right', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(
      engine.evaluate('native_latency != bool on(job) native_right', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 0 }],
    });
    expect(
      engine.evaluate('native_latency == on(job) native_right', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('native_latency != on(job) native_right', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(engine.evaluate('+native_latency', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('native_latency + on(job) incompatible_right', 3_000, {
        onAnnotation: (annotation) => annotations.push(annotation),
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'warning',
          message: expect.stringContaining('incompatible'),
        }),
      ]),
    );
    expect(
      engine.evaluate('native_latency - on(job) native_right', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [
        expect.objectContaining({
          kind: 'histogram',
          histogram: expect.objectContaining({ count: 0 }),
        }),
      ],
    });
    expect(
      engine.evaluate(
        'native_latency + on(job) temperature_celsius{job="api",room="living"}',
        3_000,
        {
          onAnnotation: (annotation) => annotations.push(annotation),
        },
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining(
            'contains both a native histogram and a float sample',
          ),
        }),
      ]),
    );
    expect(
      engine.evaluate('native_latency </ on(job) native_threshold', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('native_threshold </ on(job) native_latency', 3_000, {
        onAnnotation: (annotation) => annotations.push(annotation),
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      engine.evaluate('native_latency </ on(job) native_threshold', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('native_latency > bool on(job) native_threshold', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining(
            'trimming requires the histogram on the left',
          ),
        }),
      ]),
    );
    const unnamedAnnotations: string[] = [];
    expect(
      engine.evaluate(
        'left_metric + {__name__="",job="api",instance="one"}',
        3_000,
        {
          onAnnotation: ({ message }) => unnamedAnnotations.push(message),
        },
      ).kind,
    ).toBe('vector');
    expect(
      unnamedAnnotations.some((message) =>
        message.includes('a matching series'),
      ),
    ).toBe(true);

    const fillEngine = new PromQLQueryEngine(database, {
      enablePromQLBinopFillModifiers: true,
    });
    const fillRight = fillEngine.evaluate(
      'left_metric + on(job, instance) fill_right(7) right_metric',
      3_000,
    );
    expect(fillRight).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 7 }),
        expect.objectContaining({ value: 17 }),
      ]),
    });
    const fillLeft = fillEngine.evaluate(
      'left_metric + on(job, instance) fill_left(3) right_metric',
      3_000,
    );
    expect(fillLeft).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 7 }),
        expect.objectContaining({ value: 23 }),
      ]),
    });
    const fillBoth = fillEngine.evaluate(
      'left_metric + on(job, instance) fill(1) right_metric',
      3_000,
    );
    expect(fillBoth.kind).toBe('vector');
    expect(() => engine.evaluate('1 + on(job) 2', 3_000)).toThrow(
      'require two instant vectors',
    );

    await database.append([
      floatSample('right_metric', 3_000, 30, {
        job: 'api',
        instance: 'one',
        team: 'ops',
      }),
    ]);
    const groupRight = engine.evaluate(
      'left_metric + on(job, instance) group_right right_metric',
      3_000,
    );
    expect(groupRight).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 7 }),
        expect.objectContaining({
          value: 35,
          labels: expect.arrayContaining([{ name: 'team', value: 'ops' }]),
        }),
      ]),
    });
    await database.append([
      floatSample('ambiguous_right', 3_000, 1, { job: 'api', instance: 'one' }),
      floatSample('ambiguous_right', 3_000, 2, {
        job: 'api',
        instance: 'one',
        team: 'ops',
      }),
    ]);
    expect(() =>
      engine.evaluate('left_metric + on(job, instance) ambiguous_right', 3_000),
    ).toThrow('found duplicate series for the match group');
  });

  test('covers custom and sparse histograms, histogram resets, and classic quantile edges', async () => {
    const labels = (metric: string, instance: string) =>
      normalizeLabels([
        { name: '__name__', value: metric },
        { name: 'job', value: 'api' },
        { name: 'instance', value: instance },
      ]);
    const histogramAt = (
      metric: string,
      instance: string,
      timestamp: number,
      histogram: NativeHistogramInput,
    ) =>
      createNativeHistogramSample({
        labels: labels(metric, instance),
        timestamp,
        histogram,
      });
    const sparse = (
      offset: number,
      delta: bigint,
      count: bigint,
      counterResetHint: NativeHistogramInput['counterResetHint'] = 'unknown',
    ) => ({
      representation: 'integer' as const,
      schema: 0,
      count,
      sum: Number(count),
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [{ offset: -4, length: 1 }],
      negativeDeltas: [1n],
      positiveSpans: [{ offset, length: 1 }],
      positiveDeltas: [delta],
      customValues: [],
      counterResetHint,
    });
    const custom = (
      delta: bigint,
      count: bigint,
      counterResetHint: NativeHistogramInput['counterResetHint'] = 'unknown',
    ) => ({
      representation: 'integer' as const,
      schema: CUSTOM_BUCKET_SCHEMA,
      count,
      sum: Number(count),
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      negativeDeltas: [],
      positiveSpans: [{ offset: 0, length: 2 }],
      positiveDeltas: [delta, 1n],
      customValues: [0.5, 1.5],
      counterResetHint,
    });
    await database.append([
      histogramAt('sparse_sum_hist', 'a', 3_000, sparse(0, 2n, 3n, 'gauge')),
      histogramAt('sparse_sum_hist', 'b', 3_000, sparse(10, 3n, 4n)),
      histogramAt('custom_sum_hist', 'a', 3_000, custom(1n, 3n)),
      histogramAt('custom_sum_hist', 'b', 3_000, custom(2n, 5n, 'gauge')),
      histogramAt('stable_hist', 'a', 1_000, sparse(0, 2n, 3n)),
      histogramAt('stable_hist', 'a', 2_000, sparse(0, 2n, 3n)),
      histogramAt('reset_hist', 'a', 1_000, sparse(0, 2n, 5n, 'no-reset')),
      histogramAt('reset_hist', 'a', 2_000, sparse(0, 1n, 2n, 'no-reset')),
      histogramAt('hint_reset_hist', 'a', 1_000, sparse(0, 2n, 3n)),
      histogramAt('hint_reset_hist', 'a', 2_000, sparse(0, 1n, 2n, 'reset')),
      createSample({
        labels: labels('classic_edges_bucket', 'a').filter(
          ({ name }) => name !== 'instance',
        ),
        timestamp: 3_000,
        value: 1,
      }),
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'classic_edges_bucket' },
          { name: 'job', value: 'api' },
          { name: 'le', value: '-Inf' },
        ]),
        timestamp: 3_000,
        value: 1,
      }),
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'classic_edges_bucket' },
          { name: 'job', value: 'api' },
          { name: 'le', value: '0' },
        ]),
        timestamp: 3_000,
        value: 0,
      }),
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'classic_edges_bucket' },
          { name: 'job', value: 'api' },
          { name: 'le', value: '+Inf' },
        ]),
        timestamp: 3_000,
        value: 4,
      }),
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'classic_edges_bucket' },
          { name: 'job', value: 'api' },
          { name: 'le', value: 'not-a-bound' },
        ]),
        timestamp: 3_000,
        value: 1,
      }),
    ]);

    expect(
      engine.evaluate('sum by(job) (sparse_sum_hist)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('sum by(job) (custom_sum_hist)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(engine.evaluate('changes(stable_hist[5m])', 2_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 0 }],
    });
    expect(engine.evaluate('resets(reset_hist[5m])', 2_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 0 }],
    });
    expect(engine.evaluate('resets(hint_reset_hist[5m])', 2_000)).toMatchObject(
      { kind: 'vector', samples: [{ value: 1 }] },
    );
    expect(engine.evaluate('delta(reset_hist[5m])', 2_000)).toMatchObject({
      kind: 'vector',
      samples: [
        expect.objectContaining({
          kind: 'histogram',
          histogram: expect.objectContaining({ counterResetHint: 'gauge' }),
        }),
      ],
    });
    expect(engine.evaluate('increase(reset_hist[5m])', 2_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });

    const annotations: { message: string }[] = [];
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    expect(
      experimental.evaluate(
        'histogram_quantile(0.5, classic_edges_bucket)',
        3_000,
        {
          onAnnotation: ({ message }) => annotations.push({ message }),
        },
      ).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('histogram_fraction(-1, 1, sparse_sum_hist)', 3_000)
        .kind,
    ).toBe('vector');
    expect(annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining('fixed for monotonicity'),
        }),
      ]),
    );
  });

  test('covers mixed and sparse range samples, histogram aggregations, and cumulative start timestamps', async () => {
    const mixedLabels = normalizeLabels([
      { name: '__name__', value: 'mixed_counter_total' },
      { name: 'job', value: 'api' },
    ]);
    const compatibleLabels = normalizeLabels([
      { name: '__name__', value: 'compatible_histogram' },
      { name: 'job', value: 'api' },
    ]);
    const incompatibleLabels = normalizeLabels([
      { name: '__name__', value: 'incompatible_histogram' },
      { name: 'job', value: 'api' },
    ]);
    const gaugeLabels = normalizeLabels([
      { name: '__name__', value: 'gauge_histogram' },
      { name: 'job', value: 'api' },
    ]);
    const singleCounterLabels = normalizeLabels([
      { name: '__name__', value: 'single_counter_total' },
      { name: 'job', value: 'api' },
    ]);
    const resetCounterLabels = normalizeLabels([
      { name: '__name__', value: 'reset_counter_total' },
      { name: 'job', value: 'api' },
    ]);
    const histogramAt = (
      labels: typeof mixedLabels,
      timestamp: number,
      schema = 0,
      count = 12n,
    ) =>
      createNativeHistogramSample({
        labels,
        timestamp,
        histogram:
          schema === -53
            ? {
                representation: 'integer',
                schema,
                count,
                sum: 4,
                zeroCount: 0n,
                zeroThreshold: 0,
                negativeSpans: [],
                negativeDeltas: [],
                positiveSpans: [{ offset: 0, length: 2 }],
                positiveDeltas: [2n, 3n],
                customValues: [0.5, 1.5],
                counterResetHint: 'unknown',
              }
            : { ...nativeHistogram, schema, count },
      });
    await database.append([
      floatSample('mixed_counter_total', 1_000, 2, { job: 'api' }),
      histogramAt(mixedLabels, 2_000),
      floatSample('mixed_counter_total', 3_000, 5, { job: 'api' }),
      histogramAt(compatibleLabels, 1_000, 0, 14n),
      histogramAt(compatibleLabels, 3_000, 0, 16n),
      histogramAt(incompatibleLabels, 1_000, 0, 14n),
      histogramAt(incompatibleLabels, 3_000, -53, 14n),
      histogramAt(
        normalizeLabels([
          { name: '__name__', value: 'incompatible_histogram_peer' },
          { name: 'job', value: 'api' },
        ]),
        3_000,
        0,
        14n,
      ),
      createNativeHistogramSample({
        labels: gaugeLabels,
        timestamp: 1_000,
        histogram: { ...nativeHistogram, counterResetHint: 'gauge' },
      }),
      createNativeHistogramSample({
        labels: gaugeLabels,
        timestamp: 3_000,
        histogram: {
          ...nativeHistogram,
          count: 14n,
          sum: 6,
          positiveDeltas: [2n, 4n],
          counterResetHint: 'gauge',
        },
      }),
      createSample({
        labels: singleCounterLabels,
        timestamp: 3_000,
        startTimestamp: 2_000,
        value: 5,
      }),
      createSample({
        labels: resetCounterLabels,
        timestamp: 1_000,
        startTimestamp: 500,
        value: 8,
      }),
      createSample({
        labels: resetCounterLabels,
        timestamp: 3_000,
        startTimestamp: 2_500,
        value: 3,
      }),
      createSample({
        labels: resetCounterLabels,
        timestamp: 5_000,
        startTimestamp: 2_500,
        value: 6,
      }),
    ]);

    const annotations: { level: string; message: string }[] = [];
    const startTimestampEngine = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
      useStartTimestamps: true,
    });
    expect(
      startTimestampEngine.evaluate(
        'sum_over_time(compatible_histogram[5m])',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      startTimestampEngine.evaluate(
        'avg_over_time(compatible_histogram[5m])',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      startTimestampEngine.evaluate(
        'sum_over_time(incompatible_histogram[5m])',
        3_000,
        {
          onAnnotation: (annotation) => annotations.push(annotation),
        },
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      startTimestampEngine.evaluate(
        'sum by(job) ({__name__=~"incompatible_histogram.*"})',
        3_000,
        {
          onAnnotation: (annotation) => annotations.push(annotation),
        },
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      startTimestampEngine.evaluate('sum by(job) ({job="api"})', 3_000, {
        onAnnotation: (annotation) => annotations.push(annotation),
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      startTimestampEngine.evaluate(
        'delta(incompatible_histogram[5m] smoothed)',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      startTimestampEngine.evaluate(
        'increase(incompatible_histogram[5m] smoothed)',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      startTimestampEngine.evaluate(
        'increase(gauge_histogram[5m] smoothed)',
        3_000,
        { onAnnotation: (annotation) => annotations.push(annotation) },
      ),
    ).toMatchObject({
      kind: 'vector', samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(annotations).toContainEqual(expect.objectContaining({
      level: 'warning',
      message: expect.stringContaining(
        'native histogram metric is not a counter',
      ),
    }));
    expect(annotations).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        message: expect.stringContaining('incompatible bucket layouts'),
      }),
    );

    const mixedValue = startTimestampEngine.evaluate(
      'changes(mixed_counter_total[5m])',
      3_000,
    );
    expect(mixedValue).toMatchObject({
      kind: 'vector',
      samples: [{ value: 2 }],
    });
    expect(
      startTimestampEngine.evaluate(
        'first_over_time(mixed_counter_total[5m])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 2 }] });
    expect(
      startTimestampEngine.evaluate(
        'last_over_time(mixed_counter_total[5m])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 5 }] });
    expect(
      startTimestampEngine.evaluate(
        'sum_over_time(mixed_counter_total[5m])',
        3_000,
        {
          onAnnotation: (annotation) => annotations.push(annotation),
        },
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      startTimestampEngine.evaluate(
        'delta(mixed_counter_total[5m] smoothed)',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(annotations.some(({ message }) => message.includes('omitted'))).toBe(
      true,
    );
    expect(
      startTimestampEngine.evaluate(
        'count_over_time(mixed_counter_total[5m])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 3 }] });
    expect(
      startTimestampEngine.evaluate(
        'present_over_time(mixed_counter_total[5m])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 1 }] });
    expect(
      startTimestampEngine.evaluate(
        'ts_of_first_over_time(mixed_counter_total[5m])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 1 }] });
    expect(
      startTimestampEngine.evaluate(
        'ts_of_last_over_time(mixed_counter_total[5m])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 3 }] });

    expect(
      startTimestampEngine.evaluate(
        'increase(single_counter_total[5m])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 5 }] });
    expect(
      startTimestampEngine.evaluate(
        'increase(reset_counter_total[5s] smoothed)',
        5_000,
      ).kind,
    ).toBe('vector');
    expect(
      startTimestampEngine.evaluate(
        'rate(reset_counter_total[5s] anchored)',
        5_000,
      ).kind,
    ).toBe('vector');

    expect(
      startTimestampEngine.evaluate(
        'avg by(job) (compatible_histogram)',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      startTimestampEngine.evaluate('topk(1, native_latency)', 3_000, {
        onAnnotation: (annotation) => annotations.push(annotation),
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      annotations.some(({ message }) =>
        message.includes('ignored native histogram'),
      ),
    ).toBe(true);
    expect(
      startTimestampEngine.evaluate('limitk(0, temperature_celsius)', 3_000, {
        onAnnotation: (annotation) => annotations.push(annotation),
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      startTimestampEngine.evaluate('limitk(1, temperature_celsius)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      startTimestampEngine.evaluate(
        'limit_ratio(0.5, temperature_celsius)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      startTimestampEngine.evaluate(
        'limit_ratio(-0.5, temperature_celsius)',
        3_000,
      ).kind,
    ).toBe('vector');
  });

  test('runs vector functions, label operations and calendar functions', () => {
    expect(() => engine.evaluate('abs(-3)', 3_000)).toThrow(
      'expects an instant vector',
    );
    expect(engine.evaluate('abs(vector(-3))', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 3 }],
    });
    expect(engine.evaluate('ceil(temperature_celsius)', 3_000)).toMatchObject({
      kind: 'vector',
    });
    expect(engine.evaluate('round(temperature_celsius)', 3_000)).toMatchObject({
      kind: 'vector',
    });
    expect(
      engine.evaluate('round(temperature_celsius, 2)', 3_000),
    ).toMatchObject({ kind: 'vector' });
    expect(
      engine.evaluate('clamp(temperature_celsius, 4, 5)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 5 }),
        expect.objectContaining({ value: 4 }),
      ]),
    });
    expect(
      engine.evaluate('clamp(temperature_celsius, 8, 3)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      engine.evaluate(
        'label_replace(temperature_celsius, "copy", "$1", "room", "(.*)")',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({
          labels: expect.arrayContaining([{ name: 'copy', value: 'living' }]),
        }),
      ]),
    });
    const joined = engine.evaluate(
      'label_join(temperature_celsius, "room_job", "/", "room", "job")',
      3_000,
    );
    expect(joined.kind).toBe('vector');
    if (joined.kind === 'vector') {
      expect(joined.samples).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            labels: expect.arrayContaining([
              { name: 'room_job', value: 'living/api' },
            ]),
          }),
        ]),
      );
    }
    const unmatchedReplacement = engine.evaluate(
      'label_replace(temperature_celsius, "copy", "$1", "room", "missing")',
      3_000,
    );
    expect(unmatchedReplacement.kind).toBe('vector');
    if (unmatchedReplacement.kind === 'vector') {
      expect(
        unmatchedReplacement.samples.every(
          ({ labels }) => !labels.some(({ name }) => name === 'copy'),
        ),
      ).toBe(true);
    }
    const emptyReplacement = engine.evaluate(
      'label_replace(temperature_celsius{room' +
        '="living"}, "room", "", "room", ' +
        '"living")',
      3_000,
    );
    expect(emptyReplacement.kind).toBe('vector');
    if (emptyReplacement.kind === 'vector') {
      expect(
        emptyReplacement.samples.every(
          ({ labels }) => !labels.some(({ name }) => name === 'room'),
        ),
      ).toBe(true);
    }
    expect(
      engine.evaluate(
        'label_replace(temperature_celsius, ' +
          '"__name__", "renamed", "room", ' +
          '"living")',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({
          labels: expect.arrayContaining([
            { name: '__name__', value: 'renamed' },
          ]),
        }),
      ]),
    });
    expect(() =>
      engine.evaluate(
        'label_replace(up, "\\xff", "", "missing", "(.*)")',
        3_000,
      ),
    ).toThrow('Invalid label name');
    expect(() =>
      engine.evaluate('label_join(up, "\\xff", "-", "job")', 3_000),
    ).toThrow('Invalid label name');
    expect(engine.evaluate('label_join(up, "ÿ", "-", "job")', 3_000).kind).toBe(
      'vector',
    );
    const emptyJoin = engine.evaluate(
      'label_join(temperature_celsius, "empty_join", "/", "missing")',
      3_000,
    );
    expect(emptyJoin.kind).toBe('vector');
    if (emptyJoin.kind === 'vector') {
      expect(
        emptyJoin.samples.every(
          ({ labels }) => !labels.some(({ name }) => name === 'empty_join'),
        ),
      ).toBe(true);
    }
    expect(engine.evaluate('timestamp(requests_total)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 3 }],
    });
    expect(
      engine.evaluate('timestamp(abs(requests_total @ 1))', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 3 }] });
    expect(engine.evaluate('vector(1h)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 3_600 }],
    });
    expect(engine.evaluate('scalar(vector(5))', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(engine.evaluate('scalar(temperature_celsius)', 3_000)).toMatchObject(
      { kind: 'scalar', value: NaN },
    );
    expect(engine.evaluate('pi()', 3_000)).toEqual({
      kind: 'scalar',
      value: Math.PI,
    });
    expect(engine.evaluate('time()', 3_000)).toEqual({
      kind: 'scalar',
      value: 3,
    });
    expect(() => engine.evaluate('time(vector(1))', 3_000)).toThrow(
      'expects 0 arguments',
    );
    expect(() => engine.evaluate('missing_function(vector(1))', 3_000)).toThrow(
      'Unknown PromQL function',
    );
    expect(() => engine.evaluate('histogram_count(1)', 3_000)).toThrow(
      'expects an instant vector',
    );
    expect(() =>
      engine.evaluate('absent_over_time(requests_total[1m] smoothed)', 3_000),
    ).toThrow('does not support the smoothed modifier');
    expect(() =>
      engine.evaluate('round(temperature_celsius, vector(1))', 3_000),
    ).toThrow('scalar rounding precision');
    expect(() =>
      engine.evaluate('clamp(temperature_celsius, vector(1), 2)', 3_000),
    ).toThrow('scalar bounds');
    expect(() =>
      engine.evaluate(
        'label_replace(temperature_celsius, "x", "$1", "room", "(")',
        3_000,
      ),
    ).toThrow();
    expect(
      engine.evaluate('day_of_month()', Date.UTC(2024, 0, 15)),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 15 }] });
    expect(engine.evaluate('month()', Date.UTC(2024, 0, 15))).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    expect(experimental.evaluate('max_of(2, 5)', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(
      experimental.evaluate('min_of(2, 5)', 3_000, { timeoutMs: 1_000 }),
    ).toEqual({ kind: 'scalar', value: 2 });
  });

  test('covers delayed names, optional function arguments and repeated annotations', () => {
    const experimental = new PromQLQueryEngine(database, {
      enableDelayedNameRemoval: true,
      enableExperimentalFunctions: true,
      enableTypeAndUnitLabels: true,
      useStartTimestamps: true,
    });
    expect(
      experimental.evaluate('clamp(temperature_celsius, 0, 10)', 3_000),
    ).toMatchObject({ kind: 'vector' });
    expect(
      experimental.evaluate('timestamp(requests_total)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 3 })],
    });
    expect(
      experimental.evaluate('start_timestamp(requests_total)', 3_000).kind,
    ).toBe('vector');
    expect(experimental.evaluate('timestamp(vector(2))', 3_000).kind).toBe(
      'vector',
    );
    expect(experimental.evaluate('year(native_latency)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(experimental.evaluate('scalar(native_latency)', 3_000)).toEqual({
      kind: 'scalar',
      value: Number.NaN,
    });
    expect(experimental.evaluate('max_of(0 / 0, 5)', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(experimental.evaluate('min_of(0 / 0, 5)', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(
      experimental.evaluate('sort_by_label(temperature_celsius, "room")', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      experimental.evaluateRange(
        'sort_by_label(temperature_celsius, "room")',
        3_000,
        3_000,
        1_000,
      ).series,
    ).toHaveLength(2);
    expect(
      experimental.evaluate('integral(requests_total[5m])', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate(
        'histogram_quantiles(native_latency, "quantile", 0.5)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('count_over_time(requests_total[5m])', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('present_over_time(requests_total[5m])', 3_000)
        .kind,
    ).toBe('vector');
    expect(() => engine.evaluate('label_join(up, "joined")', 3_000)).toThrow(
      'expects 3 or more arguments',
    );
    expect(() => engine.evaluate('abs(vector(1), vector(2))', 3_000)).toThrow(
      'expects 1 argument',
    );

    const annotations: string[] = [];
    engine.evaluate('rate(temperature_celsius[5m])', 3_000, {
      onAnnotation: ({ message }) => annotations.push(message),
    });
    expect(
      annotations.filter((message) =>
        message.includes('might not be appropriate'),
      ),
    ).toHaveLength(1);
  });

  test('collects selector costs across expression and modifier shapes', () => {
    const parsed = parsePromQL('up');
    if (parsed.kind !== 'selector') {
      throw new TypeError('Expected a selector expression');
    }
    const collect = (expression: Expression, start = 1_000, end = 3_000) =>
      (engine as any).runtime.queryCost.collectSelectorRanges(
        expression,
        start,
        end,
      );

    expect(collect(parsed)).toHaveLength(1);
    expect(collect({ ...parsed, rangeModifier: 'smoothed' })).toHaveLength(1);
    expect(
      collect({ ...parsed, rangeMs: 1_000, rangeModifier: 'anchored' }),
    ).toHaveLength(1);
    expect(
      collect({ ...parsed, rangeMs: 1_000, rangeModifier: 'smoothed' }),
    ).toHaveLength(1);
    expect(
      collect({
        kind: 'subquery',
        expression: parsed,
        rangeMs: 2_000,
        offsetMs: 0,
      }),
    ).toHaveLength(1);
    expect(
      collect({
        kind: 'subquery',
        expression: parsed,
        rangeMs: 2_000,
        stepMs: 1_000,
        offsetMs: 0,
        at: { kind: 'start' },
      }),
    ).toHaveLength(1);
    expect(
      collect({ kind: 'unary', operator: '-', expression: parsed }),
    ).toHaveLength(1);
    expect(
      collect({
        kind: 'binary',
        operator: '+',
        left: parsed,
        right: { kind: 'number', value: 1 },
      }),
    ).toHaveLength(1);
    expect(collect(parsePromQL('topk(1, up)'))).toHaveLength(1);
    expect(
      collect({ kind: 'call', name: 'sum', arguments: [parsed] }),
    ).toHaveLength(1);
    expect(collect({ kind: 'call', name: 'info', arguments: [] })).toHaveLength(
      1,
    );
    expect(
      collect({
        kind: 'call',
        name: 'info',
        arguments: [{ kind: 'number', value: 1 }],
      }),
    ).toHaveLength(1);
    expect(collect({ kind: 'number', value: 1 })).toHaveLength(0);
    expect(collect({ kind: 'string', value: 'x' })).toHaveLength(0);

    expect(() =>
      collect(
        {
          kind: 'subquery',
          expression: parsed,
          rangeMs: 2_000,
          offsetMs: 0,
        },
        -Number.MAX_SAFE_INTEGER,
        0,
      ),
    ).toThrow('Subquery time window exceeds the safe timestamp range');
    expect(() =>
      collect({ ...parsed, rangeMs: 2_000 }, -Number.MAX_SAFE_INTEGER, 0),
    ).toThrow('Selector time window exceeds the safe timestamp range');
  });

  test('covers duration AST boundaries, repeated matchers, and query cost bucket edges', async () => {
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
      enableQueryCost: true,
    });
    const parsed = parsePromQL('requests_total');
    if (parsed.kind !== 'selector') {
      throw new TypeError('Expected a selector expression');
    }
    const duration = (seconds: number) => ({
      kind: 'literal' as const,
      seconds,
    });
    const durationFunction = (
      name: 'min_of' | 'max_of',
      args: readonly ReturnType<typeof duration>[],
    ) => ({
      kind: 'function' as const,
      name,
      arguments: args,
    });

    await expect(
      experimental.evaluateAsync('requests_total @ 2', 3_000),
    ).resolves.toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ timestamp: 2_000, value: 15 })],
    });
    await expect(
      experimental.evaluateAsync(
        {
          ...parsed,
          offsetExpression: {
            kind: 'unary',
            operator: '+',
            expression: duration(1),
          },
        },
        3_000,
      ),
    ).resolves.toMatchObject({ kind: 'vector' });
    await expect(
      experimental.evaluateAsync(
        {
          ...parsed,
          offsetExpression: {
            kind: 'unary',
            operator: '-',
            expression: duration(1),
          },
        },
        3_000,
      ),
    ).resolves.toMatchObject({ kind: 'vector' });
    await expect(
      experimental.evaluateAsync(
        {
          ...parsed,
          rangeExpression: durationFunction('min_of', [
            duration(Number.NaN),
            duration(1),
          ]),
        },
        3_000,
      ),
    ).resolves.toMatchObject({ kind: 'matrix' });
    await expect(
      experimental.evaluateAsync(
        {
          ...parsed,
          rangeExpression: durationFunction('min_of', [
            duration(1),
            duration(2),
          ]),
        },
        3_000,
      ),
    ).resolves.toMatchObject({ kind: 'matrix' });
    await expect(
      experimental.evaluateAsync(
        {
          ...parsed,
          rangeExpression: durationFunction('max_of', [
            duration(1),
            duration(Number.NaN),
          ]),
        },
        3_000,
      ),
    ).resolves.toMatchObject({ kind: 'matrix' });
    await expect(
      experimental.evaluateAsync(
        {
          ...parsed,
          rangeExpression: durationFunction('max_of', [
            duration(1),
            duration(2),
          ]),
        },
        3_000,
      ),
    ).resolves.toMatchObject({ kind: 'matrix' });
    await expect(
      experimental.evaluateAsync(
        { ...parsed, rangeExpression: duration(Number.MAX_SAFE_INTEGER) },
        3_000,
      ),
    ).rejects.toThrow('exceeds the safe timestamp range');
    await expect(
      experimental.evaluateAsync(
        {
          kind: 'subquery',
          expression: parsePromQL('up'),
          rangeMs: 1_000,
          rangeExpression: duration(1),
          stepMs: 1_000,
          stepExpression: duration(1),
          offsetMs: 0,
          offsetExpression: {
            kind: 'unary',
            operator: '-',
            expression: duration(1),
          },
          at: { kind: 'timestamp', timestampMs: 2_000 },
        },
        3_000,
      ),
    ).resolves.toMatchObject({ kind: 'matrix' });

    const costed = new PromQLQueryEngine(database, { enableQueryCost: true });
    await expect(
      costed.evaluateAsync('up{job="api",job="api"}', 3_000),
    ).resolves.toMatchObject({ kind: 'vector' });
    const infoInParameter: Expression = {
      kind: 'aggregate',
      operator: 'topk',
      parameter: { kind: 'call', name: 'info', arguments: [parsePromQL('up')] },
      expression: parsePromQL('up'),
    };
    await expect(
      costed.estimateQueryCostAsync(infoInParameter, 3_000),
    ).resolves.toMatchObject({
      warnings: [
        'The estimate omits runtime-dependent reads performed by info().',
      ],
    });

    const labels = normalizeLabels([
      { name: '__name__', value: 'empty_range' },
    ]);
    const emptyStorage = {
      selectInstant: () => [],
      selectRange: () => [{ labels, samples: [] }],
      selectSeries: () => [],
      labelNames: () => [],
      labelValues: () => [],
    };
    const emptyTracker = (engine as any).runtime.options.createCostTracker(
      {},
      { includeQueryStats: true },
    );
    const trackedEmptyStorage = (engine as any).runtime.options.trackQueryable(
      emptyStorage,
      emptyTracker,
    );
    expect(trackedEmptyStorage.selectRange([], { start: 0, end: 1 })).toEqual([
      { labels, samples: [] },
    ]);

    const metrics = new PromQLQueryCostMetrics();
    for (const boundary of [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000]) {
      metrics.observe({
        seriesTouched: boundary,
        samplesRead: boundary,
        peakSamples: boundary,
      });
      metrics.observe({
        seriesTouched: boundary + 1,
        samplesRead: boundary + 1,
        peakSamples: boundary + 1,
      });
    }
    expect(metrics.snapshot().seriesTouched.count).toBe(14);
  });

  test('validates hand-built call arities before evaluating arguments', () => {
    expect(() =>
      engine.evaluate(
        {
          kind: 'call',
          name: 'label_join',
          arguments: [{ kind: 'string', value: 'joined' }],
        } as Expression,
        3_000,
      ),
    ).toThrow('expects 3 or more arguments');
    expect(() =>
      engine.evaluate(
        {
          kind: 'call',
          name: 'round',
          arguments: [],
        } as Expression,
        3_000,
      ),
    ).toThrow('expects 1 to 2 arguments');
    expect(() =>
      engine.evaluate(
        {
          kind: 'call',
          name: 'abs',
          arguments: [
            { kind: 'number', value: 1 },
            { kind: 'number', value: 2 },
          ],
        } as Expression,
        3_000,
      ),
    ).toThrow('expects 1 argument');
    expect(() =>
      engine.evaluate(
        { kind: 'call', name: 'unregistered', arguments: [] } as Expression,
        3_000,
      ),
    ).toThrow('Unknown PromQL function');
  });

  test('covers asynchronous range validation and preparation failures', async () => {
    await expect(
      engine.evaluateRangeAsync('up', 3_000, 3_000, 0),
    ).rejects.toThrow('positive millisecond integer');
    await expect(engine.evaluateRangeAsync('up', 0, 11_001, 1)).rejects.toThrow(
      '11000 step limit',
    );
    await expect(
      engine.evaluateRangeAsync('"string"', 3_000, 3_000, 1),
    ).rejects.toThrow('string expression');
    await expect(engine.evaluateAsync('up', Number.NaN)).rejects.toThrow(
      'Query timestamp must be safe',
    );

    const aborted = new AbortController();
    aborted.abort(new Error('cancelled before preparation'));
    await expect(
      engine.evaluateRangeAsync('up', 3_000, 3_000, 1_000, {
        signal: aborted.signal,
      }),
    ).rejects.toThrow('cancelled before preparation');

    const veryLongTimeout = new PromQLQueryEngine(database, {
      queryTimeoutMs: Number.MAX_SAFE_INTEGER,
    });
    await expect(veryLongTimeout.evaluateAsync('up', 3_000)).rejects.toThrow(
      'Query deadline exceeds the safe timestamp range',
    );
  });

  test('covers numeric, date, label-sort, histogram and experimental function families', () => {
    const numericFunctions = [
      'acos',
      'acosh',
      'asin',
      'asinh',
      'atan',
      'atanh',
      'cos',
      'cosh',
      'deg',
      'exp',
      'floor',
      'ln',
      'log2',
      'log10',
      'rad',
      'sgn',
      'sin',
      'sinh',
      'sqrt',
      'tan',
      'tanh',
    ];
    for (const name of numericFunctions) {
      expect(
        engine.evaluate(`${name}(temperature_celsius)`, 3_000).kind,
        name,
      ).toBe('vector');
    }
    for (const name of ['clamp_min', 'clamp_max']) {
      expect(
        engine.evaluate(`${name}(temperature_celsius, 4)`, 3_000).kind,
        name,
      ).toBe('vector');
    }
    expect(engine.evaluate('days_in_month(vector(0))', 3_000).kind).toBe(
      'vector',
    );
    for (const name of [
      'day_of_month',
      'day_of_week',
      'day_of_year',
      'hour',
      'minute',
      'year',
    ]) {
      expect(
        engine.evaluate(`${name}()`, Date.UTC(2024, 0, 15, 12, 30)).kind,
        name,
      ).toBe('vector');
    }
    expect(engine.evaluate('sort(temperature_celsius)', 3_000).kind).toBe(
      'vector',
    );
    expect(engine.evaluate('sort_desc(temperature_celsius)', 3_000).kind).toBe(
      'vector',
    );
    expect(
      engine.evaluateRange('sort(temperature_celsius)', 1_000, 3_000, 1_000)
        .series.length,
    ).toBeGreaterThan(0);
    expect(
      engine.evaluate(
        'label_replace(native_latency, "zone", "$1", "job", "(.*)")',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate(
        'label_replace(temperature_celsius, "zone", "$1", "missing", "(.*)")',
        3_000,
      ).kind,
    ).toBe('vector');

    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
      useStartTimestamps: true,
    });
    for (const name of [
      'ts_of_first_over_time',
      'ts_of_last_over_time',
      'ts_of_min_over_time',
      'ts_of_max_over_time',
      'mad_over_time',
    ]) {
      expect(
        experimental.evaluate(`${name}(temperature_celsius[5m])`, 3_000).kind,
        name,
      ).toBe('vector');
    }
    expect(
      experimental.evaluate('integral(requests_total[5m], 0)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('integral(requests_total[5m], 1)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('integral(requests_total[5m], 2)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('integral(requests_total[5m], 9)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate(
        'double_exponential_smoothing(temperature_celsius[5m], 0.5, 0.5)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate(
        'sort_by_label(temperature_celsius, "room", "job")',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate(
        'sort_by_label_desc(temperature_celsius, "room")',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      experimental.evaluateRange(
        'topk(1, temperature_celsius)',
        1_000,
        3_000,
        1_000,
      ).series.length,
    ).toBeGreaterThan(0);
    expect(
      experimental.evaluate('start_timestamp(requests_total)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('histogram_stdvar(native_latency)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('histogram_stddev(native_latency)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('histogram_quantile(0.1, native_latency)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('histogram_quantile(0.9, native_latency)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('histogram_quantile(-1, native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: -Infinity }] });
    expect(
      experimental.evaluate('histogram_quantile(2, native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: Infinity }] });
    expect(
      experimental.evaluate('histogram_quantile(0 / 0, native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: Number.NaN }] });
    expect(
      experimental.evaluate('histogram_fraction(1, 0, native_latency)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      experimental.evaluate(
        'histogram_fraction(0 / 0, 1, native_latency)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate(
        'histogram_quantiles(request_duration_s' +
          'econds_bucket, "quantile", 0.5, 0.9)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('count_values("histogram", native_latency)', 3_000)
        .kind,
    ).toBe('vector');
    expect(experimental.evaluate('min(native_latency)', 3_000).kind).toBe(
      'vector',
    );
    expect(experimental.evaluate('info(up)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [
        expect.objectContaining({
          labels: expect.arrayContaining([{ name: 'team', value: 'infra' }]),
        }),
      ],
    });
    expect(experimental.evaluate('info(vector(1))', 3_000).kind).toBe('vector');
    expect(experimental.evaluate('end()', 3_000)).toEqual({
      kind: 'scalar',
      value: 3,
    });
    expect(experimental.evaluate('start()', 3_000)).toEqual({
      kind: 'scalar',
      value: 3,
    });
    expect(experimental.evaluate('range()', 3_000)).toEqual({
      kind: 'scalar',
      value: 0,
    });
    expect(
      experimental.evaluateRange(
        'vector(start()) + vector(end()) + vector(step()) + vector(range())',
        1_000,
        3_000,
        1_000,
      ).series[0]?.samples,
    ).toMatchObject([
      { timestamp: 1_000, value: 7 },
      { timestamp: 2_000, value: 7 },
      { timestamp: 3_000, value: 7 },
    ]);
  });

  test('covers timestamp transforms, NaN ordering, and range-only function paths', async () => {
    await database.append([
      floatSample('ordering_metric', 3_000, 1, { instance: 'a' }),
      floatSample('ordering_metric', 3_000, Number.NaN, { instance: 'b' }),
      floatSample('ordering_metric', 3_000, Number.NaN, { instance: 'c' }),
      floatSample('ordering_metric', 3_000, Number.NaN, { instance: 'd' }),
      floatSample('ordering_metric', 3_000, 2, { instance: 'e' }),
    ]);

    expect(engine.evaluate('timestamp(vector(2))', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ timestamp: 3_000, value: 3 }],
    });
    expect(
      engine.evaluate('day_of_month(native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(engine.evaluate('topk(2, ordering_metric)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 1 }),
        expect.objectContaining({ value: 2 }),
      ]),
    });

    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    const rangeSorted = experimental.evaluateRange(
      'sort_by_label(temperature_celsius, "room")',
      1_000,
      3_000,
      1_000,
    );
    expect(rangeSorted.series).toHaveLength(2);

    expect(
      experimental.evaluate('start_timestamp(requests_total)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(() =>
      engine.evaluate('quantile_over_time(temperature_celsius[5m])', 3_000),
    ).toThrow('quantile_over_time expects 2 arguments');
    expect(() =>
      engine.evaluate('irate(temperature_celsius[5m] smoothed)', 3_000),
    ).toThrow('smoothed modifier can only be used with: '
      + 'delta, increase, rate - not with irate');
    expect(
      engine.evaluate('sum_over_time(temperature_celsius[5m])', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'timestamp(sum_over_time(temperature_celsius[5m]))',
        3_000,
      ).kind,
    ).toBe('vector');
  });

  test('covers aggregate edge values, typed function arguments, and sort tie-breakers', async () => {
    await database.append([
      floatSample('aggregate_nan', 3_000, Number.NaN, { instance: 'a' }),
      floatSample('aggregate_nan', 3_000, 2, { instance: 'b' }),
      floatSample('quantile_equal', 3_000, 5, { instance: 'a' }),
      floatSample('quantile_equal', 3_000, 5, { instance: 'b' }),
    ]);

    expect(
      engine.evaluate('quantile(-1, temperature_celsius)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: -Infinity })],
    });
    expect(
      engine.evaluate('quantile(2, temperature_celsius)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: Infinity })],
    });
    expect(
      engine.evaluate('quantile(0.5, quantile_equal)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 5 })],
    });
    expect(engine.evaluate('min(aggregate_nan)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 2 })],
    });
    expect(engine.evaluate('max(aggregate_nan)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 2 })],
    });
    expect(
      engine.evaluate(
        'count_values("room", temperature_celsius) by (room)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(() =>
      engine.evaluate(
        {
          kind: 'aggregate',
          operator: 'count_values',
          expression: parsePromQL('missing_metric'),
        } as Expression,
        3_000,
      ),
    ).toThrow('invalid label name ""');
    expect(engine.evaluate('year(vector(0 / 0))', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: Number.NaN })],
    });
    expect(() =>
      engine.evaluate('quantile(vector(0.5), temperature_celsius)', 3_000),
    ).toThrow('expects a scalar');
    expect(() =>
      engine.evaluate('count_values(vector(1), temperature_celsius)', 3_000),
    ).toThrow('expects a string literal');

    const labels = (instance: string, region?: string) =>
      normalizeLabels([
        { name: '__name__', value: 'sort_metric' },
        { name: 'instance', value: instance },
        ...(region === undefined ? [] : [{ name: 'region', value: region }]),
      ]);
    const makeSortSample = (instance: string, region?: string) =>
      createSample({
        labels: labels(instance, region),
        timestamp: 3_000,
        value: 1,
      });
    let sortSamples = [makeSortSample('node2'), makeSortSample('node10')];
    const sortStorage = {
      selectInstant: () => sortSamples,
      selectRange: () => [],
      selectSeries: () => [],
      labelNames: () => [],
      labelValues: () => [],
    } as unknown as TimeSeriesDatabase;
    const sortEngine = new PromQLQueryEngine(sortStorage, {
      enableExperimentalFunctions: true,
    });
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "instance")', 3_000).kind,
    ).toBe('vector');
    sortSamples = [makeSortSample('node10'), makeSortSample('node2')];
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "instance")', 3_000).kind,
    ).toBe('vector');
    sortSamples = [makeSortSample('node'), makeSortSample('node2')];
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "instance")', 3_000).kind,
    ).toBe('vector');
    sortSamples = [makeSortSample('node10b'), makeSortSample('node10a')];
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "instance")', 3_000).kind,
    ).toBe('vector');
    sortSamples = [makeSortSample('same', 'b'), makeSortSample('same', 'a')];
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "instance")', 3_000).kind,
    ).toBe('vector');
    sortSamples = [
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'sort_metric' },
          { name: 'region', value: 'west' },
        ]),
        timestamp: 3_000,
        value: 1,
      }),
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'sort_metric' },
          { name: 'zone', value: 'west' },
        ]),
        timestamp: 3_000,
        value: 1,
      }),
    ];
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "missing")', 3_000).kind,
    ).toBe('vector');
    sortSamples.reverse();
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "missing")', 3_000).kind,
    ).toBe('vector');

    const sparseLabels = [{ name: '__name__', value: 'sort_metric' }] as {
      name: string;
      value: string;
    }[];
    sparseLabels.length = 3;
    sparseLabels[2] = { name: 'zone', value: 'west' };
    const sparseSample = {
      labels: sparseLabels,
      timestamp: 3_000,
      value: 1,
    } as Sample;
    const denseSample = {
      labels: normalizeLabels([
        { name: '__name__', value: 'sort_metric' },
        { name: 'instance', value: 'same' },
      ]),
      timestamp: 3_000,
      value: 1,
    } as Sample;
    sortSamples = [sparseSample, denseSample];
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "missing")', 3_000).kind,
    ).toBe('vector');
    sortSamples = [denseSample, sparseSample];
    expect(
      sortEngine.evaluate('sort_by_label(sort_metric, "missing")', 3_000).kind,
    ).toBe('vector');

    const delayed = new PromQLQueryEngine(sortStorage, {
      enableDelayedNameRemoval: true,
    });
    expect(delayed.evaluate('abs(sort_metric)', 3_000).kind).toBe('vector');
    const malformed = parsePromQL('1 + 2');
    if (malformed.kind !== 'binary') {
      throw new Error('Expected a binary expression');
    }
    expect(() =>
      engine.evaluate(
        { ...malformed, operator: 'unsupported' } as Expression,
        3_000,
      ),
    ).toThrow('Unsupported PromQL operator');
  });

  test('aggregates groups and bounds including deterministic experimental samplers', () => {
    expect(
      engine.evaluate('sum by(job) (temperature_celsius)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: 6 }),
        expect.objectContaining({ value: 3 }),
      ]),
    });
    expect(
      engine.evaluate('avg without(room, job) (temperature_celsius)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 4.5 }] });
    expect(engine.evaluate('count(temperature_celsius)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 2 }],
    });
    expect(engine.evaluate('group(temperature_celsius)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(engine.evaluate('min(temperature_celsius)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 3 }],
    });
    expect(engine.evaluate('max(temperature_celsius)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 6 }],
    });
    expect(engine.evaluate('stddev(temperature_celsius)', 3_000)).toMatchObject(
      { kind: 'vector', samples: [{ value: 1.5 }] },
    );
    expect(
      engine.evaluate('quantile(0.5, temperature_celsius)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 4.5 }] });
    expect(
      engine.evaluate('topk(1, temperature_celsius)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 6 }] });
    expect(
      engine.evaluate('bottomk(1, temperature_celsius)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 3 }] });
    const countedValues = engine.evaluate(
      'count_values("reading", temperature_celsius)',
      3_000,
    );
    expect(countedValues.kind).toBe('vector');
    if (countedValues.kind === 'vector') {
      expect(countedValues.samples).toEqual(
        expect.arrayContaining([expect.objectContaining({ value: 1 })]),
      );
    }
    expect(() =>
      engine.evaluate('limitk(1, temperature_celsius)', 3_000),
    ).toThrow('requires the promql-experimental-functions feature');
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    expect(
      experimental.evaluate('limitk(1, temperature_celsius)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('limit_ratio(0.5, temperature_celsius)', 3_000)
        .kind,
    ).toBe('vector');
  });

  test('evaluates the complete float range reducer family', () => {
    expect(
      engine.evaluate('first_over_time(requests_total[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 10 })],
    });
    expect(
      engine.evaluate('last_over_time(requests_total[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 20 })],
    });
    expect(
      engine.evaluate('present_over_time(requests_total[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      engine.evaluate('count_over_time(requests_total[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 3 })],
    });
    expect(engine.evaluate('changes(requests_total[5m])', 3_000)).toMatchObject(
      { kind: 'vector', samples: [expect.objectContaining({ value: 2 })] },
    );
    expect(engine.evaluate('resets(requests_total[5m])', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });
    expect(
      engine.evaluate('stdvar_over_time(requests_total[5m])', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('stddev_over_time(requests_total[5m])', 3_000).kind,
    ).toBe('vector');
  });

  test('interpolates smoothed counters at range boundaries and reset start times', async () => {
    await database.append([
      floatSample('smoothed_counter_total', 2_000, 10, {}, 1_500),
      floatSample('smoothed_counter_total', 3_000, 20, {}, 2_600),
    ]);
    const startTimestampEngine = new PromQLQueryEngine(database, {
      useStartTimestamps: true,
    });
    const result = startTimestampEngine.evaluate(
      'rate(smoothed_counter_total[1s] smoothed)',
      2_500,
    );
    expect(result).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    if (result.kind === 'vector') {
      expect(result.samples[0]?.value).toBeGreaterThan(0);
    }
  });

  test('interpolates reset boundaries across anchored and smoothed float ranges', async () => {
    await database.append([
      floatSample('edge_counter_total', 2_000, 10, {}, 1_400),
      floatSample('edge_counter_total', 3_000, 20, {}, 2_600),
      floatSample('edge_previous_total', 1_000, 5, {}, 500),
      floatSample('edge_previous_total', 3_000, 10, {}, 2_000),
      floatSample('edge_gauge', 1_000, 2),
      floatSample('edge_gauge', 2_000, 4),
      floatSample('edge_gauge', 3_000, 8),
    ]);
    const startTimestampEngine = new PromQLQueryEngine(database, {
      useStartTimestamps: true,
    });

    expect(
      startTimestampEngine.evaluate(
        'rate(edge_counter_total[1s] smoothed)',
        2_500,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(
      startTimestampEngine.evaluate(
        'rate(edge_previous_total[1s] smoothed)',
        2_500,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(
      startTimestampEngine.evaluate(
        'rate(edge_counter_total[1s] anchored)',
        2_500,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(
      startTimestampEngine.evaluate('rate(edge_counter_total[5s])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(
      startTimestampEngine.evaluate('delta(edge_gauge[1s] smoothed)', 2_500),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
  });

  test('covers range top-k, count_values, histogram aggregation omissions, and ratio bounds', async () => {
    const customHistogram: NativeHistogramInput = {
      representation: 'integer',
      schema: -53,
      count: 3n,
      sum: 3,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 2 }],
      customValues: [1],
      counterResetHint: 'unknown',
      negativeDeltas: [],
      positiveDeltas: [1n, 1n],
    };
    await database.append([
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'temperature_celsius' },
          { name: 'job', value: 'api' },
          { name: 'room', value: 'server' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'sum_hist_first' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'sum_hist_second' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: customHistogram,
      }),
    ]);

    const mixedAnnotations: string[] = [];
    expect(
      engine.evaluate('sum by(job) (temperature_celsius{job="api"})', 3_000, {
        onAnnotation: ({ message }) => mixedAnnotations.push(message),
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      mixedAnnotations.some((message) =>
        message.includes('both float and native histogram'),
      ),
    ).toBe(true);

    const incompatibleAnnotations: string[] = [];
    expect(
      engine.evaluate('sum by(job) ({__name__=~"sum_hist_.*"})', 3_000, {
        onAnnotation: ({ message }) => incompatibleAnnotations.push(message),
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      incompatibleAnnotations.some((message) =>
        message.includes('incompatible bucket layouts'),
      ),
    ).toBe(true);

    const quantileAnnotations: string[] = [];
    expect(
      engine.evaluate('quantile(0.5, native_latency)', 3_000, {
        onAnnotation: ({ message }) => quantileAnnotations.push(message),
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      quantileAnnotations.some((message) =>
        message.includes('ignored native histogram'),
      ),
    ).toBe(true);
    expect(
      engine.evaluate('count_values("room", temperature_celsius)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({
          labels: expect.arrayContaining([{ name: 'room', value: '6' }]),
          value: 1,
        }),
        expect.objectContaining({
          labels: expect.arrayContaining([
            { name: 'room', value: expect.stringContaining('{count:') },
          ]),
          value: 1,
        }),
      ]),
    });
    expect(
      engine.evaluateRange('topk(1, temperature_celsius)', 1_000, 3_000, 1_000)
        .series.length,
    ).toBeGreaterThan(0);

    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    expect(
      experimental.evaluate('limit_ratio(2, temperature_celsius)', 3_000).kind,
    ).toBe('vector');
    expect(
      experimental.evaluate('limit_ratio(-2, temperature_celsius)', 3_000).kind,
    ).toBe('vector');
  });

  test('evaluates range functions and preserves range-query timestamps', () => {
    const rangeFunctions = [
      'first_over_time',
      'last_over_time',
      'sum_over_time',
      'avg_over_time',
      'min_over_time',
      'max_over_time',
      'count_over_time',
      'present_over_time',
      'stddev_over_time',
      'stdvar_over_time',
      'changes',
      'resets',
      'delta',
      'idelta',
      'rate',
      'increase',
      'irate',
      'deriv',
      'predict_linear',
    ];
    for (const name of rangeFunctions) {
      const query =
        name === 'predict_linear'
          ? `${name}(requests_total[5m], 30)`
          : `${name}(requests_total[5m])`;
      expect(engine.evaluate(query, 3_000).kind, name).toBe('vector');
    }
    expect(
      engine.evaluate('quantile_over_time(0.5, temperature_celsius[5m])', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('rate(requests_total[5m] smoothed)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('delta(requests_total[5m] anchored)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('rate(requests_total[1s] smoothed)', 2_500).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('changes(requests_total[5m] anchored)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('resets(requests_total[5m] anchored)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'sum_over_time((temperature_celsius{room="living"})[2s:1s])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 10 }] });
    const result = engine.evaluateRange(
      'temperature_celsius',
      1_000,
      3_000,
      1_000,
    );
    expect(result.series).toHaveLength(2);
    expect(
      result.series.find(({ labels }) =>
        labels.some(({ name, value }) => name === 'room' && value === 'living'),
      )?.samples,
    ).toMatchObject([
      { timestamp: 1_000, value: 2 },
      { timestamp: 2_000, value: 4 },
      { timestamp: 3_000, value: 6 },
    ]);
    expect(
      engine.evaluateRange('time()', 1_000, 3_000, 1_000).series[0]?.samples,
    ).toMatchObject([{ value: 1 }, { value: 2 }, { value: 3 }]);
    for (const name of rangeFunctions) {
      const query =
        name === 'predict_linear'
          ? `${name}(requests_total[5m], 30)`
          : `${name}(requests_total[5m])`;
      expect(
        engine.evaluateRange(query, 1_000, 3_000, 1_000).series.length,
        `${name} range query`,
      ).toBeGreaterThan(0);
    }
    expect(() => engine.evaluateRange('"text"', 1_000, 3_000, 1_000)).toThrow(
      'string expression',
    );
    expect(() => engine.evaluateRange('up', 1_000, 3_000, 0)).toThrow(
      'positive millisecond integer',
    );
  });

  test('covers range-matrix output, comparison operators, nested absence, and selector cost accounting', async () => {
    const matrixRange = engine.evaluateRange(
      'temperature_celsius[2s:1s]',
      2_000,
      3_000,
      1_000,
    );
    expect(matrixRange.series).toHaveLength(2);
    expect(matrixRange.series.every(({ samples }) => samples.length > 0)).toBe(
      true,
    );

    expect(
      engine.evaluate(
        'absent_over_time((temperature_celsius + 1)[2s:1s])',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      engine.evaluate('absent_over_time((missing_metric + 1)[2s:1s])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });

    for (const query of [
      '1 == bool 1',
      '1 != bool 2',
      '1 > bool 0',
      '1 < bool 2',
      '1 >= bool 1',
      '1 <= bool 1',
    ]) {
      expect(engine.evaluate(query, 3_000).kind, query).toBe('scalar');
    }

    const fallbackStorage = {
      selectInstant: (
        matchers: Parameters<typeof database.selectInstant>[0],
        timestamp: number,
        lookbackMs: number,
      ) => database.selectInstant(matchers, timestamp, lookbackMs),
      selectRange: (
        matchers: Parameters<typeof database.selectRange>[0],
        range: Parameters<typeof database.selectRange>[1],
      ) => database.selectRange(matchers, range),
      selectSeries: database.selectSeries.bind(database),
      labelNames: database.labelNames.bind(database),
      labelValues: database.labelValues.bind(database),
    };
    const costed = new PromQLQueryEngine(fallbackStorage, {
      enableQueryCost: true,
      enableExperimentalFunctions: true,
      queryTimeoutMs: 10_000,
    });
    await expect(
      costed.estimateQueryCostAsync(
        'sum(abs(temperature_celsius + requests_total))',
        1_000,
        3_000,
        1_000,
      ),
    ).resolves.toMatchObject({
      estimate: {
        seriesTouched: expect.any(Number),
        samplesRead: expect.any(Number),
      },
    });
    expect(
      costed.evaluate('sum_over_time(temperature_celsius[5m])', 3_000).kind,
    ).toBe('vector');
  });

  test('covers natural label ordering, modifier-aware changes, and histogram quantile boundaries', async () => {
    await database.append([
      floatSample('ordered_metric', 3_000, 10, {
        instance: 'node10',
        route: 'same',
      }),
      floatSample('ordered_metric', 3_000, 2, {
        instance: 'node2',
        route: 'same',
        stretch: '12345',
      }),
      floatSample('ordered_metric', 3_000, 3, {
        instance: 'node2',
        route: 'other',
        stretch: 'abcde',
      }),
      floatSample('changing_metric', 1_000, 2),
      floatSample('changing_metric', 2_000, 1),
      floatSample('changing_metric', 3_000, 1),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'positive_native_histogram' },
        ]),
        timestamp: 3_000,
        histogram: {
          representation: 'integer',
          schema: 0,
          count: 3n,
          sum: 3,
          zeroCount: 2n,
          zeroThreshold: 0.5,
          negativeSpans: [],
          positiveSpans: [{ offset: 0, length: 1 }],
          negativeDeltas: [],
          positiveDeltas: [1n],
          customValues: [],
          counterResetHint: 'unknown',
        },
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'custom_native_histogram' },
        ]),
        timestamp: 3_000,
        histogram: {
          representation: 'float',
          schema: -53,
          count: 3,
          sum: 1.5,
          zeroCount: 0,
          zeroThreshold: 0,
          negativeSpans: [],
          positiveSpans: [{ offset: 0, length: 3 }],
          negativeCounts: [],
          positiveCounts: [1, 1, 1],
          customValues: [0, 1],
          counterResetHint: 'unknown',
        },
      }),
    ]);
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    const sorted = experimental.evaluate(
      'sort_by_label(ordered_metric, "instance")',
      3_000,
    );
    expect(sorted.kind).toBe('vector');
    if (sorted.kind === 'vector') {
      expect(
        sorted.samples.map(
          ({ labels }) => labels.find(({ name }) => name === 'instance')?.value,
        ),
      ).toEqual(['node2', 'node2', 'node10']);
    }
    const tied = experimental.evaluate(
      'sort_by_label(ordered_metric, "missing")',
      3_000,
    );
    expect(tied.kind).toBe('vector');
    if (tied.kind === 'vector') {
      expect(
        tied.samples.map(
          ({ labels }) => labels.find(({ name }) => name === 'route')?.value,
        ),
      ).toEqual(['same', 'other', 'same']);
    }
    expect(
      experimental.evaluate('limit_ratio(0.5, ordered_metric)', 3_000).kind,
    ).toBe('vector');

    expect(
      engine.evaluate('changes(changing_metric[2s] anchored)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      engine.evaluate('resets(changing_metric[2s] anchored)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    const annotations: string[] = [];
    expect(
      engine.evaluate('-native_latency', 3_000, {
        onAnnotation: ({ message }) => annotations.push(message),
      }),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(annotations).toEqual([]);

    expect(
      engine.evaluate(
        'histogram_quantile(0.2, positive_native_histogram)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_quantile(0.9, custom_native_histogram)',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
  });

  test('covers aggregate operators, malformed AST guards, and empty extended ranges', () => {
    for (const query of [
      'sum by () (temperature_celsius)',
      'avg by () (temperature_celsius)',
      'min by () (temperature_celsius)',
      'max by () (temperature_celsius)',
      'count by () (temperature_celsius)',
      'group by () (temperature_celsius)',
      'stdvar by () (temperature_celsius)',
      'stddev by () (temperature_celsius)',
    ]) {
      expect(engine.evaluate(query, 3_000), query).toMatchObject({
        kind: 'vector',
        samples: [expect.anything()],
      });
    }

    const selector: Expression = {
      kind: 'selector',
      matchers: [
        { name: '__name__', operator: '=', value: 'temperature_celsius' },
      ],
      offsetMs: 0,
    };
    const malformedBinary: Expression = {
      kind: 'binary',
      operator: 'unsupported',
      bool: false,
      left: { kind: 'number', value: 1 },
      right: { kind: 'number', value: 2 },
    };
    expect(() => engine.evaluate(malformedBinary, 3_000)).toThrow(
      'Unsupported PromQL operator',
    );

    const scalarMatching: Expression = {
      kind: 'binary',
      operator: '+',
      bool: false,
      left: { kind: 'number', value: 1 },
      right: { kind: 'number', value: 2 },
      vectorMatching: { mode: 'on', labels: [], include: [] },
    };
    expect(() => engine.evaluate(scalarMatching, 3_000)).toThrow(
      'Vector matching modifiers require two instant vectors',
    );

    const matrixBinary: Expression = {
      kind: 'binary',
      operator: '+',
      bool: false,
      left: { kind: 'number', value: 1 },
      right: {
        kind: 'subquery',
        expression: selector,
        rangeMs: 2_000,
        stepMs: 1_000,
        offsetMs: 0,
      },
    };
    expect(() => engine.evaluate(matrixBinary, 3_000)).toThrow(
      'Binary operations cannot combine these PromQL value types',
    );

    const groupedSetOperator: Expression = {
      kind: 'binary',
      operator: 'and',
      bool: false,
      left: selector,
      right: selector,
      vectorMatching: {
        mode: 'on',
        labels: ['job'],
        cardinality: 'many-to-one',
        include: [],
      },
    };
    expect(() => engine.evaluate(groupedSetOperator, 3_000)).toThrow(
      'Set operators do not accept group_left or group_right',
    );

    const malformedAggregate: Expression = {
      kind: 'aggregate',
      operator: 'unsupported',
      expression: selector,
    };
    expect(() => engine.evaluate(malformedAggregate, 3_000)).toThrow(
      'Unknown aggregation',
    );

    const unaryMatrix: Expression = {
      kind: 'unary',
      operator: '-',
      expression: {
        kind: 'subquery',
        expression: selector,
        rangeMs: 2_000,
        stepMs: 1_000,
        offsetMs: 0,
      },
    };
    expect(() => engine.evaluate(unaryMatrix, 3_000)).toThrow(
      'Unary operators require a scalar or instant vector',
    );

    const absentOverTimeWithoutRange: Expression = {
      kind: 'call',
      name: 'absent_over_time',
      arguments: [selector],
    };
    expect(() => engine.evaluate(absentOverTimeWithoutRange, 3_000)).toThrow(
      'absent_over_time requires a range vector argument',
    );

    expect(
      engine.evaluate('rate(temperature_celsius[1ms] smoothed)', 1_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });
  });

  test('sorts noncanonical labels for experimental hashing and natural vector ordering', () => {
    const rawSamples: Sample[] = [
      {
        labels: [
          { name: '__name__', value: 'raw_metric' },
          { name: 'z', value: 'same' },
          { name: 'a', value: 'extra' },
        ],
        timestamp: 3_000,
        value: 1,
      },
      {
        labels: [
          { name: '__name__', value: 'raw_metric' },
          { name: 'z', value: 'same' },
        ],
        timestamp: 3_000,
        value: 2,
      },
    ];
    const rawStorage = { selectInstant: () => rawSamples } as never;
    const rawEngine = new PromQLQueryEngine(rawStorage, {
      enableExperimentalFunctions: true,
    });

    expect(rawEngine.evaluate('limit_ratio(0.5, raw_metric)', 3_000).kind).toBe(
      'vector',
    );
    const sorted = rawEngine.evaluate(
      'sort_by_label(raw_metric, "missing")',
      3_000,
    );
    expect(sorted).toMatchObject({
      kind: 'vector',
      samples: [expect.anything(), expect.anything()],
    });
  });

  test('covers natural label ordering, special binary matches, typed labels, and NaN samples', async () => {
    const naturalValues = [
      'api',
      'api2',
      'api2a',
      'api2b',
      'api10',
      'api9223372036854775808',
      'api9223372036854775809',
    ];
    await database.append(
      naturalValues.map((slot, value) =>
        floatSample('natural_labels', 3_000, value, { slot }),
      ),
    );
    const natural = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    }).evaluate('sort_by_label(natural_labels, "slot")', 3_000);
    expect(natural.kind).toBe('vector');
    if (natural.kind === 'vector') {
      expect(
        natural.samples.map(
          (sample) => sample.labels.find(({ name }) => name === 'slot')?.value,
        ),
      ).toEqual(naturalValues);
    }

    const short = {
      labels: [
        { name: '__name__', value: 'tie_labels' },
        { name: 'slot', value: 'same' },
      ],
      timestamp: 3_000,
      value: 1,
    } as Sample;
    const long = {
      labels: [
        { name: '__name__', value: 'tie_labels' },
        { name: 'extra', value: 'x' },
        { name: 'slot', value: 'same' },
      ],
      timestamp: 3_000,
      value: 2,
    } as Sample;
    const orderedByLabels = (samples: readonly Sample[]) => {
      const storage = { selectInstant: () => samples } as never;
      return new PromQLQueryEngine(storage, {
        enableExperimentalFunctions: true,
      }).evaluate('sort_by_label(tie_labels, "slot")', 3_000);
    };
    expect(orderedByLabels([short, long]).kind).toBe('vector');
    expect(orderedByLabels([long, short]).kind).toBe('vector');

    const customHistogram = (
      name: string,
      timestamp: number,
      count: number,
      sum: number,
      positiveCounts: readonly number[],
    ) =>
      createNativeHistogramSample({
        labels: normalizeLabels([{ name: '__name__', value: name }]),
        timestamp,
        histogram: {
          representation: 'float',
          schema: CUSTOM_BUCKET_SCHEMA,
          count,
          sum,
          zeroCount: 0,
          zeroThreshold: 0,
          negativeSpans: [],
          positiveSpans: [{ offset: 0, length: positiveCounts.length }],
          customValues: [0, 1],
          negativeCounts: [],
          positiveCounts,
        },
      });
    await database.append([
      floatSample('typed_metric', 3_000, 1, {
        __type__: 'counter',
        __unit__: 'requests',
      }),
      floatSample('nan_metric', 1_000, Number.NaN),
      floatSample('nan_metric', 2_000, Number.NaN),
      floatSample('quantile_metric', 1_000, Number.NaN),
      floatSample('quantile_metric', 2_000, 3),
      floatSample('quantile_metric', 3_000, 1),
      floatSample('quantile_metric', 1_000, 1, { series: 'reverse' }),
      floatSample('quantile_metric', 2_000, 3, { series: 'reverse' }),
      floatSample('quantile_metric', 3_000, Number.NaN, { series: 'reverse' }),
      floatSample('duplicate_annotation', 1_000, 1, { series: 'a' }),
      floatSample('duplicate_annotation', 2_000, 2, { series: 'a' }),
      floatSample('duplicate_annotation', 1_000, 1, { series: 'b' }),
      floatSample('duplicate_annotation', 2_000, 2, { series: 'b' }),
      customHistogram('custom_quantile', 3_000, 5, 3, [2, 1, 2]),
      customHistogram('custom_nan_quantile', 3_000, 4, Number.NaN, [1, 1, 1]),
    ]);
    const typedEngine = new PromQLQueryEngine(database, {
      enableTypeAndUnitLabels: true,
    });
    expect(typedEngine.evaluate('abs(typed_metric)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ labels: [] }],
    });
    expect(
      typedEngine.evaluate(
        'sum without (__type__, __unit__) (typed_metric)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      typedEngine.evaluate(
        'absent(never_typed{__type__="counter",__unit__="requests"})',
        3_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ labels: [] }] });

    expect(
      new PromQLQueryEngine(database, {
        enableExperimentalFunctions: true,
      }).evaluate('info(up, {__name__!="target_info"})', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'left_metric + on(job, instance, missing) right_metric',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('left_metric + on(job) right_metric', 3_000).kind,
    ).toBe('vector');
    expect(
      new PromQLQueryEngine(database, {
        enableTypeAndUnitLabels: true,
      }).evaluate(
        'typed_metric + ignoring(__type__, __unit__) typed_metric',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('requests_total == on() group_right vector(1)', 3_000)
        .kind,
    ).toBe('vector');
    expect(engine.evaluate('(-1) ^ (1 / 0)', 3_000)).toEqual({
      kind: 'scalar',
      value: 1,
    });
    expect(engine.evaluate('(-1) ^ (-1 / 0)', 3_000)).toEqual({
      kind: 'scalar',
      value: 1,
    });

    expect(engine.evaluate('deriv(nan_metric[5m])', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: Number.NaN })],
    });
    const annotationMessages: string[] = [];
    engine.evaluate('quantile_over_time(-1, duplicate_annotation[5m])', 3_000, {
      onAnnotation: ({ message }) => annotationMessages.push(message),
    });
    expect(
      annotationMessages.filter((message) =>
        message.includes('quantile value should be between'),
      ),
    ).toHaveLength(1);
    expect(
      engine.evaluate('quantile_over_time(0.5, quantile_metric[5m])', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('quantile_over_time(0.5, nan_metric[5m])', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('quantile_over_time(0.5, requests_total[1s])', 1_500)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.1, custom_quantile)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.99, custom_quantile)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.9, custom_nan_quantile)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: Number.NaN })],
    });
  });

  test('uses start timestamps to interpolate sparse and reset counter windows', () => {
    const startTimestampEngine = new PromQLQueryEngine(database, {
      useStartTimestamps: true,
    });
    const smoothed = startTimestampEngine.evaluate(
      'rate(requests_total[1s] smoothed)',
      2_500,
    );
    expect(smoothed).toMatchObject({ kind: 'vector', samples: [{ value: 5 }] });

    const anchored = startTimestampEngine.evaluate(
      'increase(requests_total[1s] anchored)',
      2_500,
    );
    expect(anchored).toMatchObject({
      kind: 'vector',
      samples: [{ value: expect.any(Number) }],
    });

    const beyondLastSample = startTimestampEngine.evaluate(
      'rate(requests_total[1500ms] smoothed)',
      3_500,
    );
    expect(beyondLastSample).toMatchObject({
      kind: 'vector',
      samples: [{ value: expect.any(Number) }],
    });

    const oneSampleStartTimestamp = startTimestampEngine.evaluate(
      'rate(requests_total[1ms] smoothed)',
      1_500,
    );
    expect(oneSampleStartTimestamp.kind).toBe('vector');
    if (oneSampleStartTimestamp.kind === 'vector') {
      expect(oneSampleStartTimestamp.samples[0]?.value).toBeCloseTo(5);
    }
  });

  test('counts changes and resets across anchored float and histogram windows', async () => {
    const histLabels = normalizeLabels([
      { name: '__name__', value: 'smoothed_changes_histogram' },
    ]);
    const mixedLabels = normalizeLabels([
      { name: '__name__', value: 'smoothed_mixed_range' },
    ]);
    const histogramAt = (
      timestamp: number,
      count: bigint,
      resetHint: 'unknown' | 'reset' = 'unknown',
    ) =>
      createNativeHistogramSample({
        labels: histLabels,
        timestamp,
        histogram: {
          ...nativeHistogram,
          count,
          ...(count < 12n
            ? { negativeDeltas: [1n, 0n], positiveDeltas: [1n, 1n] }
            : {}),
          counterResetHint: resetHint,
        },
      });
    await database.append([
      floatSample('smoothed_changes_total', 1_000, 2),
      floatSample('smoothed_changes_total', 3_000, 1),
      floatSample('smoothed_mixed_range', 1_000, 1),
      createNativeHistogramSample({
        labels: mixedLabels,
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      histogramAt(1_000, 13n),
      histogramAt(3_000, 11n, 'reset'),
    ]);
    const extended = new PromQLQueryEngine(database, {
      useStartTimestamps: true,
    });
    expect(
      extended.evaluate('changes(smoothed_changes_total[2s] anchored)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      extended.evaluate('resets(smoothed_changes_total[2s] anchored)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      extended.evaluate('changes(smoothed_mixed_range[2s] anchored)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      extended.evaluate(
        'changes(smoothed_changes_histogram[2s] anchored)',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      extended.evaluate(
        'resets(smoothed_changes_histogram[2s] anchored)',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
  });

  test('resolves dynamic duration expressions against instant and range query windows', () => {
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    const stepWindow = experimental.evaluateRange(
      'sum_over_time(temperature_celsius{room="living"}[step()])',
      1_000,
      3_000,
      1_000,
    );
    expect(stepWindow.series).toHaveLength(1);
    expect(stepWindow.series[0]?.samples.map(({ value }) => value)).toEqual([
      2, 4, 6,
    ]);

    const fullWindow = experimental.evaluateRange(
      'sum_over_time((temperature_celsius{room="living"})[range():step()])',
      1_000,
      3_000,
      1_000,
    );
    expect(fullWindow.series).toHaveLength(1);
    expect(
      fullWindow.series[0]?.samples.map(({ timestamp }) => timestamp),
    ).toEqual([1_000, 2_000, 3_000]);

    const dynamicOffset = experimental.evaluateRange(
      'temperature_celsius{room="living"} offset max_of(1s, step())',
      1_000,
      3_000,
      1_000,
    );
    expect(dynamicOffset.series[0]?.samples.map(({ value }) => value)).toEqual([
      2, 4,
    ]);
    expect(
      experimental.evaluateRange(
        'sum_over_time(temperature_celsius{room' +
          '="living"}[min_of(0s / 0, step())])',
        1_000,
        3_000,
        1_000,
      ).series[0]?.samples,
    ).toHaveLength(3);
    expect(
      experimental.evaluateRange(
        'sum_over_time(temperature_celsius{room' +
          '="living"}[max_of(step(), 0s / 0)])',
        1_000,
        3_000,
        1_000,
      ).series[0]?.samples,
    ).toHaveLength(3);

    expect(() =>
      engine.evaluate('sum_over_time(temperature_celsius[step()])', 3_000),
    ).toThrow('requires the promql-experimental-functions feature');
    expect(() =>
      experimental.evaluate(
        'sum_over_time(temperature_celsius[range()])',
        3_000,
      ),
    ).toThrow('must be greater than zero');
    expect(() =>
      experimental.evaluateRange(
        'sum_over_time(temperature_celsius[step() - 2s])',
        1_000,
        3_000,
        1_000,
      ),
    ).toThrow('must be greater than zero');
    expect(() =>
      experimental.evaluate(
        'sum_over_time(temperature_celsius[1s / 0])',
        3_000,
      ),
    ).toThrow('must produce a finite duration');
  });

  test('handles mixed float and histogram ranges with the matching PromQL function semantics', async () => {
    const mixedLabels = normalizeLabels([
      { name: '__name__', value: 'temperature_celsius' },
      { name: 'job', value: 'api' },
      { name: 'room', value: 'living' },
    ]);
    const histogramSample = (
      name: string,
      timestamp: number,
      count: bigint,
      sum: number,
      positiveDeltas: readonly bigint[],
    ) =>
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: name },
          { name: 'job', value: 'api' },
        ]),
        timestamp,
        startTimestamp: 500,
        histogram: { ...nativeHistogram, count, sum, positiveDeltas },
      });
    await database.append([
      createNativeHistogramSample({
        labels: mixedLabels,
        timestamp: 4_000,
        histogram: nativeHistogram,
      }),
      histogramSample('range_histogram', 1_000, 12n, 4, [2n, 3n]),
      histogramSample('range_histogram', 3_000, 13n, 5, [2n, 4n]),
    ]);

    const annotations: { level: string; message: string }[] = [];
    const mixedSum = engine.evaluate(
      'sum_over_time(temperature_celsius{job="api"}[5m])',
      4_000,
      {
        onAnnotation: (annotation) => annotations.push(annotation),
      },
    );
    expect(mixedSum).toMatchObject({ kind: 'vector', samples: [] });
    expect(annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'warning',
          message: expect.stringContaining('omitted'),
        }),
      ]),
    );

    const mixedStddev = engine.evaluate(
      'stddev_over_time(temperature_celsius{job="api"}[5m])',
      4_000,
      {
        onAnnotation: (annotation) => annotations.push(annotation),
      },
    );
    expect(mixedStddev).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'info',
          message: expect.stringContaining('ignored'),
        }),
      ]),
    );
    expect(
      engine.evaluate('changes(temperature_celsius{job="api"}[5m])', 4_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 3 })],
    });
    expect(
      engine.evaluate(
        'count_over_time(temperature_celsius{job="api"}[5m])',
        4_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 4 })],
    });
    expect(
      engine.evaluate(
        'first_over_time(temperature_celsius{job="api"}[5m])',
        4_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 2 })],
    });
    expect(
      engine.evaluate(
        'last_over_time(temperature_celsius{job="api"}[5m])',
        4_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    const firstTimestamp = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    expect(
      firstTimestamp.evaluate(
        'ts_of_first_over_time(temperature_celsius{job="api"}[5m])',
        4_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      firstTimestamp.evaluate(
        'ts_of_last_over_time(temperature_celsius{job="api"}[5m])',
        4_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 4 })],
    });

    for (const name of [
      'sum_over_time',
      'avg_over_time',
      'delta',
      'idelta',
      'rate',
      'increase',
      'irate',
    ]) {
      expect(
        engine.evaluate(`${name}(range_histogram[5m])`, 3_000).kind,
        name,
      ).toBe('vector');
    }
    for (const name of ['delta', 'rate', 'increase']) {
      expect(
        engine.evaluate(`${name}(range_histogram[5m] smoothed)`, 2_000).kind,
        `${name} smoothed`,
      ).toBe('vector');
    }
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    expect(() =>
      experimental.evaluate(
        'double_exponential_smoothing(temperatu' +
          're_celsius{job="api"}[5m], 0, 0.5)',
        4_000,
      ),
    ).toThrow('Invalid smoothing factor');
    expect(() =>
      experimental.evaluate(
        'double_exponential_smoothing(temperatu' +
          're_celsius{job="api"}[5m], 0.5, 1)',
        4_000,
      ),
    ).toThrow('Invalid trend factor');
  });

  test('covers sparse starts, non-finite ranges, gauge annotations, and regression edges', async () => {
    await database.append([
      floatSample('gauge_metric', 1_000, 2),
      floatSample('gauge_metric', 3_000, 4),
      floatSample('constant_metric', 1_000, 5),
      floatSample('constant_metric', 3_000, 5),
      floatSample('nan_range_metric', 1_000, Number.NaN),
      floatSample('nan_range_metric', 3_000, Number.NaN),
      floatSample('overflow_integral_metric', 1_000, 1e308),
      floatSample('overflow_integral_metric', 2_000, 1e308),
      floatSample('overflow_integral_metric', 3_000, 1e308),
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'single_counter_total' },
        ]),
        timestamp: 6_000,
        startTimestamp: 5_000,
        value: 12,
      }),
    ]);
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
      useStartTimestamps: true,
    });
    const annotations: string[] = [];
    expect(
      experimental.evaluate('rate(gauge_metric[5s])', 3_000, {
        onAnnotation: ({ message }) => annotations.push(message),
      }),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(
      annotations.some((message) => message.includes('does not end in _total')),
    ).toBe(true);

    expect(
      experimental.evaluate('rate(single_counter_total[2s])', 6_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(
      experimental.evaluate('increase(single_counter_total[2s])', 6_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(
      experimental.evaluate('irate(single_counter_total[2s])', 6_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      experimental.evaluate('deriv(constant_metric[5s])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });
    expect(
      experimental.evaluate('predict_linear(constant_metric[5s], 30)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 5 })],
    });
    expect(
      experimental.evaluate('ts_of_min_over_time(nan_range_metric[5s])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 3 })],
    });
    expect(
      experimental.evaluate('mad_over_time(nan_range_metric[5s])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: Number.NaN })],
    });
    expect(
      experimental.evaluate('integral(overflow_integral_metric[5s], 0)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: Infinity })],
    });
  });

  test('supports async queries, query costs, per-step stats, and safe limits', async () => {
    const engineWithStats = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      enablePerStepStats: true,
      queryMaxSeries: 10,
      queryMaxSamplesRead: 100,
      queryMaxDurationMs: 5_000,
    });
    expect(
      await engineWithStats.evaluateAsync('sum(temperature_celsius)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 9 }] });
    const costs: unknown[] = [];
    const stats: unknown[] = [];
    const range = await engineWithStats.evaluateRangeAsync(
      'up',
      1_000,
      3_000,
      1_000,
      {
        includeQueryStats: true,
        perStepQueryStats: true,
        onCost: (cost) => costs.push(cost),
        onQueryStats: (value) => stats.push(value),
      },
    );
    expect(range.series).toHaveLength(1);
    expect(costs).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      samplesRead: expect.any(Number),
      totalQueryableSamples: expect.any(Number),
    });
    expect(engineWithStats.getQueryDurationLimit()).toBe(5_000);
    expect(engineWithStats.getQueryDurationReason()).toBe('max_duration');
    expect(
      (engineWithStats as any).runtime.options.resolveEvaluationOptions({
        maxSeries: 4,
        maxSamplesRead: 8,
        maxQueryDurationMs: 1_000,
      }),
    ).toMatchObject({
      maxSeries: 4,
      maxSamplesRead: 8,
      timeoutMs: 1_000,
      timeoutReason: 'max_duration',
    });
    expect(
      (await engineWithStats.estimateQueryCostAsync('up', 1_000, 3_000, 1_000))
        .estimate,
    ).toBeDefined();
    await expect(
      engineWithStats.estimateQueryCostAsync('1', 0, 11_000, 1),
    ).resolves.toMatchObject({ estimate: {} });
    await expect(
      engineWithStats.estimateQueryCostAsync('1', 0, 11_001, 1),
    ).rejects.toThrow('11000 step limit');
    expect(() =>
      engineWithStats.evaluate('up', 3_000, { timeoutMs: 0 }),
    ).toThrow('positive safe integer');
    expect(
      () => new PromQLQueryEngine(database, { maxSamplesPerQuery: 0 }),
    ).toThrow('positive safe integer');
    expect(
      () => new PromQLQueryEngine(database, { defaultSubqueryStepMs: 0 }),
    ).toThrow('Default subquery');
    expect(
      () => new PromQLQueryEngine(database, { queryMaxSeries: -1 }),
    ).toThrow('query_max_series');
    expect(
      () => new PromQLQueryEngine(database, { queryTimeoutMs: 0 }),
    ).toThrow('Query timeout');
    expect(new PromQLQueryCostLimitError('max_series', 2).message).toContain(
      'limit of 2',
    );
    expect(new PromQLQueryTimeoutError(10).name).toBe(
      'PromQLQueryTimeoutError',
    );
  });

  test('exercises cooperative aggregations over large selections', async () => {
    const samples = Array.from({ length: 1_100 }, (_, index) =>
      floatSample('cooperative_metric', 4_000, index, {
        job: index % 2 === 0 ? 'api' : 'worker',
        instance: String(index),
      }),
    );
    await database.append(samples);
    const firstSample = async (query: string) => {
      const result = await engine.evaluateAsync(query, 4_000);
      if (result.kind !== 'vector') {
        throw new TypeError('Expected an instant vector');
      }
      return result.samples[0];
    };

    const grouped = await engine.evaluateAsync(
      'sum by (job) (cooperative_metric)',
      4_000,
    );
    expect(grouped).toMatchObject({
      kind: 'vector',
      samples: [
        expect.objectContaining({ value: 301_950 }),
        expect.objectContaining({ value: 302_500 }),
      ],
    });
    for (const query of [
      'sum(cooperative_metric)',
      'avg by (job) (cooperative_metric)',
      'min by (job) (cooperative_metric)',
      'max by (job) (cooperative_metric)',
      'count by (job) (cooperative_metric)',
      'group by (job) (cooperative_metric)',
      'stdvar by (job) (cooperative_metric)',
      'stddev by (job) (cooperative_metric)',
    ]) {
      expect(await firstSample(query), query).toBeDefined();
    }
    const top = await engine.evaluateAsync(
      'topk(2, cooperative_metric)',
      4_000,
    );
    expect(top).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1_099 }, { value: 1_098 }],
    });
    expect((await firstSample('bottomk(2, cooperative_metric)'))?.value).toBe(
      0,
    );
    const sortedTop = await engine.evaluateAsync(
      'topk(300, cooperative_metric)',
      4_000,
    );
    expect(sortedTop).toMatchObject({
      kind: 'vector',
      samples: expect.any(Array),
    });
    if (sortedTop.kind !== 'vector') {
      throw new TypeError('Expected an instant vector');
    }
    expect(sortedTop.samples).toHaveLength(300);
    const groupedTop = await engine.evaluateAsync(
      'topk(2, cooperative_metric) by (job)',
      4_000,
    );
    expect(groupedTop).toMatchObject({
      kind: 'vector',
      samples: expect.any(Array),
    });
    if (groupedTop.kind !== 'vector') {
      throw new TypeError('Expected an instant vector');
    }
    expect(groupedTop.samples).toHaveLength(4);
    const sortedRangeTop = await engine.evaluateRangeAsync(
      'topk(300, cooperative_metric)',
      4_000,
      5_000,
      1_000,
    );
    expect(sortedRangeTop.series).toHaveLength(300);
    const median = await engine.evaluateAsync(
      'quantile(0.5, cooperative_metric)',
      4_000,
    );
    expect(median).toMatchObject({
      kind: 'vector',
      samples: [{ value: 549.5 }],
    });
    expect((await firstSample('quantile(-1, cooperative_metric)'))?.value).toBe(
      -Infinity,
    );
    expect((await firstSample('quantile(2, cooperative_metric)'))?.value).toBe(
      Infinity,
    );
    const counts = await engine.evaluateAsync(
      'count_values("sample_value", cooperative_metric)',
      4_000,
    );
    expect(counts).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({
          labels: expect.arrayContaining([
            { name: 'sample_value', value: '0' },
          ]),
        }),
      ]),
    });
    expect((await firstSample('sort(cooperative_metric)'))?.value).toBe(0);
    expect((await firstSample('sort_desc(cooperative_metric)'))?.value).toBe(
      1_099,
    );
    expect((await firstSample('clamp_min(cooperative_metric, 5)'))?.value).toBe(
      5,
    );
    const labelReplace = [
      'label_replace(cooperative_metric, "source", "$1",',
      '"instance", "(.*)")',
    ].join(' ');
    expect((await firstSample(labelReplace))?.labels).toContainEqual({
      name: 'source',
      value: '0',
    });
    expect((await firstSample('timestamp(cooperative_metric)'))?.value).toBe(4);
    const countOverTime = await firstSample(
      'count_over_time(cooperative_metric[1m])',
    );
    expect(countOverTime?.value).toBe(1);

    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    const limited = await experimental.evaluateAsync(
      'limitk(5, cooperative_metric)',
      4_000,
    );
    expect(limited.kind).toBe('vector');
    if (limited.kind !== 'vector') {
      throw new TypeError('Expected an instant vector');
    }
    expect(limited.samples).toHaveLength(5);
    const limitedByGroup = await experimental.evaluateAsync(
      'limitk(2, cooperative_metric) by (job)',
      4_000,
    );
    expect(limitedByGroup.kind).toBe('vector');
    if (limitedByGroup.kind !== 'vector') {
      throw new TypeError('Expected an instant vector');
    }
    expect(limitedByGroup.samples).toHaveLength(4);
    expect(
      await experimental.evaluateAsync('limitk(0, cooperative_metric)', 4_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      await experimental.evaluateAsync(
        'limit_ratio(0, cooperative_metric)',
        4_000,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    await expect(
      experimental.evaluateAsync(
        'limit_ratio(0 / 0, cooperative_metric)',
        4_000,
      ),
    ).rejects.toThrow('Ratio value is NaN');
    for (const query of [
      'limit_ratio(0.25, cooperative_metric)',
      'limit_ratio(-0.25, cooperative_metric)',
    ]) {
      const result = await experimental.evaluateAsync(query, 4_000);
      expect(result.kind, query).toBe('vector');
      if (result.kind !== 'vector') {
        throw new TypeError('Expected an instant vector');
      }
      expect(result.samples.length, query).toBeGreaterThan(0);
      expect(result.samples.length, query).toBeLessThan(1_100);
    }
    const histogramTop = await engine.evaluateAsync(
      'topk(1, native_latency)',
      3_000,
    );
    expect(histogramTop).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      await engine.evaluateAsync('quantile(0.5, native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    const histogramCounts = await engine.evaluateAsync(
      'count_values("histogram", native_latency)',
      3_000,
    );
    expect(histogramCounts).toMatchObject({
      kind: 'vector',
      samples: [expect.any(Object)],
    });
    expect(
      await engine.evaluateAsync('sum(native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ kind: 'histogram' }] });
    expect(
      await engine.evaluateAsync('avg(native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ kind: 'histogram' }] });
    expect(
      await engine.evaluateAsync('min(native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      await engine.evaluateAsync('stddev(native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      await engine.evaluateAsync('sum by (job) ({job="api"})', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
  });

  test('enforces actual query read budgets and preserves group-right comparison labels', async () => {
    const metrics = new PromQLQueryCostMetrics();
    const seriesLimited = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      queryMaxSeries: 1,
      queryCostMetrics: metrics,
    });
    await expect(
      seriesLimited.evaluateAsync('temperature_celsius', 3_000),
    ).rejects.toMatchObject({
      name: 'PromQLQueryCostLimitError',
      limitName: 'max_series',
    });
    expect(metrics.snapshot().rejected.max_series).toBe(1);

    const samplesLimited = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      queryMaxSamplesRead: 1,
      queryCostMetrics: metrics,
    });
    await expect(
      samplesLimited.evaluateAsync('temperature_celsius', 3_000),
    ).rejects.toMatchObject({
      name: 'PromQLQueryCostLimitError',
      limitName: 'max_samples_read',
    });
    expect(metrics.snapshot().rejected.max_samples_read).toBe(1);

    await database.append([
      floatSample('group_right_left', 3_000, 5, {
        job: 'api',
        instance: 'group-right',
        team: 'source',
      }),
      floatSample('group_right_right', 3_000, 2, {
        job: 'api',
        instance: 'group-right',
        team: 'other',
      }),
    ]);
    const comparison = engine.evaluate(
      'group_right_left > ignoring(team) group_right(team) group_right_right',
      3_000,
    );
    expect(comparison).toMatchObject({
      kind: 'vector',
      samples: [
        {
          labels: expect.arrayContaining([
            { name: '__name__', value: 'group_right_right' },
            { name: 'team', value: 'source' },
          ]),
          value: 5,
        },
      ],
    });
    expect(
      engine.evaluate('left_metric and ignoring(team) right_metric', 3_000)
        .kind,
    ).toBe('vector');
  });

  test('estimates merged range selectors and exercises smoothed counter reducers', async () => {
    const costed = new PromQLQueryEngine(database, { enableQueryCost: true });
    await expect(
      costed.estimateQueryCostAsync(
        'rate(requests_total[2s]) + rate(requests_total[2s])',
        1_000,
        3_000,
        1_000,
      ),
    ).resolves.toMatchObject({
      estimate: {
        seriesTouched: expect.any(Number),
        samplesRead: expect.any(Number),
      },
    });

    const changes = engine.evaluate(
      'changes(temperature_celsius[2s] anchored)',
      2_500,
    );
    expect(changes).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([
        expect.objectContaining({ value: expect.any(Number) }),
      ]),
    });
    expect(
      engine.evaluate('resets(requests_total[2s] anchored)', 2_500),
    ).toMatchObject({ kind: 'vector' });
    expect(engine.evaluate('-temperature_celsius', 3_000)).toMatchObject({
      kind: 'vector',
      samples: expect.arrayContaining([expect.objectContaining({ value: -6 })]),
    });
    expect(
      engine.evaluate('count_values("job", temperature_celsius)', 3_000).kind,
    ).toBe('vector');
  });

  test('covers fallback query estimation, validation errors, and resilient query logging', async () => {
    const fallbackStorage = {
      selectInstant: (
        matchers: Parameters<typeof database.selectInstant>[0],
        timestamp: number,
        lookbackMs: number,
        context?: Parameters<typeof database.selectInstant>[3],
      ) =>
        database.selectInstant(
          matchers,
          timestamp,
          lookbackMs,
          context ? { checkTimeout: context.checkTimeout } : undefined,
        ),
      selectRange: (
        matchers: Parameters<typeof database.selectRange>[0],
        range: Parameters<typeof database.selectRange>[1],
        context?: Parameters<typeof database.selectRange>[2],
      ) =>
        database.selectRange(
          matchers,
          range,
          context ? { checkTimeout: context.checkTimeout } : undefined,
        ),
      selectSeries: database.selectSeries.bind(database),
      labelNames: database.labelNames.bind(database),
      labelValues: database.labelValues.bind(database),
    };
    const logs: unknown[] = [];
    const metrics = new PromQLQueryCostMetrics();
    const costEngine = new PromQLQueryEngine(fallbackStorage, {
      enableExperimentalFunctions: true,
      enableQueryCost: true,
      queryTimeoutMs: 60_000,
      queryCostMetrics: metrics,
      queryLogger: { log: (entry) => logs.push(entry) },
    });
    const estimate = await costEngine.estimateQueryCostAsync(
      'temperature_celsius',
      3_000,
    );
    expect(estimate.estimate).toEqual({ seriesTouched: 2, samplesRead: 2 });
    await expect(
      costEngine.estimateQueryCostAsync(
        'sum_over_time(temperature_celsius[5m])',
        1_000,
        3_000,
        1_000,
      ),
    ).resolves.toMatchObject({
      estimate: {
        seriesTouched: expect.any(Number),
        samplesRead: expect.any(Number),
      },
    });
    expect(logs).toHaveLength(2);
    expect(
      costEngine.evaluate('temperature_celsius', 3_000, {
        includeQueryStats: true,
      }).kind,
    ).toBe('vector');
    expect(
      costEngine.evaluateRange('temperature_celsius[5m]', 1_000, 3_000, 1_000, {
        includeQueryStats: true,
      }).series.length,
    ).toBeGreaterThan(0);
    expect(
      await costEngine.estimateQueryCostAsync('info(up)', 3_000),
    ).toMatchObject({
      warnings: [
        'The estimate omits runtime-dependent reads performed by info().',
      ],
    });
    expect(logs).toHaveLength(5);
    await expect(costEngine.estimateQueryCostAsync('up', 4, 3)).rejects.toThrow(
      'start <= end',
    );
    await expect(
      costEngine.estimateQueryCostAsync('up', 3_000, 3_000, -1),
    ).rejects.toThrow('positive millisecond integer');
    await expect(
      costEngine.estimateQueryCostAsync('up', Number.NaN),
    ).rejects.toThrow('safe timestamps');
    await expect(engine.estimateQueryCostAsync('up', 3_000)).rejects.toThrow(
      'requires --enable-feature=query-cost',
    );
    expect(() =>
      costEngine.getQueryDurationLimit({ maxQueryDurationMs: 0 }),
    ).toThrow('positive safe integer');
    expect(() => costEngine.getQueryDurationLimit({ maxSeries: -1 })).toThrow(
      'non-negative safe integer',
    );
    expect(() =>
      costEngine.getQueryDurationLimit({ maxSamplesRead: -1 }),
    ).toThrow('non-negative safe integer');
    expect(() =>
      costEngine.getQueryDurationLimit({ maxQueryDurationMs: 60_001 }),
    ).toThrow('cannot exceed the server limit');
    expect(
      () =>
        new PromQLQueryEngine(database, {
          maxConcurrentQueries: 2,
          queryConcurrencyLimiter: new PromQLQueryConcurrencyLimiter(1),
        }),
    ).toThrow('does not match maxConcurrentQueries');
    expect(
      () => new PromQLQueryEngine(database, { queryMaxSamplesRead: -1 }),
    ).toThrow('query_max_samples_read');
    expect(
      () => new PromQLQueryEngine(database, { queryMaxDurationMs: -1 }),
    ).toThrow('query_max_duration');
    expect(() => costEngine.evaluateRange('up', 0, 1, 0)).toThrow(
      'positive millisecond integer',
    );
    expect(() => costEngine.evaluateRange('up', 2, 1, 1)).toThrow(
      'start <= end',
    );
    expect(() => costEngine.evaluateRange('up', 0, 11_001, 1)).toThrow(
      '11000 step limit',
    );
    expect(() => costEngine.evaluateRange('"string"', 0, 1, 1)).toThrow(
      'string expression',
    );
    expect(() => costEngine.evaluate('"string"', 3_000.5)).toThrow(
      'safe integer milliseconds',
    );
    await expect(costEngine.evaluateAsync('up', Number.NaN)).rejects.toThrow(
      'safe integer milliseconds',
    );
    await expect(costEngine.evaluateRangeAsync('up', 2, 1, 1)).rejects.toThrow(
      'start <= end',
    );

    const aborted = new AbortController();
    aborted.abort(new Error('cancel before storage preparation'));
    await expect(
      costEngine.evaluateAsync('up', 3_000, { signal: aborted.signal }),
    ).rejects.toThrow('cancel before storage preparation');

    const logger = {
      log: () => {
        throw new Error('log destination unavailable');
      },
    };
    const resilient = new PromQLQueryEngine(database, { queryLogger: logger });
    expect(resilient.evaluate('up', 3_000)).toMatchObject({ kind: 'vector' });
    expect(() => resilient.evaluate('invalid(', 3_000)).toThrow();
  });

  test('covers query cost caps, lookback validation, and evaluation budgets', async () => {
    const capped = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      queryMaxSeries: 1,
      queryMaxSamplesRead: 1,
      queryMaxDurationMs: 1_000,
    });
    expect(() => capped.getQueryDurationLimit({ maxSeries: 2 })).toThrow(
      'max_series cannot exceed',
    );
    expect(() => capped.getQueryDurationLimit({ maxSamplesRead: 2 })).toThrow(
      'max_samples_read cannot exceed',
    );
    expect(
      capped.getQueryDurationReason({ deadlineReason: 'max_duration' }),
    ).toBe('max_duration');
    capped.recordQueryTimeout('max_duration');
    expect(capped.getQueryCostMetrics().rejected.max_duration).toBe(1);

    expect(() =>
      engine.evaluate('up', 3_000, { lookbackDeltaMs: 1.5 }),
    ).toThrow('lookback_delta must be a positive safe integer');
    const limitedSamples = new PromQLQueryEngine(database, {
      maxSamplesPerQuery: 1,
    });
    expect(() =>
      limitedSamples.evaluateRange('temperature_celsius', 1_000, 3_000, 1_000),
    ).toThrow('configured sample limit');
    expect(
      limitedSamples.evaluate('sum_over_time((up)[2s:1s])', 3_000).kind,
    ).toBe('vector');
  });

  test('covers query timeout guards, cancellation reasons, and non-error query logs', async () => {
    const timeoutEngine = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      queryMaxDurationMs: 10,
    });
    await expect(
      (timeoutEngine as any).runtime.options.acquireQueryPermit(0, {
        timeoutMs: 1,
        timeoutReason: 'max_duration',
      }),
    ).rejects.toBeInstanceOf(PromQLQueryTimeoutError);

    expect(() =>
      (timeoutEngine as any).runtime.queryCost.createTimeoutCheck(0, 'timeout'),
    ).toThrow('positive safe integer');
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValueOnce(Number.MAX_SAFE_INTEGER);
      expect(() =>
        (timeoutEngine as any).runtime.queryCost.createTimeoutCheck(
          1,
          'timeout',
        ),
      ).toThrow('deadline exceeds the safe timestamp range');

      now.mockReturnValueOnce(1_000).mockReturnValue(1_001);
      const checkMaxDuration = (
        timeoutEngine as any
      ).runtime.queryCost.createTimeoutCheck(1, 'max_duration') as (
        force?: boolean,
      ) => void;
      expect(() => checkMaxDuration(true)).toThrow(PromQLQueryTimeoutError);
      expect(() => checkMaxDuration(true)).toThrow(PromQLQueryTimeoutError);
      expect(timeoutEngine.getQueryCostMetrics().rejected.max_duration).toBe(2);
    } finally {
      now.mockRestore();
    }

    const nullReasonSignal = {
      aborted: true,
      reason: null,
    } as unknown as AbortSignal;
    const abortCheck = (
      timeoutEngine as any
    ).runtime.queryCost.createTimeoutCheck(
      1,
      'timeout',
      nullReasonSignal,
    ) as () => void;
    expect(abortCheck).toThrow('Query was cancelled');

    await expect(
      (timeoutEngine as any).runtime.queryPreparation.prepareQueryable(
        parsePromQL('up'),
        0,
        0,
        0,
        'timeout',
        0,
      ),
    ).rejects.toThrow('positive safe integer');
    const preparationStorage: Record<string, unknown> = {};
    preparationStorage.selectInstant = () => [];
    preparationStorage.selectRange = () => [];
    preparationStorage.selectSeries = () => [];
    preparationStorage.labelNames = () => [];
    preparationStorage.labelValues = () => [];
    preparationStorage.prepareQuery = async () => {
      preparationClock.mockReturnValue(1_100);
      return preparationStorage;
    };
    const preparationEngine = new PromQLQueryEngine(
      preparationStorage as never,
      { queryTimeoutMs: 100 },
    );
    const preparationClock = vi.spyOn(Date, 'now');
    try {
      preparationClock
        .mockReturnValueOnce(1_000)
        .mockReturnValueOnce(1_000)
        .mockReturnValue(1_100);
      await expect(
        (preparationEngine as any).runtime.queryPreparation.prepareQueryable(
          parsePromQL('up'),
          1_000,
          1_000,
          100,
          'timeout',
          0,
        ),
      ).rejects.toBeInstanceOf(PromQLQueryTimeoutError);
      preparationClock
        .mockReset()
        .mockReturnValueOnce(1_000)
        .mockReturnValueOnce(1_050)
        .mockReturnValue(1_050);
      await expect(
        (preparationEngine as any).runtime.queryPreparation.prepareQueryable(
          parsePromQL('up'),
          1_000,
          1_000,
          100,
          'timeout',
          0,
        ),
      ).rejects.toBeInstanceOf(PromQLQueryTimeoutError);
    } finally {
      preparationClock.mockRestore();
    }

    const releases = vi.fn();
    vi.spyOn(
      (timeoutEngine as any).runtime.options,
      'acquireQueryPermit',
    ).mockResolvedValue(releases);
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValueOnce(1_000).mockReturnValueOnce(1_010);
      await expect(
        timeoutEngine.estimateQueryCostAsync('1', 1_000, 1_000, 0, {
          timeoutMs: 10,
        }),
      ).rejects.toBeInstanceOf(PromQLQueryTimeoutError);
      clock.mockReset().mockReturnValueOnce(1_000).mockReturnValueOnce(1_010);
      await expect(
        timeoutEngine.evaluateAsync('1', 1_000, { timeoutMs: 10 }),
      ).rejects.toBeInstanceOf(PromQLQueryTimeoutError);
      clock.mockReset().mockReturnValueOnce(1_000).mockReturnValueOnce(1_010);
      await expect(
        timeoutEngine.evaluateRangeAsync('1', 1_000, 1_000, 1_000, {
          timeoutMs: 10,
        }),
      ).rejects.toBeInstanceOf(PromQLQueryTimeoutError);
      expect(releases).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }

    const logs: unknown[] = [];
    const logEngine = new PromQLQueryEngine(database, {
      queryLogger: { log: (entry) => logs.push(entry) },
    });
    (logEngine as any).runtime.options.writeQueryLog('up', {}, {}, undefined, {
      message: 'plain object error',
    });
    expect(logs).toMatchObject([{ error: '[object Object]' }]);

    const failureEngine = new PromQLQueryEngine(database, {
      enableQueryCost: true,
      queryLogger: { log: (entry) => logs.push(entry) },
    });
    const release = vi.fn();
    vi.spyOn(
      (failureEngine as any).runtime.options,
      'acquireQueryPermit',
    ).mockResolvedValue(release);
    vi.spyOn(
      (failureEngine as any).runtime.queryPreparation,
      'prepareQueryable',
    ).mockResolvedValue({
      storage: {
        estimateQueryCost: () => {
          throw new Error('estimator failed');
        },
      },
      remainingTimeoutMs: 100,
    });
    await expect(
      failureEngine.estimateQueryCostAsync('up', 3_000),
    ).rejects.toThrow('estimator failed');
    expect(release).toHaveBeenCalledOnce();
    expect(logs.at(-1)).toMatchObject({ error: 'estimator failed' });
  });

  test('resolves each duration arithmetic operator and nested info cost warnings', async () => {
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
      enableQueryCost: true,
    });
    for (const expression of [
      'step() + 1s',
      'step() - 500ms',
      'step() * 2',
      'step() / 2',
      'step() % 2s',
      'step() ^ 2',
      'step() + (-1s)',
      '-1s',
    ]) {
      expect(
        () =>
          experimental.evaluateRange(
            `temperature_celsius{room="living"} offset (${expression})`,
            1_000,
            3_000,
            1_000,
          ),
        expression,
      ).not.toThrow();
    }
    await expect(
      experimental.estimateQueryCostAsync('sum(info(up))', 3_000),
    ).resolves.toMatchObject({
      warnings: [
        'The estimate omits runtime-dependent reads performed by info().',
      ],
    });
  });

  test('enforces concurrency limits and wakes queued queries after release', async () => {
    expect(() => new PromQLQueryConcurrencyLimiter(0)).toThrow(
      'positive safe integer',
    );
    const limiter = new PromQLQueryConcurrencyLimiter(1);
    const releaseFirst = await limiter.acquire(
      1_000,
      10_000,
      'timeout',
      vi.fn(),
    );
    const timeout = limiter.acquire(0, 20, 'max_duration', vi.fn());
    await expect(timeout).rejects.toMatchObject({
      timeoutMs: 20,
      reason: 'max_duration',
    });
    const queued = limiter.acquire(1_000, 10_000, 'timeout', vi.fn());
    releaseFirst();
    const releaseSecond = await queued;
    releaseSecond();
    releaseSecond();
    const release = await limiter.acquire(
      Number.MAX_SAFE_INTEGER,
      100,
      'timeout',
      vi.fn(),
    );
    release();
  });

  test('cancels queued panel queries before the active query finishes', async () => {
    const limiter = new PromQLQueryConcurrencyLimiter(1);
    const release = await limiter.acquire(1_000, 1_000, 'timeout', vi.fn());
    const engine = new PromQLQueryEngine(database, {
      queryConcurrencyLimiter: limiter, enableQueryCost: true,
    });
    const controller = new AbortController();
    const { signal } = controller;
    const reason = new Error('Panel was closed');
    const queued = Promise.allSettled([
      engine.evaluateAsync('up', 0, { signal }),
      engine.evaluateRangeAsync('up', 0, 1, 1, { signal }),
      engine.estimateQueryCostAsync('up', 0, 0, 0, { signal }),
    ]);
    const next = limiter.acquire(5_000, 5_000, 'timeout', vi.fn());
    try {
      expect(getEventListeners(signal, 'abort')).toHaveLength(3);
      controller.abort(reason);
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
      const tick = new Promise((resolve) => setImmediate(resolve));
      expect(await Promise.race([queued, tick])).toEqual(
        Array(3).fill({ status: 'rejected', reason }),
      );
    } finally {
      release();
      (await next)();
    }
    await expect(engine.evaluateAsync('up', 0, { signal }))
      .rejects.toBe(reason);
  });

  test('releases the permit if the queue observer throws', async () => {
    const limiter = new PromQLQueryConcurrencyLimiter(1);
    const engine = new PromQLQueryEngine(database, {
      queryConcurrencyLimiter: limiter,
    });
    const onExecutionQueueTime = vi.fn(() => {throw new Error('Observer');});
    await expect(engine.evaluateAsync('up', 0, { onExecutionQueueTime }))
      .rejects.toThrow('Observer');
    expect(onExecutionQueueTime).toHaveBeenCalledOnce();
    (await limiter.acquire(0, 1_000, 'timeout', vi.fn()))();
  });

  test('expires queued queries at their deadline and records the timeout callback', async () => {
    vi.useFakeTimers();
    try {
      const limiter = new PromQLQueryConcurrencyLimiter(1);
      const release = await limiter.acquire(100, 1_000, 'timeout', vi.fn());
      const onTimeout = vi.fn();
      const queued = limiter.acquire(25, 80, 'max_duration', onTimeout);
      const result = queued.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(25);
      await expect(result).resolves.toMatchObject({
        timeoutMs: 80,
        reason: 'max_duration',
      });
      expect(onTimeout).toHaveBeenCalledOnce();
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  test('handles a queued timeout racing with permit release', async () => {
    let expireWaiter!: () => void;
    const fakeTimer = {} as NodeJS.Timeout;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((callback: TimerHandler) => {
        if (typeof callback === 'function') {
          expireWaiter = callback as () => void;
        }
        return fakeTimer;
      }) as typeof setTimeout);
    const clearTimeoutSpy = vi
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation(() => undefined);
    try {
      const limiter = new PromQLQueryConcurrencyLimiter(1);
      const releaseFirst = await limiter.acquire(
        1_000,
        1_000,
        'timeout',
        vi.fn(),
      );
      const queued = limiter.acquire(1_000, 1_000, 'timeout', vi.fn());
      releaseFirst();
      expect(expireWaiter).toBeTypeOf('function');
      expireWaiter();
      const releaseQueued = await queued;
      releaseQueued();
      expect(clearTimeoutSpy).toHaveBeenCalledWith(fakeTimer);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  test('records execution-queue timeouts from asynchronous queries', async () => {
    vi.useFakeTimers();
    let finishPreparation!: () => void;
    let markPreparationStarted!: () => void;
    const preparationStarted = new Promise<void>((resolve) => {
      markPreparationStarted = resolve;
    });
    const preparation = new Promise<void>((resolve) => {
      finishPreparation = resolve;
    });
    const storage = {
      prepareQuery: async () => {
        markPreparationStarted();
        await preparation;
        return storage;
      },
      selectInstant: () => [],
      selectRange: () => [],
      selectSeries: () => [],
      labelNames: () => [],
      labelValues: () => [],
    } as unknown as TimeSeriesDatabase;
    const timeoutEngine = new PromQLQueryEngine(storage, {
      maxConcurrentQueries: 1,
      queryTimeoutMs: 10_000,
    });
    try {
      const first = timeoutEngine.evaluateAsync('metric', 0);
      await preparationStarted;
      const queueTime = vi.fn();
      const second = timeoutEngine.evaluateAsync('metric', 0, {
        timeoutMs: 25,
        onExecutionQueueTime: queueTime,
      });
      const rejection = expect(second).rejects.toBeInstanceOf(
        PromQLQueryTimeoutError,
      );
      await vi.advanceTimersByTimeAsync(25);
      await rejection;
      expect(queueTime).toHaveBeenCalledOnce();
      finishPreparation();
      await expect(first).resolves.toMatchObject({
        kind: 'vector',
        samples: [],
      });
    } finally {
      finishPreparation();
      vi.useRealTimers();
    }
  });

  test('aborts a pending storage preparation when its query deadline expires', async () => {
    vi.useFakeTimers();
    try {
      const storage = {
        prepareQuery: (_selectors: unknown, context: { signal: AbortSignal }) =>
          new Promise((_, reject) => {
            context.signal.addEventListener(
              'abort',
              () => reject(context.signal.reason),
              { once: true },
            );
          }),
        selectInstant: () => [],
        selectRange: () => [],
        selectSeries: () => [],
        labelNames: () => [],
        labelValues: () => [],
      } as unknown as TimeSeriesDatabase;
      const timeoutEngine = new PromQLQueryEngine(storage, {
        queryTimeoutMs: 25,
      });
      const result = timeoutEngine.evaluateAsync('metric', 0);
      const rejection = expect(result).rejects.toBeInstanceOf(
        PromQLQueryTimeoutError,
      );
      await vi.advanceTimersByTimeAsync(25);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  test('rejects queued queries whose deadline cannot be represented safely', async () => {
    const limiter = new PromQLQueryConcurrencyLimiter(1);
    const release = await limiter.acquire(1_000, 1_000, 'timeout', vi.fn());
    await expect(
      limiter.acquire(Number.MAX_SAFE_INTEGER, 10, 'timeout', vi.fn()),
    ).rejects.toThrow('Query deadline exceeds the safe timestamp range');
    release();
  });

  test('rechecks a queued query deadline when its first timer fires early', async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const limiter = new PromQLQueryConcurrencyLimiter(1);
      const release = await limiter.acquire(100, 1_000, 'timeout', vi.fn());
      const onTimeout = vi.fn();
      const queued = limiter.acquire(25, 80, 'max_duration', onTimeout);
      const result = queued.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(25);
      expect(onTimeout).not.toHaveBeenCalled();
      now.mockReturnValue(1_025);
      await vi.advanceTimersByTimeAsync(25);
      await expect(result).resolves.toMatchObject({
        timeoutMs: 80,
        reason: 'max_duration',
      });
      expect(onTimeout).toHaveBeenCalledOnce();
      release();
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  test('covers query planning wrappers, selector ordering, and range reducer fallbacks', () => {
    const selected = floatSample('delegated_metric', 2_000, 1);
    const storage = {
      selectInstant: (
        _matchers: unknown,
        _timestamp: number,
        _lookbackMs: number,
        context: any,
      ) => {
        context.checkTimeout();
        context.onSeriesRead(selected.labels);
        context.onSampleRead(selected);
        return [selected];
      },
      selectRange: (_matchers: unknown, _range: unknown, context: any) => {
        context.checkTimeout();
        context.onSeriesRead(selected.labels);
        context.onSampleRead(selected);
        return [{ labels: selected.labels, samples: [selected] }];
      },
      selectSeries: () => ['series'],
      labelNames: () => ['__name__'],
      labelValues: () => ['delegated_metric'],
    };
    const tracker = (engine as any).runtime.options.createCostTracker(
      {},
      { includeQueryStats: true },
    );
    const tracked = (engine as any).runtime.options.trackQueryable(
      storage,
      tracker,
    );
    expect(tracked.selectInstant([], 2_000, 5_000)).toEqual([selected]);
    expect(tracked.selectRange([], { start: 0, end: 2_000 })).toEqual([
      { labels: selected.labels, samples: [selected] },
    ]);
    expect(tracked.selectSeries([], { start: 0, end: 2_000 })).toEqual([
      'series',
    ]);
    expect(tracked.labelNames([])).toEqual(['__name__']);
    expect(tracked.labelValues('__name__', [])).toEqual(['delegated_metric']);

    const expression = parsePromQL(
      'up{room="living",job="api"} + up{job="worker",room="rack"}',
    );
    expect(
      (engine as any).runtime.queryCost.collectSelectorRanges(
        expression,
        1_000,
        3_000,
      ),
    ).toHaveLength(2);
    expect(
      (engine as any).runtime.queryCost.collectSelectorRanges(
        expression,
        1_000,
        3_000,
        { mergeDuplicateSelectors: false },
      ),
    ).toHaveLength(2);
    expect(
      (engine as any).runtime.queryCost.collectSelectorRanges(
        parsePromQL('up{job="api",job="worker"}'),
        1_000,
        3_000,
      ),
    ).toHaveLength(1);

    const matrix = {
      kind: 'matrix',
      series: [
        {
          labels: selected.labels,
          samples: [
            floatSample('range_order', 2_000, 1),
            floatSample('range_order', 1_000, 2),
          ],
        },
      ],
    };
    const finalized = (
      engine as any
    ).runtime.metricNameFinalization.finalizeMetricNames(matrix);
    expect(
      finalized.series[0]?.samples.map((sample: Sample) => sample.timestamp),
    ).toEqual([1_000, 2_000]);
    expect(() =>
      (engine as any).runtime.metricNameFinalization.finalizeMetricNames({
        kind: 'matrix',
        series: [
          {
            labels: selected.labels,
            samples: [
              floatSample('duplicate_range', 1_000, 1),
              floatSample('duplicate_range', 1_000, 2),
            ],
          },
        ],
      }),
    ).toThrow('vector cannot contain metrics with the same labelset');

    const rangeInput = {
      kind: 'matrix',
      series: [
        {
          labels: normalizeLabels([
            { name: '__name__', value: 'range_changes' },
          ]),
          samples: [
            floatSample('range_changes', 1_000, 2),
            floatSample('range_changes', 2_000, 1),
          ],
        },
      ],
    };
    const rangeContext = { annotations: new Map() };
    for (const name of ['changes', 'resets']) {
      expect(
        (engine as any).runtime.infoFunction.evaluateRangeFunction(
          name,
          rangeInput,
          2_000,
          2_000,
          2_000,
          rangeContext,
        ),
      ).toMatchObject({
        kind: 'vector',
        samples: [expect.objectContaining({ value: 1 })],
      });
    }
  });

  test('covers float and histogram range reducer paths', () => {
    const labelsFor = (name: string) =>
      normalizeLabels([{ name: '__name__', value: name }]);
    const floatSeries = [
      floatSample('range_reducers', 1_000, 1, {}, 500),
      floatSample('range_reducers', 2_000, 3, {}, 500),
      floatSample('range_reducers', 3_000, 2, {}, 500),
    ];
    const histogramSeries = [
      createNativeHistogramSample({
        labels: labelsFor('histogram_reducers'),
        timestamp: 1_000,
        startTimestamp: 500,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: labelsFor('histogram_reducers'),
        timestamp: 3_000,
        startTimestamp: 500,
        histogram: {
          ...nativeHistogram,
          count: 14n,
          sum: 6,
          positiveDeltas: [2n, 4n],
        },
      }),
    ];
    const gappedHistogram = (
      timestamp: number,
      count: number,
      bucketCounts: readonly number[],
    ) =>
      createNativeHistogramSample({
        labels: labelsFor('gapped_histogram'),
        timestamp,
        histogram: {
          representation: 'float',
          schema: 0,
          count,
          sum: count,
          zeroCount: 0,
          zeroThreshold: 0.5,
          negativeSpans: [],
          positiveSpans: [
            { offset: 0, length: 1 },
            { offset: 2, length: 1 },
          ],
          customValues: [],
          negativeCounts: [],
          positiveCounts: bucketCounts,
        },
      });
    const gappedHistograms = [
      gappedHistogram(1_000, 2, [1, 1]),
      gappedHistogram(3_000, 4, [2, 2]),
    ];
    const incompatibleSmoothedHistograms = [
      createNativeHistogramSample({
        labels: labelsFor('incompatible_smoothed_histogram'),
        timestamp: 0,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: labelsFor('incompatible_smoothed_histogram'),
        timestamp: 3_000,
        histogram: {
          representation: 'integer',
          schema: CUSTOM_BUCKET_SCHEMA,
          count: 3n,
          sum: 2,
          zeroCount: 0n,
          zeroThreshold: 0,
          negativeSpans: [],
          negativeDeltas: [],
          positiveSpans: [{ offset: 0, length: 2 }],
          positiveDeltas: [1n, 1n],
          customValues: [0.5],
          counterResetHint: 'unknown',
        },
      }),
    ];
    const calls: {
      annotations: Set<string>;
      checkTimeout: () => void;
      onAnnotation: ReturnType<typeof vi.fn>;
    }[] = [];
    const reduce = (
      target: PromQLQueryEngine,
      name: string,
      samples: readonly Sample[],
      parameters: readonly number[] = [],
      options: {
        useStartTimestamps?: boolean;
        modifier?: string;
        lookbackMs?: number;
        rangeMs?: number;
        rangeEnd?: number;
        delayed?: boolean;
        dropTypeAndUnit?: boolean;
      } = {},
    ) => {
      const context = {
        annotations: new Set<string>(),
        checkTimeout: vi.fn(),
        onAnnotation: vi.fn(),
      };
      calls.push(context);
      const rangeEnd = options.rangeEnd ?? 3_000;
      return (target as any).runtime.infoFunction.evaluateRangeFunction(
        name,
        { kind: 'matrix', series: [{ labels: labelsFor(name), samples }] },
        rangeEnd,
        rangeEnd,
        options.rangeMs ?? 2_000,
        context,
        parameters,
        options.useStartTimestamps ?? false,
        context.checkTimeout,
        options.modifier,
        options.lookbackMs ?? 0,
        options.delayed ?? false,
        options.dropTypeAndUnit ?? false,
      );
    };

    expect(reduce(engine, 'last_over_time', floatSeries)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 2 }],
    });
    expect(reduce(engine, 'first_over_time', floatSeries)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(reduce(engine, 'present_over_time', floatSeries)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(reduce(engine, 'count_over_time', floatSeries)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 3 }],
    });
    expect(reduce(engine, 'quantile_over_time', floatSeries)).toMatchObject({
      kind: 'vector',
      samples: [{ value: Number.NaN }],
    });
    for (const name of [
      'sum_over_time',
      'avg_over_time',
      'min_over_time',
      'max_over_time',
      'quantile_over_time',
      'stdvar_over_time',
      'stddev_over_time',
      'mad_over_time',
      'ts_of_first_over_time',
      'ts_of_last_over_time',
      'ts_of_min_over_time',
      'ts_of_max_over_time',
      'deriv',
      'predict_linear',
      'changes',
      'resets',
    ]) {
      expect(
        reduce(
          engine,
          name,
          floatSeries,
          name === 'quantile_over_time' ? [0.5] : [30],
        ),
      ).toMatchObject({ kind: 'vector' });
    }
    for (const strategy of [0, 1, 2, -1, 3]) {
      expect(reduce(engine, 'integral', floatSeries, [strategy])).toMatchObject(
        { kind: 'vector' },
      );
    }
    expect(reduce(engine, 'integral', floatSeries)).toMatchObject({
      kind: 'vector',
    });
    expect(
      reduce(engine, 'double_exponential_smoothing', floatSeries, [0.5, 0.5]),
    ).toMatchObject({ kind: 'vector' });
    expect(() =>
      reduce(engine, 'double_exponential_smoothing', floatSeries),
    ).toThrow('Invalid smoothing factor');
    expect(() =>
      reduce(engine, 'double_exponential_smoothing', floatSeries, [0, 0.5]),
    ).toThrow('Invalid smoothing factor');
    expect(() =>
      reduce(engine, 'double_exponential_smoothing', floatSeries, [0.5, 1]),
    ).toThrow('Invalid trend factor');
    expect(() => reduce(engine, 'unknown_range_function', floatSeries)).toThrow(
      'Unknown range function',
    );
    expect(reduce(engine, 'predict_linear', floatSeries)).toMatchObject({
      kind: 'vector',
      samples: [{ value: Number.NaN }],
    });
    expect(
      reduce(engine, 'ts_of_min_over_time', [
        floatSeries[0]!,
        floatSample('range_reducers', 2_000, 0),
      ]),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(engine, 'ts_of_max_over_time', [
        floatSeries[0]!,
        floatSample('range_reducers', 2_000, 4),
      ]),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(engine, 'ts_of_min_over_time', [
        floatSample('range_reducers', 1_000, Number.NaN),
        floatSeries[1]!,
      ]),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(engine, 'changes', [
        floatSeries[0]!,
        floatSample('range_reducers', 2_000, 1),
      ]),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 0 }] });
    expect(
      reduce(engine, 'resets', [
        floatSample('range_reducers', 1_000, 1),
        floatSample('range_reducers', 2_000, 2),
      ]),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 0 }] });
    const sparseFirst = new Array<Sample>(2);
    sparseFirst[1] = floatSeries[0]!;
    const sparseLast = new Array<Sample>(2);
    sparseLast[0] = floatSeries[0]!;
    const sparseChanges = new Array<Sample>(3);
    sparseChanges[0] = floatSeries[0]!;
    sparseChanges[2] = floatSeries[2]!;
    expect(reduce(engine, 'first_over_time', sparseFirst)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(reduce(engine, 'last_over_time', sparseLast)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(reduce(engine, 'ts_of_first_over_time', sparseFirst)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(reduce(engine, 'changes', sparseChanges)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 0 }],
    });
    expect(reduce(engine, 'resets', sparseChanges)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 0 }],
    });

    const integralOverflow = [
      floatSample('integral_edge', 1_000, 1e308),
      floatSample('integral_edge', Number.MAX_SAFE_INTEGER, 1e308),
    ];
    const integralInfinities = [
      floatSample('integral_edge', 1_000, Infinity),
      floatSample('integral_edge', 2_000, -Infinity),
    ];
    const integralNans = [
      floatSample('integral_edge', 1_000, Number.NaN),
      floatSample('integral_edge', 2_000, Number.NaN),
    ];
    expect(reduce(engine, 'integral', integralOverflow, [2])).toMatchObject({
      kind: 'vector',
      samples: [{ value: Infinity }],
    });
    expect(reduce(engine, 'integral', integralInfinities, [2])).toMatchObject({
      kind: 'vector',
      samples: [{ value: Number.NaN }],
    });
    expect(reduce(engine, 'integral', integralNans, [2])).toMatchObject({
      kind: 'vector',
      samples: [{ value: 0 }],
    });

    expect(
      reduce(engine, 'rate', [floatSample('counter_total', 2_000, 3)], [], {
        modifier: 'smoothed',
        rangeMs: 0,
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'delta', [floatSample('range_edge', 1_000, 1)], [], {
        modifier: 'smoothed',
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'delta', [floatSample('range_edge', 4_000, 1)], [], {
        modifier: 'anchored',
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'delta', [floatSample('range_edge', 4_000, 1)], [], {
        modifier: 'smoothed',
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(
        engine,
        'rate',
        [floatSample('counter_total', 2_000, 4, {}, 1_500)],
        [],
        {
          modifier: 'smoothed',
          useStartTimestamps: true,
          lookbackMs: 1_000,
        },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'rate',
        [
          floatSample('anchored_reset_total', 500, 10),
          floatSample('anchored_reset_total', 2_800, 20, {}, 2_200),
        ],
        [],
        {
          modifier: 'anchored',
          useStartTimestamps: true,
          rangeEnd: 3_000,
          rangeMs: 500,
        },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'delta',
        [
          floatSample('anchored_gauge', 500, 10),
          floatSample('anchored_gauge', 2_800, 20),
        ],
        [],
        { modifier: 'anchored', rangeEnd: 3_000, rangeMs: 500 },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'rate',
        [floatSample('counter_total', 2_000, 4, {}, 500)],
        [],
        {
          modifier: 'smoothed',
          useStartTimestamps: true,
          lookbackMs: 1_000,
        },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'rate',
        [
          floatSample('counter_total', 500, 10),
          floatSample('counter_total', 2_500, 20, {}, 1_500),
        ],
        [],
        { modifier: 'smoothed', useStartTimestamps: true },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'rate',
        [
          floatSample('counter_total', 500, 10),
          floatSample('counter_total', 2_500, 20, {}, 1_000),
        ],
        [],
        { modifier: 'smoothed', useStartTimestamps: true },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'rate',
        [
          floatSample('counter_total', 500, 10),
          floatSample('counter_total', 2_500, 20),
        ],
        [],
        { modifier: 'smoothed', useStartTimestamps: true },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'delta',
        [
          floatSample('range_gauge', 500, 10),
          floatSample('range_gauge', 2_500, 20),
        ],
        [],
        { modifier: 'smoothed' },
      ),
    ).toMatchObject({ kind: 'vector' });

    expect(
      reduce(
        engine,
        'rate',
        [
          floatSample('counter_total', 1_000, 10),
          floatSample('counter_total', 4_000, 40),
        ],
        [],
        { modifier: 'smoothed', useStartTimestamps: true },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'rate',
        [
          floatSample('counter_total', 1_000, 10, {}, 500),
          floatSample('counter_total', 4_000, 40, {}, 3_500),
        ],
        [],
        { modifier: 'smoothed', useStartTimestamps: true },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'rate',
        [
          floatSample('counter_total', 1_000, 10, {}, 500),
          floatSample('counter_total', 4_000, 40, {}, 2_000),
        ],
        [],
        { modifier: 'smoothed', useStartTimestamps: true },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'rate',
        [floatSample('counter_total', 4_000, 40, {}, 1_500)],
        [],
        {
          modifier: 'smoothed',
          useStartTimestamps: true,
          lookbackMs: 1_000,
        },
      ),
    ).toMatchObject({ kind: 'vector' });

    const duplicateTimestamps = [
      floatSample('duplicate_counter_total', 1_000, 2),
      floatSample('duplicate_counter_total', 1_000, 3),
    ];
    expect(reduce(engine, 'increase', duplicateTimestamps)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: Number.NaN })],
    });
    expect(
      Number.isNaN(
        (engine as any).runtime.histogramQuantile.extrapolatedValue(
          [],
          1,
          0,
          1_000,
          false,
        ),
      ),
    ).toBe(true);

    const sparseExtended = new Array<Sample>(4);
    sparseExtended[0] = floatSample('sparse_extended', 500, 1);
    sparseExtended[2] = floatSample('sparse_extended', 2_500, 3);
    sparseExtended[3] = floatSample('sparse_extended', 3_500, 4);
    expect(
      reduce(engine, 'changes', sparseExtended, [], { modifier: 'anchored' }),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });
    expect(() =>
      reduce(engine, 'delta', sparseExtended, [], {
        modifier: 'smoothed',
        rangeMs: 1_000,
        rangeEnd: 2_000,
      }),
    ).toThrow(TypeError);
    expect(
      reduce(engine, 'delta', floatSeries, [], {
        modifier: 'smoothed',
        rangeMs: 0,
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'rate', [floatSample('range_edge', 1_000, 1)], [], {
        modifier: 'anchored',
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(
        engine,
        'increase',
        [
          floatSample('start_reset_anchored', 500, 1),
          floatSample('start_reset_anchored', 2_500, 10, {}, 1_500),
        ],
        [],
        { modifier: 'anchored', useStartTimestamps: true },
      ),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'delta',
        [
          floatSample('range_edge', 1_000, 10),
          floatSample('range_edge', 4_000, 20, {}, 3_500),
        ],
        [],
        { modifier: 'smoothed', rangeMs: 2_000 },
      ),
    ).toMatchObject({ kind: 'vector' });

    expect(reduce(engine, 'sum_over_time', histogramSeries)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      reduce(engine, 'rate', gappedHistograms, [], {
        useStartTimestamps: true,
      }),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(reduce(engine, 'avg_over_time', histogramSeries)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    for (const name of ['delta', 'idelta', 'rate', 'increase', 'irate']) {
      expect(
        reduce(engine, name, histogramSeries, [], { useStartTimestamps: true }),
      ).toMatchObject({ kind: 'vector' });
    }
    expect(
      reduce(engine, 'rate', [histogramSeries[1]!], [], {
        useStartTimestamps: true,
      }),
    ).toMatchObject({ kind: 'vector' });
    expect(reduce(engine, 'rate', [histogramSeries[1]!])).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(reduce(engine, 'idelta', [histogramSeries[1]!])).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(reduce(engine, 'irate', [histogramSeries[1]!])).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(
      reduce(engine, 'changes', [floatSeries[0]!, histogramSeries[1]!]),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 1 }] });
    expect(
      reduce(engine, 'resets', [floatSeries[0]!, histogramSeries[1]!]),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 1 }] });
    expect(
      reduce(engine, 'min_over_time', [floatSeries[0]!, histogramSeries[1]!]),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 1 }] });
    expect(reduce(engine, 'min_over_time', histogramSeries)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(
      reduce(engine, 'sum_over_time', [floatSeries[0]!, histogramSeries[1]!]),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'delta', [floatSeries[0]!, histogramSeries[1]!]),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'delta', [floatSeries[0]!, histogramSeries[1]!]),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'rate', [], [], { modifier: 'anchored' }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'delta', histogramSeries, [], { modifier: 'anchored' }),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(engine, 'delta', histogramSeries, [], {
        modifier: 'smoothed',
        rangeMs: 1_000,
      }),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(engine, 'delta', histogramSeries, [], {
        modifier: 'smoothed',
        rangeMs: 1_000,
        rangeEnd: 2_000,
      }),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(engine, 'delta', incompatibleSmoothedHistograms, [], {
        modifier: 'smoothed',
        rangeMs: 1_000,
        rangeEnd: 2_000,
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'delta', [histogramSeries[0]!], [], {
        modifier: 'smoothed',
        rangeMs: 1_000,
      }),
    ).toMatchObject({ kind: 'vector' });
    expect(
      reduce(
        engine,
        'delta',
        [
          createNativeHistogramSample({
            labels: labelsFor('histogram_reducers'),
            timestamp: 4_000,
            histogram: nativeHistogram,
          }),
        ],
        [],
        { modifier: 'smoothed', rangeMs: 1_000 },
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'delta', histogramSeries, [], {
        modifier: 'smoothed',
        rangeMs: 0,
      }),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      reduce(engine, 'irate', [
        floatSample('reset_counter_total', 1_000, 10),
        floatSample('reset_counter_total', 2_000, 2),
      ]),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 2 }] });
    const resetFalseBefore = floatSample('start_reset_false', 1_000, 1);
    expect(
      reduce(
        engine,
        'resets',
        [resetFalseBefore, floatSample('start_reset_false', 2_000, 2, {}, 500)],
        [],
        {
          useStartTimestamps: true,
        },
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 0 }] });
    const futureStart = floatSample('start_reset_false', 1_000, 1, {}, 1_500);
    expect(
      reduce(
        engine,
        'resets',
        [futureStart, floatSample('start_reset_false', 2_000, 2, {}, 1_000)],
        [],
        {
          useStartTimestamps: true,
        },
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 0 }] });
    expect(
      reduce(
        engine,
        'resets',
        [
          floatSample('start_reset_true', 1_000, 1, {}, 500),
          floatSample('start_reset_true', 2_000, 2, {}, 1_000),
        ],
        [],
        { useStartTimestamps: true },
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 1 }] });

    const typed = new PromQLQueryEngine(database, {
      enableTypeAndUnitLabels: true,
    });
    const typedGauge = createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'typed_gauge' },
        { name: '__type__', value: 'gauge' },
      ]),
      timestamp: 1_000,
      value: 1,
    });
    expect(
      reduce(typed, 'rate', [
        typedGauge,
        { ...typedGauge, timestamp: 2_000, value: 2 },
      ]),
    ).toMatchObject({ kind: 'vector' });
    const typedCounter = createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'typed_counter_total' },
        { name: '__type__', value: 'counter' },
      ]),
      timestamp: 1_000,
      value: 1,
    });
    expect(
      reduce(typed, 'rate', [
        typedCounter,
        { ...typedCounter, timestamp: 2_000, value: 2 },
      ]),
    ).toMatchObject({ kind: 'vector' });
    const unnamed = createSample({
      labels: normalizeLabels([{ name: 'job', value: 'api' }]),
      timestamp: 1_000,
      value: 1,
    });
    expect(
      reduce(engine, 'rate', [
        unnamed,
        { ...unnamed, timestamp: 2_000, value: 2 },
      ]),
    ).toMatchObject({ kind: 'vector' });
    expect(
      calls.some(({ onAnnotation }) =>
        onAnnotation.mock.calls.some(
          ([annotation]) => annotation.level === 'info',
        ),
      ),
    ).toBe(true);
  });
});

describe('native histogram PromQL', () => {
  let directory: string;
  let database: TimeSeriesDatabase;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-hist-engine-'));
    database = await TimeSeriesDatabase.open({ directory });
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  test('calculates native histogram summaries and classic quantiles', async () => {
    await database.append([
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'native_latency' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 1, {
        job: 'api',
        le: '0.1',
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 3, {
        job: 'api',
        le: '0.5',
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 4, {
        job: 'api',
        le: '+Inf',
      }),
      floatSample('fraction_edge_seconds_bucket', 3_000, 1, {
        job: 'api',
        le: '-Inf',
      }),
      floatSample('fraction_edge_seconds_bucket', 3_000, 2, {
        job: 'api',
        le: 'Inf',
      }),
      floatSample('fraction_edge_seconds_bucket', 3_000, 3, {
        job: 'api',
        le: 'invalid',
      }),
      floatSample('fraction_edge_seconds_bucket', 3_000, 4, { job: 'api' }),
      floatSample('fraction_edge_seconds_bucket', 3_000, 1, {
        job: 'api',
        le: '-Inf',
      }),
      floatSample('fraction_edge_seconds_bucket', 3_000, 2, {
        job: 'api',
        le: 'Inf',
      }),
      floatSample('fraction_edge_seconds_bucket', 3_000, 3, {
        job: 'api',
        le: 'invalid',
      }),
      floatSample('fraction_edge_seconds_bucket', 3_000, 4, { job: 'api' }),
    ]);
    const engine = new PromQLQueryEngine(database);
    expect(engine).toBeDefined();
    expect(
      engine.evaluate('histogram_count(native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 12 }] });
    expect(
      engine.evaluate('histogram_sum(native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 4 }] });
    expect(
      engine.evaluate('histogram_avg(native_latency)', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 1 / 3 }] });
    const quantile = engine.evaluate(
      'histogram_quantile(0.5, request_duration_seconds_bucket)',
      3_000,
    );
    expect(quantile.kind).toBe('vector');
    if (quantile.kind === 'vector') {
      expect(quantile.samples[0]?.value).toBeCloseTo(0.3);
    }
    expect(
      engine.evaluate(
        'histogram_fraction(0, 0.5, request_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(0, 1, fraction_edge_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction((-1 / 0), -3, fraction_edge_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(engine.evaluate('sum(native_latency)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
  });

  test('preserves signed histogram arithmetic results without allowing them into storage', async () => {
    const labels = (metric: string) =>
      normalizeLabels([
        { name: '__name__', value: metric },
        { name: 'job', value: 'api' },
      ]);
    const decreasedHistogram: NativeHistogramInput = {
      ...nativeHistogram,
      count: 10n,
      sum: 3,
      zeroCount: 1n,
      negativeDeltas: [0n, 0n],
      positiveDeltas: [1n, 2n],
    };
    await database.append([
      createNativeHistogramSample({
        labels: labels('native_latency'),
        timestamp: 1_000,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('native_latency'),
        timestamp: 3_000,
        histogram: decreasedHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('native_reference'),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      floatSample('scale_factor', 3_000, 2, { job: 'api' }),
    ]);
    const engine = new PromQLQueryEngine(database);
    const histogramFor = (query: string) => {
      const result = engine.evaluate(query, 3_000);
      if (result.kind !== 'vector' || result.samples[0]?.kind !== 'histogram') {
        throw new Error(`${query} did not return a histogram`);
      }
      return result.samples[0];
    };

    const idelta = histogramFor('idelta(native_latency[5m])').histogram;
    expect(idelta).toMatchObject({
      representation: 'float',
      count: -2,
      sum: -1,
      zeroCount: -1,
      negativeCounts: [-1, -2],
      positiveCounts: [-1, -2],
      counterResetHint: 'gauge',
    });
    expect(histogramFor('delta(native_latency[5m])').histogram.count).toBe(-3);
    expect(
      histogramFor('native_latency - native_reference').histogram,
    ).toMatchObject({
      count: -2,
      sum: -1,
      zeroCount: -1,
      positiveCounts: [-1, -2],
      counterResetHint: 'gauge',
    });
    expect(
      histogramFor('native_latency * scale_factor').histogram,
    ).toMatchObject({
      count: 20,
      sum: 6,
      positiveCounts: [2, 6],
    });
    expect(
      histogramFor('native_latency * on(job) group_left scale_factor').histogram
        .count,
    ).toBe(20);
    expect(histogramFor('scale_factor * native_latency').histogram.count).toBe(
      20,
    );
    expect(
      histogramFor('native_latency / scale_factor').histogram,
    ).toMatchObject({ count: 5, sum: 1.5 });
    expect(histogramFor('native_latency * -2').histogram).toMatchObject({
      count: -20,
      sum: -6,
      positiveCounts: [-2, -6],
      counterResetHint: 'gauge',
    });
    expect(histogramFor('-native_latency').histogram).toMatchObject({
      count: -10,
      sum: -3,
      positiveCounts: [-1, -3],
      counterResetHint: 'gauge',
    });
    expect(
      engine.evaluate('histogram_count(-native_latency)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: -10 })],
    });
    expect(histogramFor('native_latency / 0').histogram).toMatchObject({
      count: Number.POSITIVE_INFINITY,
      zeroCount: Number.POSITIVE_INFINITY,
      negativeSpans: [],
      positiveSpans: [],
      negativeCounts: [],
      positiveCounts: [],
    });

    const subtracted = histogramFor('native_latency - native_reference');
    await expect(database.append([subtracted])).rejects.toThrow(
      'signed PromQL histogram result cannot be stored',
    );
    const asyncDifference = await engine.evaluateAsync(
      'native_latency - native_reference',
      3_000,
    );
    expect(asyncDifference).toMatchObject({
      kind: 'vector',
      samples: [
        expect.objectContaining({
          kind: 'histogram',
          histogram: expect.objectContaining({
            count: -2,
            counterResetHint: 'gauge',
          }),
        }),
      ],
    });
    const asyncProduct = await engine.evaluateAsync(
      'native_latency * scale_factor',
      3_000,
    );
    expect(asyncProduct).toMatchObject({
      kind: 'vector',
      samples: [
        expect.objectContaining({
          kind: 'histogram',
          histogram: expect.objectContaining({
            count: 20,
            positiveCounts: [2, 6],
          }),
        }),
      ],
    });
  });

  test('handles malformed and non-monotonic classic histogram buckets', async () => {
    await database.append([
      floatSample('edge_duration_seconds_bucket', 3_000, 1, { le: '-2' }),
      floatSample('edge_duration_seconds_bucket', 3_000, 3, { le: '0' }),
      floatSample('edge_duration_seconds_bucket', 3_000, 2, { le: '1' }),
      floatSample('edge_duration_seconds_bucket', 3_000, 4, { le: '+Inf' }),
      floatSample('edge_duration_seconds_bucket', 3_000, 2, { le: 'Inf' }),
      floatSample('edge_duration_seconds_bucket', 3_000, 9, { le: 'invalid' }),
      floatSample('zero_duration_seconds_bucket', 3_000, 0, { le: '1' }),
      floatSample('zero_duration_seconds_bucket', 3_000, 0, { le: '+Inf' }),
      floatSample('finite_duration_seconds_bucket', 3_000, 2, { le: '1' }),
      floatSample('finite_duration_seconds_bucket', 3_000, 3, { le: '2' }),
      floatSample('finite_duration_seconds_bucket', 3_000, 3, {
        le: 'not-a-number',
      }),
      floatSample('tiny_tolerance_seconds_bucket', 3_000, 1_000_000_000_000, {
        le: '1',
      }),
      floatSample('tiny_tolerance_seconds_bucket', 3_000, 1_000_000_000_000.5, {
        le: '2',
      }),
      floatSample('tiny_tolerance_seconds_bucket', 3_000, 1_000_000_000_000.5, {
        le: '+Inf',
      }),
      createSample({
        labels: normalizeLabels([
          { name: 'family', value: 'unnamed' },
          { name: 'le', value: '1' },
        ]),
        timestamp: 3_000,
        value: 2,
      }),
      createSample({
        labels: normalizeLabels([
          { name: 'family', value: 'unnamed' },
          { name: 'le', value: '+Inf' },
        ]),
        timestamp: 3_000,
        value: 1,
      }),
    ]);
    const engine = new PromQLQueryEngine(database);
    const annotations: string[] = [];
    const adjusted = engine.evaluate(
      'histogram_quantile(0.05, edge_duration_seconds_bucket)',
      3_000,
      {
        onAnnotation: ({ message }) => annotations.push(message),
      },
    );
    expect(adjusted).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: -2 })],
    });
    expect(
      annotations.some((message) =>
        message.includes('input to histogram_quantile needed to be fixed'),
      ),
    ).toBe(true);
    expect(
      engine.evaluate(
        'histogram_quantile(0.5, tiny_tolerance_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    const unnamedAnnotations: string[] = [];
    expect(
      engine.evaluate('histogram_quantile(0.5, {family="unnamed"})', 3_000, {
        onAnnotation: ({ message }) => unnamedAnnotations.push(message),
      }).kind,
    ).toBe('vector');
    expect(
      unnamedAnnotations.some((message) =>
        message.includes('input to histogram_quantile needed to be fixed'),
      ),
    ).toBe(true);

    const zeroCount = engine.evaluate(
      'histogram_quantile(0.5, zero_duration_seconds_bucket)',
      3_000,
    );
    expect(zeroCount.kind).toBe('vector');
    if (zeroCount.kind === 'vector') {
      expect(zeroCount.samples[0]?.value).toBeNaN();
    }
    const missingInfinity = engine.evaluate(
      'histogram_quantile(0.5, finite_duration_seconds_bucket)',
      3_000,
    );
    expect(missingInfinity.kind).toBe('vector');
    if (missingInfinity.kind === 'vector') {
      expect(missingInfinity.samples[0]?.value).toBeNaN();
    }
    expect(
      engine.evaluate(
        'histogram_fraction(0 / 0, 1, edge_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction((-1 / 0), 0, edge_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(0, (1 / 0), edge_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(1, 0, edge_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction((-1 / 0), -3, edge_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(0, 1, zero_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(0, 1, finite_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(0, 100, edge_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
  });

  test('handles classic extreme quantiles and native histogram NaN observations', async () => {
    await database.append([
      floatSample('extreme_duration_seconds_bucket', 3_000, 2, { le: '1' }),
      floatSample('extreme_duration_seconds_bucket', 3_000, 4, { le: '2' }),
      floatSample('extreme_duration_seconds_bucket', 3_000, 4, { le: '+Inf' }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'nan_native_histogram' },
        ]),
        timestamp: 3_000,
        histogram: {
          representation: 'integer',
          schema: 0,
          count: 2n,
          sum: Number.NaN,
          zeroCount: 0n,
          zeroThreshold: 0,
          positiveSpans: [{ offset: 0, length: 1 }],
          negativeSpans: [],
          positiveDeltas: [1n],
          negativeDeltas: [],
          customValues: [],
          counterResetHint: 'unknown',
        },
      }),
    ]);
    const engine = new PromQLQueryEngine(database);
    expect(
      engine.evaluate(
        'histogram_quantile(-1, extreme_duration_seconds_bucket)',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: -Infinity })],
    });
    expect(
      engine.evaluate(
        'histogram_quantile(2, extreme_duration_seconds_bucket)',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: Infinity })],
    });
    const annotations: string[] = [];
    expect(
      engine.evaluate('histogram_quantile(0.25, nan_native_histogram)', 3_000, {
        onAnnotation: ({ message }) => annotations.push(message),
      }).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.9, nan_native_histogram)', 3_000, {
        onAnnotation: ({ message }) => annotations.push(message),
      }).kind,
    ).toBe('vector');
    expect(annotations.some((message) => message.includes('skewed high'))).toBe(
      true,
    );
    expect(
      annotations.some((message) =>
        message.includes('result is NaN'),
      ),
    ).toBe(true);
  });

  test('covers native histogram interpolation and open-bucket boundaries', async () => {
    const labels = (name: string) =>
      normalizeLabels([{ name: '__name__', value: name }]);
    const positiveOnly: NativeHistogramInput = {
      representation: 'integer',
      schema: 0,
      count: 3n,
      sum: 3,
      zeroCount: 2n,
      zeroThreshold: 0.5,
      negativeSpans: [],
      positiveSpans: [{ offset: 1, length: 1 }],
      negativeDeltas: [],
      positiveDeltas: [1n],
      customValues: [],
      counterResetHint: 'unknown',
    };
    const negativeOnly: NativeHistogramInput = {
      representation: 'integer',
      schema: 0,
      count: 3n,
      sum: -3,
      zeroCount: 2n,
      zeroThreshold: 0.5,
      negativeSpans: [{ offset: 0, length: 1 }],
      positiveSpans: [],
      negativeDeltas: [1n],
      positiveDeltas: [],
      customValues: [],
      counterResetHint: 'unknown',
    };
    const customPositive: NativeHistogramInput = {
      representation: 'float',
      schema: -53,
      count: 3,
      sum: 4,
      zeroCount: 0,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 3 }],
      negativeCounts: [],
      positiveCounts: [1, 1, 1],
      customValues: [1, 2],
      counterResetHint: 'unknown',
    };
    const customNegative: NativeHistogramInput = {
      ...customPositive,
      sum: -4,
      customValues: [-2, -1],
    };
    const mismatchedCount: NativeHistogramInput = {
      ...positiveOnly,
      count: 10n,
      zeroCount: 0n,
    };
    const zeroBuckets: NativeHistogramInput = {
      representation: 'float',
      schema: 0,
      count: 1,
      sum: 2,
      zeroCount: 0,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 2 }],
      negativeCounts: [],
      positiveCounts: [0, 1],
      customValues: [],
      counterResetHint: 'unknown',
    };
    const zeroLastBucket: NativeHistogramInput = {
      ...zeroBuckets,
      positiveCounts: [1, 0],
    };
    const emptyCustom: NativeHistogramInput = {
      representation: 'float',
      schema: -53,
      count: 1,
      sum: 0,
      zeroCount: 0,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [],
      negativeCounts: [],
      positiveCounts: [],
      customValues: [],
      counterResetHint: 'unknown',
    };
    const zeroOnlyNative: NativeHistogramInput = {
      representation: 'float',
      schema: 0,
      count: 1,
      sum: 0,
      zeroCount: 1,
      zeroThreshold: 0.5,
      negativeSpans: [],
      positiveSpans: [],
      negativeCounts: [],
      positiveCounts: [],
      customValues: [],
      counterResetHint: 'unknown',
    };
    const negativeZeroNative: NativeHistogramInput = {
      representation: 'float',
      schema: 0,
      count: 2,
      sum: -1,
      zeroCount: 1,
      zeroThreshold: 0.5,
      negativeSpans: [{ offset: -1, length: 1 }],
      positiveSpans: [],
      negativeCounts: [1],
      positiveCounts: [],
      customValues: [],
      counterResetHint: 'unknown',
    };
    const zeroPopulationNative: NativeHistogramInput = {
      representation: 'float',
      schema: 0,
      count: 0,
      sum: 0,
      zeroCount: 0,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 1 }],
      negativeCounts: [],
      positiveCounts: [0],
      customValues: [],
      counterResetHint: 'unknown',
    };
    const nanNative: NativeHistogramInput = {
      representation: 'integer',
      schema: 0,
      count: 2n,
      sum: Number.NaN,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 1 }],
      negativeDeltas: [],
      positiveDeltas: [1n],
      customValues: [],
      counterResetHint: 'unknown',
    };
    const histograms: readonly [string, NativeHistogramInput][] = [
      ['positive_only_native', positiveOnly],
      ['negative_only_native', negativeOnly],
      ['custom_positive_native', customPositive],
      ['custom_negative_native', customNegative],
      ['mismatched_native', mismatchedCount],
      ['zero_buckets_native', zeroBuckets],
      ['zero_last_bucket_native', zeroLastBucket],
      ['empty_custom_native', emptyCustom],
      ['zero_only_native', zeroOnlyNative],
      ['zero_population_native', zeroPopulationNative],
      ['negative_zero_native', negativeZeroNative],
      ['nan_native_histogram', nanNative],
    ];
    await database.append(
      histograms.map(([name, histogram]) =>
        createNativeHistogramSample({
          labels: labels(name),
          timestamp: 3_000,
          histogram,
        }),
      ),
    );
    const engine = new PromQLQueryEngine(database);
    const annotations: string[] = [];

    expect(
      engine.evaluate('histogram_quantile(0.5, positive_only_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.5, negative_only_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.1, custom_negative_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.1, custom_positive_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.9, custom_positive_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.5, mismatched_native)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.5, empty_custom_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.1, zero_buckets_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.9, zero_last_bucket_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.5, zero_only_native)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.9, negative_zero_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('zero_only_native + zero_only_native', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.5, zero_population_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.95, sum(native_latency))', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.01, custom_negative_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.1, negative_only_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_stdvar(zero_population_native)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_stddev(zero_population_native)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_stdvar(custom_positive_native)', 3_000).kind,
    ).toBe('vector');

    expect(
      engine.evaluate(
        'histogram_fraction(0.2, 1.5, positive_only_native)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(1.1, 1.9, positive_only_native)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(-1.8, -1.2, negative_only_native)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(-0.9, -0.6, negative_only_native)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(0, 0.8, custom_positive_native)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction((-1 / 0), -3, custom_negative_native)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_fraction(5, 6, mismatched_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_fraction(-1, 1, zero_only_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(-1, 0.2, negative_zero_native)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_fraction(0 / 0, 1, zero_only_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_fraction(0, 1, zero_population_native)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_fraction(0, 1, sum(native_latency))', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_fraction(0, 1, nan_native_histogram)', 3_000, {
        onAnnotation: ({ message }) => annotations.push(message),
      }).kind,
    ).toBe('vector');
    expect(
      annotations.some((message) =>
        message.includes('excluded from all fractions'),
      ),
    ).toBe(true);
  });

  test('covers disjoint histogram layouts, infinite custom buckets, and counter zero extrapolation', async () => {
    const labels = (name: string, instance?: string) =>
      normalizeLabels([
        { name: '__name__', value: name },
        ...(instance === undefined
          ? []
          : [{ name: 'instance', value: instance }]),
        { name: 'job', value: 'api' },
      ]);
    const sparseHistogram = (
      offset: number,
      side: 'positive' | 'negative' = 'positive',
    ): NativeHistogramInput => ({
      representation: 'float',
      schema: 0,
      count: 1,
      sum: 1,
      zeroCount: 0,
      zeroThreshold: 0.5,
      negativeSpans: side === 'negative' ? [{ offset, length: 1 }] : [],
      negativeCounts: side === 'negative' ? [1] : [],
      positiveSpans: side === 'positive' ? [{ offset, length: 1 }] : [],
      positiveCounts: side === 'positive' ? [1] : [],
      customValues: [],
      counterResetHint: 'unknown',
    });
    const customOpenHistogram: NativeHistogramInput = {
      representation: 'float',
      schema: CUSTOM_BUCKET_SCHEMA,
      count: 3,
      sum: 1.5,
      zeroCount: 0,
      zeroThreshold: 0,
      negativeSpans: [],
      negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 3 }],
      positiveCounts: [1, 1, 1],
      customValues: [0, 1],
      counterResetHint: 'unknown',
    };
    const incompatibleCustomHistogram: NativeHistogramInput = {
      ...customOpenHistogram,
      positiveSpans: [{ offset: 0, length: 1 }],
      positiveCounts: [3],
    };
    const customPositiveOpenHistogram: NativeHistogramInput = {
      ...customOpenHistogram,
      count: 1,
      positiveSpans: [{ offset: 0, length: 1 }],
      positiveCounts: [1],
      customValues: [1],
    };
    const customNegativeNanHistogram: NativeHistogramInput = {
      ...customOpenHistogram,
      count: 2,
      sum: Number.NaN,
      positiveSpans: [{ offset: 0, length: 2 }],
      positiveCounts: [1, 0],
      customValues: [-2],
    };
    const zeroBoundaryHistogram: NativeHistogramInput = {
      representation: 'float',
      schema: 0,
      count: 2,
      sum: Number.NaN,
      zeroCount: 0,
      zeroThreshold: 0,
      negativeSpans: [{ offset: 0, length: 1 }],
      negativeCounts: [1],
      positiveSpans: [],
      positiveCounts: [],
      customValues: [],
      counterResetHint: 'unknown',
    };
    await database.append([
      createNativeHistogramSample({
        labels: labels('disjoint_histogram', 'left'),
        timestamp: 3_000,
        histogram: sparseHistogram(0),
      }),
      createNativeHistogramSample({
        labels: labels('disjoint_histogram', 'right'),
        timestamp: 3_000,
        histogram: sparseHistogram(1),
      }),
      createNativeHistogramSample({
        labels: labels('disjoint_negative_histogram', 'left'),
        timestamp: 3_000,
        histogram: sparseHistogram(0, 'negative'),
      }),
      createNativeHistogramSample({
        labels: labels('disjoint_negative_histogram', 'right'),
        timestamp: 3_000,
        histogram: sparseHistogram(1, 'negative'),
      }),
      createNativeHistogramSample({
        labels: labels('layout_change_histogram'),
        timestamp: 1_000,
        histogram: sparseHistogram(0),
      }),
      createNativeHistogramSample({
        labels: labels('layout_change_histogram'),
        timestamp: 3_000,
        histogram: incompatibleCustomHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('custom_open_histogram'),
        timestamp: 3_000,
        histogram: customOpenHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('custom_positive_open_histogram'),
        timestamp: 3_000,
        histogram: customPositiveOpenHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('custom_negative_nan_histogram'),
        timestamp: 3_000,
        histogram: customNegativeNanHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('zero_boundary_histogram'),
        timestamp: 3_000,
        histogram: zeroBoundaryHistogram,
      }),
      floatSample('zero_extrapolation_counter', 1_000, 5),
      floatSample('zero_extrapolation_counter', 3_000, 55),
    ]);
    const engine = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });

    const merged = engine.evaluate('sum by(job) (disjoint_histogram)', 3_000);
    expect(merged).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('sum by(job) (disjoint_negative_histogram)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('changes(layout_change_histogram[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(
      engine.evaluate('resets(layout_change_histogram[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(
      engine.evaluate('histogram_quantile(0.1, custom_open_histogram)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });
    expect(
      engine.evaluate('histogram_quantile(0.9, custom_open_histogram)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      engine.evaluate(
        'histogram_quantile(0.1, custom_positive_open_histogram)',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0.1 })],
    });
    const customNanAnnotations: string[] = [];
    expect(
      engine.evaluate(
        'histogram_quantile(0.1, custom_negative_nan_histogram)',
        3_000,
        {
          onAnnotation: ({ message }) => customNanAnnotations.push(message),
        },
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: -2 })],
    });
    expect(
      customNanAnnotations.some((message) => message.includes('skewed high')),
    ).toBe(true);
    expect(
      engine.evaluate(
        'histogram_quantile(0.1, zero_boundary_histogram)',
        3_000,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
    expect(
      engine.evaluate(
        'histogram_fraction(-0.5, 0.5, custom_open_histogram)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_fraction(0.01, 0.4, request_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('delta(layout_change_histogram[5m])', 3_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      engine.evaluate('increase(zero_extrapolation_counter[3s])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: expect.any(Number) })],
    });
  });

  test('evaluates native histogram range functions and counter resets', async () => {
    const labels = (name: string) =>
      normalizeLabels([
        { name: '__name__', value: name },
        { name: 'job', value: 'api' },
      ]);
    const growing = (
      count: bigint,
      sum: number,
      zeroCount: bigint,
      positiveDeltas: readonly bigint[],
      counterResetHint: 'unknown' | 'reset' | 'no-reset' | 'gauge' = 'unknown',
    ) =>
      ({
        ...nativeHistogram,
        count,
        sum,
        zeroCount,
        positiveDeltas,
        counterResetHint,
      }) satisfies NativeHistogramInput;
    await database.append([
      createNativeHistogramSample({
        labels: labels('native_counter'),
        timestamp: 1_000,
        startTimestamp: 500,
        histogram: growing(12n, 4, 2n, [2n, 3n]),
      }),
      createNativeHistogramSample({
        labels: labels('native_counter'),
        timestamp: 3_000,
        startTimestamp: 500,
        histogram: growing(13n, 5, 2n, [2n, 4n]),
      }),
      createNativeHistogramSample({
        labels: labels('native_reset'),
        timestamp: 1_000,
        histogram: growing(13n, 5, 2n, [2n, 4n]),
      }),
      createNativeHistogramSample({
        labels: labels('native_reset'),
        timestamp: 3_000,
        histogram: growing(8n, 2, 1n, [1n, 2n], 'reset'),
      }),
      createNativeHistogramSample({
        labels: labels('gauge_transition'),
        timestamp: 1_000,
        histogram: growing(12n, 4, 2n, [2n, 3n], 'gauge'),
      }),
      createNativeHistogramSample({
        labels: labels('gauge_transition'),
        timestamp: 3_000,
        histogram: growing(13n, 5, 2n, [2n, 4n]),
      }),
      createNativeHistogramSample({
        labels: labels('no_reset_hint'),
        timestamp: 1_000,
        histogram: growing(12n, 4, 2n, [2n, 3n]),
      }),
      createNativeHistogramSample({
        labels: labels('no_reset_hint'),
        timestamp: 3_000,
        histogram: growing(13n, 5, 2n, [2n, 4n], 'no-reset'),
      }),
      createNativeHistogramSample({
        labels: labels('count_decrease'),
        timestamp: 1_000,
        histogram: growing(13n, 5, 3n, [2n, 3n]),
      }),
      createNativeHistogramSample({
        labels: labels('count_decrease'),
        timestamp: 3_000,
        histogram: growing(12n, 4, 2n, [2n, 3n]),
      }),
      createNativeHistogramSample({
        labels: labels('bucket_decrease'),
        timestamp: 1_000,
        histogram: growing(12n, 4, 2n, [2n, 3n]),
      }),
      createNativeHistogramSample({
        labels: labels('bucket_decrease'),
        timestamp: 3_000,
        histogram: growing(12n, 4, 3n, [2n, 2n]),
      }),
    ]);
    const engine = new PromQLQueryEngine(database, {
      useStartTimestamps: true,
    });
    const increased = engine.evaluate('increase(native_counter[5m])', 3_000);
    expect(increased).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    if (
      increased.kind === 'vector' &&
      increased.samples[0]?.kind === 'histogram'
    ) {
      expect(increased.samples[0].histogram.count).toBe(1.5);
    }
    const rate = engine.evaluate('rate(native_counter[5m])', 3_000);
    expect(rate).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    const delta = engine.evaluate('delta(native_counter[5m])', 3_000);
    expect(delta).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    const resets = engine.evaluate('resets(native_counter[5m])', 3_000);
    expect(resets).toMatchObject({ kind: 'vector', samples: [{ value: 0 }] });
    const resetIncrease = engine.evaluate('increase(native_reset[5m])', 3_000);
    expect(resetIncrease).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    if (
      resetIncrease.kind === 'vector' &&
      resetIncrease.samples[0]?.kind === 'histogram'
    ) {
      expect(resetIncrease.samples[0].histogram.count).toBe(12);
    }
    expect(engine.evaluate('resets(gauge_transition[5m])', 3_000))
      .toMatchObject({
      kind: 'vector', samples: [{ value: 0 }],
    });
    for (const name of ['count_decrease', 'bucket_decrease']) {
      expect(engine.evaluate(`resets(${name}[5m])`, 3_000)).toMatchObject({
        kind: 'vector',
        samples: [{ value: 1 }],
      });
    }
    expect(engine.evaluate('resets(no_reset_hint[5m])', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 0 }],
    });
    expect(
      engine.evaluate('histogram_quantile(0.5, native_counter)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_fraction(0, 1, native_counter)', 3_000).kind,
    ).toBe('vector');
    expect(engine.evaluate('stdvar(native_counter)', 3_000).kind).toBe(
      'vector',
    );
    expect(
      engine.evaluate('rate(native_counter[5m] smoothed)', 3_000).kind,
    ).toBe('vector');
  });

  test('uses start timestamps for short histogram increases and recognizes histogram range changes', async () => {
    await database.close();
    database = await TimeSeriesDatabase.open({
      directory,
      storeStartTimestamps: true,
    });
    const labels = (name: string) =>
      normalizeLabels([{ name: '__name__', value: name }]);
    const virtualStandard = (sum: number) => ({
      ...nativeHistogram,
      sum,
      counterResetHint: 'unknown' as const,
    });
    const customHistogram: NativeHistogramInput = {
      representation: 'integer',
      schema: -53,
      count: 3n,
      sum: 1.5,
      zeroCount: 0n,
      zeroThreshold: 0,
      positiveSpans: [{ offset: 0, length: 3 }],
      negativeSpans: [],
      positiveDeltas: [1n, 0n, 0n],
      negativeDeltas: [],
      customValues: [0.5, 1],
      counterResetHint: 'unknown',
    };
    const customCounterHistogram = (
      counterResetHint: 'unknown' | 'reset',
    ): NativeHistogramInput => ({
      ...customHistogram,
      counterResetHint,
    });
    await database.append([
      createNativeHistogramSample({
        labels: labels('virtual_standard'),
        timestamp: 3_000,
        startTimestamp: 1_500,
        histogram: virtualStandard(4),
      }),
      createNativeHistogramSample({
        labels: labels('virtual_custom'),
        timestamp: 3_000,
        startTimestamp: 1_500,
        histogram: customHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('custom_counter_reset'),
        timestamp: 1_000,
        histogram: customCounterHistogram('unknown'),
      }),
      createNativeHistogramSample({
        labels: labels('custom_counter_reset'),
        timestamp: 3_000,
        histogram: customCounterHistogram('reset'),
      }),
      createNativeHistogramSample({
        labels: labels('reset_histogram'),
        timestamp: 2_000,
        startTimestamp: 1_000,
        histogram: virtualStandard(2),
      }),
      createNativeHistogramSample({
        labels: labels('reset_histogram'),
        timestamp: 3_000,
        startTimestamp: 2_000,
        histogram: virtualStandard(3),
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_histogram'),
        timestamp: 1_000,
        histogram: virtualStandard(2),
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_histogram'),
        timestamp: 3_000,
        histogram: virtualStandard(4),
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_gauge_histogram'),
        timestamp: 1_000,
        histogram: { ...virtualStandard(2), counterResetHint: 'gauge' },
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_gauge_histogram'),
        timestamp: 3_000,
        histogram: { ...virtualStandard(4), counterResetHint: 'gauge' },
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_reset_histogram'),
        timestamp: 1_000,
        histogram: virtualStandard(2),
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_reset_histogram'),
        timestamp: 3_000,
        histogram: { ...virtualStandard(4), counterResetHint: 'reset' },
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_incompatible'),
        timestamp: 1_000,
        histogram: virtualStandard(2),
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_incompatible'),
        timestamp: 3_000,
        histogram: customHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_custom_histogram'),
        timestamp: 1_000,
        histogram: customHistogram,
      }),
      createNativeHistogramSample({
        labels: labels('smoothed_custom_histogram'),
        timestamp: 3_000,
        histogram: {
          ...customHistogram,
          count: 5n,
          sum: 2,
          positiveDeltas: [1n, 1n, 0n],
        },
      }),
    ]);
    const engine = new PromQLQueryEngine(database, {
      useStartTimestamps: true,
    });

    const standardIncrease = engine.evaluate(
      'increase(virtual_standard[2s])',
      3_000,
    );
    expect(standardIncrease).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    if (
      standardIncrease.kind === 'vector' &&
      standardIncrease.samples[0]?.kind === 'histogram'
    ) {
      expect(standardIncrease.samples[0].histogram.count).toBeGreaterThan(0);
    }
    expect(
      engine.evaluate('increase(virtual_custom[2s])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('increase(custom_counter_reset[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(engine.evaluate('resets(reset_histogram[2s])', 3_000)).toMatchObject(
      {
        kind: 'vector',
        samples: [expect.objectContaining({ value: 1 })],
      },
    );
    expect(
      engine.evaluate('changes(reset_histogram[2s])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 1 })],
    });
    expect(
      engine.evaluate('delta(smoothed_histogram[1s] smoothed)', 2_500),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('delta(smoothed_gauge_histogram[1s] smoothed)', 2_500),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('increase(smoothed_reset_histogram[1s] smoothed)', 2_500),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      engine.evaluate('smoothed_incompatible smoothed', 2_000),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      engine.evaluate('delta(smoothed_custom_histogram[1s] smoothed)', 2_500),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
  });

  test('covers traced entry points, vector comparisons, long-label hashing, and histogram arithmetic', async () => {
    const longMetric = 'x'.repeat(26);
    await database.append([
      floatSample('up', 3_000, 1),
      floatSample('x', 3_000, 1),
      floatSample(longMetric, 3_000, 1),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'native_latency' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      floatSample('variance_metric', 1_000, 1e308),
      floatSample('variance_metric', 2_000, -1e308),
      floatSample('variance_metric', 3_000, 1e308),
    ]);
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
      enableQueryCost: true,
    });
    expect(experimental.evaluate('limit_ratio(1, x)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [{ value: 1 }],
    });
    expect(
      experimental.evaluate(`limit_ratio(1, ${longMetric})`, 3_000),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 1 }] });
    for (const query of [
      'up == 1',
      'up != 0',
      'up > 0',
      'up < 2',
      'up >= 1',
      'up <= 1',
    ]) {
      expect(experimental.evaluate(query, 3_000), query).toMatchObject({
        kind: 'vector',
        samples: [expect.anything()],
      });
    }
    expect(
      experimental.evaluate('stdvar_over_time(variance_metric[5s])', 3_000)
        .kind,
    ).toBe('vector');

    expect(experimental.evaluate('native_latency * 2', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(experimental.evaluate('2 * native_latency', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(experimental.evaluate('native_latency / 2', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(experimental.evaluate('native_latency </ 2', 3_000).kind).toBe(
      'vector',
    );
    expect(experimental.evaluate('native_latency >/ 2', 3_000).kind).toBe(
      'vector',
    );
    const histogramAnnotations: string[] = [];
    experimental.evaluate('2 + native_latency', 3_000, {
      onAnnotation: ({ message }) => histogramAnnotations.push(message),
    });
    experimental.evaluate('2 / native_latency', 3_000, {
      onAnnotation: ({ message }) => histogramAnnotations.push(message),
    });
    expect(
      experimental.evaluate('native_latency * (1 / 0)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ kind: 'histogram' })],
    });
    expect(
      histogramAnnotations.some((message) =>
        message.includes('histogram on the left side'),
      ),
    ).toBe(true);

    const spans: string[] = [];
    const logEntries: unknown[] = [];
    const tracingManager = {
      enabled: true,
      getActiveSpanContext: () => ({ traceID: 'trace-id', spanID: 'span-id' }),
      withSpanSync: (
        _name: string,
        _options: unknown,
        work: (span: undefined) => unknown,
      ) => {
        spans.push(_name);
        return work(undefined);
      },
      withSpan: async (
        _name: string,
        _options: unknown,
        work: (span: undefined) => unknown,
      ) => {
        spans.push(_name);
        return await work(undefined);
      },
    } as unknown as NonNullable<PromQLQueryEngineOptions['tracingManager']>;
    const traced = new PromQLQueryEngine(database, {
      tracingManager,
      queryLogger: { log: (entry) => logEntries.push(entry) },
    });
    expect(traced.evaluate(parsePromQL('up'), 3_000).kind).toBe('vector');
    await traced.evaluateAsync('up', 3_000);
    expect(
      traced.evaluateRange(parsePromQL('up'), 3_000, 3_000, 1_000).series,
    ).toHaveLength(1);
    await traced.evaluateRangeAsync('up', 3_000, 3_000, 1_000);
    expect(spans).toEqual([
      'prometheus.query',
      'prometheus.query',
      'prometheus.query_range',
      'prometheus.query_range',
    ]);
    expect(logEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ traceID: 'trace-id', spanID: 'span-id' }),
      ]),
    );

    await expect(
      experimental.estimateQueryCostAsync('-info(up)', 3_000),
    ).resolves.toMatchObject({
      warnings: [
        'The estimate omits runtime-dependent reads performed by info().',
      ],
    });
    await expect(
      experimental.estimateQueryCostAsync(
        'sum_over_time((info(up))[1s:1s])',
        3_000,
      ),
    ).resolves.toMatchObject({
      warnings: [
        'The estimate omits runtime-dependent reads performed by info().',
      ],
    });
  });

  test('rejects duplicate range outputs from queryable implementations', async () => {
    const duplicateLabels = normalizeLabels([
      { name: '__name__', value: 'duplicate_output' },
      { name: 'instance', value: 'one' },
    ]);
    const duplicateSamples = [
      createSample({ labels: duplicateLabels, timestamp: 3_000, value: 1 }),
      createSample({ labels: duplicateLabels, timestamp: 3_000, value: 2 }),
    ];
    const duplicateSeries = duplicateSamples.map((sample) => ({
      labels: duplicateLabels,
      samples: [sample],
    }));
    const storage = {
      selectInstant: () => duplicateSamples,
      selectRange: () => duplicateSeries,
      selectSeries: () => [],
      labelNames: () => [],
      labelValues: () => [],
    } as unknown as TimeSeriesDatabase;
    const duplicateEngine = new PromQLQueryEngine(storage);
    expect(() => duplicateEngine.evaluate('duplicate_output', 3_000)).toThrow(
      'vector cannot contain metrics with the same labelset',
    );
    expect(() =>
      duplicateEngine.evaluateRange('duplicate_output', 3_000, 3_000, 1_000),
    ).toThrow('vector cannot contain metrics with the same labelset');
    expect(() =>
      duplicateEngine.evaluateRange(
        'duplicate_output[1s]',
        3_000,
        3_000,
        1_000,
      ),
    ).toThrow('vector cannot contain metrics with the same labelset');
    const nativeEngine = new PromQLQueryEngine(database);
    await database.append([
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'native_latency' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
    ]);
    expect(
      nativeEngine.evaluateRange('native_latency', 3_000, 3_000, 1_000).series,
    ).toMatchObject([
      expect.objectContaining({
        samples: [expect.objectContaining({ kind: 'histogram' })],
      }),
    ]);
  });

  test('covers optional PromQL query context and selector paths', async () => {
    const engine = new PromQLQueryEngine(database);
    expect(engine).toBeDefined();
    const experimental = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    await database.append([
      floatSample('up', 3_000, 1, { job: 'api', instance: 'one' }),
    ]);
    const context = (storage?: unknown) => ({
      start: 1_000,
      end: 3_000,
      step: 1_000,
      queryStart: 1_000,
      queryEnd: 3_000,
      checkTimeout: () => undefined,
      ...(storage === undefined ? {} : { storage }),
      lookbackDeltaMs: 300_000,
      useStartTimestamps: false,
      annotations: new Set<string>(),
      budget: { samples: 0, peakSamples: 0, subqueryEvaluations: 0 },
    });
    const evaluateExpression = (query: string, storage?: unknown) =>
      (experimental as any).runtime.metricNameFinalization.evaluateExpression(
        parsePromQL(query),
        3_000,
        context(storage),
      );

    expect(evaluateExpression('up').kind).toBe('vector');
    expect(evaluateExpression('up[5m]').kind).toBe('matrix');
    expect(evaluateExpression('up smoothed').kind).toBe('vector');
    expect(evaluateExpression('count_over_time(up[5m])').kind).toBe('vector');
    expect(evaluateExpression('absent_over_time(up[5m])').kind).toBe('vector');
    expect(evaluateExpression('timestamp(up)').kind).toBe('vector');
    expect(evaluateExpression('info(up, {__name__="target_info"})').kind).toBe(
      'vector',
    );
    expect(
      (experimental as any).runtime.subqueries.resolveAtTimestamp(
        { kind: 'end' },
        2_000,
        context(),
      ),
    ).toBe(3_000);
    expect(
      (experimental as any).runtime.options.resolveLookbackDeltaMs({
        lookbackDeltaMs: 1_000,
      }),
    ).toBe(1_000);
    expect(
      (experimental as any).runtime.queryCost.collectSelectorRanges(
        parsePromQL('up @ end()'),
        1_000,
        3_000,
      )[0],
    ).toMatchObject({ start: -297_000, end: 3_000 });

    const boundaryStorage = {
      selectRange: () => [
        {
          labels: normalizeLabels([
            { name: '__name__', value: 'boundary_metric' },
          ]),
          samples: [floatSample('boundary_metric', 2_000, 1)],
        },
      ],
    };
    expect(evaluateExpression('up[1s]', boundaryStorage).series).toEqual([]);
    expect(
      evaluateExpression('count_over_time(up[1s])', boundaryStorage).samples,
    ).toEqual([]);
    expect(
      evaluateExpression('absent_over_time(up[1s])', boundaryStorage).samples,
    ).toHaveLength(1);

    const estimateStorage = {
      selectRange: () => [
        { labels: [], samples: [] },
        { labels: [], samples: [floatSample('estimate_metric', 1_000, 1)] },
      ],
    };
    const estimate = (
      experimental as any
    ).runtime.queryCost.estimateFromSelectedSamples(
      estimateStorage,
      [
        { matchers: [], start: 0, end: 1_000, instantSamplesPerEvaluation: 1 },
        { matchers: [], start: 0, end: 1_000 },
      ],
      { checkTimeout: () => undefined },
    );
    expect(estimate.seriesTouched).toBe(4);

    const cancelled = {
      aborted: true,
      reason: undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    } as unknown as AbortSignal;
    await expect(
      (experimental as any).runtime.queryPreparation.prepareQueryable(
        parsePromQL('up'),
        3_000,
        3_000,
        1_000,
        'timeout',
        300_000,
        cancelled,
      ),
    ).rejects.toThrow('Query was cancelled');

    const costedWithoutCostMetrics = new PromQLQueryEngine(database, {
      enablePerStepStats: true,
    });
    expect(
      costedWithoutCostMetrics.evaluate('up', 3_000, {
        includeQueryStats: true,
      }).kind,
    ).toBe('vector');
    expect(
      costedWithoutCostMetrics.evaluateRange(
        parsePromQL('up'),
        3_000,
        3_000,
        1_000,
        {
          includeQueryStats: true,
        },
      ).series,
    ).toHaveLength(1);
    expect(() =>
      costedWithoutCostMetrics.evaluate('1 + "bad"', 3_000, {
        includeQueryStats: true,
        onQueryStats: () => undefined,
      }),
    ).toThrow();
    expect(() =>
      costedWithoutCostMetrics.evaluateRange('1 + "bad"', 3_000, 3_000, 1_000, {
        includeQueryStats: true,
        onQueryStats: () => undefined,
      }),
    ).toThrow();
    const costEngine = new PromQLQueryEngine(database, {
      enableQueryCost: true,
    });
    expect(
      costEngine.evaluate('up', 3_000, {
        maxSeries: 0,
        maxSamplesRead: 0,
        signal: new AbortController().signal,
      }).kind,
    ).toBe('vector');
    expect(
      costEngine.evaluateRange('up', 3_000, 3_000, 1_000, {
        signal: new AbortController().signal,
        onAnnotation: () => undefined,
      }).series,
    ).toHaveLength(1);
    await costEngine.estimateQueryCostAsync('up', 3_000, 3_000, 0, {
      signal: new AbortController().signal,
    });
    await costEngine.estimateQueryCostAsync('info(up, {job="api"})', 3_000);

    const spans: string[] = [];
    const tracingManager = {
      enabled: true,
      withSpanSync: (
        name: string,
        _options: unknown,
        work: (span: undefined) => unknown,
      ) => {
        spans.push(name);
        return work(undefined);
      },
      withSpan: async (
        name: string,
        _options: unknown,
        work: (span: undefined) => unknown,
      ) => {
        spans.push(name);
        return await work(undefined);
      },
    } as unknown as NonNullable<PromQLQueryEngineOptions['tracingManager']>;
    const traced = new PromQLQueryEngine(database, { tracingManager });
    traced.evaluate('up', 3_000);
    traced.evaluate(parsePromQL('up'), 3_000);
    traced.evaluateRange('up', 3_000, 3_000, 1_000);
    traced.evaluateRange(parsePromQL('up'), 3_000, 3_000, 1_000);
    await traced.evaluateAsync('up', 3_000);
    await traced.evaluateAsync(parsePromQL('up'), 3_000);
    await traced.evaluateRangeAsync('up', 3_000, 3_000, 1_000);
    await traced.evaluateRangeAsync(parsePromQL('up'), 3_000, 3_000, 1_000);
    expect(spans).toHaveLength(8);
  });

  test('covers numeric, histogram, and delayed-name PromQL branches', async () => {
    const mixedSmoothedLabels = normalizeLabels([
      { name: '__name__', value: 'mixed_smoothed_reverse' },
      { name: 'job', value: 'api' },
    ]);
    const equalHistogramLabels = normalizeLabels([
      { name: '__name__', value: 'same_histogram_changes' },
    ]);
    await database.append([
      floatSample('up', 3_000, 1, { job: 'api', instance: 'one' }),
      floatSample('down', 3_000, 0, { job: 'api', instance: 'one' }),
      floatSample('temperature_celsius', 3_000, 2, {
        job: 'api',
        room: 'living',
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 1, {
        job: 'api',
        le: '0.1',
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 3, {
        job: 'api',
        le: '0.5',
      }),
      floatSample('request_duration_seconds_bucket', 3_000, 4, {
        job: 'api',
        le: '+Inf',
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'native_latency' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: equalHistogramLabels,
        timestamp: 1_000,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: equalHistogramLabels,
        timestamp: 3_000,
        histogram: nativeHistogram,
      }),
      createNativeHistogramSample({
        labels: mixedSmoothedLabels,
        timestamp: 1_000,
        histogram: nativeHistogram,
      }),
      floatSample('mixed_smoothed_reverse', 3_000, 2, { job: 'api' }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'custom_quantile' },
          { name: 'job', value: 'api' },
        ]),
        timestamp: 3_000,
        histogram: {
          representation: 'float',
          schema: CUSTOM_BUCKET_SCHEMA,
          count: 3,
          sum: 1.5,
          zeroCount: 0,
          zeroThreshold: 0,
          negativeSpans: [],
          negativeCounts: [],
          positiveSpans: [{ offset: 0, length: 3 }],
          positiveCounts: [1, 1, 1],
          customValues: [0.5, 1],
          counterResetHint: 'unknown',
        },
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'custom_nan_quantile' },
        ]),
        timestamp: 3_000,
        histogram: {
          representation: 'float',
          schema: CUSTOM_BUCKET_SCHEMA,
          count: 4,
          sum: Number.NaN,
          zeroCount: 0,
          zeroThreshold: 0,
          negativeSpans: [],
          negativeCounts: [],
          positiveSpans: [{ offset: 0, length: 3 }],
          positiveCounts: [1, 1, 1],
          customValues: [0.5, 1],
          counterResetHint: 'unknown',
        },
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'custom_nan_open_quantile' },
        ]),
        timestamp: 3_000,
        histogram: {
          representation: 'float',
          schema: CUSTOM_BUCKET_SCHEMA,
          count: 5,
          sum: Number.NaN,
          zeroCount: 0,
          zeroThreshold: 0,
          negativeSpans: [],
          negativeCounts: [],
          positiveSpans: [{ offset: 0, length: 3 }],
          positiveCounts: [0, 0, 4],
          customValues: [0.5, 1],
          counterResetHint: 'unknown',
        },
      }),
    ]);
    const engine = new PromQLQueryEngine(database, {
      enableExperimentalFunctions: true,
    });
    expect(engine.evaluate('+2', 3_000)).toEqual({ kind: 'scalar', value: 2 });
    expect(engine.evaluate('max_of(5, 2)', 3_000)).toEqual({
      kind: 'scalar',
      value: 5,
    });
    expect(engine.evaluate('min_of(2, 5)', 3_000)).toEqual({
      kind: 'scalar',
      value: 2,
    });
    expect(engine.evaluate('up == up', 3_000).kind).toBe('vector');
    expect(engine.evaluate('up == bool up', 3_000).kind).toBe('vector');
    expect(engine.evaluate('up </ down', 3_000).kind).toBe('vector');
    expect(engine.evaluate('up </ on(job) native_latency', 3_000).kind).toBe(
      'vector',
    );
    expect(engine.evaluate('1 < bool up', 3_000).kind).toBe('vector');
    expect(engine.evaluate('0 < up', 3_000).kind).toBe('vector');
    expect(
      engine.evaluate('native_latency + on(job) custom_quantile', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(engine.evaluate('native_latency </ (0 / 0)', 3_000)).toMatchObject({
      kind: 'vector',
      samples: [],
    });
    expect(
      engine.evaluate('histogram_quantile(0.4, custom_quantile)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.9, custom_quantile)', 3_000).kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.4, custom_nan_quantile)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate('histogram_quantile(0.9, custom_nan_quantile)', 3_000)
        .kind,
    ).toBe('vector');
    expect(
      engine.evaluate(
        'histogram_quantile(0.75, custom_nan_open_quantile)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(engine.evaluate('mixed_smoothed_reverse smoothed', 2_000).kind).toBe(
      'vector',
    );
    expect(
      engine.evaluate('changes(same_histogram_changes[5m] anchored)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });
    expect(
      engine.evaluate('resets(same_histogram_changes[5m] anchored)', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });

    const delayed = new PromQLQueryEngine(database, {
      enableDelayedNameRemoval: true,
      enableExperimentalFunctions: true,
    });
    expect(
      delayed.evaluate('temperature_celsius == temperature_celsius', 3_000)
        .kind,
    ).toBe('vector');
    expect(delayed.evaluate('temperature_celsius + 1', 3_000).kind).toBe(
      'vector',
    );
    expect(delayed.evaluate('+temperature_celsius', 3_000).kind).toBe('vector');
    expect(delayed.evaluate('-temperature_celsius', 3_000).kind).toBe('vector');
    expect(
      delayed.evaluate('histogram_count(native_latency)', 3_000).kind,
    ).toBe('vector');
    expect(delayed.evaluate('year(up)', 3_000).kind).toBe('vector');
    expect(
      delayed.evaluate('histogram_fraction(0, 1, native_latency)', 3_000).kind,
    ).toBe('vector');
    expect(
      delayed.evaluate(
        'histogram_fraction(0, 1, request_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      delayed.evaluate(
        'histogram_quantile(0.5, request_duration_seconds_bucket)',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(delayed.evaluate('native_latency smoothed', 3_000).kind).toBe(
      'vector',
    );
    expect(
      delayed.evaluate(
        'label_replace(up + 1, "team", "$1", "job", "(.*)")',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      delayed.evaluate(
        'label_replace(up, "__name__", "renamed", "job", "(.*)")',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      delayed.evaluate(
        'label_join(up + 1, "joined", "_", "job", "instance")',
        3_000,
      ).kind,
    ).toBe('vector');
    expect(
      delayed.evaluate(
        'label_join(up, "__name__", "_", "job", "instance")',
        3_000,
      ).kind,
    ).toBe('vector');

    const nativeRange = engine.evaluateRange(
      'native_latency',
      3_000,
      3_000,
      1_000,
    );
    expect(nativeRange.series).toMatchObject([
      expect.objectContaining({
        samples: [expect.objectContaining({ kind: 'histogram' })],
      }),
    ]);
    expect(
      engine.evaluateRange('native_latency[5m]', 3_000, 3_000, 1_000).series,
    ).toMatchObject([
      expect.objectContaining({
        samples: [expect.objectContaining({ kind: 'histogram' })],
      }),
    ]);

    const binaryAnnotations: string[] = [];
    const binaryContext = {
      annotations: new Set<string>(),
      onAnnotation: ({ message }: { message: string }) =>
        binaryAnnotations.push(message),
    };
    const matching = { mode: 'on', labels: ['job'] };
    const matchingLeftLabels = normalizeLabels([
      { name: '__name__', value: 'matching_float' },
      { name: 'job', value: 'api' },
    ]);
    const matchingRightLabels = normalizeLabels([
      { name: '__name__', value: 'matching_histogram' },
      { name: 'job', value: 'api' },
    ]);
    const explicitFloatVector = {
      kind: 'vector',
      samples: [{ labels: matchingLeftLabels, timestamp: 3_000, value: 1 }],
    };
    const explicitNaNFloatVector = {
      kind: 'vector',
      samples: [
        { labels: matchingLeftLabels, timestamp: 3_000, value: Number.NaN },
      ],
    };
    const explicitHistogramVector = {
      kind: 'vector',
      samples: [
        createNativeHistogramSample({
          labels: matchingRightLabels,
          timestamp: 3_000,
          histogram: nativeHistogram,
        }),
      ],
    };
    const explicitCustomHistogramVector = {
      kind: 'vector',
      samples: [
        createNativeHistogramSample({
          labels: matchingRightLabels,
          timestamp: 3_000,
          histogram: {
            representation: 'float',
            schema: CUSTOM_BUCKET_SCHEMA,
            count: 3,
            sum: 1.5,
            zeroCount: 0,
            zeroThreshold: 0,
            negativeSpans: [],
            negativeCounts: [],
            positiveSpans: [{ offset: 0, length: 3 }],
            positiveCounts: [1, 1, 1],
            customValues: [0.5, 1],
            counterResetHint: 'unknown',
          },
        }),
      ],
    };
    expect(
      (engine as any).runtime.binaryEvaluation.evaluateBinary(
        '</',
        false,
        explicitFloatVector,
        explicitHistogramVector,
        3_000,
        binaryContext,
        matching,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      (engine as any).runtime.binaryEvaluation.evaluateBinary(
        '</',
        false,
        explicitHistogramVector,
        explicitNaNFloatVector,
        3_000,
        binaryContext,
        matching,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      (engine as any).runtime.binaryEvaluation.evaluateBinary(
        '+',
        false,
        explicitHistogramVector,
        explicitCustomHistogramVector,
        3_000,
        binaryContext,
        matching,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      binaryAnnotations.some((message) =>
        message.includes('trimming requires the histogram on the left'),
      ),
    ).toBe(true);
    expect(
      binaryAnnotations.some((message) =>
        message.includes('bucket layouts are incompatible'),
      ),
    ).toBe(true);

    await database.append([
      floatSample('same_float_changes', 1_000, 5),
      floatSample('same_float_changes', 3_000, 5),
      floatSample('missing_metric_name', 1_000, 1, { job: 'api' }),
      floatSample('missing_metric_name', 3_000, 2, { job: 'api' }),
      floatSample('typed_gauge', 1_000, 1, { __type__: 'gauge' }),
      floatSample('typed_gauge', 3_000, 2, { __type__: 'gauge' }),
      floatSample('typed_counter_total', 1_000, 1, { __type__: 'counter' }),
      floatSample('typed_counter_total', 3_000, 2, { __type__: 'counter' }),
    ]);
    const typedEngine = new PromQLQueryEngine(database, {
      enableTypeAndUnitLabels: true,
    });
    const metricTypeAnnotations: string[] = [];
    typedEngine.evaluate('rate(typed_gauge[5m])', 3_000, {
      onAnnotation: ({ message }) => metricTypeAnnotations.push(message),
    });
    expect(
      metricTypeAnnotations.some((message) =>
        message.includes('__type__ is "gauge"'),
      ),
    ).toBe(true);
    expect(
      typedEngine.evaluate('rate(typed_counter_total[5m])', 3_000).kind,
    ).toBe('vector');
    expect(engine.evaluate('rate({job="api"}[5m])', 3_000).kind).toBe('vector');
    expect(
      engine.evaluate('changes(same_float_changes[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });
    expect(
      engine.evaluate('resets(same_float_changes[5m])', 3_000),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ value: 0 })],
    });
    const unnamedLabels = normalizeLabels([{ name: 'job', value: 'api' }]);
    const unnamedStorage = {
      selectRange: () => [
        {
          labels: unnamedLabels,
          samples: [
            createSample({ labels: unnamedLabels, timestamp: 1_000, value: 1 }),
            createSample({ labels: unnamedLabels, timestamp: 3_000, value: 2 }),
          ],
        },
      ],
    };
    const unnamedContext = {
      start: 3_000,
      end: 3_000,
      step: 0,
      queryStart: 3_000,
      queryEnd: 3_000,
      checkTimeout: () => undefined,
      storage: unnamedStorage,
      lookbackDeltaMs: 300_000,
      useStartTimestamps: false,
      annotations: new Set<string>(),
      budget: { samples: 0, peakSamples: 0, subqueryEvaluations: 0 },
    };
    expect(
      (engine as any).runtime.metricNameFinalization.evaluateExpression(
        parsePromQL('rate({job="api"}[5m])'),
        3_000,
        unnamedContext,
      ).kind,
    ).toBe('vector');
    const infiniteBucketLabels = (le: string) =>
      normalizeLabels([
        { name: '__name__', value: 'quantile_infinite_bucket' },
        { name: 'le', value: le },
      ]);
    const infiniteBucketVector = {
      kind: 'vector',
      samples: [
        {
          labels: infiniteBucketLabels('0.5'),
          timestamp: 3_000,
          value: Number.NaN,
        },
        {
          labels: infiniteBucketLabels('+Inf'),
          timestamp: 3_000,
          value: Infinity,
        },
      ],
    };
    const quantileContext = { annotations: new Set<string>() };
    const quantile = (value: number) =>
      (engine as any).runtime.histogramQuantile.histogramQuantile(
        [{ kind: 'scalar', value }, infiniteBucketVector],
        3_000,
        quantileContext,
      );
    expect(quantile(0).samples[0].value).toBeNaN();
    expect(quantile(1).samples[0].value).toBe(0.5);
    const classicHistograms = new PromQLQueryEngine(database, {
      enableNativeHistogramsAsClassic: true,
    });
    expect(classicHistograms.evaluate('native_latency', 3_000).kind).toBe(
      'vector',
    );
  });
});
