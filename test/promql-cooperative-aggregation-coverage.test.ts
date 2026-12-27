import { describe, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createSample,
  type FloatSample,
  type Sample,
} from '../src/model/sample.js';
import type {
  AggregateExpression,
  PromQLValue,
  PromQLVector,
} from '../src/promql/ast.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  markCachedAggregateVector,
} from '../src/promql/engine/engine-cached-aggregate.js';
import {
  withDropMetricNameMarker,
} from '../src/promql/engine/engine-query-context.js';
import {
  evaluateAggregate,
} from '../src/promql/engine/engine-aggregation.js';
import {
  evaluateAggregateCooperatively,
} from '../src/promql/engine/engine-aggregation-cooperative.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'aggregate_metric' },
  { name: 'job', value: 'api' },
]);
const otherLabels = normalizeLabels([
  { name: '__name__', value: 'aggregate_metric' },
  { name: 'job', value: 'worker' },
]);
const histogramInput: NativeHistogramInput = {
  representation: 'integer',
  schema: 0,
  count: 1n,
  sum: 2,
  zeroCount: 0n,
  zeroThreshold: 0,
  negativeSpans: [],
  positiveSpans: [{ offset: 0, length: 1 }],
  customValues: [],
  counterResetHint: 'unknown',
  negativeDeltas: [],
  positiveDeltas: [1n],
};

function sample(
  timestamp: number,
  value: number,
  sampleLabels = labels,
): FloatSample {
  return createSample({ labels: sampleLabels, timestamp, value });
}

function histogram(
  timestamp: number,
  input = histogramInput,
  sampleLabels = labels,
): Sample {
  return createNativeHistogramSample({
    labels: sampleLabels,
    timestamp,
    histogram: input,
  });
}

function aggregate(
  operator: string,
  grouping: AggregateExpression['grouping'] = { mode: 'by', labels: ['job'] },
): AggregateExpression {
  return {
    kind: 'aggregate',
    operator,
    grouping,
    expression: { kind: 'number', value: 1 },
  };
}

function ungrouped(operator: string): AggregateExpression {
  return { ...aggregate(operator), grouping: undefined };
}

function vector(samples: readonly Sample[]): PromQLValue {
  return { kind: 'vector', samples };
}

function context(start = 3_000, end = 3_000): PromQLQueryContext {
  return {
    start,
    end,
    checkTimeout: vi.fn(),
    annotations: new Set<string>(),
    onAnnotation: vi.fn(),
  } as unknown as PromQLQueryContext;
}

