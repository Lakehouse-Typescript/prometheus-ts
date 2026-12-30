import { expect, test } from 'vitest';
import { OtlpDeltaToCumulativeProcessor } from '../src/otlp/delta.js';
import type {
  OtlpMetric, OtlpNumberPoint, OtlpRequest,
} from '../src/otlp/types.js';

function point(
  startTimeUnixNano: bigint, timeUnixNano: bigint, value: number,
): OtlpNumberPoint {
  return {
    attributes: [{ key: 'region', value: 'west' }],
    startTimeUnixNano, timeUnixNano, value, flags: 0, exemplars: [],
  };
}

function request(dataPoints: readonly OtlpNumberPoint[]): OtlpRequest {
  return metricRequest({
    name: 'requests', description: '', unit: '',
    data: {
      kind: 'sum', aggregationTemporality: 1, isMonotonic: true, dataPoints,
    },
  });
}

function metricRequest(metric: OtlpMetric): OtlpRequest {
  return {
    resourceMetrics: [{
      resourceAttributes: [], schemaUrl: '',
      scopeMetrics: [{
        scope: { name: 'scope', version: '', attributes: [], schemaUrl: '' },
        schemaUrl: '',
        metrics: [metric],
      }],
    }],
  };
}

function points(result: OtlpRequest) {
  const data = result.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.data;
  if (data.kind !== 'sum') {throw new Error('Expected a sum');}
  return data.dataPoints;
}

test('commits delta state only after a successful write', () => {
  const processor = new OtlpDeltaToCumulativeProcessor();
  const abandoned = processor.stage(request([point(10n, 20n, 2)]));
  expect(points(abandoned.request)).toMatchObject([{ value: 2 }]);

  const next = processor.stage(request([
    point(20n, 30n, 3), point(30n, 40n, 4),
  ]));
  expect(points(next.request)).toMatchObject([
    { value: 3, startTimeUnixNano: 20n },
    { value: 7, startTimeUnixNano: 20n },
  ]);
  next.commit();

  const duplicate = processor.stage(request([point(30n, 40n, 4)]));
  expect(points(duplicate.request)).toEqual([]);
  const overlap = point(35n, 45n, 1);
  const rejected = processor.stage(request([overlap]));
  expect(processor.getRejection(points(rejected.request)[0]!))
    .toContain('overlaps');
  const continued = processor.stage(request([point(40n, 50n, 5)]));
  expect(points(continued.request)).toMatchObject([{ value: 12 }]);
});

test('recovers after a reentrant delta transaction is rejected', () => {
  const processor = new OtlpDeltaToCumulativeProcessor();
  const nested: OtlpRequest = {
    get resourceMetrics() {
      processor.stage(request([point(10n, 20n, 2)]));
      return [];
    },
  };
  expect(() => processor.stage(nested)).toThrow('already active');
  const next = processor.stage(request([point(20n, 30n, 3)]));
  expect(points(next.request)).toMatchObject([{ value: 3 }]);
  next.commit();
});

test.each([NaN, Infinity, -Infinity])(
  'recognizes a repeated delta with value %s', (value) => {
    const processor = new OtlpDeltaToCumulativeProcessor();
    const first = processor.stage(request([point(10n, 20n, value)]));
    first.commit();
    const repeated = processor.stage(request([point(10n, 20n, value)]));
    expect(points(repeated.request)).toEqual([]);
  },
);

test.each(['histogram', 'exponentialHistogram'] as const)(
  'handles repeated and overlapping %s intervals', (kind) => {
    const processor = new OtlpDeltaToCumulativeProcessor();
    const metric = (
      startTimeUnixNano: bigint, timeUnixNano: bigint,
    ): OtlpMetric => {
      const common = {
        attributes: [], startTimeUnixNano, timeUnixNano,
        count: 1n, sum: 1, flags: 0, exemplars: [],
      };
      const data = kind === 'histogram'
        ? { kind, aggregationTemporality: 1 as const, dataPoints: [{
          ...common, bucketCounts: [1n], explicitBounds: [],
        }] }
        : { kind, aggregationTemporality: 1 as const, dataPoints: [{
          ...common, scale: 0, zeroCount: 0n, zeroThreshold: 0,
          positive: { offset: 0, bucketCounts: [1n] },
          negative: { offset: 0, bucketCounts: [] },
        }] };
      return { name: 'latency', description: '', unit: 's', data };
    };
    const data = (result: OtlpRequest) =>
      result.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.data;
    processor.stage(metricRequest(metric(10n, 20n))).commit();
    const repeated = processor.stage(metricRequest(metric(10n, 20n)));
    expect(data(repeated.request).dataPoints).toEqual([]);
    const overlap = processor.stage(metricRequest(metric(15n, 25n)));
    expect(processor.getRejection(data(overlap.request).dataPoints[0]!))
      .toContain('overlaps');
    const continued = processor.stage(metricRequest(metric(20n, 30n)));
    expect(data(continued.request).dataPoints)
      .toMatchObject([{ count: 2n, startTimeUnixNano: 10n }]);
  },
);

test('merges sparse scale-20 deltas at native storage resolution', () => {
  const processor = new OtlpDeltaToCumulativeProcessor();
  function interval(t: bigint, scale: number, offset: number) {
    return metricRequest({
      name: 'temperature', description: '', unit: '',
      data: {
        kind: 'exponentialHistogram', aggregationTemporality: 1, dataPoints: [{
          startTimeUnixNano: t, timeUnixNano: t + 1n,
          attributes: [], flags: 0, exemplars: [],
          count: 6n, sum: 0, zeroCount: 0n, zeroThreshold: 0, scale,
          positive: { offset, bucketCounts: [1n, 2n] },
          negative: { offset: -offset - 2, bucketCounts: [2n, 1n] },
        }],
      },
    });
  }
  function data(result: OtlpRequest) {
    const metric = result.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!;
    if (metric.data.kind !== 'exponentialHistogram') {
      throw new Error('Expected an exponential histogram');
    }
    return metric.data.dataPoints;
  }

  const first = processor.stage(interval(10n, 20, 0));
  expect(data(first.request)).toMatchObject([{
    scale: 8, count: 6n,
    positive: { offset: 0, bucketCounts: [3n] },
    negative: { offset: -1, bucketCounts: [3n] },
  }]);
  first.commit();
  const second = processor.stage(interval(11n, 20, 1 << 20));
  const spread = [3n, ...Array(255).fill(0n), 3n];
  expect(data(second.request)).toMatchObject([{
    scale: 8, count: 12n, startTimeUnixNano: 10n,
    positive: { offset: 0, bucketCounts: spread },
    negative: { offset: -257, bucketCounts: spread },
  }]);
  second.commit();
  expect(data(processor.transform(interval(11n, 20, 1 << 20)))).toEqual([]);
  expect(data(processor.transform(interval(12n, 0, 0)))).toMatchObject([{
    scale: 0, count: 18n, startTimeUnixNano: 10n,
    positive: { offset: 0, bucketCounts: [4n, 5n] },
    negative: { offset: -2, bucketCounts: [5n, 4n] },
  }]);
});
