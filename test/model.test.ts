import { describe, expect, test } from 'vitest';
import {
  CUSTOM_BUCKET_SCHEMA,
  MAX_EXEMPLAR_LABEL_SET_LENGTH,
  addMetricTypeAndUnitLabels,
  applyNativeHistogramScrapeLimits,
  createExemplar,
  createMetricMetadata,
  createNativeHistogram,
  createNativeHistogramSample,
  createSample,
  createStoredMetricMetadata,
  createStoredSample,
  formatJsonFloat,
  formatOpenMetricsFloat,
  formatPromQLNativeHistogram,
  formatPrometheusFloat,
  getLabel,
  labelsFingerprint,
  labelsToObject,
  matchesLabelValue,
  matchesLabels,
  metricTypeFromNumber,
  metricTypeToNumber,
  nativeHistogramBucketCount,
  nativeHistogramBuckets,
  nativeHistogramNumberOfBuckets,
  normalizeLabels,
  reduceNativeHistogramResolution,
  replaceLabel,
  sampleReadUnits,
  samplesEqual,
  validateLabelName,
  validateLabelNames,
  validateMetricName,
  withLabels,
  type NativeHistogramInput,
} from '../src/model/index.js';
import { trimNativeHistogram } from '../src/model/histogram.js';

const baseHistogram: NativeHistogramInput = {
  representation: 'integer',
  schema: 0,
  count: 12n,
  sum: 4,
  zeroCount: 2n,
  zeroThreshold: 0.5,
  negativeSpans: [{ offset: -2, length: 2 }],
  positiveSpans: [{ offset: 0, length: 2 }],
  customValues: [],
  counterResetHint: 'unknown',
  negativeDeltas: [1n, 1n],
  positiveDeltas: [2n, 3n],
};

const floatHistogram: NativeHistogramInput = {
  representation: 'float',
  schema: 0,
  count: 8,
  sum: 7,
  zeroCount: 2,
  zeroThreshold: 0.5,
  negativeSpans: [{ offset: -1, length: 1 }],
  positiveSpans: [{ offset: 0, length: 2 }],
  customValues: [],
  counterResetHint: 'gauge',
  negativeCounts: [2],
  positiveCounts: [1, 3],
};

function copyHistogram(overrides: Partial<NativeHistogramInput>): NativeHistogramInput {
  return { ...baseHistogram, ...overrides } as NativeHistogramInput;
}

