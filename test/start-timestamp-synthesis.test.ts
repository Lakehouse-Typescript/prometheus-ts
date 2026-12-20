import { describe, expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { CUSTOM_BUCKET_SCHEMA, createNativeHistogramSample, type NativeHistogramInput } from '../src/model/histogram.js';
import { createSample } from '../src/model/sample.js';
import {
  synthesizeStartTimestamp,
  type StartTimestampSynthesisState,
} from '../src/scrape/start-timestamp-synthesis.js';

const counterMetadata = [createMetricMetadata({
  metricFamilyName: 'requests', type: 'counter', help: '', unit: '' as const,
})];

function counter(value: number, timestamp: number, metric = 'requests_total') {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: metric }, { name: 'job', value: 'api' }]),
    timestamp,
    value,
  });
}

function histogram(count: bigint, sum: number, timestamp: number, hint: NativeHistogramInput['counterResetHint'] = 'unknown') {
  return createNativeHistogramSample({
    labels: normalizeLabels([{ name: '__name__', value: 'latency' }]),
    timestamp,
    histogram: {
      representation: 'integer', schema: 0, count, sum, zeroCount: count, zeroThreshold: 0.5,
      negativeSpans: [], negativeDeltas: [], positiveSpans: [], positiveDeltas: [], customValues: [],
      counterResetHint: hint,
    },
  });
}

