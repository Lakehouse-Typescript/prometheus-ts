import { describe, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type {
  PromQLVector,
  PromQLVectorSample,
  VectorMatching,
} from '../src/promql/ast.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLCooperativeVectorBinaryService,
} from
  '../src/promql/engine/engine-cooperative-vector-binary.js';

function sample(
  instance: string,
  value: number,
  job = 'api',
): PromQLVectorSample {
  return createSample({
    labels: normalizeLabels([
      { name: 'instance', value: instance },
      { name: 'job', value: job },
    ]),
    timestamp: 1_000,
    value,
  });
}

function vector(samples: readonly PromQLVectorSample[]): PromQLVector {
  return { kind: 'vector', samples };
}

function matchingContext(step = 0): PromQLQueryContext {
  return {
    step,
    checkTimeout: vi.fn(),
    annotations: new Set(),
  } as unknown as PromQLQueryContext;
}

function service(): PromQLCooperativeVectorBinaryService {
  return new PromQLCooperativeVectorBinaryService({
    state: { enableTypeAndUnitLabels: false, enableDelayedNameRemoval: false },
  } as never);
}

const onJob: VectorMatching = { mode: 'on', labels: ['job'], include: [] };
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

function histogramSample(instance: string): PromQLVectorSample {
  const labels = normalizeLabels([
    { name: 'instance', value: instance },
    { name: 'job', value: 'api' },
  ]);
  return createNativeHistogramSample({
    labels,
    timestamp: 1_000,
    histogram: histogramInput,
  });
}

