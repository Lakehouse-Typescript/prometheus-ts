import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type TimeSeries } from '../src/model/sample.js';
import type {
  CallExpression,
  Expression,
  PromQLValue,
  SelectorExpression,
} from '../src/promql/ast.js';
import type {
  CachedRangeSelector,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCooperativeCallEvaluationService,
} from '../src/promql/engine/engine-evaluate-call-cooperatively.js';
import { scalar } from '../src/promql/engine/engine-label-matching.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'cached_quantile_metric' },
]);

function selector(
  rangeMs = 100,
  rangeModifier?: 'anchored' | 'smoothed',
): SelectorExpression {
  return {
    kind: 'selector',
    matchers: [],
    offsetMs: 0,
    ...(rangeMs < 0 ? {} : { rangeMs }),
    ...(rangeModifier === undefined ? {} : { rangeModifier }),
  };
}

function expression(
  name = 'quantile_over_time',
  quantile: unknown = 0.5,
  range: unknown = selector(),
): CallExpression {
  const quantileArgument =
    typeof quantile === 'number'
      ? { kind: 'number', value: quantile }
      : { kind: 'string', value: String(quantile) };
  return {
    kind: 'call',
    name,
    arguments: [quantileArgument, range] as CallExpression['arguments'],
  };
}

function cachedSelector(
  range: SelectorExpression,
  samples: ReturnType<typeof createSample>[],
  containsHistograms = false,
): CachedRangeSelector {
  return {
    expression: range,
    containsHistograms,
    series: [{ labels, samples, startIndex: 0, endIndex: 0 }],
  };
}

function context(
  range: SelectorExpression,
  cached?: CachedRangeSelector,
): PromQLQueryContext {
  const rangeSelectors = new WeakMap<SelectorExpression, CachedRangeSelector>();
  if (cached !== undefined) {
    rangeSelectors.set(range, cached);
  }
  return {
    start: 100,
    end: 200,
    step: 10,
    queryStart: 100,
    queryEnd: 200,
    checkTimeout: vi.fn(),
    lookbackDeltaMs: 300_000,
    useStartTimestamps: false,
    annotations: new Set(),
    budget: { samples: 0, peakSamples: 0, subqueryEvaluations: 0 },
    rangeEvaluation: { rangeSelectors },
  } as unknown as PromQLQueryContext;
}

function service(
  options: { delayedNameRemoval?: boolean; bounds?: unknown } = {},
) {
  const runtime = {
    state: {
      enableDelayedNameRemoval: options.delayedNameRemoval ?? false,
      enableTypeAndUnitLabels: false,
    },
    cachedRateBounds: {
      rangeSelectorBounds: vi.fn(
        () => options.bounds ?? { rangeStart: 100, rangeEnd: 200 },
      ),
    },
    subqueries: { consumeSamples: vi.fn() },
  };
  return {
    evaluator: new PromQLCooperativeCallEvaluationService(runtime as never),
    runtime,
  };
}

function rangeFunctionService(options: {
  args?: readonly PromQLValue[];
  rangeMetadata?: unknown;
  cachedWindow?: readonly TimeSeries[];
} = {}) {
  const runtime = {
    state: { enableDelayedNameRemoval: false, enableTypeAndUnitLabels: false },
    cachedRangeSelectorWindow: {
      cachedRangeSelectorWindowView: vi.fn(() => options.cachedWindow),
    },
    cooperativeCallHandlerA: {
      evaluateCooperativeCallArguments: vi.fn(async () => options.args ?? []),
    },
    infoFunction: {
      rangeExpressionMetadata: vi.fn(() =>
        Object.hasOwn(options, 'rangeMetadata')
          ? options.rangeMetadata
          : { rangeMs: 100, rangeEnd: 200 },
      ),
    },
    cooperativeRangeFunction: {
      evaluateRangeFunctionCooperatively: vi.fn(
        async () => ({ kind: 'vector', samples: [] }) as PromQLValue,
      ),
    },
  };
  return {
    evaluator: new PromQLCooperativeCallEvaluationService(runtime as never),
    runtime,
  };
}

function rangeCall(name: string, args: readonly Expression[]): CallExpression {
  return { kind: 'call', name, arguments: args };
}

