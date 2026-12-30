import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample } from '../src/model/sample.js';
import type { PromQLValue, PromQLQueryContext } from '../src/promql/ast.js';
import type {
  LabelTransformationCache,
} from '../src/promql/engine/engine-query-cost.js';
import {
  withDropMetricNameMarker,
} from '../src/promql/engine/engine-query-context.js';
import {
  PromQLHistogramQuantileService,
} from '../src/promql/engine/engine-histogram-quantile.js';

const subject = new PromQLHistogramQuantileService();

function context(): PromQLQueryContext {
  return {
    checkTimeout: vi.fn(),
    annotations: new Set<string>(),
    onAnnotation: vi.fn(),
  } as unknown as PromQLQueryContext;
}

function bucket(
  metric: string | undefined,
  bound: string | undefined,
  value: number,
  labels: readonly { name: string; value: string }[] = [],
): FloatSample {
  return createSample({
    labels: normalizeLabels([
      ...(metric === undefined ? [] : [{ name: '__name__', value: metric }]),
      ...labels,
      ...(bound === undefined ? [] : [{ name: 'le', value: bound }]),
    ]),
    timestamp: 3_000,
    value,
  });
}

function values(
  quantile: number,
  samples: readonly FloatSample[],
): readonly PromQLValue[] {
  return [
    { kind: 'scalar', value: quantile },
    { kind: 'vector', samples },
  ];
}

function strings(...items: string[]): readonly PromQLValue[] {
  return items.map((value) => ({ kind: 'string', value }));
}

