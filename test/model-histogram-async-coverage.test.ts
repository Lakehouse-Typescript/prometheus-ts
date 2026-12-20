import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import {
  CUSTOM_BUCKET_SCHEMA,
  formatPromQLNativeHistogram,
  formatPromQLNativeHistogramAsync,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import {
  int32Max,
  int32Min,
  maxNativeHistogramBuckets,
  promQLHistogramResults,
} from '../src/model/histogram/histogram-types.js';
import {
  createNativeHistogramAsync,
  createNativeHistogramAsyncInternal,
  createNativeHistogramSampleAsync,
  createPromQLNativeHistogramAsync,
  histogramCheckpoint,
  normalizeSpansAsync,
  spanBucketCountAsync,
  validateCustomBucketSpansAsync,
  validateCustomValuesAsync,
  validateFloatBucketsAsync,
  validateHistogramStructureAsync,
  validateIntegerBucketsAsync,
} from '../src/model/histogram/histogram-async.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'async_histogram' },
]);
const floatHistogram: NativeHistogramInput = {
  representation: 'float',
  schema: 0,
  count: 3,
  sum: 4,
  zeroCount: 0,
  zeroThreshold: 0,
  negativeSpans: [],
  negativeCounts: [],
  positiveSpans: [{ offset: 0, length: 2 }],
  positiveCounts: [1, 2],
  customValues: [],
};
const integerHistogram: NativeHistogramInput = {
  representation: 'integer',
  schema: 0,
  count: 3n,
  sum: 4,
  zeroCount: 0n,
  zeroThreshold: 0,
  negativeSpans: [],
  negativeDeltas: [],
  positiveSpans: [{ offset: 0, length: 2 }],
  positiveDeltas: [1n, 1n],
  customValues: [],
};
const customHistogram: NativeHistogramInput = {
  ...floatHistogram,
  schema: CUSTOM_BUCKET_SCHEMA,
  count: 3,
  sum: 4,
  zeroCount: 0,
  zeroThreshold: 0,
  positiveSpans: [{ offset: 0, length: 2 }],
  positiveCounts: [1, 2],
  customValues: [1, 2],
};
const customIntegerHistogram: NativeHistogramInput = {
  ...integerHistogram,
  schema: CUSTOM_BUCKET_SCHEMA,
  count: 3n,
  zeroCount: 0n,
  zeroThreshold: 0,
  positiveSpans: [{ offset: 0, length: 2 }],
  positiveDeltas: [1n, 1n],
  customValues: [1, 2],
};

