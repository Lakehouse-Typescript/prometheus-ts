import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createMetricMetadata, type MetricType,
} from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import {
  metadataCandidatesForSample, metadataForOutgoingSeries,
  metadataForSeriesName, metadataIndex, matchingMetadataForOutgoingSeries,
  nativeHistogramMetadataTypes,
} from '../src/remote/write-encode-metadata.js';

function metadata(type: MetricType, help = '', unit = '', name = 'requests') {
  return createMetricMetadata({ metricFamilyName: name, type, help, unit });
}

function labels(type?: string, unit?: string) {
  return normalizeLabels([
    { name: '__name__', value: 'requests' },
    ...(type === undefined ? [] : [{ name: '__type__', value: type }]),
    ...(unit === undefined ? [] : [{ name: '__unit__', value: unit }]),
  ]);
}

function histogram(counterResetHint: 'unknown' | 'reset' | 'gauge') {
  return createNativeHistogramSample({
    labels: labels(), timestamp: 1,
    histogram: {
      representation: 'float', schema: 0, count: 1, sum: 1,
      zeroCount: 0, zeroThreshold: 0, negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 1 }], negativeCounts: [],
      positiveCounts: [1], customValues: [], counterResetHint,
    },
  });
}

test('resolves metadata from labels, histogram hints and inferred types', () => {
  const counter = metadata('counter', 'Requests', 'seconds');
  expect(metadataForOutgoingSeries(counter, labels(), 'requests', false, false))
    .toBe(counter);
  expect(metadataForOutgoingSeries(counter, labels(), undefined, true, true))
    .toBe(counter);
  expect(metadataForOutgoingSeries(
    undefined, labels(), 'requests', true, false,
  )).toBeUndefined();
  expect(metadataForOutgoingSeries(counter, labels('gauge', 'bytes'),
    'requests', true, true)).toMatchObject({ type: 'gauge', unit: 'bytes' });
  expect(metadataForOutgoingSeries(counter, labels('invalid'),
    'requests', true, true)).toMatchObject({ type: 'counter' });
  expect(metadataForOutgoingSeries(counter, labels('counter'),
    'requests', true, true, new Set(['gaugehistogram'])))
    .toMatchObject({ type: 'gaugehistogram' });
  expect(metadataForOutgoingSeries(metadata('unknown', 'Count'), labels(),
    'requests_total', false, true)).toMatchObject({
    type: 'counter', help: 'Count (type inferred from untyped)',
  });
  expect(metadataForOutgoingSeries(
    undefined, labels(), 'requests', false, true,
  )).toMatchObject({ type: 'gauge', help: '(type inferred from untyped)' });

  const scalar = createSample({ labels: labels(), timestamp: 1, value: 1 });
  expect(nativeHistogramMetadataTypes([scalar])).toBeUndefined();
  expect(nativeHistogramMetadataTypes([histogram('unknown')]))
    .toEqual(new Set(['histogram', 'gaugehistogram']));
  expect(nativeHistogramMetadataTypes([histogram('reset')]))
    .toEqual(new Set(['histogram']));
  expect(nativeHistogramMetadataTypes([histogram('gauge')]))
    .toEqual(new Set(['gaugehistogram']));
  const conflict = nativeHistogramMetadataTypes([
    histogram('reset'), histogram('gauge'),
  ]);
  expect(conflict).toEqual(new Set());
  expect(metadataForOutgoingSeries(counter, labels(), 'requests', true, false,
    conflict)).toBeUndefined();
  expect(() => metadataForOutgoingSeries(counter, labels(), 'requests', true,
    true, conflict)).toThrow('conflicting histogram reset hints');
});

test('selects matching family metadata and merges compatible variants', () => {
  const first = metadata('histogram', 'First', 'seconds', 'latency');
  const second = metadata('histogram', 'Second', 'seconds', 'latency');
  const conflicting = metadata('gauge', 'Other', 'bytes', 'latency');
  const index = metadataIndex([first, second, first, conflicting]);
  const cache = new Map<string, readonly typeof first[]>();
  const candidates = metadataCandidatesForSample(index, 'latency_bucket');
  expect(candidates).toEqual([first, second]);
  expect(metadataForSeriesName('latency_bucket', index, cache))
    .toEqual(candidates);
  expect(metadataForSeriesName('latency_bucket', index, cache))
    .toBe(cache.get('latency_bucket'));
  expect(metadataForSeriesName(undefined, index, cache)).toBeUndefined();
  expect(matchingMetadataForOutgoingSeries(candidates, labels(), true))
    .toMatchObject({ type: 'histogram', help: '', unit: 'seconds' });
  expect(matchingMetadataForOutgoingSeries(
    [first, conflicting], labels(), true,
  )).toBeUndefined();
  expect(matchingMetadataForOutgoingSeries([first, conflicting],
    labels('gauge', 'bytes'), true)).toBe(conflicting);
  expect(matchingMetadataForOutgoingSeries([first], labels('counter'), true))
    .toBeUndefined();
  expect(matchingMetadataForOutgoingSeries([first], labels(), false))
    .toBe(first);
});