describe('PromQL histogram quantile service coverage', () => {
  test('covers cooperative classic buckets, validation, interpolation, and annotations', async () => {
    const checkTimeout = vi.fn();
    const ctx = { ...context(), checkTimeout };
    const classic = [
      bucket('latency_bucket', '+Inf', 8, [{ name: 'job', value: 'api' }]),
      bucket('latency_bucket', '+Inf', 1, [{ name: 'job', value: 'api' }]),
      bucket('latency_bucket', '1', 3, [{ name: 'job', value: 'api' }]),
      bucket('latency_bucket', '1', 2, [{ name: 'job', value: 'api' }]),
      bucket('latency_bucket', '2', 6, [{ name: 'job', value: 'api' }]),
      bucket('latency_bucket', 'bad', 100, [{ name: 'job', value: 'api' }]),
      bucket(undefined, undefined, 100, [{ name: 'job', value: 'ignored' }]),
      {
        labels: [
          { name: '__name__', value: 'mutable_bucket' },
          { name: 'le', value: '+Inf' },
        ],
        timestamp: 3_000,
        value: 4,
      },
      {
        labels: [
          { name: '__name__', value: 'mutable_bucket' },
          { name: 'le', value: '1' },
        ],
        timestamp: 3_000,
        value: 2,
      },
      {
        labels: [
          { name: '__name__', value: 'mutable_bucket' },
          { name: 'le', value: 'bad' },
        ],
        timestamp: 3_000,
        value: 9,
      },
    ];
    const result = await subject.histogramQuantileCooperatively(
      values(0.5, classic),
      3_000,
      ctx,
    );
    expect(result.kind).toBe('vector');
    expect(result.samples[0]).toMatchObject({ value: expect.any(Number) });

    expect(
      (
        await subject.histogramQuantileCooperatively(
          values(-1, classic),
          3_000,
          ctx,
        )
      ).samples[0]?.value,
    ).toBe(-Infinity);
    expect(
      (
        await subject.histogramQuantileCooperatively(
          values(2, classic),
          3_000,
          ctx,
        )
      ).samples[0]?.value,
    ).toBe(Infinity);
    expect(
      (
        await subject.histogramQuantileCooperatively(
          values(Number.NaN, classic),
          3_000,
          ctx,
        )
      ).samples[0]?.value,
    ).toBeNaN();
    expect((await subject.histogramQuantileCooperatively(values(0.5, [
      bucket('finite_bucket', '1', 2), bucket('finite_bucket', '2', 3),
    ]), 3_000, ctx)).samples[0]?.value).toBeNaN();
    expect((await subject.histogramQuantileCooperatively(values(0.5, [
      bucket('zero_bucket', '1', 0), bucket('zero_bucket', '+Inf', 0),
    ]), 3_000, ctx)).samples[0]?.value).toBeNaN();
    expect(
      (
        await subject.histogramQuantileCooperatively(
          values(0.5, [
            bucket('nan_bucket', '1', Number.NaN),
            bucket('nan_bucket', '+Inf', Number.NaN),
          ]),
          3_000,
          ctx,
        )
      ).samples[0]?.value,
    ).toBeNaN();
    expect(
      (
        await subject.histogramQuantileCooperatively(
          values(0.5, []),
          3_000,
          ctx,
        )
      ).samples,
    ).toEqual([]);
    expect(checkTimeout).toHaveBeenCalledWith(true);

    const noMetricContext = context();
    const noMetric = await subject.histogramQuantileCooperatively(values(0.5, [
      bucket(undefined, '1', 4, [{ name: 'family', value: 'unnamed' }]),
      bucket(undefined, '+Inf', 2, [{ name: 'family', value: 'unnamed' }]),
    ]), 3_000, noMetricContext);
    expect(noMetric.samples[0]?.value).toBe(0.5);
    expect(
      [...noMetricContext.annotations].some((annotation) =>
        annotation.includes('input to histogram_quantile needed to be fixed'),
      ),
    ).toBe(true);

    const monotonicContext = context();
    await subject.histogramQuantileCooperatively(values(0.5, [
      bucket('nonmonotonic_bucket', '1', 5),
      bucket('nonmonotonic_bucket', '2', 3),
      bucket('nonmonotonic_bucket', '+Inf', 8),
    ]), 3_000, monotonicContext);
    expect(
      [...monotonicContext.annotations].some((annotation) =>
        annotation.includes('fixed for monotonicity'),
      ),
    ).toBe(true);

    const tolerance = await subject.histogramQuantileCooperatively(values(0.5, [
      bucket('tolerance_bucket', '1', 1_000_000_000_000),
      bucket('tolerance_bucket', '2', 1_000_000_000_000.5),
      bucket('tolerance_bucket', '+Inf', 1_000_000_000_000.5),
    ]), 3_000, context());
    expect(tolerance.samples[0]?.value).toBeGreaterThan(0);

    const firstBucket = await subject.histogramQuantileCooperatively(
      values(0.01, [
        bucket('first_bucket', '-1', 2),
        bucket('first_bucket', '+Inf', 5),
      ]),
      3_000,
      context(),
    );
    expect(firstBucket.samples[0]?.value).toBe(-1);
  });

  test('checks timeouts when sorting incomplete histograms', async () => {
    const samples = Array.from({ length: 1_024 }, (_, index) =>
      bucket('incomplete_bucket', String(1_024 - index), index, [
        { name: 'instance', value: String(index % 4) },
      ]));
    const checkTimeout = vi.fn();
    const result = await subject.histogramQuantileCooperatively(
      values(0.5, samples), 3_000, { ...context(), checkTimeout },
    );
    expect(result.samples.map((sample) => sample.value))
      .toEqual([NaN, NaN, NaN, NaN]);
    // Both input collection and sorting must allow the event loop to run.
    expect(checkTimeout.mock.calls.length).toBeGreaterThanOrEqual(5);
  });

  test('handles cooperative native histograms and large checkpoint batches', async () => {
    const histogram = {
      representation: 'integer' as const,
      schema: 0,
      count: 2n,
      sum: Number.NaN,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 1 }],
      positiveDeltas: [1n],
      negativeDeltas: [],
      customValues: [],
      counterResetHint: 'unknown' as const,
    };
    const labels = normalizeLabels([
      { name: '__name__', value: 'native_latency' },
    ]);
    const native = {
      kind: 'histogram' as const,
      labels,
      timestamp: 3_000,
      histogram,
    };
    const annotations: string[] = [];
    const nativeContext = {
      ...context(),
      onAnnotation: ({ message }: { message: string }) =>
        annotations.push(message),
    };
    const result = await subject.histogramQuantileCooperatively(
      values(0.9, [native]),
      3_000,
      nativeContext,
    );
    expect(result.samples).toHaveLength(1);
    expect(
      annotations.some((message) =>
        message.includes('result is NaN'),
      ),
    ).toBe(true);
    await subject.histogramQuantileCooperatively(
      values(0.25, [native]),
      3_000,
      nativeContext,
    );
    expect(
      annotations.some((message) =>
        message.includes('result is skewed higher')),
    ).toBe(true);
    const delayedNative = await subject.histogramQuantileCooperatively(
      values(0.5, [native]),
      3_000,
      nativeContext,
      true,
    );
    expect(delayedNative.samples[0]?.labels).toBe(labels);

    const largeBuckets = Array.from({ length: 1_024 }, (_, index) =>
      bucket('large_bucket', String(index + 1), index + 1));
    largeBuckets.push(bucket('large_bucket', '+Inf', 2_000));
    const checkTimeout = vi.fn();
    const large = await subject.histogramQuantileCooperatively(
      values(0.5, largeBuckets),
      3_000,
      { ...context(), checkTimeout },
    );
    expect(large.samples).toHaveLength(1);
    expect(checkTimeout).toHaveBeenCalled();
  });

  test('covers synchronous quantiles, extrapolation, and cached label transformations', () => {
    const classic = [
      bucket('sync_bucket', '1', 2),
      bucket('sync_bucket', '+Inf', 4),
    ];
    expect(
      subject.histogramQuantile(values(0.25, classic), 3_000, context())
        .samples,
    ).toHaveLength(1);
    expect(
      subject.histogramQuantile(values(-1, classic), 3_000, context())
        .samples[0]?.value,
    ).toBe(-Infinity);
    expect(
      subject.histogramQuantile(values(2, classic), 3_000, context()).samples[0]
        ?.value,
    ).toBe(Infinity);
    expect(
      subject.histogramQuantile(
        values(0.5, [
          bucket('sync_zero_bucket', '1', 0),
          bucket('sync_zero_bucket', '+Inf', 0),
        ]),
        3_000,
        context(),
      ).samples[0]?.value,
    ).toBeNaN();

    expect(subject.extrapolatedValue([], 1, 0, 2_000, true)).toBeNaN();
    const samples = [
      createSample({ labels: normalizeLabels([]), timestamp: 1_000, value: 2 }),
    ];
    expect(subject.extrapolatedValue(samples, 1, 0, 2_000, false)).toEqual(
      expect.any(Number),
    );
    expect(subject.extrapolatedValue(samples, 1, 0, 2_000, true)).toEqual(
      expect.any(Number),
    );
    expect(
      subject.extrapolatedValue(
        [
          createSample({
            labels: normalizeLabels([]),
            timestamp: 1_000,
            value: 2,
            startTimestamp: 500,
          }),
          createSample({
            labels: normalizeLabels([]),
            timestamp: 2_000,
            value: 3,
            startTimestamp: 500,
          }),
        ],
        1,
        0,
        3_000,
        true,
        true,
      ),
    ).toEqual(expect.any(Number));

    const labels = normalizeLabels([
      { name: '__name__', value: 'source_metric' },
      { name: 'source', value: 'value' },
    ]);
    const sample = createSample({ labels, timestamp: 3_000, value: 1 });
    const vector: PromQLValue = { kind: 'vector', samples: [sample] };
    const cache: LabelTransformationCache = new WeakMap();
    for (let index = 0; index < 9; index += 1) {
      const args = [vector, ...strings(`copy${index}`, '$1', 'source', '(.*)')];
      expect(
        subject.labelReplace(args, 3_000, false, cache).samples,
      ).toHaveLength(1);
    }
    expect(
      subject.labelReplace(
        [vector, ...strings('copy8', '${1}', 'source', '(.*)')],
        3_000,
        false,
        cache,
      ).samples,
    ).toHaveLength(1);
    const noMatch = subject.labelReplace(
      [vector, ...strings('unmatched', 'x', 'source', '^absent$')],
      3_000,
      false,
      cache,
    );
    expect(noMatch.samples[0]).toBe(sample);
    expect(
      subject.labelReplace(
        [vector, ...strings('__name__', 'renamed', 'source', '(.*)')],
        3_000,
      ).samples[0]?.labels,
    ).toContainEqual({ name: '__name__', value: 'renamed' });

    const mutableSample: FloatSample = {
      labels: [{ name: 'source', value: 'mutable' }],
      timestamp: 3_000,
      value: 1,
    };
    const mutableVector: PromQLValue = {
      kind: 'vector',
      samples: [mutableSample],
    };
    const mutableCache: LabelTransformationCache = new WeakMap();
    const mutableArgs = [
      mutableVector,
      ...strings('copy', '$1', 'source', '(.*)'),
    ];
    expect(
      subject.labelReplace(mutableArgs, 3_000, false, mutableCache).samples,
    ).toHaveLength(1);
    expect(
      subject.labelReplace(mutableArgs, 3_000, false, mutableCache).samples,
    ).toHaveLength(1);

    const marked = withDropMetricNameMarker(sample);
    const markedVector: PromQLValue = { kind: 'vector', samples: [marked] };
    expect(subject.labelReplace(
      [markedVector, ...strings('copy', '$1', 'source', '(.*)')],
      3_000,
      true,
    ).samples).toHaveLength(1);
    expect(
      subject.labelJoin(
        [vector, ...strings('joined', '-', 'source', 'missing')],
        3_000,
      ).samples[0]?.labels,
    ).toContainEqual({ name: 'joined', value: 'value-' });
    const joinCache: LabelTransformationCache = new WeakMap();
    const transformer = subject.createLabelJoinLabelTransformer(
      'joined',
      '/',
      ['missing'],
      joinCache,
    );
    expect(transformer(labels)).toBe(labels);
    expect(transformer(labels)).toBe(labels);
  });
});
