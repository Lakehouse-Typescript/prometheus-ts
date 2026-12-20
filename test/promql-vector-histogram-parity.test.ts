import { expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample, type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { PromQLVectorSample } from '../src/promql/ast.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  evaluateVectorBinaryPair, evaluateVectorBinaryPairCooperatively,
} from '../src/promql/engine/engine-vector-binary-pair.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'latency' }, { name: 'job', value: 'api' },
]);
const input: NativeHistogramInput = {
  representation: 'float', schema: 0, count: 2, sum: 2,
  zeroCount: 0, zeroThreshold: 0, negativeSpans: [],
  positiveSpans: [{ offset: 0, length: 1 }],
  negativeCounts: [], positiveCounts: [2], customValues: [],
  counterResetHint: 'unknown',
};

function histogram(overrides: Partial<NativeHistogramInput> = {}) {
  return createNativeHistogramSample({
    labels, timestamp: 1_000, histogram: { ...input, ...overrides },
  });
}

function scalar(value: number) {
  return createSample({ labels, timestamp: 1_000, value });
}

function context() {
  const annotations: unknown[] = [];
  const value = {
    checkTimeout: vi.fn(), annotations: new Set<string>(),
    onAnnotation: (annotation: unknown) => annotations.push(annotation),
  } as unknown as PromQLQueryContext;
  return { value, annotations };
}

async function compare(
  operator: string, left: PromQLVectorSample, right: PromQLVectorSample,
  useBool = false,
) {
  const sync = context();
  const async = context();
  const options = {
    operator, useBool, pair: { left, right }, timestamp: 1_000,
    vectorMatching: undefined, delayedNameRemoval: false,
    enableTypeAndUnitLabels: false, position: '1:1',
  };
  const result = evaluateVectorBinaryPair({
    ...options, context: sync.value, resultKeys: new Set(),
  });
  expect(await evaluateVectorBinaryPairCooperatively({
    ...options, context: async.value, resultKeys: new Set(),
  })).toEqual(result);
  expect(async.annotations).toEqual(sync.annotations);
  return { result, annotations: sync.annotations };
}

test('matches histogram arithmetic and comparisons in both execution modes',
  async () => {
    const left = histogram();
    const right = histogram({ count: 3, sum: 3, positiveCounts: [3] });
    for (const operator of ['+', '-', '*', '/', '^', '%', '>', '<']) {
      const { result } = await compare(operator, left, right);
      expect(result?.kind).toBe(['+', '-'].includes(operator)
        ? 'histogram' : undefined);
    }
    for (const operator of ['==', '!=']) {
      const equal = await compare(operator, left, left, true);
      const unequal = await compare(operator, left, right, true);
      expect(equal.result?.value).toBe(Number(operator === '=='));
      expect(unequal.result?.value).toBe(Number(operator === '!='));
      expect((await compare(operator, left, right)).result?.kind)
        .toBe(operator === '!=' ? 'histogram' : undefined);
    }
    const custom = histogram({
      schema: -53, customValues: [1],
    });
    for (const operator of ['+', '-']) {
      const incompatible = await compare(operator, left, custom);
      expect(incompatible.result).toBeUndefined();
      expect(incompatible.annotations).toHaveLength(1);
    }
    const reset = histogram({ counterResetHint: 'reset' });
    const noReset = histogram({ counterResetHint: 'no-reset' });
    expect((await compare('+', reset, noReset)).annotations).toHaveLength(1);
  });

test('matches scalar scaling, trimming and omitted mixed pairs', async () => {
  const native = histogram();
  for (const operator of ['*', '/', '+', '==', '</', '>/']) {
    const left = await compare(operator, native, scalar(2));
    const right = await compare(operator, scalar(2), native);
    expect(left.result?.kind).toBe(
      ['*', '/', '</', '>/'].includes(operator) ? 'histogram' : undefined,
    );
    expect(right.result?.kind).toBe(operator === '*' ? 'histogram' : undefined);
  }
  expect((await compare('/', native, scalar(0))).result?.kind)
    .toBe('histogram');
  for (const operator of ['</', '>/']) {
    expect((await compare(operator, native, scalar(Number.NaN))).result)
      .toBeUndefined();
  }
});
