import { expect, test } from 'vitest';
import type { OtlpConfig } from '../src/config/index.js';
import { translateOtlpMetrics } from '../src/otlp/translate.js';
import type { OtlpRequest } from '../src/otlp/types.js';

test('translates a large classic histogram with type labels', () => {
  const size = 130_000;
  const config: OtlpConfig = {
    translationStrategy: 'UnderscoreEscapingWithSuffixes',
    promoteResourceAttributes: [], promoteAllResourceAttributes: false,
    ignoreResourceAttributes: [], keepIdentifyingResourceAttributes: false,
    convertHistogramsToNHCB: false, promoteScopeMetadata: false,
    labelNameUnderscoreSanitization: true,
    labelNamePreserveMultipleUnderscores: false,
  };
  const request: OtlpRequest = {
    resourceMetrics: [{
      resourceAttributes: [], schemaUrl: '', scopeMetrics: [{
        scope: { name: '', version: '', attributes: [], schemaUrl: '' },
        schemaUrl: '', metrics: [{
          name: 'latency', description: '', unit: 's', data: {
            kind: 'histogram', aggregationTemporality: 2, dataPoints: [{
              attributes: [], startTimeUnixNano: 1n, timeUnixNano: 1_000_000n,
              count: 2n, sum: 1, flags: 0, exemplars: [],
              explicitBounds: Array.from({ length: size }, (_, index) => index),
              bucketCounts: Array.from({ length: size + 1 }, (_, index) =>
                index === 0 || index === size ? 1n : 0n),
            }],
          },
        }],
      }],
    }],
  };
  const result = translateOtlpMetrics(request, config, undefined, false, true);
  expect(result.rejectedDataPoints).toBe(0);
  expect(result.samples).toHaveLength(size + 3);
  expect(result.samples.at(-1)?.labels).toEqual(expect.arrayContaining([
    { name: '__type__', value: 'histogram' }, { name: 'le', value: '+Inf' },
  ]));
  expect(result.samples.at(-1)?.value).toBe(2);
}, 120_000);
