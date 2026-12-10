import { describe, expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { HeadSampleIndex } from '../src/tsdb/head-sample-index.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';

const firstLabels = normalizeLabels([
  { name: '__name__', value: 'head_storage_samples' },
  { name: 'job', value: 'api' },
]);
const secondLabels = normalizeLabels([
  { name: '__name__', value: 'head_storage_samples' },
  { name: 'job', value: 'worker' },
]);

describe('compressed TSDB head storage', () => {
  test('preserves float samples and series references across sealed pages and the mutable tail', () => {
    const store = new HeadSampleStore();
    const expected: Sample[] = [];
    const values = [0, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

    for (let index = 0; index < 520; index += 1) {
      const labels = index % 2 === 0 ? firstLabels : secondLabels;
      const stale = index === 257;
      const sample = createSample({
        labels,
        timestamp: index * 1_000,
        startTimestamp: index * 1_000 - 500,
        value: stale ? Number.NaN : values[index % values.length]!,
        ...(stale ? { stale: true as const } : {}),
      });
      expected.push(sample);
      expect(store.append(sample)).toBe(index);
    }

    expect(store.length).toBe(expected.length);
    expect(store.backingBytes).toBeGreaterThan(0);
    expect(store.seriesIdForLabels(firstLabels)).toBe(0);
    expect(store.seriesIdForLabels(secondLabels)).toBe(1);
    expect(store.labelsForSeriesId(0)).toEqual(firstLabels);
    expect(store.labelsForSeriesId(1)).toEqual(secondLabels);
    expect(store.timestampAt(-1)).toBeUndefined();
    expect(store.timestampAt(expected.length)).toBeUndefined();
    expect(store.seriesIdAt(Number.NaN)).toBeUndefined();
    expect(store.sampleAt(-1)).toBeUndefined();
    expect(store.sampleAt(expected.length)).toBeUndefined();

    for (let index = 0; index < expected.length; index += 1) {
      expect(store.timestampAt(index)).toBe(expected[index]!.timestamp);
      expect(store.seriesIdAt(index)).toBe(index % 2);
      expect(store.sampleAt(index)).toEqual(expected[index]);
    }
    expect([...store]).toEqual(expected);
    expect(store.toArray()).toEqual(expected);
  });

  test('round trips compact integer and float native histograms after a page is sealed', () => {
    const store = new HeadSampleStore();
    const integerHistogram = createNativeHistogramSample({
      labels: firstLabels,
      timestamp: 1,
      startTimestamp: 0,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 120n,
        sum: 36,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [{ offset: 0, length: 8 }],
        positiveDeltas: [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const floatHistogram = createNativeHistogramSample({
      labels: secondLabels,
      timestamp: 2,
      stale: true,
      histogram: {
        representation: 'float',
        schema: 0,
        count: 36,
        sum: Number.NaN,
        zeroCount: 0,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 8 }],
        positiveCounts: [1, 2, 3, 4, 5, 6, 7, 8],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });

    store.append(integerHistogram);
    store.append(floatHistogram);
    for (let index = 2; index < 256; index += 1) {
      store.append(createSample({ labels: firstLabels, timestamp: index + 1, value: index }));
    }

    expect(store.sampleAt(0)).toEqual(integerHistogram);
    expect(store.sampleAt(1)).toEqual(floatHistogram);
    expect(store.backingBytes).toBeGreaterThan(0);
  });

  test('keeps time order when a backfill splits a packed index page', () => {
    const store = new HeadSampleStore();
    const ids: number[] = [];
    for (let timestamp = 0; timestamp <= 512; timestamp += 2) {
      ids.push(store.append(createSample({ labels: firstLabels, timestamp, value: timestamp })));
    }

    const index = new HeadSampleIndex(store, ids.slice(0, HeadSampleIndex.pageSize));
    for (const id of ids.slice(HeadSampleIndex.pageSize)) {
      index.insert(index.length, id, store.timestampAt(id)!);
    }
    expect(index.length).toBe(257);
    expect(index.packedBackingBytes).toBeGreaterThan(0);

    const backfillId = store.append(createSample({ labels: firstLabels, timestamp: 257, value: 257 }));
    const insertionRank = index.lowerBound(257);
    expect(insertionRank).toBe(129);
    index.insert(insertionRank, backfillId, 257);

    const expectedIds = ids.slice();
    expectedIds.splice(insertionRank, 0, backfillId);
    expect(index.length).toBe(expectedIds.length);
    expect(index.lowerBound(256)).toBe(128);
    expect(index.lowerBound(257)).toBe(129);
    expect(index.lowerBound(258)).toBe(130);
    expect(index.lowerBound(514)).toBe(expectedIds.length);
    expect(index.lowerBound(Number.MAX_SAFE_INTEGER)).toBe(expectedIds.length);
    expect(index.sampleIndexAt(-1)).toBeUndefined();
    expect(index.sampleIndexAt(expectedIds.length)).toBeUndefined();
    expect(index.sampleIndexAt(Number.NaN)).toBeUndefined();
    for (let rank = 0; rank < expectedIds.length; rank += 1) {
      expect(index.sampleIndexAt(rank)).toBe(expectedIds[rank]);
    }

    expect(() => new HeadSampleIndex(store, new Array(HeadSampleIndex.pageSize + 1).fill(0)))
      .toThrow('Initial TSDB head index exceeds one page');
    expect(() => new HeadSampleIndex(store, [Number.MAX_SAFE_INTEGER]))
      .toThrow('Missing sample');
    expect(() => new HeadSampleIndex(store, [ids[1]!, ids[0]!]))
      .toThrow('samples must be ordered by timestamp');
    expect(() => index.insert(-1, 1, 1)).toThrow('position is out of range');
    expect(() => index.insert(index.length + 1, 1, 1)).toThrow('position is out of range');
    expect(() => index.insert(index.length, -1, 514)).toThrow('sample ID must be non-negative');
    expect(() => index.insert(index.length, 1, Number.NaN)).toThrow('timestamp must be a safe integer');
    expect(() => index.insert(index.length, Number.MAX_SAFE_INTEGER, 515)).toThrow('Missing sample');
    expect(() => index.insert(index.length, backfillId, 258)).toThrow('timestamp does not match sample');
    expect(() => index.insert(0, backfillId, 257)).toThrow('break timestamp order');
  });
});