function numberExpression(value: number): Expression {
  return { kind: 'number', value };
}

function matrixValue(series: readonly TimeSeries[]): PromQLValue {
  return { kind: 'matrix', series };
}

function callEvaluationService(options: {
  rangeArgs?: readonly PromQLValue[];
  rateValue?: PromQLValue;
  regressionValue?: PromQLValue;
  simpleValue?: PromQLValue | undefined;
  changesValue?: PromQLValue | undefined;
} = {}) {
  const handler = (extra: Record<string, unknown> = {}) => new Proxy(extra, {
    get(target, property, receiver) {
      if (Reflect.has(target, property)) {
        return Reflect.get(target, property, receiver);
      }
      return async () => undefined;
    },
  });
  const runtime = {
    state: {
      enableExperimentalFunctions: true,
      enableDelayedNameRemoval: false,
      enableTypeAndUnitLabels: false,
    },
    cooperativeCallHandlerA: handler({
      evaluateCooperativeCallArguments: vi.fn(
        async () => options.rangeArgs ?? [],
      ),
    }),
    cooperativeCallHandlerB: handler(),
    cooperativeCallHandlerC: handler(),
    cachedRateCalls: {
      evaluateCachedRateRangeCooperatively: vi.fn(
        async () => options.rateValue ?? scalar(1),
      ),
    },
    cachedRateCache: {
      evaluateCachedRegressionRangeFunctionCooperatively: vi.fn(
        async () => options.regressionValue ?? scalar(2),
      ),
      evaluateCachedSimpleRangeFunctionCooperatively: vi.fn(async () =>
        Object.hasOwn(options, 'simpleValue') ? options.simpleValue : scalar(3),
      ),
    },
    callEvaluation: {
      evaluateCachedChanges: vi.fn(() =>
        Object.hasOwn(options, 'changesValue')
          ? options.changesValue
          : undefined,
      ),
    },
    metricNameFinalization: {
      evaluateExpression: vi.fn(async () => scalar(4)),
    },
    cachedRangeSelectorWindow: {
      cachedRangeSelectorWindowView: vi.fn(() => undefined),
    },
    cachedRateBounds: {
      rangeSelectorBounds: vi.fn(() => ({ rangeStart: 100, rangeEnd: 200 })),
    },
    subqueries: { consumeSamples: vi.fn() },
    infoFunction: {
      rangeExpressionMetadata: vi.fn(() => ({ rangeMs: 100, rangeEnd: 200 })),
    },
    cooperativeRangeFunction: {
      evaluateRangeFunctionCooperatively: vi.fn(
        async () => ({ kind: 'vector', samples: [] }) as PromQLValue,
      ),
    },
  };
  return {
    evaluator: new PromQLCooperativeCallEvaluationService(runtime as never),
    runtime,
  };
}

function callContext(
  range: SelectorExpression,
  rangeEvaluation: unknown,
): PromQLQueryContext {
  return {
    ...context(range),
    rangeEvaluation,
  } as unknown as PromQLQueryContext;
}

