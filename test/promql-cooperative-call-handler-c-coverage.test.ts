import { describe, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type {
  CallExpression,
  Expression,
  PromQLValue,
  SelectorExpression,
} from '../src/promql/ast.js';
import type {
  PromQLQueryContext,
  CachedRangeSelectorCount,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCooperativeCallHandlerC,
} from '../src/promql/engine/engine-call-cooperative-handlers-c.js';
import { scalar, vector } from '../src/promql/engine/engine-label-matching.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'handler_c_metric' },
]);
const selector: SelectorExpression = {
  kind: 'selector',
  matchers: [],
  offsetMs: 0,
  rangeMs: 100,
};
const histogram: NativeHistogramInput = {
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

function floatSample(timestamp: number, value = timestamp) {
  return createSample({ labels, timestamp, value });
}

function call(name: string, args: readonly Expression[] = []): CallExpression {
  return { kind: 'call', name, arguments: args };
}

function resolvedArgument(value: PromQLValue): Expression {
  return {
    kind: 'number',
    value: 0,
    resolvedValue: value,
  } as unknown as Expression;
}

function context(): PromQLQueryContext {
  return {
    start: 100,
    end: 200,
    step: 50,
    queryStart: 100,
    queryEnd: 200,
    checkTimeout: vi.fn(),
    lookbackDeltaMs: 300_000,
    useStartTimestamps: true,
    annotations: new Set(),
    budget: { samples: 0, peakSamples: 0, subqueryEvaluations: 0 },
  } as unknown as PromQLQueryContext;
}

function makeHandler(
  options: {
    input?: PromQLValue;
    rangeMetadata?: unknown;
    cachedCounts?: readonly CachedRangeSelectorCount[] | undefined;
    selected?: readonly {
      labels: typeof labels;
      samples: ReturnType<typeof floatSample>[];
    }[];
    cachedSimpleRange?: PromQLValue | undefined;
    enableDelayedNameRemoval?: boolean;
  } = {},
) {
  const runtime = {
    metricNameFinalization: {
      evaluateExpressionAsync: vi.fn(async () => options.input ?? vector([])),
    },
    cooperativeCallHandlerA: {
      evaluateCooperativeCallArguments: vi.fn(
        async (expression: CallExpression) =>
          expression.arguments.map(
            (argument) =>
              (argument as unknown as { resolvedValue: PromQLValue })
                .resolvedValue,
          ),
      ),
    },
    infoFunction: {
      rangeExpressionMetadata: vi.fn(
        (rangeSelector: SelectorExpression) =>
          options.rangeMetadata ?? {
            rangeEnd: 200,
            rangeMs: 100,
            ...(rangeSelector.rangeModifier === undefined
              ? {}
              : { rangeModifier: rangeSelector.rangeModifier }),
          },
      ),
    },
    cachedRangeSelectorWindow: {
      cachedRangeSelectorCounts: vi.fn(() => options.cachedCounts),
    },
    subqueries: {
      selectRangeCooperatively: vi.fn(async () => options.selected ?? []),
      consumeSamples: vi.fn(),
    },
    cachedRateCache: {
      evaluateCachedSimpleRangeFunctionCooperatively: vi.fn(
        async () => options.cachedSimpleRange,
      ),
    },
    state: {
      storage: {},
      enableDelayedNameRemoval: options.enableDelayedNameRemoval ?? false,
      enableTypeAndUnitLabels: false,
    },
  };
  return {
    handler: new PromQLCooperativeCallHandlerC(runtime as never),
    runtime,
  };
}

describe('cooperative call handler C coverage', () => {
  test('maps histogram functions and yields across a full batch', async () => {
    const samples = Array.from({ length: 63 }, (_, index) =>
      floatSample(index + 1),
    );
    samples.push(
      createNativeHistogramSample({
        labels,
        timestamp: 64,
        histogram,
      }) as never,
    );
    const queryContext = context();
    const { handler } = makeHandler({ input: vector(samples as never) });

    for (const name of [
      'histogram_count',
      'histogram_sum',
      'histogram_avg',
      'histogram_stdvar',
      'histogram_stddev',
    ]) {
      const result = await handler.handleCooperativeCall12(
        call(name, [resolvedArgument(vector([]))]),
        64,
        queryContext,
      );
      expect(result?.kind).toBe('vector');
    }
    const delayed = makeHandler({
      input: vector(samples as never),
      enableDelayedNameRemoval: true,
    });
    expect(
      await delayed.handler.handleCooperativeCall12(
        call('histogram_sum'),
        64,
        queryContext,
      ),
    ).toMatchObject({
      kind: 'vector',
      samples: [expect.objectContaining({ labels })],
    });
    expect(queryContext.checkTimeout).toHaveBeenCalled();
    expect(
      await handler.handleCooperativeCall12(call('unknown'), 64, queryContext),
    ).toBeUndefined();
  });

  test('handles temporal and scalar/vector cooperative functions', async () => {
    const { handler } = makeHandler();
    const queryContext = context();
    for (const name of ['start', 'end', 'range', 'step', 'pi', 'time']) {
      expect(
        await handler.handleCooperativeCall13(call(name), 150, queryContext),
      ).toMatchObject({ kind: 'scalar' });
    }

    const scenarios: readonly [string, number, number][] = [
      ['max_of', 1, 2], ['max_of', 2, 1], ['max_of', Number.NaN, 2],
      ['min_of', 1, 2], ['min_of', 2, 1], ['min_of', Number.NaN, 2],
    ];
    for (const [name, left, right] of scenarios) {
      const result = await handler.handleCooperativeCall13(call(name, [
        resolvedArgument(scalar(left)), resolvedArgument(scalar(right)),
      ]), 150, queryContext);
      expect(result?.kind).toBe('scalar');
    }

    const vectorResult = await handler.handleCooperativeCall13(
      call('vector', [resolvedArgument(scalar(3))]),
      150,
      queryContext,
    );
    expect(vectorResult).toMatchObject({
      kind: 'vector',
      samples: [{ value: 3 }],
    });
    const scalarResult = await handler.handleCooperativeCall13(call('scalar', [
      resolvedArgument(vector([{ labels, timestamp: 150, value: 7 }])),
    ]), 150, queryContext);
    expect(scalarResult).toMatchObject({ kind: 'scalar', value: 7 });
    const histogramScalar = await handler.handleCooperativeCall13(
      call('scalar', [
        resolvedArgument(
          vector([
            createNativeHistogramSample({
              labels,
              timestamp: 150,
              histogram,
            }) as never,
          ]),
        ),
      ]),
      150,
      queryContext,
    );
    expect(histogramScalar).toMatchObject({
      kind: 'scalar',
      value: Number.NaN,
    });
    expect(
      await handler.handleCooperativeCall13(call('unknown'), 150, queryContext),
    ).toBeUndefined();
  });

  test('transforms cooperative vector functions and rejects vector bounds', async () => {
    const input = vector([{ labels, timestamp: 100, value: -2 }]);
    const { handler } = makeHandler();
    const queryContext = context();
    expect(
      await handler.handleCooperativeCall14(
        call('abs', [resolvedArgument(input)]),
        150,
        queryContext,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: 2 }] });
    expect(
      await handler.handleCooperativeCall14(
        call('round', [resolvedArgument(input), resolvedArgument(scalar(1))]),
        150,
        queryContext,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: -2 }] });
    expect(
      await handler.handleCooperativeCall14(
        call('clamp', [
          resolvedArgument(input),
          resolvedArgument(scalar(-1)),
          resolvedArgument(scalar(1)),
        ]),
        150,
        queryContext,
      ),
    ).toMatchObject({ kind: 'vector', samples: [{ value: -1 }] });
    await expect(
      handler.handleCooperativeCall14(
        call('round', [resolvedArgument(input), resolvedArgument(input)]),
        150,
        queryContext,
      ),
    ).rejects.toThrow('round expects a scalar rounding precision');
    await expect(
      handler.handleCooperativeCall14(
        call('clamp_min', [resolvedArgument(input), resolvedArgument(input)]),
        150,
        queryContext,
      ),
    ).rejects.toThrow('clamp_min expects scalar bounds');
    expect(
      await handler.handleCooperativeCall14(call('unknown'), 150, queryContext),
    ).toBeUndefined();
  });

  test('collects cached and uncached range counts and reports invalid ranges', async () => {
    const queryContext = context();
    const samples = Array.from({ length: 1_025 }, (_, index) =>
      floatSample(100 + index),
    );
    const cachedCounts = Array.from({ length: 1_025 }, (_, index) => ({
      labels,
      count: index + 1,
    }));
    const selected = [
      { labels, samples },
      { labels, samples: [floatSample(100), floatSample(201)] },
    ];
    const { handler, runtime } = makeHandler({ selected });
    const rangeCall = (
      name: string,
      rangeSelector: SelectorExpression = selector,
    ) => call(name, [rangeSelector]);

    const counted = await handler.handleCooperativeCall15(
      rangeCall('count_over_time'),
      200,
      queryContext,
    );
    expect(counted).toMatchObject({
      kind: 'vector',
      samples: [{ value: 100 }],
    });
    expect(runtime.subqueries.consumeSamples).toHaveBeenCalledWith(
      queryContext,
      100,
    );
    expect(queryContext.checkTimeout).toHaveBeenCalled();
    const present = await handler.handleCooperativeCall15(
      rangeCall('present_over_time'),
      200,
      queryContext,
    );
    expect(present).toMatchObject({ kind: 'vector', samples: [{ value: 1 }] });

    const cached = makeHandler({ cachedCounts });
    const cachedResult = await cached.handler.handleCooperativeCall15(
      rangeCall('count_over_time'),
      200,
      queryContext,
    );
    expect(cachedResult?.kind).toBe('vector');
    expect(
      cachedResult?.kind === 'vector' ? cachedResult.samples : [],
    ).toHaveLength(1_025);
    expect(queryContext.checkTimeout).toHaveBeenCalled();
    const delayedCached = makeHandler({
      cachedCounts,
      enableDelayedNameRemoval: true,
    });
    const delayedCachedResult =
      await delayedCached.handler.handleCooperativeCall15(
        rangeCall('count_over_time'),
        200,
        queryContext,
      );
    expect(delayedCachedResult?.kind).toBe('vector');
    expect(
      delayedCachedResult?.kind === 'vector'
        ? delayedCachedResult.samples[0]
        : undefined,
    ).toMatchObject({ labels });

    await expect(
      handler.handleCooperativeCall15(
        rangeCall('count_over_time', {
          ...selector,
          rangeModifier: 'anchored',
        }),
        200,
        queryContext,
      ),
    ).rejects.toThrow('anchored modifier can only be used with: '
      + 'changes, delta, increase, rate, resets - not with count_over_time');
    const missingMetadata = makeHandler({ rangeMetadata: undefined });
    missingMetadata.runtime.infoFunction
      .rangeExpressionMetadata.mockReturnValue(undefined);
    await expect(
      missingMetadata.handler.handleCooperativeCall15(
        rangeCall('count_over_time'),
        200,
        queryContext,
      ),
    ).rejects.toThrow('count_over_time expects a range vector');
    expect(
      await handler.handleCooperativeCall15(
        call('sum_over_time', [selector]),
        200,
        queryContext,
      ),
    ).toBeUndefined();
  });

  test('returns cached simple range results only when available', async () => {
    const queryContext = context();
    const cachedValue = vector([{ labels, timestamp: 200, value: 1 }]);
    const cached = makeHandler({ cachedSimpleRange: cachedValue });
    expect(
      await cached.handler.handleCooperativeCall16(
        call('sum_over_time', [selector]),
        200,
        queryContext,
      ),
    ).toBe(cachedValue);

    const uncached = makeHandler();
    expect(
      await uncached.handler.handleCooperativeCall16(
        call('sum_over_time', [selector]),
        200,
        queryContext,
      ),
    ).toBeUndefined();
    expect(
      await uncached.handler.handleCooperativeCall16(
        call('rate', [selector]),
        200,
        queryContext,
      ),
    ).toBeUndefined();
  });
});