describe('scrape start timestamp synthesis', () => {
  test('moves covered buckets into a widened zero bucket', () => {
    const metadata = [createMetricMetadata({
      metricFamilyName: 'latency', type: 'histogram', help: '', unit: '',
    })];
    const labels = normalizeLabels([{ name: '__name__', value: 'latency' }]);
    const before = createNativeHistogramSample({
      labels, timestamp: 1_000,
      histogram: {
        representation: 'integer', schema: 0, count: 4n, sum: 2,
        zeroCount: 1n, zeroThreshold: 0.25,
        negativeSpans: [{ offset: 0, length: 1 }], negativeDeltas: [2n],
        positiveSpans: [{ offset: 0, length: 1 }], positiveDeltas: [1n],
        customValues: [], counterResetHint: 'unknown',
      },
    });
    const after = createNativeHistogramSample({
      labels, timestamp: 2_000,
      histogram: {
        representation: 'integer', schema: 0, count: 10n, sum: 5,
        zeroCount: 4n, zeroThreshold: 1,
        negativeSpans: [{ offset: 1, length: 1 }], negativeDeltas: [3n],
        positiveSpans: [{ offset: 1, length: 1 }], positiveDeltas: [3n],
        customValues: [], counterResetHint: 'unknown',
      },
    });
    const state = synthesizeStartTimestamp(before, metadata, undefined).state;
    expect(synthesizeStartTimestamp(after, metadata, state).sample)
      .toMatchObject({ startTimestamp: 1_000, histogram: {
        count: 6n, zeroCount: 0n, zeroThreshold: 1,
        negativeDeltas: [3n], positiveDeltas: [3n],
      } });
  });

  test('tracks cumulative floats, identifies resets and ignores stale or out-of-order samples', () => {
    const first = synthesizeStartTimestamp(counter(10, 1_000), counterMetadata, undefined);
    expect(first.sample).toBeUndefined();
    expect(first.state).toMatchObject({ kind: 'float', startTimestamp: 1_000, baselineValue: 10 });
    const second = synthesizeStartTimestamp(counter(16, 2_000), counterMetadata, first.state);
    expect(second.sample).toMatchObject({ timestamp: 2_000, startTimestamp: 1_000, value: 6 });
    const reset = synthesizeStartTimestamp(counter(2, 3_000), counterMetadata, second.state);
    expect(reset.sample).toMatchObject({ startTimestamp: 2_999, value: 2 });
    const outOfOrder = synthesizeStartTimestamp(
      counter(3, 3_000),
      counterMetadata,
      reset.state,
    );
    expect(outOfOrder).toMatchObject({
      sample: undefined,
      state: reset.state,
      outOfOrder: true,
    });
    expect(
      synthesizeStartTimestamp(
        counter(4, 4_000),
        counterMetadata,
        outOfOrder.state,
      ).sample,
    ).toMatchObject({ startTimestamp: 2_999, value: 4 });
    expect(synthesizeStartTimestamp(createSample({ ...counter(4, 4_000), value: NaN, stale: true }), counterMetadata, reset.state))
      .toMatchObject({ outOfOrder: false, state: undefined, sample: { stale: true } });
    expect(synthesizeStartTimestamp(counter(1, 4_000, 'gauge'), counterMetadata, reset.state))
      .toMatchObject({ sample: { value: 1 }, state: undefined, outOfOrder: false });
    expect(synthesizeStartTimestamp(createSample({ ...counter(8, 5_000), startTimestamp: 1_000 }), counterMetadata, reset.state))
      .toMatchObject({ state: undefined, sample: { startTimestamp: 1_000 } });
  });

  test('synthesizes cumulative histogram deltas and resets incompatible schemas', () => {
    const histogramMetadata = [createMetricMetadata({ metricFamilyName: 'latency', type: 'histogram', help: '', unit: '' })];
    const first = synthesizeStartTimestamp(histogram(3n, 4, 1_000), histogramMetadata, undefined);
    expect(first.sample).toBeUndefined();
    const second = synthesizeStartTimestamp(histogram(8n, 13, 2_000), histogramMetadata, first.state);
    expect(second.sample).toMatchObject({ timestamp: 2_000, startTimestamp: 1_000, histogram: { count: 5n, sum: 9 } });
    const reset = synthesizeStartTimestamp(histogram(1n, 1, 3_000), histogramMetadata, second.state);
    expect(reset.sample).toMatchObject({ startTimestamp: 2_999, histogram: { count: 1n } });
    const gauge = histogram(2n, 2, 4_000, 'gauge');
    expect(synthesizeStartTimestamp(gauge, histogramMetadata, undefined)).toMatchObject({ sample: gauge, state: undefined });

    const changed = createNativeHistogramSample({
      labels: histogram(1n, 1, 5_000).labels,
      timestamp: 5_000,
      histogram: {
        representation: 'integer', schema: 1, count: 2n, sum: 2, zeroCount: 2n, zeroThreshold: 0.5,
        negativeSpans: [], negativeDeltas: [], positiveSpans: [], positiveDeltas: [], customValues: [],
        counterResetHint: 'unknown',
      },
    });
    expect(synthesizeStartTimestamp(changed, histogramMetadata, second.state).sample)
      .toMatchObject({ startTimestamp: 4_999, histogram: { count: 2n } });
  });

  test('subtracts sparse integer and float buckets and aligns histogram resolutions', () => {
    const metadata = [createMetricMetadata({ metricFamilyName: 'latency', type: 'histogram', help: '', unit: '' })];
    const integer = (timestamp: number, count: bigint, zeroCount: bigint, positiveDeltas: readonly bigint[], schema = 0) =>
      createNativeHistogramSample({
        labels: normalizeLabels([{ name: '__name__', value: 'latency' }]), timestamp,
        histogram: {
          representation: 'integer', schema, count, sum: Number(count), zeroCount, zeroThreshold: 0.25,
          negativeSpans: [{ offset: -2, length: 2 }], negativeDeltas: [1n, timestamp === 1_000 ? 2n : 3n],
          positiveSpans: [{ offset: 0, length: 1 }, { offset: 1, length: 1 }], positiveDeltas,
          customValues: [], counterResetHint: 'unknown',
        },
      });
    const initialInteger = integer(1_000, 8n, 1n, [1n, 1n]);
    const nextInteger = integer(2_000, 13n, 2n, [2n, 2n]);
    const initialState = synthesizeStartTimestamp(initialInteger, metadata, undefined).state;
    const integerDelta = synthesizeStartTimestamp(nextInteger, metadata, initialState).sample;
    expect(integerDelta).toMatchObject({
      startTimestamp: 1_000,
      histogram: {
        count: 5n, zeroCount: 1n,
        negativeSpans: [{ offset: -1, length: 1 }], negativeDeltas: [1n],
        positiveSpans: [{ offset: 0, length: 1 }, { offset: 1, length: 1 }], positiveDeltas: [1n, 1n],
      },
    });

    const floating = (timestamp: number, count: number, zeroCount: number, positiveCounts: readonly number[]) =>
      createNativeHistogramSample({
        labels: normalizeLabels([{ name: '__name__', value: 'latency' }]), timestamp,
        histogram: {
          representation: 'float', schema: 0, count, sum: count, zeroCount, zeroThreshold: 0.25,
          negativeSpans: [{ offset: -1, length: 1 }], negativeCounts: [timestamp === 3_000 ? 1 : 2],
          positiveSpans: [{ offset: 0, length: 1 }, { offset: 1, length: 1 }], positiveCounts,
          customValues: [], counterResetHint: 'unknown',
        },
      });
    const initialFloat = floating(3_000, 5, 1, [1, 2]);
    const nextFloat = floating(4_000, 10, 2, [3, 3]);
    const floatState = synthesizeStartTimestamp(initialFloat, metadata, undefined).state;
    expect(synthesizeStartTimestamp(nextFloat, metadata, floatState).sample).toMatchObject({
      startTimestamp: 3_000,
      histogram: {
        representation: 'float', count: 5, zeroCount: 1,
        negativeSpans: [{ offset: -1, length: 1 }], negativeCounts: [1],
        positiveSpans: [{ offset: 0, length: 1 }, { offset: 1, length: 1 }], positiveCounts: [2, 1],
      },
    });

    const coarse = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency' }]), timestamp: 5_000,
      histogram: {
        representation: 'integer', schema: 1, count: 3n, sum: 2, zeroCount: 0n, zeroThreshold: 0.25,
        negativeSpans: [], negativeDeltas: [], positiveSpans: [{ offset: 0, length: 2 }], positiveDeltas: [1n, 1n],
        customValues: [],
      },
    });
    const fine = createNativeHistogramSample({
      labels: coarse.labels, timestamp: 6_000,
      histogram: {
        representation: 'integer', schema: 0, count: 4n, sum: 4, zeroCount: 0n, zeroThreshold: 0.25,
        negativeSpans: [], negativeDeltas: [], positiveSpans: [{ offset: 0, length: 2 }], positiveDeltas: [1n, 2n],
        customValues: [],
      },
    });
    const coarseState = synthesizeStartTimestamp(coarse, metadata, undefined).state;
    expect(synthesizeStartTimestamp(fine, metadata, coarseState).sample).toMatchObject({
      startTimestamp: 5_000,
      histogram: { count: 1n, schema: 0, positiveSpans: [{ offset: 1, length: 1 }], positiveDeltas: [1n] },
    });
  });

  test('treats bucket, representation, and custom-boundary regressions as counter resets', () => {
    const metadata = [createMetricMetadata({ metricFamilyName: 'latency', type: 'histogram', help: '', unit: '' })];
    const custom = (timestamp: number, count: bigint, bounds: readonly number[], deltas: readonly bigint[]) =>
      createNativeHistogramSample({
        labels: normalizeLabels([{ name: '__name__', value: 'latency' }]), timestamp,
        histogram: {
          representation: 'integer', schema: -53, count, sum: Number(count), zeroCount: 0n, zeroThreshold: 0,
          negativeSpans: [], negativeDeltas: [],
          positiveSpans: [{ offset: 0, length: deltas.length }], positiveDeltas: deltas,
          customValues: bounds,
        },
      });
    const first = custom(1_000, 3n, [1, 2], [1n, 1n]);
    const second = custom(2_000, 5n, [1, 2], [2n, 1n]);
    const state = synthesizeStartTimestamp(first, [createMetricMetadata({
      metricFamilyName: 'latency', type: 'histogram', help: '', unit: '',
    })], undefined).state;
    expect(synthesizeStartTimestamp(second, metadata, state).sample).toMatchObject({
      startTimestamp: 1_000,
      histogram: { schema: -53, count: 2n, positiveSpans: [{ offset: 0, length: 2 }], positiveDeltas: [1n, 0n] },
    });

    const differentBounds = custom(3_000, 6n, [1, 3], [2n, 2n]);
    const reset = synthesizeStartTimestamp(differentBounds, metadata, synthesizeStartTimestamp(second, metadata, state).state);
    expect(reset.sample).toMatchObject({ startTimestamp: 2_999, histogram: { count: 6n } });

    const customState = synthesizeStartTimestamp(first, metadata, undefined).state;
    const floatRepresentation = createNativeHistogramSample({
      labels: first.labels, timestamp: 4_000,
      histogram: {
        representation: 'float', schema: -53, count: 3, sum: 3, zeroCount: 0, zeroThreshold: 0,
        negativeSpans: [], negativeCounts: [], positiveSpans: [{ offset: 0, length: 2 }], positiveCounts: [1, 2],
        customValues: [1, 2],
      },
    });
    expect(synthesizeStartTimestamp(floatRepresentation, metadata, customState).sample)
      .toMatchObject({ startTimestamp: 3_999, histogram: { representation: 'float', count: 3 } });

    const resetHint = createNativeHistogramSample({
      labels: first.labels, timestamp: 5_000,
      histogram: {
        ...first.histogram, counterResetHint: 'reset',
      },
    });
    expect(synthesizeStartTimestamp(resetHint, metadata, customState).sample)
      .toMatchObject({ startTimestamp: 4_999, histogram: { count: 3n } });
  });

  test('recognizes cumulative family members and the minimum reset timestamp', () => {
    const histogramMetadata = [createMetricMetadata({ metricFamilyName: 'latency', type: 'histogram', help: '', unit: '' })];
    expect(synthesizeStartTimestamp(counter(1, 1_000, 'requests'), counterMetadata, undefined).state)
      .toMatchObject({ kind: 'float', startTimestamp: 1_000 });
    const missingName = createSample({
      labels: normalizeLabels([{ name: 'job', value: 'api' }]), timestamp: 1_000, value: 1,
    });
    expect(synthesizeStartTimestamp(missingName, counterMetadata, undefined)).toMatchObject({
      sample: missingName, state: undefined, outOfOrder: false,
    });
    const gaugeMetadata = [createMetricMetadata({ metricFamilyName: 'other', type: 'gauge', help: '', unit: '' })];
    const gaugeMetric = counter(1, 1_000, 'other');
    expect(synthesizeStartTimestamp(gaugeMetric, gaugeMetadata, undefined)).toMatchObject({
      sample: gaugeMetric, state: undefined, outOfOrder: false,
    });
    expect(synthesizeStartTimestamp(counter(1, 1_000), histogramMetadata, undefined).state).toBeUndefined();

    for (const metricName of ['latency_bucket', 'latency_count', 'latency_sum']) {
      const sample = createSample({
        labels: normalizeLabels([{ name: '__name__', value: metricName }]), timestamp: 1_000, value: 1,
      });
      expect(synthesizeStartTimestamp(sample, histogramMetadata, undefined).state)
        .toMatchObject({ kind: 'float', startTimestamp: 1_000 });
    }
    const otherHistogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'other_histogram' }]),
      timestamp: 1_000,
      histogram: histogram(1n, 1, 1_000).histogram,
    });
    expect(synthesizeStartTimestamp(otherHistogram, histogramMetadata, undefined).state).toBeUndefined();

    const inconsistentPrior: StartTimestampSynthesisState = {
      kind: 'float',
      previousTimestamp: Number.MIN_SAFE_INTEGER - 1,
      startTimestamp: 0,
      previousValue: 10,
      baselineValue: 0,
    };
    expect(synthesizeStartTimestamp(counter(1, Number.MIN_SAFE_INTEGER), counterMetadata, inconsistentPrior).sample)
      .toMatchObject({ timestamp: Number.MIN_SAFE_INTEGER, startTimestamp: Number.MIN_SAFE_INTEGER, value: 1 });
  });

  test('handles sparse histogram buckets, resets, and inconsistent prior baselines', () => {
    const metadata = [createMetricMetadata({ metricFamilyName: 'latency', type: 'histogram', help: '', unit: '' })];
    const integerHistogram = (
      timestamp: number,
      count: bigint,
      zeroCount: bigint,
      offset: number,
      deltas: readonly bigint[],
    ) => createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency' }]),
      timestamp,
      histogram: {
        representation: 'integer', schema: 0, count, sum: Number(count), zeroCount, zeroThreshold: 0,
        negativeSpans: [], negativeDeltas: [],
        positiveSpans: deltas.length === 0 ? [] : [{ offset, length: deltas.length }],
        positiveDeltas: deltas, customValues: [], counterResetHint: 'unknown',
      },
    });
    const floatHistogram = (
      timestamp: number,
      count: number,
      zeroCount: number,
      offset: number,
      counts: readonly number[],
    ) => createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency' }]),
      timestamp,
      histogram: {
        representation: 'float', schema: 0, count, sum: count, zeroCount, zeroThreshold: 0,
        negativeSpans: [], negativeCounts: [],
        positiveSpans: counts.length === 0 ? [] : [{ offset, length: counts.length }],
        positiveCounts: counts, customValues: [], counterResetHint: 'unknown',
      },
    });

    const integerBase = integerHistogram(1_000, 1n, 0n, 0, [1n]);
    const integerBucketReset = integerHistogram(2_000, 2n, 0n, 1, [2n]);
    const integerReset = synthesizeStartTimestamp(
      integerBucketReset, metadata, synthesizeStartTimestamp(integerBase, metadata, undefined).state,
    );
    expect(integerReset.sample).toMatchObject({ startTimestamp: 1_999, histogram: { count: 2n } });

    const integerSparseBase = integerHistogram(3_000, 1n, 1n, 0, [0n]);
    const integerSparseNext = integerHistogram(4_000, 2n, 1n, 1, [1n]);
    expect(synthesizeStartTimestamp(
      integerSparseNext, metadata, synthesizeStartTimestamp(integerSparseBase, metadata, undefined).state,
    ).sample).toMatchObject({ startTimestamp: 3_000, histogram: { count: 1n, positiveDeltas: [1n] } });

    const floatBase = floatHistogram(5_000, 2, 0, 0, [1]);
    const floatBucketReset = floatHistogram(6_000, 3, 0, 1, [2]);
    expect(synthesizeStartTimestamp(
      floatBucketReset, metadata, synthesizeStartTimestamp(floatBase, metadata, undefined).state,
    ).sample).toMatchObject({ startTimestamp: 5_999, histogram: { count: 3 } });

    const floatSparseBase = floatHistogram(7_000, 1, 1, 0, [0]);
    const floatSparseNext = floatHistogram(8_000, 2, 1, 1, [1]);
    expect(synthesizeStartTimestamp(
      floatSparseNext, metadata, synthesizeStartTimestamp(floatSparseBase, metadata, undefined).state,
    ).sample).toMatchObject({ startTimestamp: 7_000, histogram: { count: 1, positiveCounts: [1] } });

    const floatCountBase = floatHistogram(9_000, 5, 1, 0, []);
    const floatCountReset = floatHistogram(10_000, 4, 1, 0, []);
    expect(synthesizeStartTimestamp(
      floatCountReset, metadata, synthesizeStartTimestamp(floatCountBase, metadata, undefined).state,
    ).sample).toMatchObject({ startTimestamp: 9_999, histogram: { count: 4 } });
    const floatZeroBase = floatHistogram(11_000, 5, 3, 0, []);
    const floatZeroReset = floatHistogram(12_000, 6, 2, 0, []);
    expect(synthesizeStartTimestamp(
      floatZeroReset, metadata, synthesizeStartTimestamp(floatZeroBase, metadata, undefined).state,
    ).sample).toMatchObject({ startTimestamp: 11_999, histogram: { count: 6, zeroCount: 2 } });

    const customHistogram = (
      timestamp: number,
      count: bigint,
      bounds: readonly number[],
      deltas: readonly bigint[],
    ) => createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency' }]),
      timestamp,
      histogram: {
        representation: 'integer', schema: CUSTOM_BUCKET_SCHEMA, count, sum: Number(count),
        zeroCount: 0n, zeroThreshold: 0, negativeSpans: [], negativeDeltas: [],
        positiveSpans: [{ offset: 0, length: deltas.length }], positiveDeltas: deltas,
        customValues: bounds, counterResetHint: 'unknown',
      },
    });
    const previousCustom = customHistogram(13_000, 3n, [1, 2], [1n, 1n]);
    const currentCustom = customHistogram(14_000, 6n, [1, 2], [2n, 2n]);
    const mismatchedBaseline = customHistogram(12_000, 2n, [1, 3], [1n, 0n]);
    const customState = (baseline: typeof previousCustom): StartTimestampSynthesisState => ({
      kind: 'histogram',
      previousTimestamp: previousCustom.timestamp,
      startTimestamp: previousCustom.timestamp,
      previousHistogram: previousCustom.histogram,
      baselineHistogram: baseline.histogram,
    });
    expect(synthesizeStartTimestamp(currentCustom, metadata, customState(mismatchedBaseline)).sample)
      .toMatchObject({ startTimestamp: 13_999, histogram: { count: 6n } });

    const excessiveBaseline = customHistogram(12_000, 20n, [1, 2], [10n, 0n]);
    expect(synthesizeStartTimestamp(currentCustom, metadata, customState(excessiveBaseline)).sample)
      .toMatchObject({ startTimestamp: 13_999, histogram: { count: 6n } });

    const incompleteIntegerHistogram = {
      ...previousCustom.histogram,
      count: 0n,
      sum: 0,
      positiveDeltas: [] as const,
    };
    const incompleteIntegerState: StartTimestampSynthesisState = {
      kind: 'histogram',
      previousTimestamp: previousCustom.timestamp,
      startTimestamp: previousCustom.timestamp,
      previousHistogram: incompleteIntegerHistogram,
      baselineHistogram: incompleteIntegerHistogram,
    };
    const customAfterIncompleteInteger = customHistogram(15_000, 3n, [1, 2], [1n, 1n]);
    expect(synthesizeStartTimestamp(customAfterIncompleteInteger, metadata, incompleteIntegerState).sample)
      .toMatchObject({ histogram: { count: 3n, positiveDeltas: [1n, 1n] } });

    const floatCustomBase = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency' }]),
      timestamp: 15_000,
      histogram: {
        representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 0, sum: 0, zeroCount: 0,
        zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [0], customValues: [1],
        counterResetHint: 'unknown',
      },
    });
    const incompleteFloatHistogram = {
      ...floatCustomBase.histogram,
      positiveCounts: [] as const,
    };
    const incompleteFloatState: StartTimestampSynthesisState = {
      kind: 'histogram',
      previousTimestamp: floatCustomBase.timestamp,
      startTimestamp: floatCustomBase.timestamp,
      previousHistogram: incompleteFloatHistogram,
      baselineHistogram: incompleteFloatHistogram,
    };
    const customFloatAfterIncomplete = createNativeHistogramSample({
      labels: floatCustomBase.labels,
      timestamp: 16_000,
      histogram: {
        representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 1, sum: 1, zeroCount: 0,
        zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [1], customValues: [1],
        counterResetHint: 'unknown',
      },
    });
    expect(synthesizeStartTimestamp(customFloatAfterIncomplete, metadata, incompleteFloatState).sample)
      .toMatchObject({ histogram: { count: 1, positiveCounts: [1] } });

    const gauge = histogram(2n, 2, 15_000, 'gauge');
    const cumulativeClassification = histogram(2n, 2, 14_000);
    expect(synthesizeStartTimestamp(gauge, metadata, undefined, cumulativeClassification))
      .toMatchObject({ sample: gauge, state: undefined, outOfOrder: false });
    const first = synthesizeStartTimestamp(histogram(3n, 4, 16_000), metadata, undefined);
    const outOfOrder = synthesizeStartTimestamp(
      histogram(4n, 6, 16_000),
      metadata,
      first.state,
    );
    expect(outOfOrder).toMatchObject({
      sample: undefined,
      state: first.state,
      outOfOrder: true,
    });
    expect(
      synthesizeStartTimestamp(
        histogram(5n, 7, 17_000),
        metadata,
        outOfOrder.state,
      ).sample,
    ).toMatchObject({
      startTimestamp: 16_000,
      histogram: { count: 2n, sum: 3 },
    });
  });
});