describe('cooperative call evaluation coverage', () => {
  test('evaluates cached quantiles across short and cooperative sample windows', async () => {
    const range = selector();
    const shortSamples = [
      createSample({ labels, timestamp: 150, value: 9 }),
      createSample({ labels, timestamp: 150, value: 1 }),
      createSample({ labels, timestamp: 150, value: 5 }),
    ];
    const shortContext = context(range, cachedSelector(range, shortSamples));
    const shortResult =
      await service().evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 0.5, range),
        200,
        shortContext,
      );
    expect(shortResult).toMatchObject({
      kind: 'vector',
      samples: [{ value: 5 }],
    });

    const emptyRangeSample = createSample({
      labels,
      timestamp: 100,
      value: 100,
    });
    const largeSamples = Array.from({ length: 65_536 }, (_, index) => (
      createSample({ labels, timestamp: 150, value: index })
    ));
    const largeRange = selector();
    const cached = cachedSelector(largeRange, largeSamples);
    const cachedWithEmptySeries = {
      ...cached,
      series: [
        ...cached.series,
        { labels, samples: [emptyRangeSample], startIndex: 0, endIndex: 0 },
      ],
    };
    const largeContext = context(largeRange, cachedWithEmptySeries);
    const largeRuntime = service();
    const result = await largeRuntime.evaluator.evaluateCachedQuantileOverTime(
      expression('quantile_over_time', 0.5, largeRange), 200, largeContext,
    );
    expect(result?.kind).toBe('vector');
    expect(result?.kind === 'vector' ? result.samples : []).toHaveLength(1);
    expect(largeRuntime.runtime.subqueries.consumeSamples).toHaveBeenCalledWith(
      largeContext,
      65_536,
    );
    expect(largeContext.checkTimeout).toHaveBeenCalled();
  });

  test('returns to the standard path when cached quantile prerequisites are absent', async () => {
    const range = selector();
    const queryContext = context(range);
    const evaluator = service().evaluator;
    expect(
      await evaluator.evaluateCachedQuantileOverTime(
        expression('sum_over_time', 0.5, range),
        200,
        queryContext,
      ),
    ).toBeUndefined();
    expect(
      await evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 'bad', range),
        200,
        queryContext,
      ),
    ).toBeUndefined();
    expect(
      await evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 0.5, {
          kind: 'number',
          value: 2,
        } as never),
        200,
        queryContext,
      ),
    ).toBeUndefined();
    const noRange = selector(-1);
    expect(
      await evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 0.5, noRange),
        200,
        context(noRange),
      ),
    ).toBeUndefined();
    const modifiedRange = selector(100, 'anchored');
    expect(
      await evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 0.5, modifiedRange),
        200,
        context(modifiedRange),
      ),
    ).toBeUndefined();
    expect(
      await service({
        delayedNameRemoval: true,
      }).evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 0.5, range),
        200,
        queryContext,
      ),
    ).toBeUndefined();

    const histogramCache = cachedSelector(range, [], true);
    expect(
      await evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 0.5, range),
        200,
        context(range, histogramCache),
      ),
    ).toBeUndefined();
    const noBounds = service({ bounds: undefined });
    noBounds.runtime.cachedRateBounds.rangeSelectorBounds.mockReturnValue(
      undefined as never,
    );
    expect(
      await noBounds.evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 0.5, range),
        200,
        context(range, cachedSelector(range, [])),
      ),
    ).toBeUndefined();
  });

  test('returns empty results for empty windows and annotates out-of-range quantiles', async () => {
    const range = selector();
    const empty = createSample({ labels, timestamp: 100, value: 1 });
    const queryContext = context(range, cachedSelector(range, [empty]));
    const emptyResult =
      await service().evaluator.evaluateCachedQuantileOverTime(
        expression('quantile_over_time', 0.5, range),
        200,
        queryContext,
      );
    expect(emptyResult).toMatchObject({ kind: 'vector', samples: [] });

    const selected = createSample({ labels, timestamp: 150, value: 1 });
    const invalidContext = context(range, cachedSelector(range, [selected]));
    const invalid = await service().evaluator.evaluateCachedQuantileOverTime(
      expression('quantile_over_time', 2, range), 200, invalidContext,
    );
    expect(invalid).toMatchObject({
      kind: 'vector',
      samples: [{ value: Infinity }],
    });
    expect(invalidContext.annotations.size).toBeGreaterThan(0);
  });

  test('evaluates range calls with cached windows, supported modifiers, and function parameters', async () => {
    const range = selector();
    const largeSeries = Array.from({ length: 1_025 }, () => ({
      labels,
      samples: [],
    }));
    const cachedWindow = [
      { labels, samples: [createSample({ labels, timestamp: 150, value: 1 })] },
    ];
    const batched = rangeFunctionService({
      args: [matrixValue(largeSeries)],
      cachedWindow,
    });
    const queryContext = context(range);
    const sumCall = rangeCall('sum_over_time', [range]);
    expect(
      await batched.evaluator.evaluateRangeFunctionCallCooperatively(
        sumCall,
        200,
        queryContext,
      ),
    ).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      batched.runtime.cachedRangeSelectorWindow.cachedRangeSelectorWindowView,
    ).toHaveBeenCalledWith(range, 200, queryContext);
    expect(
      batched.runtime.cooperativeCallHandlerA.evaluateCooperativeCallArguments
        .mock.calls[0]?.[3],
    ).toMatchObject({
      argumentIndex: 0,
      value: { kind: 'matrix', series: cachedWindow },
    });
    expect(
      batched.runtime.cooperativeRangeFunction
        .evaluateRangeFunctionCooperatively,
    ).toHaveBeenCalledTimes(2);
    expect(queryContext.checkTimeout).toHaveBeenCalled();

    const matrix = matrixValue([{ labels, samples: [] }]);
    const parameterCases: readonly [
      string,
      readonly PromQLValue[],
      readonly Expression[],
      readonly number[],
    ][] = [
      [
        'quantile_over_time',
        [scalar(0.25), matrix],
        [numberExpression(0.25), range],
        [0.25],
      ],
      [
        'predict_linear',
        [matrix, scalar(5)],
        [range, numberExpression(5)],
        [5],
      ],
      ['integral', [matrix], [range], [2]],
      ['integral', [matrix, scalar(3)], [range, numberExpression(3)], [3]],
      [
        'double_exponential_smoothing',
        [matrix, scalar(0.5), scalar(0.2)],
        [range, numberExpression(0.5), numberExpression(0.2)],
        [0.5, 0.2],
      ],
    ];
    for (const [name, args, callArgs, parameters] of parameterCases) {
      const run = rangeFunctionService({ args });
      await run.evaluator.evaluateRangeFunctionCallCooperatively(
        rangeCall(name, callArgs),
        200,
        queryContext,
      );
      expect(
        run.runtime.cooperativeRangeFunction.evaluateRangeFunctionCooperatively
          .mock.calls[0]?.[6],
      ).toEqual(parameters);
    }
  });

  test('rejects malformed range inputs and unsupported range modifiers', async () => {
    const range = selector();
    const nonMatrix = rangeFunctionService({ args: [scalar(1)] });
    await expect(nonMatrix.evaluator.evaluateRangeFunctionCallCooperatively(
      rangeCall('sum_over_time', [range]), 200, context(range),
    )).rejects.toThrow('sum_over_time expects a range vector');

    const missingMetadata = rangeFunctionService({
      args: [matrixValue([])],
      rangeMetadata: undefined,
    });
    await expect(
      missingMetadata.evaluator.evaluateRangeFunctionCallCooperatively(
        rangeCall('sum_over_time', [range]),
        200,
        context(range),
      ),
    ).rejects.toThrow('sum_over_time expects a range vector');

    const anchoredRange = selector(100, 'anchored');
    const unsupported = rangeFunctionService({
      args: [matrixValue([{ labels, samples: [] }])],
      rangeMetadata: { rangeMs: 100, rangeEnd: 200, rangeModifier: 'anchored' },
    });
    await expect(unsupported.evaluator.evaluateRangeFunctionCallCooperatively(
      rangeCall('sum_over_time', [anchoredRange]), 200, context(anchoredRange),
    )).rejects.toThrow('anchored modifier can only be used with: '
      + 'changes, delta, increase, rate, resets - not with sum_over_time');

    const supported = rangeFunctionService({
      args: [matrixValue([{ labels, samples: [] }])],
      rangeMetadata: { rangeMs: 100, rangeEnd: 200, rangeModifier: 'anchored' },
    });
    await supported.evaluator.evaluateRangeFunctionCallCooperatively(
      rangeCall('rate', [anchoredRange]), 200, context(anchoredRange),
    );
    expect(
      supported.runtime.cooperativeRangeFunction
        .evaluateRangeFunctionCooperatively.mock.calls[0]?.[9],
    ).toBe('anchored');
  });

  test('dispatches cached calls, feature checks, and cooperative fallbacks', async () => {
    const range = selector();
    const rate = rangeCall('rate', [range]);
    const cachedRateCall = {
      expression: rate,
      name: 'rate',
      selector: range,
      rangeMs: 100,
      series: [],
    };
    const rateService = callEvaluationService({ rateValue: scalar(9) });
    expect(await rateService.evaluator.evaluateCallCooperatively(
      rate, 200, callContext(range, { rateCall: cachedRateCall }),
    )).toMatchObject({ kind: 'scalar', value: 9 });
    expect(
      rateService.runtime.cachedRateCalls.evaluateCachedRateRangeCooperatively,
    ).toHaveBeenCalled();

    const otherRateCall = {
      ...cachedRateCall,
      expression: rangeCall('rate', [range]),
    };
    const abs = rangeCall('abs', [numberExpression(1)]);
    const fallback = callEvaluationService();
    expect(await fallback.evaluator.evaluateCallCooperatively(
      abs, 200, callContext(range, { rateCall: otherRateCall }),
    )).toMatchObject({ kind: 'scalar', value: 4 });
    expect(
      fallback.runtime.metricNameFinalization.evaluateExpression,
    ).toHaveBeenCalled();

    const deriv = rangeCall('deriv', [range]);
    const regression = {
      expression: deriv,
      name: 'deriv',
      selector: range,
      rangeMs: 100,
      series: [],
    };
    const regressionService = callEvaluationService({
      regressionValue: scalar(8),
    });
    expect(
      await regressionService.evaluator.evaluateCallCooperatively(
        deriv,
        200,
        callContext(range, { regressionCalls: new Map([[deriv, regression]]) }),
      ),
    ).toMatchObject({ kind: 'scalar', value: 8 });

    const sum = rangeCall('sum_over_time', [range]);
    const simple = { expression: sum, selector: range, name: 'sum_over_time' };
    const simpleService = callEvaluationService({ simpleValue: scalar(7) });
    expect(await simpleService.evaluator.evaluateCallCooperatively(
      sum, 200, callContext(range, { simpleRangeCall: simple }),
    )).toMatchObject({ kind: 'scalar', value: 7 });

    const changes = rangeCall('changes', [range]);
    const changesService = callEvaluationService({ changesValue: scalar(6) });
    expect(await changesService.evaluator.evaluateCallCooperatively(
      changes, 200, callContext(range, {}),
    )).toMatchObject({ kind: 'scalar', value: 6 });
    expect(
      changesService.runtime.callEvaluation.evaluateCachedChanges,
    ).toHaveBeenCalled();

    const quantileRange = selector();
    const quantile = rangeCall('quantile_over_time', [
      numberExpression(0.5),
      quantileRange,
    ]);
    const cachedQuantile: CachedRangeSelector = {
      expression: quantileRange,
      containsHistograms: false,
      series: [{
        labels,
        samples: [createSample({ labels, timestamp: 150, value: 5 })],
        startIndex: 0,
        endIndex: 0,
      }],
    };
    const rangeSelectors = new WeakMap<SelectorExpression, CachedRangeSelector>(
      [[quantileRange, cachedQuantile]],
    );
    const quantileService = callEvaluationService();
    expect(await quantileService.evaluator.evaluateCallCooperatively(
      quantile, 200, callContext(quantileRange, { rangeSelectors }),
    )).toMatchObject({ kind: 'vector', samples: [{ value: 5 }] });

    const experimental = callEvaluationService();
    (
      experimental.runtime.state as { enableExperimentalFunctions: boolean }
    ).enableExperimentalFunctions = false;
    await expect(
      experimental.evaluator.evaluateCallCooperatively(
        rangeCall('sort_by_label', [
          numberExpression(1),
          { kind: 'string', value: 'instance' },
        ]),
        200,
        callContext(range, {}),
      ),
    ).rejects.toThrow(
      'sort_by_label requires the promql-experimental-functions feature',
    );

    const simpleFallback = callEvaluationService({
      simpleValue: undefined,
      rangeArgs: [matrixValue([{ labels, samples: [] }])],
    });
    const fallbackResult =
      await simpleFallback.evaluator.evaluateCallCooperatively(
        sum,
        200,
        callContext(range, { simpleRangeCall: simple }),
      );
    expect(fallbackResult).toMatchObject({ kind: 'vector', samples: [] });
    expect(
      simpleFallback.runtime.cooperativeRangeFunction
        .evaluateRangeFunctionCooperatively,
    ).toHaveBeenCalled();

    const changesFallback = callEvaluationService({
      rangeArgs: [matrixValue([{ labels, samples: [] }])],
    });
    expect(await changesFallback.evaluator.evaluateCallCooperatively(
      changes, 200, callContext(range, {}),
    )).toMatchObject({ kind: 'vector', samples: [] });
  });
});
