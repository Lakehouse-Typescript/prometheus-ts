import { describe, expect, test, vi } from 'vitest';
import {
  CUSTOM_BUCKET_SCHEMA,
  createNativeHistogramSample,
  type NativeHistogramInput,
  type NativeHistogramSample,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  floatSampleHasCounterReset,
  interpolateNativeHistogramCooperatively,
  isStartTimestampReset,
  nativeHistogramCounterIncrease,
  nativeHistogramCounterIncreaseCooperatively,
  nativeHistogramDifference,
  nativeHistogramDifferenceCooperatively,
  nativeHistogramHasReset,
  nativeHistogramHasResetCooperatively,
} from '../src/promql/engine/engine-histogram-counter.js';

const labels = normalizeLabels([{ name: '__name__', value: 'latency' }]);

test('rejects negative bucket increases with a no-reset hint', async () => {
  const first = histogram(1_000, 4, {
    negativeCount: 1, zeroCount: 1, positiveCount: 2,
  });
  for (const current of [
    histogram(2_000, 6, {
      negativeCount: 0.5, zeroCount: 1, positiveCount: 4.5,
      counterResetHint: 'no-reset',
    }),
    histogram(2_000, 6, {
      negativeCount: 2, zeroCount: 3, positiveCount: 1,
      counterResetHint: 'no-reset',
    }),
  ]) {
    expect(nativeHistogramCounterIncrease([first, current], false))
      .toBeUndefined();
    expect(await nativeHistogramCounterIncreaseCooperatively(
      [first, current], false, undefined, context(),
    )).toBeUndefined();
  }
});

test('recognizes a schema increase before coarsening counter histograms',
  async () => {
    const previous = histogram(1_000, 4, { schema: 0 });
    const current = histogram(2_000, 6, { schema: 1 });
    expect(nativeHistogramHasReset(previous, current, false)).toBe(true);
    expect(await nativeHistogramHasResetCooperatively(
      previous, current, false, context(),
    )).toBe(true);
    expect(nativeHistogramCounterIncrease([previous, current], false)?.count)
      .toBe(6);
    expect((await nativeHistogramCounterIncreaseCooperatively(
      [previous, current], false, undefined, context(),
    ))?.count).toBe(6);
    const coarse = histogram(3_000, 7, { schema: 0 });
    expect(nativeHistogramHasReset(current, coarse, false)).toBe(false);
  });

function histogram(
  timestamp: number,
  count: number,
  options: {
    zeroCount?: number;
    negativeCount?: number;
    positiveCount?: number;
    counterResetHint?: NativeHistogramInput['counterResetHint'];
    startTimestamp?: number;
    schema?: number;
    customValues?: readonly number[];
  } = {},
): NativeHistogramSample {
  const schema = options.schema ?? 0;
  const negativeCount = options.negativeCount ?? 0;
  const zeroCount = options.zeroCount ?? 0;
  const positiveCount =
    options.positiveCount ?? count - negativeCount - zeroCount;
  const custom = schema === CUSTOM_BUCKET_SCHEMA;
  let positiveCounts: readonly number[] = [];
  if (positiveCount !== 0) {
    if (custom) {
      const valueCount = options.customValues?.length ?? 1;
      positiveCounts = (options.customValues ?? [1])
        .map(() => positiveCount / valueCount);
    } else {
      positiveCounts = [positiveCount];
    }
  }
  return createNativeHistogramSample({
    labels,
    timestamp,
    ...(options.startTimestamp === undefined
      ? {}
      : { startTimestamp: options.startTimestamp }),
    histogram: {
      representation: 'float',
      schema,
      count,
      sum: count * 2,
      zeroCount,
      zeroThreshold: custom ? 0 : 0.5,
      negativeSpans:
        custom || negativeCount === 0 ? [] : [{ offset: -1, length: 1 }],
      negativeCounts: custom || negativeCount === 0 ? [] : [negativeCount],
      positiveSpans:
        positiveCount === 0
          ? []
          : [
              {
                offset: 0,
                length: custom ? (options.customValues?.length ?? 1) : 1,
              },
            ],
      positiveCounts,
      customValues: options.customValues ?? [],
      counterResetHint: options.counterResetHint,
    },
  });
}

function context(checkTimeout = vi.fn()): PromQLQueryContext {
  return { checkTimeout } as unknown as PromQLQueryContext;
}