describe('cooperative PromQL aggregation coverage', () => {
  test('routes cached, fallback, limit, and ratio aggregations', async () => {
    const cachedExpression = aggregate('sum');
    const cachedVector: PromQLVector = {
      kind: 'vector',
      samples: [sample(3_000, 1)],
    };
    markCachedAggregateVector(cachedVector, cachedExpression);
    await expect(evaluateAggregateCooperatively(
      cachedExpression, cachedVector, undefined, 3_000, context(),
    )).resolves.toBe(cachedVector);

    await expect(
      evaluateAggregateCooperatively(
        aggregate('unknown_aggregation'),
        vector([sample(3_000, 1)]),
        undefined,
        3_000,
        context(),
      ),
    ).rejects.toThrow('Unknown aggregation');

    const input = [
      sample(3_000, 1),
      sample(3_000, 2, otherLabels),
      sample(3_000, 3),
    ];
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('limitk'),
          vector(input),
          { kind: 'scalar', value: 0 },
          3_000,
          context(),
        )
      ).samples,
    ).toEqual([]);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('limitk'),
          vector(input),
          { kind: 'scalar', value: 1 },
          3_000,
          context(),
        )
      ).samples,
    ).toHaveLength(2);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('limit_ratio'),
          vector(input),
          { kind: 'scalar', value: 0 },
          3_000,
          context(),
        )
      ).samples,
    ).toEqual([]);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('limit_ratio'),
          vector(input),
          { kind: 'scalar', value: 1 },
          3_000,
          context(),
        )
      ).samples,
    ).toHaveLength(3);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('limit_ratio'),
          vector(input),
          { kind: 'scalar', value: -1 },
          3_000,
          context(),
        )
      ).samples,
    ).toHaveLength(3);
    const ratioContext = context();
    await evaluateAggregateCooperatively(
      aggregate('limit_ratio'),
      vector(input),
      { kind: 'scalar', value: 2 },
      3_000,
      ratioContext,
    );
    expect(
      [...ratioContext.annotations].some((annotation) =>
        annotation.includes('capping to 1'),
      ),
    ).toBe(true);
  });

  test('selects top and bottom samples through grouped, sorted, and indexed paths', async () => {
    const input = [
      sample(3_000, Number.NaN),
      sample(3_000, 9),
      sample(3_000, 2),
      sample(3_000, 6),
    ];
    const top = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector(input),
      { kind: 'scalar', value: 1 },
      3_000,
      context(),
    );
    expect(top.samples.map((item) => item.value)).toEqual([9]);
    const bottom = await evaluateAggregateCooperatively(
      ungrouped('bottomk'),
      vector(input),
      { kind: 'scalar', value: 2 },
      3_000,
      context(1_000, 3_000),
    );
    expect(bottom.samples.map((item) => item.value)).toEqual([2, 6]);

    const selected = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector(Array.from({ length: 40 }, (_, index) => sample(3_000, index))),
      { kind: 'scalar', value: 1 },
      3_000,
      context(1_000, 3_000),
    );
    expect(selected.samples[0]?.value).toBe(39);
    const empty = await evaluateAggregateCooperatively(
      aggregate('topk'),
      vector(input),
      { kind: 'scalar', value: 0 },
      3_000,
      context(),
    );
    expect(empty.samples).toEqual([]);

    const histogramContext = context();
    const withHistogram = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector([histogram(3_000), sample(3_000, 4)]),
      { kind: 'scalar', value: 1 },
      3_000,
      histogramContext,
    );
    expect(withHistogram.samples).toHaveLength(1);
    expect(histogramContext.onAnnotation).toHaveBeenCalled();
    const allHistograms = await evaluateAggregateCooperatively(
      ungrouped('topk'), vector([histogram(3_000)]),
      { kind: 'scalar', value: 1 }, 3_000, context(),
    );
    expect(allHistograms.samples).toEqual([]);
  });

  test('selects small k directly from mixed vectors in both engines', async () => {
    const values = [
      NaN, 4, -4, 4, Infinity, -Infinity, -4, 4, -4, 0, 1, -1, 2, -2,
    ];
    const floats = values.map((value, index) => sample(
      3_000, value, normalizeLabels([{ name: 'id', value: String(index) }]),
    ));
    const input = vector(Object.freeze([
      histogram(3_000), ...floats.slice(0, 3),
      histogram(3_000), ...floats.slice(3),
    ]));
    for (const [operator, ranked, ordered] of [
      ['topk', [4, 1, 3], [1, 3, 4]],
      ['bottomk', [5, 2, 6], [2, 5, 6]],
    ] as const) {
      for (const expression of [
        ungrouped(operator), aggregate(operator, { mode: 'by', labels: [] }),
        aggregate(operator),
      ]) {
        for (const range of [false, true]) {
          const expected = (range ? ordered : ranked).map((i) => floats[i]);
          for (const evaluate of [
            evaluateAggregate, evaluateAggregateCooperatively,
          ]) {
            const ctx = context(range ? 1_000 : 3_000);
            const result = await evaluate(
              expression, input, { kind: 'scalar', value: 3 }, 3_000, ctx,
            );
            expect(result.samples).toEqual(expected);
            expect(ctx.onAnnotation).toHaveBeenCalledTimes(1);
          }
        }
      }
    }
  });

  test('returns only available floats when most inputs are histograms', async () => {
    const only = sample(3_000, Number.NaN);
    const histograms = Array.from({ length: 10 }, () => histogram(3_000));
    for (const evaluate of [
      evaluateAggregate, evaluateAggregateCooperatively,
    ]) {
      for (const floats of [[], [only]]) {
        const ctx = context();
        const result = await evaluate(
          ungrouped('topk'), vector([...histograms, ...floats]),
          { kind: 'scalar', value: 2 }, 3_000, ctx,
        );
        expect(result.samples).toEqual(floats);
        expect(ctx.onAnnotation).toHaveBeenCalledTimes(1);
      }
    }
  });

  test('keeps each group ordered when k covers some or all groups', async () => {
    const first = sample(3_000, 2);
    const other = sample(3_000, 3, otherLabels);
    const second = sample(3_000, 5);
    const last = sample(3_000, 1);
    const input = vector(Object.freeze([
      first, other, histogram(3_000), second, last,
    ]));
    for (const evaluate of [
      evaluateAggregate, evaluateAggregateCooperatively,
    ]) {
      for (const [operator, ranked, selected] of [
        ['topk', [second, first, last], [first, second]],
        ['bottomk', [last, first, second], [first, last]],
      ] as const) {
        const run = async (count: number, range: boolean) => {
          const ctx = context(range ? 1_000 : 3_000);
          const result = await evaluate(
            aggregate(operator), input, { kind: 'scalar', value: count },
            3_000, ctx,
          );
          expect(ctx.onAnnotation).toHaveBeenCalledTimes(1);
          return result.samples;
        };
        expect(await run(2, true)).toEqual([...selected, other]);
        expect(await run(3, false)).toEqual([...ranked, other]);
        expect(await run(3, true)).toEqual([first, second, last, other]);
        const all = await evaluate(
          ungrouped(operator), input, { kind: 'scalar', value: 4 },
          3_000, context(1_000),
        );
        expect(all.samples).toEqual([first, other, second, last]);
      }
    }
  });

  test('calculates quantiles and grouped count values, including histograms', async () => {
    const quantileContext = context();
    const quantile = await evaluateAggregateCooperatively(
      aggregate('quantile'),
      vector([sample(3_000, 1), sample(3_000, 3), histogram(3_000)]),
      { kind: 'scalar', value: -1 },
      3_000,
      quantileContext,
    );
    expect(quantile.samples[0]?.value).toBe(-Infinity);
    expect(quantileContext.onAnnotation).toHaveBeenCalled();

    const counted = await evaluateAggregateCooperatively(
      aggregate('count_values'),
      vector([
        sample(3_000, 1),
        sample(3_000, 1),
        sample(3_000, 2, otherLabels),
        histogram(3_000),
      ]),
      { kind: 'string', value: 'sample_value' },
      3_000,
      context(),
    );
    expect(counted.samples.length).toBeGreaterThan(2);
    await expect(
      evaluateAggregateCooperatively(
        aggregate('count_values'),
        vector([sample(3_000, 1)]),
        undefined,
        3_000,
        context(),
      ),
    ).rejects.toThrow('invalid label name');

    const sortedWithNaN = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector([sample(3_000, 9), sample(3_000, Number.NaN), sample(3_000, 2)]),
      { kind: 'scalar', value: 2 },
      3_000,
      context(),
    );
    expect(sortedWithNaN.samples).toHaveLength(2);
    expect(
      (
        await evaluateAggregateCooperatively(
          ungrouped('topk'),
          vector([
            sample(3_000, Number.NaN),
            sample(3_000, Number.NaN),
            sample(3_000, 1),
          ]),
          { kind: 'scalar', value: 2 },
          3_000,
          context(),
        )
      ).samples,
    ).toHaveLength(2);
  });

  test('aggregates floats, ignores or combines histograms, and handles overflow', async () => {
    const input = [
      sample(3_000, Number.NaN),
      sample(3_000, 3),
      sample(3_000, 1),
    ];
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('sum'),
          vector(input),
          undefined,
          3_000,
          context(),
        )
      ).samples[0]?.value,
    ).toBeNaN();
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('sum'),
          vector([sample(3_000, 3), sample(3_000, 1)]),
          undefined,
          3_000,
          context(),
        )
      ).samples[0]?.value,
    ).toBe(4);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('min'),
          vector(input),
          undefined,
          3_000,
          context(),
        )
      ).samples[0]?.value,
    ).toBe(1);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('max'),
          vector(input),
          undefined,
          3_000,
          context(),
        )
      ).samples[0]?.value,
    ).toBe(3);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('count'),
          vector(input),
          undefined,
          3_000,
          context(),
        )
      ).samples[0]?.value,
    ).toBe(3);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('group'),
          vector(input),
          undefined,
          3_000,
          context(),
        )
      ).samples[0]?.value,
    ).toBe(1);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('stddev'),
          vector([sample(3_000, 3), sample(3_000, 1)]),
          undefined,
          3_000,
          context(),
        )
      ).samples[0]?.value,
    ).toBeCloseTo(1);

    const overflow = await evaluateAggregateCooperatively(
      aggregate('avg'),
      vector([
        sample(3_000, 1e308),
        sample(3_000, 1e308),
        sample(3_000, 1e308),
      ]),
      undefined,
      3_000,
      context(),
    );
    expect(overflow.samples[0]?.value).toBeCloseTo(1e308);
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('sum'),
          vector([sample(3_000, 1e308), sample(3_000, 1e308)]),
          undefined,
          3_000,
          context(),
        )
      ).samples[0]?.value,
    ).toBe(Infinity);

    const ignoredContext = context();
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('stdvar'),
          vector([histogram(3_000)]),
          undefined,
          3_000,
          ignoredContext,
        )
      ).samples,
    ).toEqual([]);
    expect(ignoredContext.onAnnotation).toHaveBeenCalled();

    const combined = await evaluateAggregateCooperatively(
      aggregate('sum'),
      vector([histogram(3_000), histogram(3_000)]),
      undefined,
      3_000,
      context(),
    );
    expect(combined.samples).toHaveLength(1);
    expect(combined.samples[0]).toMatchObject({ kind: 'histogram' });

    const mixedContext = context();
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('sum'),
          vector([sample(3_000, 1), histogram(3_000)]),
          undefined,
          3_000,
          mixedContext,
        )
      ).samples,
    ).toEqual([]);
    expect(mixedContext.onAnnotation).toHaveBeenCalled();

    const incompatible = histogram(3_000, {
      representation: 'integer', schema: -53, count: 1n, sum: 1,
      zeroCount: 0n, zeroThreshold: 0, negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 1 }], customValues: [1],
      counterResetHint: 'unknown', negativeDeltas: [], positiveDeltas: [1n],
    });
    const incompatibleContext = context();
    expect(
      (
        await evaluateAggregateCooperatively(
          aggregate('avg'),
          vector([histogram(3_000), incompatible]),
          undefined,
          3_000,
          incompatibleContext,
        )
      ).samples,
    ).toEqual([]);
    expect(incompatibleContext.onAnnotation).toHaveBeenCalled();
  });

  test('checks cooperative limits across a large sample batch and preserves marked names', async () => {
    const largeSamples = Array.from({ length: 8_192 }, (_, index) =>
      sample(3_000, index),
    );
    const largeContext = context();
    const result = await evaluateAggregateCooperatively(
      aggregate('sum'), vector(largeSamples), undefined, 3_000, largeContext,
    );
    expect(result.samples[0]?.value).toBe((8_191 * 8_192) / 2);
    expect(largeContext.checkTimeout).toHaveBeenCalled();

    const marked = withDropMetricNameMarker(sample(3_000, 2));
    const markedResult = await evaluateAggregateCooperatively(
      ungrouped('sum'), vector([marked]), undefined, 3_000, context(),
    );
    expect(markedResult.samples).toHaveLength(1);
  });

  test('yields through limit, topk, quantile, count_values, and grouped finalization batches', async () => {
    const large = Array.from({ length: 16_384 }, (_, index) => sample(
      3_000,
      index === 0 ? Number.NaN : index,
      normalizeLabels([
        { name: '__name__', value: 'aggregate_metric' },
        { name: 'job', value: `job-${index}` },
      ]),
    ));
    const grouped = (operator: string) =>
      aggregate(operator, { mode: 'by', labels: ['job'] });

    const limitContext = context();
    expect(
      (
        await evaluateAggregateCooperatively(
          grouped('limit_ratio'),
          vector(large.slice(0, -1)),
          { kind: 'scalar', value: -1 },
          3_000,
          limitContext,
        )
      ).samples,
    ).toHaveLength(large.length - 1);
    expect(limitContext.checkTimeout).toHaveBeenCalled();

    const limitSampleContext = context();
    expect(
      (
        await evaluateAggregateCooperatively(
          grouped('limit_ratio'),
          vector(large.slice(0, 8_192)),
          { kind: 'scalar', value: -1 },
          3_000,
          limitSampleContext,
        )
      ).samples,
    ).toHaveLength(8_192);
    expect(limitSampleContext.checkTimeout).toHaveBeenCalled();

    expect(
      (
        await evaluateAggregateCooperatively(
          grouped('topk'),
          vector([...large, histogram(3_000)]),
          { kind: 'scalar', value: 1 },
          3_000,
          context(1_000, 3_000),
        )
      ).samples,
    ).toHaveLength(large.length);
    expect(
      (
        await evaluateAggregateCooperatively(
          grouped('topk'),
          vector(large.slice(0, 8_190)),
          { kind: 'scalar', value: 1 },
          3_000,
          context(1_000, 3_000),
        )
      ).samples,
    ).toHaveLength(8_190);
    const topInstant = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector(large),
      { kind: 'scalar', value: 1 },
      3_000,
      context(),
    );
    expect(topInstant.samples[0]?.value).toBe(16_383);
    const topRange = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector(large.slice(0, 8_192)),
      { kind: 'scalar', value: 1 },
      3_000,
      context(1_000, 3_000),
    );
    expect(topRange.samples).toHaveLength(1);
    const largeRange = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector(large),
      { kind: 'scalar', value: 1_024 },
      3_000,
      context(1_000, 3_000),
    );
    expect(largeRange.samples).toEqual(large.slice(-1_024));

    const sortedTop = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector(large.slice(1, 8_192)),
      { kind: 'scalar', value: 2_048 },
      3_000,
      context(),
    );
    expect(sortedTop.samples).toHaveLength(2_048);
    const largeIndexSelection = await evaluateAggregateCooperatively(
      ungrouped('topk'),
      vector(
        Array.from({ length: 32_769 }, (_, index) => sample(3_000, index)),
      ),
      { kind: 'scalar', value: 8_192 },
      3_000,
      context(),
    );
    expect(largeIndexSelection.samples).toHaveLength(8_192);

    const quantiles = await evaluateAggregateCooperatively(
      grouped('quantile'),
      vector(large),
      { kind: 'scalar', value: 0.5 },
      3_000,
      context(),
    );
    expect(quantiles.samples).toHaveLength(large.length);
    const counts = await evaluateAggregateCooperatively(
      grouped('count_values'),
      vector(large),
      { kind: 'string', value: 'sample_value' },
      3_000,
      context(),
    );
    expect(counts.samples).toHaveLength(large.length);

    const finalized = await evaluateAggregateCooperatively(
      grouped('sum'), vector(large.slice(0, -1)), undefined, 3_000, context(),
    );
    expect(finalized.samples).toHaveLength(large.length - 1);
  });
});