describe('asynchronous native histogram validation coverage', () => {
  test('checkpoints optionally and validates span geometry', async () => {
    await histogramCheckpoint();
    const callback = vi.fn();
    await histogramCheckpoint(callback);
    expect(callback).toHaveBeenCalledTimes(2);

    expect(await normalizeSpansAsync([
      { offset: -2, length: 1 },
      { offset: 0, length: 2 },
    ], 'spans')).toEqual([{ offset: -2, length: 1 }, { offset: 0, length: 2 }]);
    await expect(
      normalizeSpansAsync([{ offset: 0.5, length: 1 }], 'spans'),
    ).rejects.toThrow('offset must be an int32');
    await expect(
      normalizeSpansAsync([{ offset: int32Min - 1, length: 0 }], 'spans'),
    ).rejects.toThrow('offset must be an int32');
    await expect(
      normalizeSpansAsync([{ offset: int32Max + 1, length: 0 }], 'spans'),
    ).rejects.toThrow('offset must be an int32');
    await expect(
      normalizeSpansAsync([{ offset: 0, length: -1 }], 'spans'),
    ).rejects.toThrow('length must be a uint32');
    await expect(
      normalizeSpansAsync([{ offset: 0, length: 1.5 }], 'spans'),
    ).rejects.toThrow('length must be a uint32');
    await expect(
      normalizeSpansAsync(
        [
          { offset: 0, length: 1 },
          { offset: -1, length: 1 },
        ],
        'spans',
      ),
    ).rejects.toThrow('offset cannot be negative');
    await expect(normalizeSpansAsync([
      { offset: int32Max, length: 0 },
      { offset: 1, length: 0 },
    ], 'spans')).rejects.toThrow('starts outside the int32');
    await expect(
      normalizeSpansAsync([{ offset: int32Max, length: 2 }], 'spans'),
    ).rejects.toThrow('ends outside the int32');

    const manySpans = new Array(4_096).fill({ offset: 0, length: 0 });
    const spanCallback = vi.fn();
    expect(
      await normalizeSpansAsync(manySpans, 'many', spanCallback),
    ).toHaveLength(4_096);
    expect(spanCallback).toHaveBeenCalledTimes(2);
    const bucketCallback = vi.fn();
    expect(await spanBucketCountAsync(manySpans, bucketCallback)).toBe(0);
    expect(bucketCallback).toHaveBeenCalledTimes(2);
    await expect(
      spanBucketCountAsync([
        { offset: 0, length: maxNativeHistogramBuckets + 1 },
      ]),
    ).rejects.toThrow('cannot contain more than');
  });

  test('validates custom boundaries and custom bucket spans, including sparse values', async () => {
    expect(await validateCustomValuesAsync([-Infinity, 0, 3])).toEqual([
      -Infinity,
      0,
      3,
    ]);
    await expect(validateCustomValuesAsync([NaN])).rejects.toThrow(
      'must be ordered',
    );
    await expect(validateCustomValuesAsync([Infinity])).rejects.toThrow(
      'must be ordered',
    );
    await expect(validateCustomValuesAsync([2, 2])).rejects.toThrow(
      'must be ordered',
    );
    await expect(validateCustomValuesAsync([2, 1])).rejects.toThrow(
      'must be ordered',
    );
    await expect(
      validateCustomValuesAsync(new Array(maxNativeHistogramBuckets + 1)),
    ).rejects.toThrow('cannot define more than');

    const sparse = new Array<number>(4_096);
    sparse[4_095] = 5;
    const sparseCallback = vi.fn();
    expect(
      await validateCustomValuesAsync(sparse, sparseCallback),
    ).toHaveLength(4_096);
    expect(sparseCallback).toHaveBeenCalledTimes(2);
    const holeCallback = vi.fn();
    expect(
      await validateCustomValuesAsync(new Array<number>(4_096), holeCallback),
    ).toHaveLength(4_096);
    expect(holeCallback).toHaveBeenCalledTimes(2);

    await expect(
      validateCustomBucketSpansAsync([{ offset: 0, length: 2 }], 2),
    ).resolves.toBeUndefined();
    await expect(
      validateCustomBucketSpansAsync([{ offset: -1, length: 1 }], 2),
    ).rejects.toThrow('refer to a defined bucket');
    await expect(
      validateCustomBucketSpansAsync([{ offset: 0, length: 4 }], 2),
    ).rejects.toThrow('refer to a defined bucket');
    const bucketSpanCallback = vi.fn();
    await validateCustomBucketSpansAsync(
      manyZeroLengthSpans(),
      0,
      bucketSpanCallback,
    );
    expect(bucketSpanCallback).toHaveBeenCalledTimes(2);
  });

  test('validates integer and float bucket arrays and checkpoints large walks', async () => {
    expect(
      await validateIntegerBucketsAsync(
        [1n, 2n],
        [{ offset: 0, length: 2 }],
        'deltas',
        0n,
      ),
    ).toMatchObject({ buckets: [1n, 2n], population: 4n });
    await expect(
      validateIntegerBucketsAsync(
        [1n],
        [{ offset: 0, length: 2 }],
        'deltas',
        0n,
      ),
    ).rejects.toThrow('length must equal');
    await expect(
      validateIntegerBucketsAsync(
        [-(1n << 63n) - 1n],
        [{ offset: 0, length: 1 }],
        'deltas',
        0n,
      ),
    ).rejects.toThrow('outside its 64-bit range');
    await expect(validateIntegerBucketsAsync(
      [(1n << 64n) - 1n, 1n], [{ offset: 0, length: 2 }], 'deltas', 0n,
    )).rejects.toThrow('outside its 64-bit range');
    const integerCallback = vi.fn();
    await validateIntegerBucketsAsync(
      new Array<bigint>(4_096).fill(1n),
      [{ offset: 0, length: 4_096 }],
      'large',
      0n,
      integerCallback,
    );
    expect(integerCallback).toHaveBeenCalledTimes(2);

    expect(
      await validateFloatBucketsAsync(
        [1, 2],
        [{ offset: 0, length: 2 }],
        'counts',
        0,
      ),
    ).toMatchObject({ buckets: [1, 2], population: 3 });
    await expect(
      validateFloatBucketsAsync([1], [{ offset: 0, length: 2 }], 'counts', 0),
    ).rejects.toThrow('length must equal');
    await expect(
      validateFloatBucketsAsync([-1], [{ offset: 0, length: 1 }], 'counts', 0),
    ).rejects.toThrow('finite non-negative');
    await expect(
      validateFloatBucketsAsync([NaN], [{ offset: 0, length: 1 }], 'counts', 0),
    ).rejects.toThrow('finite non-negative');
    expect(
      await validateFloatBucketsAsync(
        [-1, NaN],
        [{ offset: 0, length: 2 }],
        'query',
        0,
        true,
      ),
    ).toMatchObject({ buckets: [-1, NaN], population: NaN });
    const floatCallback = vi.fn();
    await validateFloatBucketsAsync(
      new Array<number>(4_096).fill(1),
      [{ offset: 0, length: 4_096 }],
      'large',
      0,
      false,
      floatCallback,
    );
    expect(floatCallback).toHaveBeenCalledTimes(2);
  });

  test('validates histogram structure for standard, custom, and invalid inputs', async () => {
    await expect(
      validateHistogramStructureAsync(floatHistogram),
    ).resolves.toMatchObject({
      schema: 0,
      counterResetHint: 'unknown',
    });
    await expect(
      validateHistogramStructureAsync({
        ...floatHistogram,
        counterResetHint: 'reset',
      }),
    ).resolves.toMatchObject({ counterResetHint: 'reset' });
    await expect(
      validateHistogramStructureAsync({
        ...floatHistogram,
        counterResetHint: 'invalid' as never,
      }),
    ).rejects.toThrow('Invalid histogram counter reset hint');
    await expect(
      validateHistogramStructureAsync({ ...floatHistogram, schema: 100 }),
    ).rejects.toThrow('Unsupported native histogram schema');
    await expect(
      validateHistogramStructureAsync({ ...floatHistogram, zeroThreshold: -1 }),
    ).rejects.toThrow('zeroThreshold must be');
    await expect(
      validateHistogramStructureAsync({ ...floatHistogram, customValues: [1] }),
    ).rejects.toThrow('customValues are only valid');
    await expect(
      validateHistogramStructureAsync({ ...customHistogram, zeroThreshold: 1 }),
    ).rejects.toThrow('do not use a zero bucket');
    await expect(
      validateHistogramStructureAsync({ ...customHistogram, zeroCount: 1 }),
    ).rejects.toThrow('do not use a zero bucket');
    expect(
      await validateHistogramStructureAsync(customIntegerHistogram),
    ).toMatchObject({ schema: CUSTOM_BUCKET_SCHEMA });
    await expect(
      validateHistogramStructureAsync({
        ...customHistogram,
        negativeSpans: [{ offset: 0, length: 1 }],
      }),
    ).rejects.toThrow('do not use negative buckets');
    await expect(
      validateHistogramStructureAsync({
        ...customHistogram,
        negativeCounts: [1],
      }),
    ).rejects.toThrow('do not use negative buckets');
    await expect(
      validateHistogramStructureAsync({
        ...customHistogram,
        positiveSpans: [{ offset: 0, length: 4 }],
      }),
    ).rejects.toThrow('refer to a defined bucket');
    await expect(validateHistogramStructureAsync({
      ...floatHistogram,
      negativeSpans: [{ offset: 0, length: 1 }],
      positiveSpans: [{ offset: 0, length: maxNativeHistogramBuckets }],
    })).rejects.toThrow('cannot contain more than');
    expect(
      await validateHistogramStructureAsync(integerHistogram),
    ).toMatchObject({ schema: 0 });
  });

  test('creates integer, float, and PromQL histograms with validated populations', async () => {
    const checkTimeout = vi.fn();
    expect(
      await createNativeHistogramAsync(floatHistogram, checkTimeout),
    ).toMatchObject({
      representation: 'float',
      count: 3,
      positiveCounts: [1, 2],
    });
    expect(await createNativeHistogramAsync(integerHistogram)).toMatchObject({
      representation: 'integer',
      count: 3n,
      positiveDeltas: [1n, 1n],
    });
    expect(checkTimeout).toHaveBeenCalled();
    expect(
      await createPromQLNativeHistogramAsync(customHistogram),
    ).toMatchObject({ schema: CUSTOM_BUCKET_SCHEMA });
    await expect(
      createNativeHistogramAsyncInternal(
        { ...floatHistogram, sum: 'bad' as never },
        false,
      ),
    ).rejects.toThrow('sum must be a number');
    await expect(
      createNativeHistogramAsyncInternal(
        { ...floatHistogram, count: -1 },
        false,
      ),
    ).rejects.toThrow('finite non-negative');
    await expect(
      createNativeHistogramAsyncInternal(
        { ...integerHistogram, positiveDeltas: [4n, 1n] },
        false,
      ),
    ).rejects.toThrow('populations cannot exceed');
    await expect(
      createNativeHistogramAsyncInternal(
        { ...floatHistogram, positiveCounts: [4, 1] },
        false,
      ),
    ).rejects.toThrow('populations cannot exceed');

    const signedResult = await createPromQLNativeHistogramAsync({
      ...floatHistogram,
      count: 1,
      positiveCounts: [NaN, 1],
    });
    expect(signedResult.positiveCounts[0]).toBeNaN();
    const revalidatedSignedResult =
      await createNativeHistogramAsync(signedResult);
    expect(revalidatedSignedResult).not.toBe(signedResult);
    expect(promQLHistogramResults.has(revalidatedSignedResult)).toBe(true);
  });

  test('creates samples and rejects invalid timestamps, signed results, and stale sums', async () => {
    const sample = await createNativeHistogramSampleAsync({
      labels,
      timestamp: 1_000,
      histogram: floatHistogram,
    });
    expect(sample).toMatchObject({
      kind: 'histogram',
      timestamp: 1_000,
      labels,
    });
    const started = await createNativeHistogramSampleAsync({
      labels,
      timestamp: 2_000,
      startTimestamp: 1_000,
      histogram: integerHistogram,
    });
    expect(started.startTimestamp).toBe(1_000);
    await expect(
      createNativeHistogramSampleAsync({
        labels,
        timestamp: Number.MAX_SAFE_INTEGER + 1,
        histogram: floatHistogram,
      }),
    ).rejects.toThrow('timestamp must be safe integer');
    await expect(createNativeHistogramSampleAsync({
      labels,
      timestamp: 1_000,
      startTimestamp: Number.MAX_SAFE_INTEGER + 1,
      histogram: floatHistogram,
    })).rejects.toThrow('start timestamp must be safe integer');
    const signedResult = await createPromQLNativeHistogramAsync({
      ...floatHistogram,
      count: 1,
      positiveCounts: [NaN, 1],
    });
    await expect(
      createNativeHistogramSampleAsync({
        labels,
        timestamp: 1_000,
        histogram: signedResult,
      }),
    ).rejects.toThrow('signed PromQL histogram result cannot be stored');
    await expect(createNativeHistogramSampleAsync({
      labels,
      timestamp: 1_000,
      stale: true,
      histogram: floatHistogram,
    })).rejects.toThrow('stale histogram marker must use NaN as its sum');
    expect(await createNativeHistogramSampleAsync({
      labels,
      timestamp: 1_000,
      stale: true,
      histogram: { ...floatHistogram, sum: NaN },
    })).toMatchObject({ stale: true });
  });
});

function manyZeroLengthSpans(): readonly { offset: number; length: number }[] {
  return new Array(4_096).fill({ offset: 0, length: 0 });
}

test('formats large histograms with empty and populated bucket batches',
  async () => {
    const histogram: NativeHistogramInput = {
      representation: 'float', schema: 4, count: 1_025, sum: 1_025,
      zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 2_049 }],
      positiveCounts: Array.from({ length: 2_049 }, (_, index) =>
        index < 1_024 ? 0 : 1),
      customValues: [],
    };
    expect(await formatPromQLNativeHistogramAsync(histogram))
      .toBe(formatPromQLNativeHistogram(histogram));
  });
