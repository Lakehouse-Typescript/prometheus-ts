import { describe, expect, test, vi } from 'vitest';
import { parseSelfMetricFamilies } from '../src/server/self-metrics.js';
import * as prometheusRegex from '../src/util/prometheus-regex.js';

describe('Prometheus self-metric conversion', () => {
  test('converts scalar, histogram, and summary families to protobuf JSON values', () => {
    const families = parseSelfMetricFamilies([
      '# HELP self_requests Total requests',
      '# TYPE self_requests counter',
      'self_requests_total{zone="west"} 2',
      '# HELP self_latency Request latency',
      '# TYPE self_latency histogram',
      'self_latency_bucket{zone="west",le="0.5"} 2',
      'self_latency_bucket{zone="west",le="+Inf"} 4',
      'self_latency_sum{zone="west"} NaN',
      'self_latency_count{zone="west"} 4',
      '# HELP self_payload Payload size',
      '# TYPE self_payload summary',
      'self_payload{zone="west",quantile="0.9"} Inf',
      'self_payload_sum{zone="west"} -Inf',
      'self_payload_count{zone="west"} 3',
    ].join('\n'), 1_700_000_000_000);

    expect(families).toEqual([
      expect.objectContaining({
        name: 'self_latency', type: 'HISTOGRAM',
        metric: [{
          label: [{ name: 'zone', value: 'west' }],
          histogram: {
            sampleCount: '4', sampleSum: 'NaN',
            bucket: [
              { upperBound: 0.5, cumulativeCount: '2' },
              { upperBound: Infinity, cumulativeCount: '4' },
            ],
          },
        }],
      }),
      expect.objectContaining({
        name: 'self_payload', type: 'SUMMARY',
        metric: [{
          label: [{ name: 'zone', value: 'west' }],
          summary: { sampleCount: '3', sampleSum: '-Infinity', quantile: [{ quantile: 0.9, value: 'Infinity' }] },
        }],
      }),
      expect.objectContaining({
        name: 'self_requests', type: 'COUNTER',
        metric: [{ label: [{ name: 'zone', value: 'west' }], counter: { value: 2 } }],
      }),
    ]);
  });

  test('filters by fully matched metric name patterns and reports invalid patterns', () => {
    const exposition = [
      '# HELP self_first First metric', '# TYPE self_first gauge', 'self_first 1',
      '# HELP other_metric Other metric', '# TYPE other_metric gauge', 'other_metric 2',
    ].join('\n');
    expect(parseSelfMetricFamilies(exposition, 1_000, 'self_.*').map(({ name }) => name)).toEqual(['self_first']);
    expect(() => parseSelfMetricFamilies(exposition, 1_000, '[')).toThrow('Invalid metric_name_pattern');
  });
});

describe('self-metric ordering and less common family types', () => {
  test('sorts grouped histograms and summaries and renders untyped samples', () => {
    const families = parseSelfMetricFamilies([
      '# HELP latency Latency',
      '# TYPE latency histogram',
      'latency_bucket{zone="east",le="1"} 1',
      'latency_bucket{zone="west",le="2"} 1',
      'latency_bucket{zone="north",le="1"} 1',
      '# HELP payload Payload',
      '# TYPE payload summary',
      'payload{zone="east",quantile="0.5"} 1',
      'payload{zone="west",quantile="0.9"} 2',
      'payload{zone="north",quantile="0.7"} 2',
      '# HELP opaque Opaque value',
      '# TYPE opaque untyped',
      'opaque 4',
    ].join('\n'), 1_000);

    expect(families.map(({ name, type }) => [name, type])).toEqual([
      ['latency', 'HISTOGRAM'], ['opaque', 'UNTYPED'], ['payload', 'SUMMARY'],
    ]);
    expect(families[0]?.metric.map((metric) => (metric.label as Array<{ name: string; value: string }>)[0]?.value))
      .toEqual(['east', 'north', 'west']);
    expect(families[2]?.metric.map((metric) => (metric.label as Array<{ name: string; value: string }>)[0]?.value))
      .toEqual(['east', 'north', 'west']);
    expect(families[1]?.metric[0]).toMatchObject({ untyped: { value: 4 } });
  });

  test('handles sparse histogram and summary samples and omits empty families', () => {
    const families = parseSelfMetricFamilies([
      '# HELP bounds Histogram bounds',
      '# TYPE bounds histogram',
      'bounds_bucket{le="-Inf"} 0',
      'bounds_bucket 1',
      'bounds_count 1',
      '# HELP bare Summary without quantiles',
      '# TYPE bare summary',
      'bare{quantile="0.9"} 3',
      'bare{quantile="0.1"} 1',
      'bare 1',
      '# HELP empty No samples',
      '# TYPE empty gauge',
    ].join('\n'), 1_000);

    expect(families).toEqual([
      expect.objectContaining({
        name: 'bare', type: 'SUMMARY',
        metric: [{ summary: { quantile: [{ quantile: 0.1, value: 1 }, { quantile: 0.9, value: 3 }] } }],
      }),
      expect.objectContaining({
        name: 'bounds', type: 'HISTOGRAM',
        metric: [{ histogram: { sampleCount: '1', bucket: [{ upperBound: -Infinity, cumulativeCount: '0' }] } }],
      }),
    ]);
    expect(() => parseSelfMetricFamilies(
      '# HELP invalid_count Invalid histogram count\n# TYPE invalid_count histogram\ninvalid_count_count NaN', 1_000,
    )).toThrow('Histogram count is outside the safe integer range');
    expect(() => parseSelfMetricFamilies(
      '# HELP invalid_bound Invalid histogram bound\n# TYPE invalid_bound histogram\ninvalid_bound_bucket{le="not-a-number"} 1', 1_000,
    )).toThrow('Invalid histogram bucket bound');
  });

  test('formats non-Error failures from metric pattern matching', () => {
    const match = vi.spyOn(prometheusRegex, 'matchesPrometheusRegex').mockImplementationOnce(() => {
      throw 'non-error regex failure';
    });
    try {
      expect(() => parseSelfMetricFamilies('# HELP metric Metric\n# TYPE metric gauge\nmetric 1', 1_000, '.*'))
        .toThrow('Invalid metric_name_pattern: non-error regex failure');
    } finally {
      match.mockRestore();
    }
  });
});