describe('labels', () => {
  test('validates legacy and UTF-8 names with reserved metric labels', () => {
    expect(() => validateMetricName('http_requests_total')).not.toThrow();
    expect(() => validateMetricName('requests-total', 'legacy')).toThrow('Invalid metric name');
    expect(() => validateMetricName('requests-total')).not.toThrow();
    expect(() => validateLabelName('__name__', 'legacy')).not.toThrow();
    expect(() => validateLabelName('service.name', 'legacy')).toThrow('Invalid label name');
    expect(() => validateLabelNames([{ name: '__name__', value: 'bad-name' }], 'legacy'))
      .toThrow('Invalid metric name');
    expect(() => validateMetricName('\ud800')).toThrow('Invalid metric name');
    expect(() => validateLabelName('\udc00')).toThrow('Invalid label name');
    expect(() => validateMetricName('😀')).not.toThrow();
    expect(() => validateMetricName('\u0000')).not.toThrow();
  });

  test('validates label values and preserves special label names', () => {
    const invalid = [{ name: 'job', value: '\ud800' }];
    expect(() => validateLabelNames(invalid)).toThrow('Invalid value');
    expect(() => normalizeLabels(invalid)).toThrow('Invalid value');
    expect(() => replaceLabel([], 'job', '\udc00')).toThrow('Invalid value');
    const labels = normalizeLabels([{ name: '__proto__', value: 'example' }]);
    const object = labelsToObject(labels);
    expect(Object.hasOwn(object, '__proto__')).toBe(true);
    expect(object.__proto__).toBe('example');
  });

  test('normalizes, freezes, indexes and matches sorted labels', () => {
    const labels = normalizeLabels([
      { name: 'zone', value: 'west' },
      { name: '__name__', value: 'up' },
      { name: 'instance', value: 'api-1' },
    ]);
    expect(labels.map(({ name }) => name)).toEqual(['__name__', 'instance', 'zone']);
    expect(Object.isFrozen(labels)).toBe(true);
    expect(Object.isFrozen(labels[0])).toBe(true);
    expect(labelsToObject(labels)).toEqual({ __name__: 'up', instance: 'api-1', zone: 'west' });
    expect(labelsFingerprint(labels)).toBe(JSON.stringify([
      ['__name__', 'up'], ['instance', 'api-1'], ['zone', 'west'],
    ]));
    expect(getLabel(labels, 'instance')).toBe('api-1');
    expect(getLabel(labels, 'missing')).toBeUndefined();
    expect(getLabel(new Array(1) as unknown as readonly { name: string; value: string }[], 'missing')).toBeUndefined();
    expect(matchesLabelValue('api-1', { name: 'instance', operator: '=', value: 'api-1' })).toBe(true);
    expect(matchesLabelValue('api-1', { name: 'instance', operator: '!=', value: 'api-1' })).toBe(false);
    expect(matchesLabelValue('api-1', { name: 'instance', operator: '=~', value: 'api-.*' })).toBe(true);
    expect(matchesLabelValue('api-1', { name: 'instance', operator: '!~', value: 'db-.*' })).toBe(true);
    expect(matchesLabels(labels, [
      { name: 'instance', operator: '=~', value: 'api-.' },
      { name: 'missing', operator: '=', value: '' },
    ])).toBe(true);
    expect(matchesLabels(labels, [{ name: 'missing', operator: '!=', value: '' }])).toBe(false);
  });

  test('rejects duplicate labels and invalid names while accepting control characters', () => {
    expect(() => normalizeLabels([
      { name: 'x', value: '1' }, { name: 'x', value: '2' },
    ])).toThrow('Duplicate label name');
    expect(() => normalizeLabels([{ name: 'bad name', value: 'x' }], 'legacy')).toThrow('Invalid label name');
    expect(normalizeLabels([{
      name: 'ok', value: 'bad\u0001value',
    }])[0]?.value).toBe('bad\u0001value');
    expect(normalizeLabels([{
      name: 'ok', value: 'line\nvalue',
    }])[0]?.value).toBe('line\nvalue');
  });

  test('merges labels with optional overwrite semantics', () => {
    const labels = normalizeLabels([{ name: 'job', value: 'api' }]);
    const additions = [{ name: 'job', value: 'worker' }, { name: 'region', value: 'eu' }];
    expect(withLabels(labels, additions)).toEqual([
      { name: 'job', value: 'api' }, { name: 'region', value: 'eu' },
    ]);
    expect(withLabels(labels, additions, { overwrite: true })).toEqual([
      { name: 'job', value: 'worker' }, { name: 'region', value: 'eu' },
    ]);
  });

  test('replaces and removes labels from raw and normalized sets', () => {
    const raw = [
      { name: 'zone', value: 'west' }, { name: 'job', value: 'api' },
    ];
    const removed = replaceLabel(raw, 'job', '');
    expect(removed).toEqual([{ name: 'zone', value: 'west' }]);
    const replaced = replaceLabel(raw, 'job', 'worker', 'legacy');
    expect(replaced).toEqual([
      { name: 'job', value: 'worker' }, { name: 'zone', value: 'west' },
    ]);
    expect(replaceLabel(replaced, 'job', 'worker', 'legacy')).toBe(replaced);
    expect(replaceLabel(replaced, 'missing', '', 'legacy')).toBe(replaced);
    expect(replaceLabel(replaced, 'region', 'eu', 'legacy')).toEqual([
      { name: 'job', value: 'worker' }, { name: 'region', value: 'eu' },
      { name: 'zone', value: 'west' },
    ]);
    expect(() => replaceLabel(raw, '__name__', 'bad-name', 'legacy'))
      .toThrow('Invalid metric name');
  });
});

