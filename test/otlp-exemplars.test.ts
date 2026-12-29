import { expect, test } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { labelsToObject } from '../src/model/labels.js';
import {
  decodeOtlpMetricsRequestJson,
  translateOtlpMetrics,
} from '../src/otlp/index.js';

const config = parsePrometheusConfig({}).otlp;
const traceId = '000102030405060708090a0b0c0d0e0f';
const spanId = '0011223344556677';
const timeUnixNano = '1700000000123456789';

function attr(key: string, stringValue: string) {
  return { key, value: { stringValue } };
}

function translate(data: object, native = false, typeLabels = false) {
  const metrics = [{ name: 'checkout.duration', unit: 's', ...data }];
  const json = { resourceMetrics: [{ scopeMetrics: [{ metrics }] }] };
  const request = decodeOtlpMetricsRequestJson(
    Buffer.from(JSON.stringify(json)),
  );
  return translateOtlpMetrics(
    request, { ...config, convertHistogramsToNHCB: native },
    undefined, false, typeLabels,
  );
}

test('the 128 code point budget gives trace context precedence', () => {
  const points = [60, 61, 100_000].map((length, i) => ({
    timeUnixNano, asDouble: 10 + i,
    attributes: [attr('route', String(i))],
    exemplars: [{
      traceId, spanId, timeUnixNano, asDouble: 1,
      filteredAttributes: [
        attr('order', '🌐'.repeat(length)),
        attr('trace_id', 'old'.repeat(100)),
        attr('span_id', 'old'.repeat(100)),
      ],
    }],
  }));
  const result = translate({ gauge: { dataPoints: points } });
  expect(result.rejectedDataPoints).toBe(0);
  expect(result.samples.map(s => s.value)).toEqual([10, 11, 12]);
  const ids = { trace_id: traceId, span_id: spanId };
  expect(result.exemplars.map(e => labelsToObject(e.labels))).toEqual([
    { ...ids, order: '🌐'.repeat(60) }, ids, ids,
  ]);
  expect(result.exemplars[0]?.timestamp).toBe(1700000000123);
});

test('empty IDs and oversized attributes keep the measurement', () => {
  const result = translate({ gauge: { dataPoints: [{
    timeUnixNano, asDouble: 2,
    exemplars: [
      {
        timeUnixNano, asDouble: 1,
        traceId: '0'.repeat(32), spanId: '0'.repeat(16),
        filteredAttributes: [attr('id', 'a')],
      },
      {
        timeUnixNano, asDouble: 2,
        filteredAttributes: [attr('id', 'b'), attr('note', 'c'.repeat(130))],
      },
    ],
  }] } });
  expect(result.samples).toHaveLength(1);
  expect(result.exemplars.map(e => labelsToObject(e.labels))).toEqual([
    { id: 'a' }, {},
  ]);
});

function histogram(flags: number) {
  return { histogram: {
    aggregationTemporality: 2,
    dataPoints: [{
      timeUnixNano, flags, count: '6', sum: 9,
      explicitBounds: [-1, 0, 2], bucketCounts: ['1', '1', '2', '2'],
      attributes: [attr('route', '/orders'), attr('le', 'old')],
      exemplars: [7, 0, -1, 2, 0.5, 4].map(asDouble => ({
        timeUnixNano, asDouble, traceId, spanId,
        filteredAttributes: [attr('note', 'x'.repeat(100))],
      })),
    }],
  } };
}

test('a classic exemplar uses its first inclusive bucket', () => {
  for (const withType of [true, false]) {
    const result = translate(histogram(0), false, withType);
    expect(result.rejectedDataPoints).toBe(0);
    const buckets = result.samples.slice(-4);
    expect(buckets.map(s => s.value)).toEqual([1, 2, 4, 6]);
    const expected = [3, 1, 0, 2, 2, 3];
    expect(result.exemplars).toHaveLength(expected.length);
    for (const [index, item] of result.exemplars.entries()) {
      expect(item.seriesLabels).toEqual(buckets[expected[index]!]!.labels);
      expect(labelsToObject(item.labels)).toEqual({
        trace_id: traceId, span_id: spanId,
      });
    }
    expect(buckets.map(s => labelsToObject(s.labels).le))
      .toEqual(['-1', '0', '2', '+Inf']);
  }
  expect(translate(histogram(1)).exemplars).toEqual([]);
});

test('native histogram exemplars retain the histogram labels', () => {
  const result = translate(histogram(0), true);
  expect(result.samples).toHaveLength(1);
  expect(result.exemplars).toHaveLength(6);
  for (const item of result.exemplars) {
    expect(item.seriesLabels).toEqual(result.samples[0]?.labels);
  }
});