describe('PromQL histogram counter helpers', () => {
  test('detects start timestamp and float counter resets across their boundary cases', () => {
    expect(isStartTimestampReset(1_000, 2_000, 1_000, 3_000)).toBe(false);
    expect(isStartTimestampReset(1_000, 2_000, 0, 3_000)).toBe(false);
    expect(isStartTimestampReset(1_000, 2_000, 3_000, 3_000)).toBe(false);
    expect(isStartTimestampReset(1_000, 2_000, 1_500, 3_000)).toBe(false);
    expect(isStartTimestampReset(1_000, 2_000, 2_500, 3_000)).toBe(true);
    expect(isStartTimestampReset(1_000, 2_000, 2_000, 3_000)).toBe(true);
    expect(isStartTimestampReset(2_500, 2_000, 2_000, 3_000)).toBe(false);
    expect(isStartTimestampReset(1_000, 2_000, 2_000, 2_000)).toBe(false);

    const previous = createSample({
      labels,
      timestamp: 2_000,
      value: 5,
      startTimestamp: 1_000,
    });
    expect(
      floatSampleHasCounterReset(
        previous,
        createSample({ labels, timestamp: 3_000, value: 4 }),
        false,
      ),
    ).toBe(true);
    expect(
      floatSampleHasCounterReset(
        previous,
        createSample({
          labels,
          timestamp: 3_000,
          value: 7,
          startTimestamp: 2_500,
        }),
        true,
      ),
    ).toBe(true);
    expect(
      floatSampleHasCounterReset(
        previous,
        createSample({ labels, timestamp: 3_000, value: 7 }),
        true,
      ),
    ).toBe(false);
  });

  test('detects reset hints and compares reconciled custom buckets', async () => {
    const first = histogram(1_000, 4, {
      negativeCount: 1,
      zeroCount: 1,
      positiveCount: 2,
    });
    const increasing = histogram(2_000, 6, {
      negativeCount: 2,
      zeroCount: 1,
      positiveCount: 3,
    });
    expect(nativeHistogramHasReset(first, increasing, false)).toBe(false);
    expect(
      await nativeHistogramHasResetCooperatively(
        first,
        increasing,
        false,
        context(),
      ),
    ).toBe(false);

    expect(
      nativeHistogramHasReset(
        first,
        histogram(2_000, 4, { counterResetHint: 'reset' }),
        false,
      ),
    ).toBe(true);
    expect(
      nativeHistogramHasReset(
        first,
        histogram(2_000, 4, { counterResetHint: 'no-reset' }),
        false,
      ),
    ).toBe(false);
    expect(
      nativeHistogramHasReset(
        first,
        histogram(2_000, 4, { counterResetHint: 'gauge' }),
        false,
      ),
    ).toBe(true);
    expect(
      await nativeHistogramHasResetCooperatively(
        first,
        histogram(2_000, 4, { counterResetHint: 'reset' }),
        false,
        context(),
      ),
    ).toBe(true);
    expect(
      await nativeHistogramHasResetCooperatively(
        first,
        histogram(2_000, 4, { counterResetHint: 'no-reset' }),
        false,
        context(),
      ),
    ).toBe(false);
    expect(
      await nativeHistogramHasResetCooperatively(
        first,
        histogram(2_000, 4, { counterResetHint: 'gauge' }),
        false,
        context(),
      ),
    ).toBe(true);
    const growingGauge = histogram(2_000, 6, {
      negativeCount: 2, zeroCount: 1, positiveCount: 3,
      counterResetHint: 'gauge',
    });
    expect(nativeHistogramHasReset(first, growingGauge, false)).toBe(false);
    expect(await nativeHistogramHasResetCooperatively(
      first, growingGauge, false, context(),
    )).toBe(false);
    expect(
      await nativeHistogramHasResetCooperatively(
        histogram(1_000, 4, { startTimestamp: 1_000 }),
        histogram(2_000, 4, { startTimestamp: 1_500 }),
        true,
        context(),
      ),
    ).toBe(true);
    expect(
      nativeHistogramHasReset(
        first,
        histogram(2_000, 3, {
          negativeCount: 1,
          zeroCount: 1,
          positiveCount: 1,
        }),
        false,
      ),
    ).toBe(true);
    expect(
      await nativeHistogramHasResetCooperatively(
        first,
        histogram(2_000, 3, {
          negativeCount: 1,
          zeroCount: 1,
          positiveCount: 1,
        }),
        false,
        context(),
      ),
    ).toBe(true);

    const customA = histogram(1_000, 3, {
      schema: CUSTOM_BUCKET_SCHEMA,
      customValues: [1, 2],
      positiveCount: 3,
    });
    const customB = histogram(2_000, 3, {
      schema: CUSTOM_BUCKET_SCHEMA,
      customValues: [1, 3],
      positiveCount: 3,
    });
    expect(nativeHistogramHasReset(customA, customB, false)).toBe(false);
    expect(
      await nativeHistogramHasResetCooperatively(
        customA,
        customB,
        false,
        context(),
      ),
    ).toBe(false);
  });

  test('computes differences and counter increases with resets and virtual zero samples', async () => {
    const first = histogram(1_000, 4, {
      negativeCount: 1,
      zeroCount: 1,
      positiveCount: 2,
    });
    const next = histogram(2_000, 7, {
      negativeCount: 2,
      zeroCount: 1,
      positiveCount: 4,
    });
    expect(
      nativeHistogramDifference(first.histogram, next.histogram),
    ).toMatchObject({
      count: 3,
      zeroCount: 0,
      negativeCounts: [1],
      positiveCounts: [2],
      counterResetHint: 'gauge',
    });
    expect(
      await nativeHistogramDifferenceCooperatively(
        first.histogram,
        next.histogram,
        context(),
      ),
    ).toMatchObject({
      count: 3,
      negativeCounts: [1],
      positiveCounts: [2],
      counterResetHint: 'gauge',
    });

    const reset = histogram(2_000, 2, {
      zeroCount: 1,
      positiveCount: 1,
      counterResetHint: 'reset',
    });
    expect(nativeHistogramCounterIncrease([first, reset], false)?.count).toBe(
      2,
    );
    expect(
      (
        await nativeHistogramCounterIncreaseCooperatively(
          [first, reset],
          false,
          undefined,
          context(),
        )
      )?.count,
    ).toBe(2);
    expect(
      await nativeHistogramCounterIncreaseCooperatively(
        [],
        false,
        undefined,
        context(),
      ),
    ).toBeUndefined();
    expect(
      nativeHistogramCounterIncrease(
        [histogram(1, 1, { counterResetHint: 'gauge' })],
        false,
      ),
    ).toBeUndefined();
    expect(
      await nativeHistogramCounterIncreaseCooperatively(
        [histogram(1, 1, { counterResetHint: 'gauge' })],
        false,
        undefined,
        context(),
      ),
    ).toBeUndefined();

    const virtualFirst = histogram(2_000, 4, {
      zeroCount: 1,
      positiveCount: 3,
      startTimestamp: 1_500,
    });
    expect(
      nativeHistogramCounterIncrease([virtualFirst], true, 1_000)?.count,
    ).toBe(4);
    expect(
      (
        await nativeHistogramCounterIncreaseCooperatively(
          [virtualFirst],
          true,
          1_000,
          context(),
        )
      )?.count,
    ).toBe(4);
    expect(
      nativeHistogramCounterIncrease(
        [
          first,
          histogram(2_000, 2, {
            zeroCount: 1,
            positiveCount: 1,
            counterResetHint: 'no-reset',
          }),
        ],
        false,
      ),
    ).toBeUndefined();
    expect(
      await nativeHistogramCounterIncreaseCooperatively(
        [
          first,
          histogram(2_000, 2, {
            zeroCount: 1,
            positiveCount: 1,
            counterResetHint: 'no-reset',
          }),
        ],
        false,
        undefined,
        context(),
      ),
    ).toBeUndefined();
  });

  test('interpolates compatible histograms and scales counters after resets', async () => {
    const first = histogram(1_000, 4, {
      negativeCount: 1,
      zeroCount: 1,
      positiveCount: 2,
    });
    const next = histogram(2_000, 8, {
      negativeCount: 2,
      zeroCount: 2,
      positiveCount: 4,
    });
    const interpolated = await interpolateNativeHistogramCooperatively(
      first,
      next,
      0.5,
      false,
      false,
      context(),
    );
    expect(interpolated).toMatchObject({
      count: 6,
      zeroCount: 1.5,
      negativeCounts: [1.5],
      positiveCounts: [3],
    });

    const reset = histogram(2_000, 2, {
      zeroCount: 1,
      positiveCount: 1,
      counterResetHint: 'reset',
    });
    const scaled = await interpolateNativeHistogramCooperatively(
      first,
      reset,
      0.5,
      true,
      false,
      context(),
    );
    expect(scaled?.count).toBe(1);

    const customFirst = histogram(1_000, 2, {
      schema: CUSTOM_BUCKET_SCHEMA,
      customValues: [1, 2],
      positiveCount: 2,
    });
    const customNext = histogram(2_000, 4, {
      schema: CUSTOM_BUCKET_SCHEMA,
      customValues: [1, 2],
      positiveCount: 4,
    });
    expect(
      await interpolateNativeHistogramCooperatively(
        customFirst,
        customNext,
        0.25,
        false,
        false,
        context(),
      ),
    ).toMatchObject({ count: 2.5, customValues: [1, 2] });
    expect(
      await interpolateNativeHistogramCooperatively(
        customFirst,
        histogram(2_000, 4, {
          schema: CUSTOM_BUCKET_SCHEMA,
          customValues: [1, 3],
          positiveCount: 4,
        }),
        0.5,
        false,
        false,
        context(),
      ),
    ).toMatchObject({ count: 3, customValues: [1] });
  });
});