describe('cooperative vector binary matching coverage', () => {
  test('evaluates positional and keyed matches and yields while processing large vectors', async () => {
    const leftSamples = Array.from({ length: 1_025 }, (_, index) =>
      sample(String(index), index + 1),
    );
    const rightSamples = leftSamples.map((item) => ({
      ...item,
      value: item.value + 1,
    }));
    const context = matchingContext(1_000);
    const positional = await service().evaluateVectorVectorBinaryCooperatively(
      '+', false, vector(leftSamples), vector(rightSamples), 1_000, context,
    );
    expect(positional.samples).toHaveLength(1_025);
    expect(positional.samples[1]?.value).toBe(5);
    expect(
      (context.checkTimeout as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThanOrEqual(2);

    const keyed = await service().evaluateVectorVectorBinaryCooperatively(
      '+', false,
      vector([sample('a', 2), sample('b', 4)]),
      vector([sample('b', 10), sample('a', 20)]),
      1_000,
      matchingContext(),
    );
    expect(keyed.samples.map(({ value }) => value)).toEqual([22, 14]);

    const reindexed = await service().evaluateVectorVectorBinaryCooperatively(
      '+',
      false,
      vector(leftSamples),
      vector([...rightSamples].reverse()),
      1_000,
      matchingContext(1_000),
    );
    expect(reindexed.samples).toHaveLength(1_025);

    const noComparisonMatch =
      await service().evaluateVectorVectorBinaryCooperatively(
        '>',
        false,
        vector([sample('a', 1)]),
        vector([sample('a', 2)]),
        1_000,
        matchingContext(),
      );
    expect(noComparisonMatch.samples).toEqual([]);
    const keyedNoComparisonMatch =
      await service().evaluateVectorVectorBinaryCooperatively(
        '>',
        false,
        vector([sample('a', 1)]),
        vector([sample('a', 2), sample('other', 0)]),
        1_000,
        matchingContext(),
      );
    expect(keyedNoComparisonMatch.samples).toEqual([]);

    const histogramLabels = histogramSample('histogram').labels;
    const histogram = histogramSample('histogram');
    const histogramMatched =
      await service().evaluateVectorVectorBinaryCooperatively(
        '*',
        false,
        vector([histogram]),
        vector([
          createSample({ labels: histogramLabels, timestamp: 1_000, value: 2 }),
          sample('other', 3),
        ]),
        1_000,
        matchingContext(),
      );
    expect(histogramMatched.samples[0]?.kind).toBe('histogram');
    const omittedHistogramMatch =
      await service().evaluateVectorVectorBinaryCooperatively(
        '+',
        false,
        vector([histogram]),
        vector([
          createSample({ labels: histogramLabels, timestamp: 1_000, value: 2 }),
          sample('other', 3),
        ]),
        1_000,
        matchingContext(),
      );
    expect(omittedHistogramMatch.samples).toEqual([]);

    const setLeft = vector(leftSamples);
    const setRight = vector(rightSamples);
    expect((await service().evaluateVectorVectorBinaryCooperatively(
      'and', false, setLeft, setRight, 1_000, matchingContext(1_000),
    )).samples).toHaveLength(1_025);
    expect((await service().evaluateVectorVectorBinaryCooperatively(
      'unless', false, setLeft, setRight, 1_000, matchingContext(1_000),
    )).samples).toHaveLength(0);
    expect((await service().evaluateVectorVectorBinaryCooperatively(
      'or', false, setLeft, setRight, 1_000, matchingContext(1_000),
    )).samples).toHaveLength(1_025);
  });

  test('evaluates set operators, group cardinalities and fill values', async () => {
    const largeLeft = Array.from({ length: 1_025 }, (_, index) =>
      sample(String(index), index + 1),
    );
    const largeRight = largeLeft.map((item) => ({
      ...item,
      value: item.value + 1,
    }));
    const left = vector([sample('a', 2), sample('b', 4)]);
    const right = vector([sample('a', 10), sample('c', 20)]);
    expect((await service().evaluateVectorVectorBinaryCooperatively(
      'and', false, left, right, 1_000, matchingContext(),
    )).samples).toHaveLength(1);
    expect((await service().evaluateVectorVectorBinaryCooperatively(
      'unless', false, left, right, 1_000, matchingContext(),
    )).samples).toHaveLength(1);
    expect((await service().evaluateVectorVectorBinaryCooperatively(
      'or', false, left, right, 1_000, matchingContext(),
    )).samples).toHaveLength(3);

    const manyToOne = await service().evaluateVectorVectorBinaryCooperatively(
      '+', false,
      vector([sample('a', 2), sample('b', 4)]),
      vector([sample('source', 10)]),
      1_000,
      matchingContext(),
      { mode: 'on', labels: ['job'], cardinality: 'many-to-one', include: [] },
    );
    expect(manyToOne.samples).toHaveLength(2);

    const oneToMany = await service().evaluateVectorVectorBinaryCooperatively(
      '+',
      false,
      vector([sample('source', 10)]),
      vector([
        sample('a', 2),
        sample('b', 4),
        sample('unmatched', 6, 'worker'),
      ]),
      1_000,
      matchingContext(),
      { mode: 'on', labels: ['job'], cardinality: 'one-to-many', include: [] },
    );
    expect(oneToMany.samples).toHaveLength(2);

    const fill = await service().evaluateVectorVectorBinaryCooperatively(
      '+', false,
      vector([sample('left', 2)]),
      vector([sample('right', 10)]),
      1_000,
      matchingContext(),
      {
        mode: 'on', labels: ['job', 'instance'], include: [],
        fillValues: { left: 3, right: 5 },
      },
    );
    expect(
      fill.samples.map(({ value }) => value).sort((a, b) => a - b),
    ).toEqual([7, 13]);

    const manyToOneLarge =
      await service().evaluateVectorVectorBinaryCooperatively(
        '+',
        false,
        vector(largeLeft),
        vector([sample('source', 10)]),
        1_000,
        matchingContext(1_000),
        {
          mode: 'on',
          labels: ['job'],
          cardinality: 'many-to-one',
          include: [],
        },
      );
    expect(manyToOneLarge.samples).toHaveLength(1_025);

    const oneToManyLarge =
      await service().evaluateVectorVectorBinaryCooperatively(
        '+',
        false,
        vector([sample('source', 10)]),
        vector(largeRight),
        1_000,
        matchingContext(1_000),
        {
          mode: 'on',
          labels: ['job'],
          cardinality: 'one-to-many',
          include: [],
        },
      );
    expect(oneToManyLarge.samples).toHaveLength(1_025);

    const oneToManyHistogram =
      await service().evaluateVectorVectorBinaryCooperatively(
        '*',
        false,
        vector([histogramSample('source')]),
        vector([sample('a', 2), sample('b', 4)]),
        1_000,
        matchingContext(),
        {
          mode: 'on',
          labels: ['job'],
          cardinality: 'one-to-many',
          include: [],
        },
      );
    expect(oneToManyHistogram.samples).toHaveLength(2);

    const fillLoop = await service().evaluateVectorVectorBinaryCooperatively(
      '+',
      false,
      vector(largeLeft),
      vector(largeRight),
      1_000,
      matchingContext(1_000),
      {
        mode: 'on',
        labels: ['instance', 'job'],
        include: [],
        fillValues: { left: 1, right: 2 },
      },
    );
    expect(fillLoop.samples).toHaveLength(1_025);

    const histogramResult =
      await service().evaluateVectorVectorBinaryCooperatively(
        '*',
        false,
        vector([histogramSample('histogram')]),
        vector([sample('histogram', 2)]),
        1_000,
        matchingContext(),
      );
    expect(histogramResult.samples[0]?.kind).toBe('histogram');

    const fillRightHistogram =
      await service().evaluateVectorVectorBinaryCooperatively(
        '*',
        false,
        vector([histogramSample('fill-right')]),
        vector([]),
        1_000,
        matchingContext(),
        {
          mode: 'on',
          labels: ['instance', 'job'],
          include: [],
          fillValues: { right: 2 },
        },
      );
    expect(fillRightHistogram.samples[0]?.kind).toBe('histogram');

    const fillLeftHistogram =
      await service().evaluateVectorVectorBinaryCooperatively(
        '*',
        false,
        vector([]),
        vector([histogramSample('fill-left')]),
        1_000,
        matchingContext(),
        {
          mode: 'on',
          labels: ['instance', 'job'],
          include: [],
          fillValues: { left: 2 },
        },
      );
    expect(fillLeftHistogram.samples[0]?.kind).toBe('histogram');
  });

  test('rejects invalid set cardinalities and duplicate matching groups', async () => {
    await expect(service().evaluateVectorVectorBinaryCooperatively(
      'and', false,
      vector([sample('a', 1)]),
      vector([sample('a', 1)]),
      1_000,
      matchingContext(),
      { ...onJob, cardinality: 'many-to-one' },
    )).rejects.toThrow('Set operators do not accept group_left or group_right');

    await expect(service().evaluateVectorVectorBinaryCooperatively(
      '+', false,
      vector([sample('a', 1), sample('b', 2)]),
      vector([sample('c', 3), sample('d', 4)]),
      1_000,
      matchingContext(),
      onJob,
    )).rejects.toThrow('Many-to-many vector matching is not supported');

    await expect(
      service().evaluateVectorVectorBinaryCooperatively(
        '+',
        false,
        vector([sample('a', 1)]),
        vector([sample('b', 2), sample('c', 3)]),
        1_000,
        matchingContext(),
        { ...onJob, cardinality: 'many-to-one' },
      ),
    ).rejects.toThrow(
      'group_left requires the right side to have unique matching labels',
    );

    await expect(
      service().evaluateVectorVectorBinaryCooperatively(
        '+',
        false,
        vector([sample('a', 1), sample('b', 2)]),
        vector([sample('c', 3)]),
        1_000,
        matchingContext(),
        { ...onJob, cardinality: 'one-to-many' },
      ),
    ).rejects.toThrow(
      'group_right requires the left side to have unique matching labels',
    );
  });
});
