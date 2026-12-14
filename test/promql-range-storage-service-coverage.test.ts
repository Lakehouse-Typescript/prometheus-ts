import { describe, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import {
  labelsFingerprint,
  normalizeLabels,
  type Label,
  type LabelMatcher,
} from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type {
  CallExpression,
  Expression,
  SelectorExpression,
} from '../src/promql/ast.js';
import type {
  CachedRateRangeCall,
  CachedRateRangeSeries,
  CachedRangeSelector,
  CachedRangeSelectorSeries,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLRangeEvaluationService,
} from '../src/promql/engine/engine-evaluate-range-with-storage.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'range_metric' },
  { name: 'job', value: 'api' },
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

function selector(rangeMs = 2_000): SelectorExpression {
  return {
    kind: 'selector',
    name: 'range_metric',
    matchers: [{ name: '__name__', operator: '=', value: 'range_metric' }],
    rangeMs,
    offsetMs: 0,
  } as unknown as SelectorExpression;
}

function instantSelector(name = 'range_metric'): SelectorExpression {
  return {
    kind: 'selector',
    name,
    matchers: [{ name: '__name__', operator: '=', value: name }],
    offsetMs: 0,
  };
}

function sample(
  timestamp: number,
  value: number,
  sampleLabels: readonly Label[] = labels,
): Sample {
  return createSample({ labels: sampleLabels, timestamp, value });
}

function histogram(
  timestamp: number,
  sampleLabels: readonly Label[] = labels,
): Sample {
  return createNativeHistogramSample({
    labels: sampleLabels,
    timestamp,
    histogram: histogramInput,
  });
}

function cachedSeries(
  samples: readonly Sample[],
  sampleLabels: readonly Label[] = labels,
): CachedRangeSelectorSeries {
  return { labels: sampleLabels, samples, startIndex: 0, endIndex: 0 };
}

function cached(
  selected: SelectorExpression,
  items: readonly CachedRangeSelectorSeries[],
  containsHistograms = false,
): CachedRangeSelector {
  return { expression: selected, series: items, containsHistograms };
}

function call(
  name: string,
  args: readonly Expression[],
): Extract<Expression, { kind: 'call' }> {
  return { kind: 'call', name, arguments: args } as Extract<
    Expression,
    { kind: 'call' }
  >;
}

function context(
  selected: SelectorExpression,
  value: CachedRangeSelector,
  rateCall?: CallExpression,
  rateCache?: CachedRateRangeCall,
  storage?: PromQLQueryContext['storage'],
): PromQLQueryContext {
  const rangeEvaluation: {
    rangeSelectors: WeakMap<SelectorExpression, CachedRangeSelector>;
    rateCalls?: WeakMap<CallExpression, CachedRateRangeCall>;
  } = { rangeSelectors: new WeakMap([[selected, value]]) };
  if (rateCall !== undefined && rateCache !== undefined) {
    rangeEvaluation.rateCalls = new WeakMap([[rateCall, rateCache]]);
  }
  return {
    start: 0,
    end: 10_000,
    step: 1_000,
    queryStart: 0,
    queryEnd: 10_000,
    checkTimeout: vi.fn(),
    lookbackDeltaMs: 300_000,
    useStartTimestamps: false,
    annotations: new Set(),
    budget: { samples: 0, peakSamples: 0, subqueryEvaluations: 0 },
    rangeEvaluation,
    storage,
  } as unknown as PromQLQueryContext;
}

function preparedStorage(
  items: readonly { labels: readonly Label[]; samples: readonly Sample[] }[],
): NonNullable<PromQLQueryContext['storage']> {
  return {
    instantSeriesAreLabelOrdered: true,
    instantSeriesCountHint: items.length,
    async *iterateRawRange(matchers: readonly LabelMatcher[]) {
      for (const item of items) {
        const matches = matchers.every((matcher) => {
          const label = item.labels.find(({ name }) => name === matcher.name);
          if (matcher.operator === '=') {return label?.value === matcher.value;}
          if (matcher.operator === '!=') {
            return label?.value !== matcher.value;
          }
          return false;
        });
        if (matches) {yield item;}
      }
    },
  } as unknown as NonNullable<PromQLQueryContext['storage']>;
}

function preparedContext(
  selected: SelectorExpression,
  items: readonly { labels: readonly Label[]; samples: readonly Sample[] }[],
): PromQLQueryContext {
  return context(
    selected,
    cached(selected, []),
    undefined,
    undefined,
    preparedStorage(items),
  );
}

function makeService(
  bounds: (
    timestamp: number,
  ) => { rangeStart: number; rangeEnd: number } | undefined = (timestamp) => ({
    rangeStart: timestamp - 2_000,
    rangeEnd: timestamp,
  }),
) {
  const consumeSamples = vi.fn();
  const createLabelJoinLabelTransformer = vi.fn(
    (destination: string, separator: string, sourceNames: readonly string[]) =>
      (sourceLabels: readonly Label[]) =>
        normalizeLabels([
          ...sourceLabels.filter((item) => item.name !== destination),
          {
            name: destination,
            value: sourceNames
              .map(
                (name) =>
                  sourceLabels.find((item) => item.name === name)?.value ?? '',
              )
              .join(separator),
          },
        ]),
  );
  const labelReplace = vi.fn((args: readonly unknown[]) => args[0]);
  const evaluateCachedRateSeriesValueFast = vi.fn(
    () => 1 as number | undefined,
  );
  const evaluateCachedRateRangeCooperatively = vi.fn(
    async (_cache: unknown, _timestamp: number) => ({
      kind: 'vector' as const,
      samples: [] as Sample[],
    }),
  );
  const resolveAtTimestamp = vi.fn(
    (_at: unknown, timestamp: number) => timestamp,
  );
  const cachedRollingExtremeValue = vi.fn(
    (_name: string, item: CachedRangeSelectorSeries) => {
      const values = item.samples.map((item) =>
        'value' in item ? item.value : Number.NaN,
      );
      return values[0] ?? Number.NaN;
    },
  );
  const rangeSelectorBounds = vi.fn(
    (_selector: SelectorExpression, timestamp: number) => bounds(timestamp),
  );
  return {
    subject: new PromQLRangeEvaluationService({
      state: {
        enableDelayedNameRemoval: false,
        enableTypeAndUnitLabels: false,
      },
      cachedRateBounds: { rangeSelectorBounds },
      cachedRegressionRange: { cachedRollingExtremeValue },
      histogramQuantile: { createLabelJoinLabelTransformer, labelReplace },
      cachedRateCalls: {
        evaluateCachedRateSeriesValueFast,
        evaluateCachedRateRangeCooperatively,
      },
      subqueries: { consumeSamples, resolveAtTimestamp },
    } as never),
    consumeSamples,
    cachedRollingExtremeValue,
    rangeSelectorBounds,
    createLabelJoinLabelTransformer,
    labelReplace,
    evaluateCachedRateSeriesValueFast,
    evaluateCachedRateRangeCooperatively,
    resolveAtTimestamp,
  };
}

function outputSeries(): Map<
  string,
  { labels: readonly Label[]; samples: Sample[]; lastTimestamp: number }
> {
  return new Map();
}

function tryDirectRange(
  subject: PromQLRangeEvaluationService,
  expression: Expression,
  start: number,
  end: number,
  step: number,
  queryContext: PromQLQueryContext,
  series: ReturnType<typeof outputSeries>,
  _reserveRangeResult?: unknown,
): Promise<boolean> {
  return subject.tryAppendDirectRangeCooperatively(
    expression,
    start,
    end,
    step,
    queryContext,
    undefined,
    series,
    () => {},
    () => {},
  );
}

describe('storage-backed PromQL range service coverage', () => {
  test('covers cached simple-range sample summaries, rolling windows, and fallbacks', async () => {
    const run = async (
      name: string,
      samples: readonly Sample[],
      options: {
        rangeStart?: number;
        rangeEnd?: number;
        step?: number;
        bounds?: (
          timestamp: number,
        ) => { rangeStart: number; rangeEnd: number } | undefined;
        containsHistograms?: boolean;
        seriesList?: readonly CachedRangeSelectorSeries[];
      } = {},
    ) => {
      const selected = selector();
      const cache = cached(
        selected,
        options.seriesList ?? [cachedSeries(samples)],
        options.containsHistograms,
      );
      const service = makeService(options.bounds);
      const result = outputSeries();
      const accepted = await tryDirectRange(
        service.subject,
        call(name, [selected]),
        options.rangeStart ?? 2_000,
        options.rangeEnd ?? 2_000,
        options.step ?? 1_000,
        context(selected, cache),
        result,
        vi.fn(),
      );
      return { accepted, result, service };
    };

    expect((await run('sum_over_time', [sample(1_000, -1)])).accepted).toBe(
      false,
    );
    expect(
      (await run('sum_over_time', [sample(1_000, Number.NaN)])).accepted,
    ).toBe(false);
    expect(
      (await run('sum_over_time', [sample(1_000, 1e-8), sample(2_000, 1)]))
        .accepted,
    ).toBe(false);
    expect(
      (await run('sum_over_time', [sample(1_000, 1e308), sample(2_000, 1e308)]))
        .accepted,
    ).toBe(false);

    const zeroSum = await run('sum_over_time', [
      sample(1_000, 0),
      sample(2_000, 0),
    ]);
    expect(zeroSum.accepted).toBe(true);
    expect([...zeroSum.result.values()][0]?.samples[0]).toMatchObject({
      value: 0,
      timestamp: 2_000,
    });

    const largeSummary = await run(
      'sum_over_time',
      Array.from({ length: 8_193 }, (_, index) => sample(index + 1, 1)),
      { bounds: () => ({ rangeStart: 0, rangeEnd: 9_000 }) },
    );
    expect(largeSummary.accepted).toBe(true);

    const irregular = await run('avg_over_time', [
      sample(1_000, 1), sample(2_000, 2), sample(4_000, 3),
    ], { rangeStart: 4_000, rangeEnd: 4_000 });
    expect(irregular.accepted).toBe(true);

    const dense = await run(
      'avg_over_time',
      [sample(1_000, 1), sample(2_000, 2), sample(3_000, 3)],
      {
        rangeStart: 2_000,
        rangeEnd: 3_000,
      },
    );
    expect(dense.accepted).toBe(true);
    expect(
      [...dense.result.values()][0]?.samples.map((item) =>
        'value' in item ? item.value : undefined,
      ),
    ).toEqual([1.5, 2.5]);

    expect(
      (await run('sum_over_time', [sample(1_000, 1), sample(1_000, 2)]))
        .accepted,
    ).toBe(true);
    expect((await run('sum_over_time', [sample(1_000, 1), sample(2_000, 2)], {
      bounds: () => undefined,
    })).accepted).toBe(false);
    expect(
      (
        await run('sum_over_time', [sample(1_000, 1)], {
          containsHistograms: true,
        })
      ).accepted,
    ).toBe(false);
    expect(
      (
        await run('count_over_time', [sample(1_000, 1)], {
          containsHistograms: true,
        })
      ).accepted,
    ).toBe(true);

    const duplicateLabels = normalizeLabels([
      { name: '__name__', value: 'other_metric' },
      { name: 'job', value: 'api' },
    ]);
    expect(
      (
        await run('sum_over_time', [sample(1_000, 1)], {
          seriesList: [
            cachedSeries([sample(1_000, 1)]),
            cachedSeries([sample(1_000, 2)], duplicateLabels),
          ],
        })
      ).accepted,
    ).toBe(false);
  });

  test('maintains rolling cached quantiles across changing windows', async () => {
    const selected = selector(65_000);
    const samples = Array.from({ length: 66 }, (_, index) =>
      sample((index + 1) * 1_000, index),
    );
    const cache = cached(selected, [cachedSeries(samples)]);
    const service = makeService((timestamp) => timestamp === 65_000
      ? { rangeStart: 0, rangeEnd: 65_000 }
      : { rangeStart: 64_000, rangeEnd: 66_000 });
    const result = outputSeries();

    await expect(tryDirectRange(service.subject, 
      call('quantile_over_time', [{ kind: 'number', value: 0.5 }, selected]),
      65_000,
      66_000,
      1_000,
      context(selected, cache),
      result,
      vi.fn(),
    )).resolves.toBe(true);

    expect(
      [...result.values()][0]?.samples.map((item) =>
        'value' in item ? item.value : undefined,
      ),
    ).toHaveLength(2);
    expect([...result.values()][0]?.samples[1]).toMatchObject({
      timestamp: 66_000,
      value: 64.5,
    });

    const descendingSelector = selector(3_000);
    const descendingCache = cached(descendingSelector, [cachedSeries([
      sample(1_000, 3), sample(2_000, 2), sample(3_000, 1),
    ])]);
    const descending = makeService((timestamp) => ({
      rangeStart: timestamp - 3_000,
      rangeEnd: timestamp,
    }));
    const descendingOutput = outputSeries();
    await expect(
      tryDirectRange(
        descending.subject,
        call('quantile_over_time', [
          { kind: 'number', value: 0.5 },
          descendingSelector,
        ]),
        3_000,
        3_000,
        1_000,
        context(descendingSelector, descendingCache),
        descendingOutput,
        vi.fn(),
      ),
    ).resolves.toBe(true);
    expect([...descendingOutput.values()][0]?.samples[0]).toMatchObject({
      value: 2,
    });
  });

  test('selects prepared instant series from dense and lookback windows', async () => {
    const selected = instantSelector();
    const denseSampleSeries = {
      labels,
      key: 'dense',
      samples: [sample(1_000, 1), sample(2_000, 2)],
    };
    const dense = makeService();
    const denseOutput = outputSeries();
    await expect(
      tryDirectRange(
        dense.subject,
        selected,
        1_000,
        2_000,
        1_000,
        preparedContext(selected, [denseSampleSeries]),
        denseOutput,
        vi.fn(),
      ),
    ).resolves.toBe(true);
    expect(
      [...denseOutput.values()][0]?.samples.map((item) =>
        'value' in item ? item.value : undefined,
      ),
    ).toEqual([1, 2]);

    const stale = createSample({
      labels,
      timestamp: 3_000,
      value: Number.NaN,
      stale: true,
    });
    const sparse = makeService();
    const sparseSeries = {
      labels,
      key: 'sparse',
      samples: [sample(1_000, 3), sample(1_500, 4), stale],
    };
    const sparseOutput = outputSeries();
    await expect(
      tryDirectRange(
        sparse.subject,
        selected,
        1_000,
        2_000,
        1_000,
        preparedContext(selected, [sparseSeries]),
        sparseOutput,
        vi.fn(),
      ),
    ).resolves.toBe(true);
    expect(
      [...sparseOutput.values()][0]?.samples.map((item) =>
        'value' in item ? item.value : undefined,
      ),
    ).toEqual([3, 4]);

    const duplicate = makeService();
    const duplicateSeries = [
      denseSampleSeries,
      { ...denseSampleSeries, labels: normalizeLabels([...labels]) },
    ];
    await expect(
      tryDirectRange(
        duplicate.subject,
        selected,
        1_000,
        2_000,
        1_000,
        preparedContext(selected, duplicateSeries),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);

    const empty = makeService();
    const emptySeries = {
      labels,
      key: 'empty',
      samples: [],
    };
    const emptyOutput = outputSeries();
    await expect(
      tryDirectRange(
        empty.subject,
        selected,
        1_000,
        2_000,
        1_000,
        preparedContext(selected, [emptySeries]),
        emptyOutput,
        vi.fn(),
      ),
    ).resolves.toBe(true);
    expect(emptyOutput.size).toBe(0);
  });

  test('applies prepared selector label calls on dense and sparse windows', async () => {
    const selected = instantSelector();
    const dense = makeService();
    const denseSeries = {
      labels,
      key: 'dense-label-call',
      samples: [sample(1_000, 1), sample(2_000, 2)],
    };
    const denseOutput = outputSeries();
    await expect(tryDirectRange(dense.subject, 
      call('label_join', [
        selected,
        { kind: 'string', value: 'joined' },
        { kind: 'string', value: '-' },
        { kind: 'string', value: 'job' },
      ]),
      1_000,
      2_000,
      1_000,
      preparedContext(selected, [denseSeries]),
      denseOutput,
      vi.fn(),
    )).resolves.toBe(true);
    expect([...denseOutput.values()][0]?.labels).toContainEqual({
      name: 'joined',
      value: 'api',
    });
    expect([...denseOutput.values()][0]?.samples).toHaveLength(2);

    const sparse = makeService();
    const sparseSeries = {
      labels,
      key: 'sparse-label-call',
      samples: [sample(500, 3), sample(1_500, 4)],
    };
    const sparseOutput = outputSeries();
    await expect(tryDirectRange(sparse.subject, 
      call('label_replace', [
        selected,
        { kind: 'string', value: 'copy' },
        { kind: 'string', value: '$1' },
        { kind: 'string', value: 'job' },
        { kind: 'string', value: '(.*)' },
      ]),
      1_000,
      2_000,
      1_000,
      preparedContext(selected, [sparseSeries]),
      sparseOutput,
      vi.fn(),
    )).resolves.toBe(true);
    expect(
      [...sparseOutput.values()][0]?.samples.map((item) =>
        'value' in item ? item.value : undefined,
      ),
    ).toEqual([3, 4]);

    const invalid = makeService();
    await expect(
      tryDirectRange(
        invalid.subject,
        call('label_join', [selected, { kind: 'number', value: 1 }]),
        1_000,
        2_000,
        1_000,
        context(selected, cached(selected, [])),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);
    await expect(
      tryDirectRange(
        invalid.subject,
        call('label_replace', [selected]),
        1_000,
        2_000,
        1_000,
        context(selected, cached(selected, [])),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);

    const mismatchedTransform = makeService();
    mismatchedTransform.labelReplace.mockReturnValue({
      kind: 'vector',
      samples: [],
    });
    await expect(
      tryDirectRange(
        mismatchedTransform.subject,
        call('label_replace', [
          selected,
          { kind: 'string', value: 'copy' },
          { kind: 'string', value: '$1' },
          { kind: 'string', value: 'job' },
          { kind: 'string', value: '(.*)' },
        ]),
        1_000,
        2_000,
        1_000,
        preparedContext(selected, [denseSeries]),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);
  });

  test('appends cached unaggregated and grouped rate ranges', async () => {
    const selected = {
      ...selector(),
      at: { kind: 'number', value: 1 },
    } as unknown as SelectorExpression;
    const rateExpression = call('rate', [
      selected,
    ]) as unknown as CallExpression;
    const outputLabels = normalizeLabels([{ name: 'job', value: 'api' }]);
    const rateSeries = {
      labels,
      outputLabels,
      samples: [sample(1_000, 1), sample(2_000, 2)],
      resetIndexes: [],
      startIndex: 0,
      endIndex: 2,
      resetStartIndex: 0,
      resetEndIndex: 0,
      highestReadEndIndex: 2,
      metricNameAnnotated: false,
      groupedRateSafe: true,
    } as CachedRateRangeSeries;
    const rateCache = {
      expression: rateExpression,
      name: 'rate',
      selector: selected,
      rangeMs: 2_000,
      series: [rateSeries],
    } as CachedRateRangeCall;

    const direct = makeService();
    direct.evaluateCachedRateSeriesValueFast
      .mockReturnValueOnce(undefined)
      .mockReturnValue(4);
    const directOutput = outputSeries();
    await expect(tryDirectRange(direct.subject, 
      rateExpression,
      1_000,
      2_000,
      1_000,
      context(selected, cached(selected, []), rateExpression, rateCache),
      directOutput,
      vi.fn(),
    )).resolves.toBe(true);
    expect(direct.resolveAtTimestamp).toHaveBeenCalledTimes(2);
    expect([...directOutput.values()][0]?.samples).toEqual([
      { labels: outputLabels, timestamp: 2_000, value: 4 },
    ]);

    const fallbackSeries = {
      ...rateSeries,
      resetIndexes: Array.from({ length: 1_025 }, (_, index) => index),
    };
    const fallbackCache = {
      ...rateCache,
      series: [fallbackSeries],
    } as CachedRateRangeCall;
    const fallback = makeService();
    fallback.evaluateCachedRateRangeCooperatively.mockImplementation(
      async (_cache, timestamp) => ({
        kind: 'vector',
        samples: [sample(timestamp, 5, outputLabels)],
      }),
    );
    const fallbackOutput = outputSeries();
    fallbackOutput.set(labelsFingerprint(outputLabels), {
      labels: outputLabels,
      samples: [],
      lastTimestamp: 0,
    });
    await expect(tryDirectRange(fallback.subject, 
      rateExpression,
      1_000,
      2_000,
      1_000,
      context(selected, cached(selected, []), rateExpression, fallbackCache),
      fallbackOutput,
      vi.fn(),
    )).resolves.toBe(true);
    expect([...fallbackOutput.values()][0]?.samples).toHaveLength(2);

    const duplicateExistingTarget = makeService();
    duplicateExistingTarget
      .evaluateCachedRateRangeCooperatively
      .mockImplementation(async (_cache, timestamp) => ({
        kind: 'vector',
        samples: [sample(timestamp, 5, outputLabels)],
      }));
    const duplicateExistingOutput = outputSeries();
    duplicateExistingOutput.set(labelsFingerprint(outputLabels), {
      labels: outputLabels,
      samples: [],
      lastTimestamp: 1_000,
    });
    await expect(tryDirectRange(duplicateExistingTarget.subject, 
      rateExpression,
      1_000,
      1_000,
      1_000,
      context(selected, cached(selected, []), rateExpression, fallbackCache),
      duplicateExistingOutput,
      vi.fn(),
    )).rejects.toThrow('vector cannot contain metrics with the same labelset');

    const missingCache = makeService();
    await expect(
      tryDirectRange(
        missingCache.subject,
        rateExpression,
        1_000,
        1_000,
        1_000,
        context(selected, cached(selected, [])),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);
    const resetsCache = { ...rateCache, name: 'resets' } as CachedRateRangeCall;
    await expect(tryDirectRange(missingCache.subject, 
      rateExpression,
      1_000,
      1_000,
      1_000,
      context(selected, cached(selected, []), rateExpression, resetsCache),
      outputSeries(),
      vi.fn(),
    )).resolves.toBe(false);

    const aggregateExpression = {
      kind: 'aggregate',
      operator: 'sum',
      expression: rateExpression,
    } as unknown as Extract<Expression, { kind: 'aggregate' }>;
    const groupedCache = {
      ...rateCache,
      aggregate: {
        groupIndexes: [0],
        groups: [
          {
            labels: outputLabels,
            sum: { value: 0, correction: 0 },
            count: 1,
            dropName: false,
          },
        ],
      },
    } as CachedRateRangeCall;
    const grouped = makeService();
    const clonedOutputLabels = normalizeLabels([{ name: 'job', value: 'api' }]);
    grouped.evaluateCachedRateRangeCooperatively.mockResolvedValue({
      kind: 'vector',
      samples: [sample(1_000, 7, clonedOutputLabels)],
    });
    const groupedOutput = outputSeries();
    await expect(tryDirectRange(grouped.subject, 
      aggregateExpression,
      1_000,
      1_000,
      1_000,
      context(selected, cached(selected, []), rateExpression, groupedCache),
      groupedOutput,
      vi.fn(),
    )).resolves.toBe(true);
    expect([...groupedOutput.values()][0]?.samples[0]).toMatchObject({
      timestamp: 1_000,
      value: 7,
    });

    const manyOutputLabels = Array.from({ length: 1_025 }, (_, index) =>
      normalizeLabels([{ name: 'job', value: `job-${index}` }]),
    );
    const manyGroupCache = {
      ...rateCache,
      aggregate: {
        groupIndexes: [],
        groups: manyOutputLabels.map((groupLabels) => ({
          labels: groupLabels,
          sum: { value: 0, correction: 0 },
          count: 1,
          dropName: false,
        })),
      },
    } as CachedRateRangeCall;
    const manyGroups = makeService();
    manyGroups.evaluateCachedRateRangeCooperatively.mockImplementation(
      async (_cache, timestamp) => ({
        kind: 'vector',
        samples: manyOutputLabels.map((groupLabels) =>
          sample(timestamp, 3, groupLabels),
        ),
      }),
    );
    const manyGroupsOutput = outputSeries();
    await expect(tryDirectRange(manyGroups.subject, 
      aggregateExpression,
      1_000,
      2_000,
      1_000,
      context(selected, cached(selected, []), rateExpression, manyGroupCache),
      manyGroupsOutput,
      vi.fn(),
    )).resolves.toBe(true);
    expect(manyGroupsOutput.size).toBe(1_025);
    expect([...manyGroupsOutput.values()][0]?.samples).toHaveLength(2);

    const duplicateResponse = makeService();
    duplicateResponse.evaluateCachedRateRangeCooperatively.mockImplementation(
      async (_cache, timestamp) => ({
        kind: 'vector',
        samples: [
          sample(timestamp, 1, outputLabels),
          sample(timestamp, 2, outputLabels),
        ],
      }),
    );
    await expect(tryDirectRange(duplicateResponse.subject, 
      aggregateExpression,
      1_000,
      1_000,
      1_000,
      context(selected, cached(selected, []), rateExpression, groupedCache),
      outputSeries(),
      vi.fn(),
    )).rejects.toThrow('vector cannot contain metrics with the same labelset');

    const unmatchedResponse = makeService();
    unmatchedResponse.evaluateCachedRateRangeCooperatively.mockImplementation(
      async (_cache, timestamp) => ({
        kind: 'vector',
        samples: [
          sample(
            timestamp,
            1,
            normalizeLabels([{ name: 'job', value: 'other' }]),
          ),
        ],
      }),
    );
    await expect(tryDirectRange(unmatchedResponse.subject, 
      aggregateExpression,
      1_000,
      1_000,
      1_000,
      context(selected, cached(selected, []), rateExpression, groupedCache),
      outputSeries(),
      vi.fn(),
    )).rejects.toThrow('Cached rate output did not match its prepared series');

    const duplicateGroupCache = {
      ...groupedCache,
      aggregate: {
        groupIndexes: [0, 1],
        groups: [
          {
            labels: outputLabels,
            sum: { value: 0, correction: 0 },
            count: 1,
            dropName: false,
          },
          {
            labels: outputLabels,
            sum: { value: 0, correction: 0 },
            count: 1,
            dropName: false,
          },
        ],
      },
    } as CachedRateRangeCall;
    await expect(
      tryDirectRange(
        grouped.subject,
        aggregateExpression,
        1_000,
        1_000,
        1_000,
        context(
          selected,
          cached(selected, []),
          rateExpression,
          duplicateGroupCache,
        ),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);
  });

  test('evaluates prepared aggregate groups with overflow, extrema, and stale samples', async () => {
    const selected = instantSelector();
    const otherLabels = normalizeLabels([
      { name: '__name__', value: 'range_metric' },
      { name: 'job', value: 'api' },
      { name: 'instance', value: 'two' },
    ]);
    const staleLabels = normalizeLabels([
      { name: '__name__', value: 'range_metric' },
      { name: 'job', value: 'worker' },
    ]);
    const thirdLabels = normalizeLabels([
      { name: '__name__', value: 'range_metric' },
      { name: 'job', value: 'api' },
      { name: 'instance', value: 'three' },
    ]);
    const prepared = [
      {
        labels,
        key: 'api-one',
        samples: [sample(1_000, 1e308), sample(2_000, 2)],
      },
      {
        labels: otherLabels,
        key: 'api-two',
        samples: [
          sample(1_000, 1e308, otherLabels),
          sample(2_000, 3, otherLabels),
        ],
      },
      {
        labels: thirdLabels,
        key: 'api-three',
        samples: [
          sample(1_000, 1e308, thirdLabels),
          sample(2_000, 4, thirdLabels),
        ],
      },
      {
        labels: staleLabels,
        key: 'worker-stale',
        samples: [
          createSample({
            labels: staleLabels,
            timestamp: 1_000,
            value: Number.NaN,
            stale: true,
          }),
        ],
      },
    ];
    const avgService = makeService();
    const averageOutput = outputSeries();
    await expect(tryDirectRange(avgService.subject, 
      {
        kind: 'aggregate',
        operator: 'avg',
        grouping: { mode: 'by', labels: ['job'] },
        expression: selected,
      } as unknown as Extract<Expression, { kind: 'aggregate' }>,
      1_000,
      2_000,
      1_000,
      preparedContext(selected, prepared),
      averageOutput,
      vi.fn(),
    )).resolves.toBe(true);
    expect(averageOutput.size).toBe(1);
    expect(
      [...averageOutput.values()][0]?.samples.map((item) =>
        'value' in item ? item.value : undefined,
      ),
    ).toEqual([1e308, 3]);

    const extremaPrepared = [
      {
        labels,
        key: 'api-nan',
        samples: [sample(1_000, Number.NaN), sample(2_000, 4)],
      },
      {
        labels: otherLabels,
        key: 'api-finite',
        samples: [sample(1_000, 3, otherLabels), sample(2_000, 2, otherLabels)],
      },
    ];
    const extremaService = makeService();
    const minimumOutput = outputSeries();
    await expect(tryDirectRange(extremaService.subject, 
      {
        kind: 'aggregate',
        operator: 'min',
        grouping: { mode: 'by', labels: ['job'] },
        expression: selected,
      } as unknown as Extract<Expression, { kind: 'aggregate' }>,
      1_000,
      2_000,
      1_000,
      preparedContext(selected, extremaPrepared),
      minimumOutput,
      vi.fn(),
    )).resolves.toBe(true);
    expect(
      [...minimumOutput.values()][0]?.samples.map((item) =>
        'value' in item ? item.value : undefined,
      ),
    ).toEqual([3, 2]);

    const unsupportedService = makeService();
    await expect(
      tryDirectRange(
        unsupportedService.subject,
        {
          kind: 'aggregate',
          operator: 'quantile',
          expression: selected,
        } as unknown as Extract<Expression, { kind: 'aggregate' }>,
        1_000,
        1_000,
        1_000,
        context(selected, cached(selected, [])),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);
    await expect(
      tryDirectRange(
        unsupportedService.subject,
        {
          kind: 'aggregate',
          operator: 'sum',
          expression: selected,
        } as unknown as Extract<Expression, { kind: 'aggregate' }>,
        1_000,
        1_000,
        1_000,
        context(selected, cached(selected, [])),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);
  });

  test('evaluates prepared binary selector pairs and rejects unsupported inputs', async () => {
    const leftSelector = instantSelector();
    const rightSelector = instantSelector('other_range_metric');
    const rightLabels = normalizeLabels([
      { name: '__name__', value: 'other_range_metric' },
      { name: 'job', value: 'api' },
    ]);
    const leftSeries = {
      labels,
      key: 'left',
      samples: [sample(1_000, 2), sample(2_000, 3)],
    };
    const rightSeries = {
      labels: rightLabels,
      key: 'right',
      samples: [sample(1_000, 4, rightLabels), sample(2_000, 5, rightLabels)],
    };
    const expression = {
      kind: 'binary', operator: '+', left: leftSelector, right: rightSelector,
    } as unknown as Extract<Expression, { kind: 'binary' }>;
    const service = makeService();
    const result = outputSeries();
    await expect(
      tryDirectRange(
        service.subject,
        expression,
        1_000,
        2_000,
        1_000,
        preparedContext(leftSelector, [leftSeries, rightSeries]),
        result,
        vi.fn(),
      ),
    ).resolves.toBe(true);
    expect(
      [...result.values()][0]?.samples.map((item) =>
        'value' in item ? item.value : undefined,
      ),
    ).toEqual([6, 8]);

    const missingLeft = makeService();
    await expect(
      tryDirectRange(
        missingLeft.subject,
        expression,
        1_000,
        1_000,
        1_000,
        context(leftSelector, cached(leftSelector, [])),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);

    const missingRight = makeService();
    const missingRightOutput = outputSeries();
    await expect(
      tryDirectRange(
        missingRight.subject,
        expression,
        1_000,
        1_000,
        1_000,
        preparedContext(leftSelector, [leftSeries]),
        missingRightOutput,
        vi.fn(),
      ),
    ).resolves.toBe(true);
    expect(missingRightOutput.size).toBe(0);

    const histogramRight = {
      ...rightSeries,
      samples: [histogram(1_000, rightLabels)],
    };
    const histogramInputService = makeService();
    await expect(
      tryDirectRange(
        histogramInputService.subject,
        expression,
        1_000,
        1_000,
        1_000,
        preparedContext(leftSelector, [leftSeries, histogramRight]),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);

    const duplicateRight = {
      ...rightSeries,
      key: 'duplicate-right',
      labels: normalizeLabels([...rightLabels]),
    };
    const duplicateRightService = makeService();
    await expect(
      tryDirectRange(
        duplicateRightService.subject,
        expression,
        1_000,
        1_000,
        1_000,
        preparedContext(leftSelector, [
          leftSeries,
          rightSeries,
          duplicateRight,
        ]),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);

    const duplicateLeftService = makeService();
    const duplicateLeft = { ...leftSeries, key: 'duplicate-left' };
    await expect(
      tryDirectRange(
        duplicateLeftService.subject,
        expression,
        1_000,
        1_000,
        1_000,
        preparedContext(leftSelector, [leftSeries, duplicateLeft, rightSeries]),
        outputSeries(),
        vi.fn(),
      ),
    ).resolves.toBe(false);

    const staleRight = {
      ...rightSeries,
      samples: [
        createSample({
          labels: rightLabels,
          timestamp: 1_000,
          value: Number.NaN,
          stale: true,
        }),
      ],
    };
    const staleService = makeService();
    const staleResult = outputSeries();
    await expect(
      tryDirectRange(
        staleService.subject,
        expression,
        1_000,
        1_000,
        1_000,
        preparedContext(leftSelector, [leftSeries, staleRight]),
        staleResult,
        vi.fn(),
      ),
    ).resolves.toBe(true);
    expect(staleResult.size).toBe(0);
  });
});