describe('samples, metadata and exemplars', () => {
  test('validates and stores float samples with immutable labels', () => {
    const input = {
      labels: [{ name: '__name__', value: 'requests' }],
      timestamp: 12,
      startTimestamp: 0,
      value: 2.5,
    };
    const sample = createSample(input);
    expect(sample).toEqual({ labels: [{ name: '__name__', value: 'requests' }], timestamp: 12, value: 2.5 });
    expect(createStoredSample(sample)).toEqual(sample);
    expect(() => createSample({ ...input, timestamp: 1.2 })).toThrow('safe integer');
    expect(() => createSample({ ...input, startTimestamp: Infinity })).toThrow('start timestamp');
    expect(() => createSample({ ...input, value: '2' as unknown as number })).toThrow('value must be a number');
    expect(() => createSample({ ...input, value: 1, stale: true })).toThrow('must use NaN');
    expect(createSample({ ...input, value: NaN, stale: true })).toMatchObject({ stale: true });
  });

  test('compares float samples, handles stale markers, and formats special numbers', () => {
    const a = createSample({ labels: [], timestamp: 1, value: NaN });
    const b = createSample({ labels: [], timestamp: 1, value: NaN });
    expect(samplesEqual(a, b)).toBe(true);
    expect(samplesEqual(a, createSample({ labels: [], timestamp: 2, value: NaN }))).toBe(false);
    expect(samplesEqual(a, createSample({ labels: [], timestamp: 1, startTimestamp: 3, value: NaN }))).toBe(false);
    expect(formatPrometheusFloat(NaN)).toBe('NaN');
    expect(formatPrometheusFloat(Infinity)).toBe('+Inf');
    expect(formatPrometheusFloat(-Infinity)).toBe('-Inf');
    expect(formatPrometheusFloat(-0)).toBe('-0');
    expect(formatJsonFloat(2.25)).toBe('2.25');
    expect(formatJsonFloat(-0)).toBe('-0');
    expect(formatOpenMetricsFloat(0)).toBe('0.0');
    expect(formatOpenMetricsFloat(-0)).toBe('-0.0');
    expect(formatOpenMetricsFloat(1)).toBe('1.0');
    expect(formatOpenMetricsFloat(-1)).toBe('-1.0');
    expect(formatOpenMetricsFloat(2)).toBe('2.0');
    expect(formatOpenMetricsFloat(1.25)).toBe('1.25');
    expect(formatOpenMetricsFloat(1_000_000)).toBe('1e+06');
    expect(formatOpenMetricsFloat(NaN)).toBe('NaN');
    expect(formatOpenMetricsFloat(Infinity)).toBe('+Inf');
    expect(formatOpenMetricsFloat(-Infinity)).toBe('-Inf');
  });

  test('converts metadata types, validates sources, and adds type/unit labels', () => {
    expect(metricTypeFromNumber(0)).toBe('unknown');
    expect(metricTypeFromNumber(7)).toBe('stateset');
    expect(metricTypeToNumber('histogram')).toBe(3);
    expect(() => metricTypeFromNumber(100)).toThrow('Unsupported metric metadata type');
    const metadata = createMetricMetadata({ metricFamilyName: 'requests', type: 'counter', help: 'Requests', unit: 'seconds' });
    expect(createStoredMetricMetadata({ metadata, source: 'scrape' }).source).toBe('scrape');
    expect(() => createMetricMetadata({ ...metadata, type: 'gauge' as never })).not.toThrow();
    expect(() => createStoredMetricMetadata({ metadata, source: 'invalid' as never })).toThrow('Unsupported metric metadata source');
    expect(() => createMetricMetadata({ ...metadata, help: 1 as never })).toThrow('must be strings');
    const labels = normalizeLabels([
      { name: '__type__', value: 'old' }, { name: '__unit__', value: 'items' }, { name: 'job', value: 'api' },
    ]);
    expect(addMetricTypeAndUnitLabels(labels, undefined)).toBe(labels);
    expect(addMetricTypeAndUnitLabels(labels, { type: 'unknown', unit: '' })).toBe(labels);
    expect(addMetricTypeAndUnitLabels(labels, { type: 'counter', unit: 'seconds' })).toEqual([
      { name: '__type__', value: 'counter' }, { name: '__unit__', value: 'seconds' }, { name: 'job', value: 'api' },
    ]);
    expect(addMetricTypeAndUnitLabels(labels, { type: 'unknown', unit: 'bytes' }))
      .toContainEqual({ name: '__unit__', value: 'bytes' });
  });

  test('validates exemplar timestamps and label-set length', () => {
    const input = { seriesLabels: [{ name: '__name__', value: 'requests' }], labels: [{ name: 'trace_id', value: 'abc' }], value: 2, timestamp: 10 };
    expect(createExemplar(input)).toMatchObject({ timestamp: 10, value: 2 });
    expect(() => createExemplar({ ...input, timestamp: NaN })).toThrow('timestamp');
    expect(() => createExemplar({ ...input, value: '2' as unknown as number })).toThrow('value');
    expect(() => createExemplar({ ...input, labels: [{ name: 'id', value: 'x'.repeat(MAX_EXEMPLAR_LABEL_SET_LENGTH) }] }))
      .toThrow('exceed 128 characters');
    expect(createExemplar({ ...input, labels: [{ name: 'id', value: '😀'.repeat(60) }] })).toBeDefined();
  });
});

