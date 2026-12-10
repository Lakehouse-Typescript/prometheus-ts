import { describe, expect, test } from 'vitest';
import { createMetricMetadata, metricTypeFromNumber, metricTypeToNumber } from '../src/model/metadata.js';
import type { MetricType } from '../src/model/metadata.js';

describe('metric metadata', () => {
  test('validates family types and converts numeric types', () => {
    expect(createMetricMetadata({ metricFamilyName: 'requests_total', type: 'counter', help: 'Requests', unit: 'requests' }))
      .toEqual({ metricFamilyName: 'requests_total', type: 'counter', help: 'Requests', unit: 'requests' });
    expect(metricTypeFromNumber(1)).toBe('counter');
    expect(metricTypeToNumber('counter')).toBe(1);
    expect(() => createMetricMetadata({
      metricFamilyName: 'requests_total', type: 'invalid' as MetricType, help: 'Requests', unit: 'requests',
    })).toThrow('Unsupported metric metadata type invalid');
    expect(() => metricTypeFromNumber(-1)).toThrow('Unsupported metric metadata type -1');
  });
});
