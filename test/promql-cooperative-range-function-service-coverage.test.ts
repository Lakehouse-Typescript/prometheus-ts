import { describe, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { PromQLVector } from '../src/promql/ast.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import type {
  RangeFunctionArguments,
  RangeFunctionResume,
  RangeFunctionYield,
} from '../src/promql/engine/engine-range-types.js';
import {
  PromQLCooperativeRangeFunctionService,
} from
  '../src/promql/engine/engine-evaluate-range-function-cooperatively.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'histogram_metric' },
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

describe('cooperative range function service', () => {
  test('resumes every cooperative calculation and yields at checkpoints', async () => {
    const checkTimeout = vi.fn();
    const context = { checkTimeout } as unknown as PromQLQueryContext;
    const left = createNativeHistogramSample({
      labels,
      timestamp: 1_000,
      histogram: histogramInput,
    });
    const right = createNativeHistogramSample({
      labels,
      timestamp: 2_000,
      histogram: histogramInput,
    });
    const requests: RangeFunctionYield[] = [
      { kind: 'mean', values: [1, 2] },
      { kind: 'quantile', q: 0.5, values: [1, 2, 3] },
      { kind: 'variance', values: [1, 2, 3] },
      {
        kind: 'regression',
        samples: [
          createSample({ labels, timestamp: 1_000, value: 1 }),
          createSample({ labels, timestamp: 2_000, value: 3 }),
        ],
        interceptTimestamp: 1_000,
      },
      { kind: 'histogram-equal', left: left.histogram, right: right.histogram },
      {
        kind: 'histogram-reset',
        previous: left,
        current: right,
        useStartTimestamps: false,
      },
      {
        kind: 'histogram-combine',
        histograms: [left.histogram, right.histogram],
        average: false,
      },
      {
        kind: 'histogram-reconcile',
        histograms: [left.histogram, right.histogram],
      },
      {
        kind: 'histogram-difference',
        previous: left.histogram,
        current: right.histogram,
      },
      {
        kind: 'histogram-counter-increase',
        samples: [left, right],
        useStartTimestamps: false,
        rangeStart: 0,
      },
      { kind: 'histogram-scale', histogram: left.histogram, factor: 2 },
      {
        kind: 'histogram-interpolate',
        left,
        right,
        fraction: 0.5,
        isCounter: false,
        useStartTimestamps: false,
      },
    ];
    const output: PromQLVector = { kind: 'vector', samples: [] };
    const runtime = {
      rangeFunction: {
        evaluateRangeFunctionSteps: () =>
          (function* (): Generator<
            RangeFunctionYield,
            PromQLVector,
            RangeFunctionResume
          > {
            for (let index = 0; index < 65; index += 1) {
              yield { kind: 'checkpoint' };
            }
            yield* requests;
            return output;
          })(),
      },
    };
    const service = new PromQLCooperativeRangeFunctionService(runtime as never);
    const args = [
      'test',
      { kind: 'matrix', series: [] },
      2_000,
      2_000,
      1_000,
      context,
    ] as unknown as RangeFunctionArguments;
    await expect(
      service.evaluateRangeFunctionCooperatively(...args),
    ).resolves.toBe(output);
    expect(checkTimeout.mock.calls.length).toBeGreaterThanOrEqual(66);
  });
});