describe('native histograms', () => {
  test('validates integer histograms and exposes bucket views', () => {
    const histogram = createNativeHistogram(baseHistogram);
    expect(histogram.counterResetHint).toBe('unknown');
    expect(nativeHistogramNumberOfBuckets(histogram)).toBe(4);
    expect(nativeHistogramBucketCount(histogram)).toBe(12n);
    expect(nativeHistogramBucketCount(floatHistogram)).toBe(8);
    expect(nativeHistogramBuckets(histogram)).toHaveLength(5);
    expect(formatPromQLNativeHistogram(histogram)).toContain('{count:12, sum:4');
    expect(formatPromQLNativeHistogram({ ...baseHistogram, sum: -0 })).toContain('sum:-0');
    expect(formatPromQLNativeHistogram({ ...baseHistogram, sum: 12.5 })).toContain('sum:12.5');
    expect(createNativeHistogramSample({ labels: [], timestamp: 1, histogram })).toMatchObject({ kind: 'histogram' });
    expect(createNativeHistogramSample({
      labels: [], timestamp: 2, startTimestamp: 1, stale: true, histogram: { ...baseHistogram, sum: Number.NaN },
    })).toMatchObject({ timestamp: 2, startTimestamp: 1, stale: true });
    expect(sampleReadUnits(createNativeHistogramSample({ labels: [], timestamp: 1, histogram }))).toBe(5);
  });

  test('reduces integer and float resolution and applies scrape limits', () => {
    const reducedInteger = reduceNativeHistogramResolution(baseHistogram, -1);
    expect(reducedInteger.schema).toBe(-1);
    expect(nativeHistogramNumberOfBuckets(reducedInteger)).toBeLessThanOrEqual(4);
    const reducedFloat = reduceNativeHistogramResolution(floatHistogram, -1);
    expect(reducedFloat.representation).toBe('float');
    expect(() => reduceNativeHistogramResolution(baseHistogram, 53)).toThrow('Unsupported target');
    const reducibleHistogram: NativeHistogramInput = {
      ...baseHistogram,
      negativeSpans: [{ offset: -3, length: 2 }],
      positiveSpans: [{ offset: 1, length: 2 }],
    };
    expect(applyNativeHistogramScrapeLimits(reducibleHistogram, { bucketLimit: 2 }).schema).toBe(-1);
    expect(applyNativeHistogramScrapeLimits(baseHistogram, { maxSchema: -1 }).schema).toBe(-1);
    expect(applyNativeHistogramScrapeLimits(baseHistogram, { minBucketFactor: 10 }).schema).toBeLessThanOrEqual(0);
    expect(() => applyNativeHistogramScrapeLimits(baseHistogram, { bucketLimit: -1 })).toThrow('bucket limit');
    expect(() => applyNativeHistogramScrapeLimits(baseHistogram, { minBucketFactor: Infinity })).toThrow('bucket factor');
    expect(() => applyNativeHistogramScrapeLimits(baseHistogram, { maxSchema: 53 })).toThrow('Unsupported maximum');
  });

  test('merges adjacent buckets and preserves gaps while reducing resolution', () => {
    const contiguousInteger: NativeHistogramInput = {
      representation: 'integer', schema: 0, count: 10n, sum: 6, zeroCount: 0n, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 3 }], customValues: [],
      counterResetHint: 'unknown', negativeDeltas: [], positiveDeltas: [1n, 2n, 3n],
    };
    expect(reduceNativeHistogramResolution(contiguousInteger, -1)).toMatchObject({
      positiveSpans: [{ offset: 0, length: 2 }],
      positiveDeltas: [1n, 8n],
    });

    const separatedInteger: NativeHistogramInput = {
      ...contiguousInteger,
      count: 5n,
      positiveSpans: [{ offset: 0, length: 1 }, { offset: 4, length: 1 }],
      positiveDeltas: [1n, 3n],
    };
    expect(reduceNativeHistogramResolution(separatedInteger, -1)).toMatchObject({
      positiveSpans: [{ offset: 0, length: 1 }, { offset: 2, length: 1 }],
      positiveDeltas: [1n, 3n],
    });

    const contiguousFloat: NativeHistogramInput = {
      representation: 'float', schema: 0, count: 6, sum: 6, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 3 }], customValues: [],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [1, 2, 3],
    };
    expect(reduceNativeHistogramResolution(contiguousFloat, -1)).toMatchObject({
      positiveSpans: [{ offset: 0, length: 2 }],
      positiveCounts: [1, 5],
    });
  });

  test('formats NaN, zero, and multi-digit scientific histogram values', () => {
    expect(formatPromQLNativeHistogram(copyHistogram({ sum: Number.NaN }))).toContain('sum:NaN');
    expect(formatPromQLNativeHistogram(copyHistogram({ sum: 0 }))).toContain('sum:0');
    expect(formatPromQLNativeHistogram(copyHistogram({ sum: 1.25e7 }))).toContain('sum:1.25e+07');
  });

  test('trims native histograms and preserves NaN-threshold behavior', () => {
    expect(trimNativeHistogram(baseHistogram, NaN, true)).toBeUndefined();
    const upper = trimNativeHistogram(floatHistogram, 1, true);
    const lower = trimNativeHistogram(floatHistogram, 1, false);
    expect(upper?.representation).toBe('float');
    expect(lower?.representation).toBe('float');
    expect(upper?.count).toBeLessThan(floatHistogram.count);
    expect(lower?.count).toBeLessThan(floatHistogram.count);
    expect(trimNativeHistogram(floatHistogram, Infinity, true)?.count).toBe(floatHistogram.count);
    expect(trimNativeHistogram(baseHistogram, 1.25, true)).toBeDefined();
  });

  test('trims custom buckets with infinite bounds and formats Go-style exponents', () => {
    const custom: NativeHistogramInput = {
      representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 4, sum: 1e-7, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 4 }], customValues: [-1e-5, 1e-4, 1e7],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [1, 1, 1, 1],
    };

    const formatted = formatPromQLNativeHistogram(custom);
    expect(formatted).toContain('sum:1e-07');
    expect(formatted).toContain('-1e-05');
    expect(formatted).toContain('0.0001');
    expect(formatted).toContain('1e+07');

    expect(trimNativeHistogram(custom, -1e-4, true)?.count).toBeGreaterThan(0);
    expect(trimNativeHistogram(custom, 5e-5, true)?.count).toBeGreaterThan(0);
    expect(trimNativeHistogram(custom, 2e7, true)?.count).toBeGreaterThan(0);
    expect(trimNativeHistogram(custom, 5e-5, false)?.count).toBeGreaterThan(0);
    expect(trimNativeHistogram(custom, 5e6, false)?.count).toBeGreaterThan(0);
    expect(trimNativeHistogram(custom, 2e7, false)?.count).toBeGreaterThan(0);

    const unbounded: NativeHistogramInput = {
      representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 3, sum: 0, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }], customValues: [],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [3],
    };
    expect(trimNativeHistogram(unbounded, 0.5, true)?.count).toBe(0);
    expect(trimNativeHistogram(unbounded, Infinity, true)?.count).toBe(3);

    const positiveUnbounded: NativeHistogramInput = {
      representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 4, sum: 1, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 2 }], customValues: [1],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [2, 2],
    };
    expect(trimNativeHistogram(positiveUnbounded, 0.5, true)?.count).toBeGreaterThan(0);
    expect(trimNativeHistogram(positiveUnbounded, 0.5, false)?.count).toBeGreaterThan(0);
    expect(trimNativeHistogram(unbounded, 0.5, false)?.count).toBe(0);
  });

  test('supports custom bucket histograms and rejects invalid layouts', () => {
    const custom: NativeHistogramInput = {
      representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 3, sum: 3, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 3 }], customValues: [1, 2],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [1, 1, 1],
    };
    const customInteger: NativeHistogramInput = {
      representation: 'integer', schema: CUSTOM_BUCKET_SCHEMA, count: 2n, sum: 1, zeroCount: 0n, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }], customValues: [],
      negativeDeltas: [], positiveDeltas: [2n],
    };
    expect(nativeHistogramBuckets(custom).map(({ lower, upper }) => [lower, upper])).toEqual([
      [Number.NEGATIVE_INFINITY, 1], [1, 2], [2, Number.POSITIVE_INFINITY],
    ]);
    expect(nativeHistogramBuckets(customInteger)).toMatchObject([{ side: 'custom', count: 2n }]);
    expect(applyNativeHistogramScrapeLimits(custom)).toEqual(createNativeHistogram(custom));
    expect(() => applyNativeHistogramScrapeLimits(custom, { bucketLimit: 2 })).toThrow();
    expect(() => createNativeHistogram(copyHistogram({ schema: 53 }))).toThrow('Unsupported native histogram schema');
    expect(() => createNativeHistogram(copyHistogram({ zeroThreshold: -1 }))).toThrow('zeroThreshold');
    expect(() => createNativeHistogram(copyHistogram({ positiveDeltas: [1n] }))).toThrow('length');
    expect(() => createNativeHistogram(copyHistogram({ counterResetHint: 'bad' as never }))).toThrow('counter reset hint');
    expect(() => createNativeHistogram({ ...custom, customValues: [2, 1] })).toThrow('ordered');
    expect(() => createNativeHistogram({ ...custom, negativeSpans: [{ offset: 0, length: 1 }], negativeCounts: [1] }))
      .toThrow('do not use negative buckets');
  });

  test('formats the largest native histogram bucket bounds', () => {
    const histogram = createNativeHistogram({
      representation: 'integer', schema: -4, count: 3n, sum: 0, zeroCount: 0n, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 64, length: 2 }], customValues: [],
      counterResetHint: 'unknown', negativeDeltas: [], positiveDeltas: [1n, 1n],
    });
    expect(nativeHistogramBuckets(histogram).map(({ upper }) => upper)).toEqual([0, Number.MAX_VALUE, Infinity]);
  });

  test('validates histogram counts, span bounds, schemas, and bucket populations', () => {
    expect(() => createNativeHistogram(copyHistogram({ schema: 1.5 }))).toThrow('Unsupported native histogram schema');
    expect(() => createNativeHistogram(copyHistogram({ zeroThreshold: Infinity }))).toThrow('zeroThreshold');
    expect(() => createNativeHistogram(copyHistogram({ positiveSpans: [{ offset: 0.5, length: 1 }] }))).toThrow('offset must be an int32');
    expect(() => createNativeHistogram(copyHistogram({ positiveSpans: [{ offset: 0, length: -1 }] }))).toThrow('length must be a uint32');
    expect(() => createNativeHistogram(copyHistogram({ positiveSpans: [{ offset: 0, length: 1 }, { offset: -1, length: 1 }] })))
      .toThrow('offset cannot be negative');
    expect(() => createNativeHistogram(copyHistogram({ positiveSpans: [{ offset: 2_147_483_647, length: 2 }] })))
      .toThrow('ends outside the int32');
    expect(() => createNativeHistogram(copyHistogram({
      positiveSpans: [{ offset: 2_147_483_647, length: 1 }, { offset: 1, length: 1 }],
    }))).toThrow('starts outside the int32');
    expect(() => createNativeHistogram(copyHistogram({ positiveSpans: [{ offset: 0, length: 1_000_001 }] })))
      .toThrow('more than 1000000 buckets');
    expect(() => createNativeHistogram(copyHistogram({ customValues: [1] }))).toThrow('only valid with the custom-bucket schema');
    expect(() => createNativeHistogram({ ...baseHistogram, count: -1n })).toThrow('outside its 64-bit range');
    expect(() => createNativeHistogram({ ...baseHistogram, zeroCount: 1 } as never)).toThrow('must be a bigint');
    expect(() => createNativeHistogram({ ...baseHistogram, positiveDeltas: [1n, -2n] })).toThrow('population is outside');
    expect(() => createNativeHistogram({ ...baseHistogram, count: 1n })).toThrow('cannot exceed the total count');
    expect(() => createNativeHistogram({ ...floatHistogram, count: Infinity })).toThrow('finite non-negative');
    expect(() => createNativeHistogram({ ...floatHistogram, sum: 'not a number' as never })).toThrow('sum must be a number');
    expect(() => createNativeHistogram({ ...floatHistogram, zeroCount: -1 })).toThrow('finite non-negative');
    expect(() => createNativeHistogram({ ...floatHistogram, positiveCounts: [1, Number.NaN] })).toThrow('finite non-negative');
    expect(() => createNativeHistogram({ ...floatHistogram, count: 1, zeroCount: 1 })).toThrow('cannot exceed the total count');
    expect(() => createNativeHistogram({ ...floatHistogram, positiveCounts: [Number.MAX_VALUE, Number.MAX_VALUE] }))
      .toThrow('cannot exceed the total count');
    expect(() => createNativeHistogramSample({ labels: [], timestamp: Number.MAX_SAFE_INTEGER + 1, histogram: baseHistogram }))
      .toThrow('safe integer milliseconds');
    expect(() => createNativeHistogramSample({ labels: [], timestamp: 1, startTimestamp: 1.5, histogram: baseHistogram }))
      .toThrow('start timestamp must be safe integer');
    expect(() => createNativeHistogram(copyHistogram({
      negativeSpans: [{ offset: 0, length: 600_001 }],
      positiveSpans: [{ offset: 700_000, length: 600_000 }],
    }))).toThrow('cannot contain more than 1000000 buckets');
    expect(() => createNativeHistogram({
      ...floatHistogram, schema: CUSTOM_BUCKET_SCHEMA, customValues: Array.from({ length: 1_000_001 }, () => 1),
    })).toThrow('more than 1000000 custom boundaries');
  });

  test('rejects mismatched float buckets, custom zero buckets and unresolvable limits', () => {
    expect(() => createNativeHistogram({
      ...floatHistogram, positiveSpans: [{ offset: 0, length: 2 }], positiveCounts: [1],
    })).toThrow('length must equal the total length of its spans');
    expect(() => createNativeHistogram({
      ...floatHistogram, schema: CUSTOM_BUCKET_SCHEMA, zeroThreshold: 0.1,
    })).toThrow('do not use a zero bucket');
    expect(() => createNativeHistogram({
      representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 1, sum: 1, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 1, length: 1 }], customValues: [],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [1],
    })).toThrow('refer to a defined bucket');

    const separatedBuckets: NativeHistogramInput = {
      representation: 'float', schema: 0, count: 2, sum: 2, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }, { offset: 99, length: 1 }], customValues: [],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [1, 1],
    };
    expect(() => applyNativeHistogramScrapeLimits(separatedBuckets, { bucketLimit: 1 }))
      .toThrow('bucket limit');
  });

  test('covers infinite, zero-only, one-sided, and custom-bucket trimming paths', () => {
    const positiveOnly: NativeHistogramInput = {
      representation: 'float', schema: 0, count: 3, sum: 4, zeroCount: 1, zeroThreshold: 1,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }], customValues: [],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [2],
    };
    const negativeOnly: NativeHistogramInput = {
      representation: 'integer', schema: 0, count: 3n, sum: -4, zeroCount: 1n, zeroThreshold: 1,
      negativeSpans: [{ offset: 0, length: 1 }], positiveSpans: [], customValues: [],
      counterResetHint: 'unknown', negativeDeltas: [2n], positiveDeltas: [],
    };
    const zeroOnly: NativeHistogramInput = {
      representation: 'integer', schema: 0, count: 2n, sum: 0, zeroCount: 2n, zeroThreshold: 1,
      negativeSpans: [], positiveSpans: [], customValues: [], counterResetHint: 'unknown',
      negativeDeltas: [], positiveDeltas: [],
    };
    const custom: NativeHistogramInput = {
      representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 3, sum: 3, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], positiveSpans: [{ offset: 0, length: 3 }], customValues: [1, 2],
      counterResetHint: 'unknown', negativeCounts: [], positiveCounts: [1, 1, 1],
    };

    expect(trimNativeHistogram(baseHistogram, Infinity, true)?.count).toBe(12);
    expect(trimNativeHistogram(baseHistogram, -Infinity, false)?.count).toBe(12);
    expect(trimNativeHistogram(baseHistogram, -Infinity, true)?.count).toBe(0);
    expect(trimNativeHistogram(baseHistogram, Infinity, false)?.count).toBe(0);
    expect(trimNativeHistogram(baseHistogram, -0.35, true)?.count).toBeGreaterThan(0);
    expect(trimNativeHistogram(positiveOnly, 0, true)?.zeroCount).toBe(0);
    expect(trimNativeHistogram(positiveOnly, 0, false)?.count).toBe(3);
    expect(trimNativeHistogram(negativeOnly, 0, true)?.count).toBe(3);
    expect(trimNativeHistogram(negativeOnly, 0, false)?.count).toBe(0);
    expect(trimNativeHistogram(zeroOnly, 0, true)?.count).toBe(1);
    expect(trimNativeHistogram(zeroOnly, 0, false)?.count).toBe(1);
    expect(trimNativeHistogram({ ...zeroOnly, count: 0n, zeroCount: 0n }, 0, true)?.zeroCount).toBe(0);
    expect(trimNativeHistogram(custom, 1.5, true)?.count).toBeCloseTo(1.5);
    expect(trimNativeHistogram(custom, 1.5, false)?.count).toBeCloseTo(1.5);
    expect(trimNativeHistogram(custom, Number.NEGATIVE_INFINITY, true)?.count).toBe(0);
    expect(trimNativeHistogram(custom, Number.POSITIVE_INFINITY, false)?.count).toBe(0);
  });

  test('compares histogram samples and rejects stale histograms with finite sums', () => {
    const histogramSample = createNativeHistogramSample({ labels: [], timestamp: 1, histogram: baseHistogram });
    expect(samplesEqual(histogramSample, createStoredSample(histogramSample))).toBe(true);
    expect(samplesEqual(histogramSample, createNativeHistogramSample({
      labels: [], timestamp: 1, histogram: { ...baseHistogram, sum: 5 },
    }))).toBe(false);
    expect(samplesEqual(
      histogramSample,
      createNativeHistogramSample({ labels: [], timestamp: 1, histogram: floatHistogram }),
    )).toBe(false);
    expect(() => createNativeHistogramSample({
      labels: [], timestamp: 1, stale: true, histogram: baseHistogram,
    })).toThrow('must use NaN');
    expect(() => createNativeHistogramSample({
      labels: [], timestamp: 1.1, histogram: baseHistogram,
    })).toThrow('safe integer');
    expect(samplesEqual(
      createSample({ labels: [], timestamp: 1, value: 1 }),
      histogramSample,
    )).toBe(false);

    const floatSample = createNativeHistogramSample({ labels: [], timestamp: 1, histogram: floatHistogram });
    expect(samplesEqual(floatSample, createStoredSample(floatSample))).toBe(true);
    expect(samplesEqual(floatSample, createNativeHistogramSample({
      labels: [], timestamp: 1, histogram: { ...floatHistogram, positiveCounts: [2, 2] },
    }))).toBe(false);
    expect(samplesEqual(floatSample, createNativeHistogramSample({
      labels: [], timestamp: 1, histogram: { ...floatHistogram, negativeCounts: [1] },
    }))).toBe(false);
    expect(samplesEqual(floatSample, histogramSample)).toBe(false);
  });
});
