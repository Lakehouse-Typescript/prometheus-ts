import { expect, test } from 'vitest';
import type { OtlpConfig } from '../src/config/index.js';
import { OtlpRequestError, parseOtlpInput } from '../src/otlp/errors.js';
import { OtlpMetricsReceiver } from '../src/otlp/receiver.js';
import { translateOtlpMetrics } from '../src/otlp/translate.js';
import type { OtlpRequest } from '../src/otlp/types.js';

test.each([
  new SyntaxError('invalid payload'), new TypeError('invalid payload'),
  new RangeError('invalid payload'),
])('wraps %s input errors and preserves their cause', (cause) => {
  try {
    parseOtlpInput(() => {throw cause;});
    throw new Error('Expected parsing to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(OtlpRequestError);
    expect(error).toMatchObject({ message: 'invalid payload', cause });
  }
});

test('preserves existing request errors and unexpected failures', () => {
  for (const cause of [new OtlpRequestError('invalid'), new Error('failure')]) {
    expect(() => parseOtlpInput(() => {throw cause;})).toThrow(cause);
  }
  expect(parseOtlpInput(() => 42)).toBe(42);
});

test('validates receiver limits and releases a request slot once', () => {
  expect(() => new OtlpMetricsReceiver({} as never, false, false, false, 0))
    .toThrow('request limit');
  expect(() => new OtlpMetricsReceiver(
    {} as never, false, false, false, 1, NaN,
  ))
    .toThrow('concurrency limit');
  const receiver = new OtlpMetricsReceiver(
    {} as never, false, false, false, 1, 1,
  );
  const release = receiver.tryAcquireRequest();
  expect(release).toBeDefined();
  expect(receiver.tryAcquireRequest()).toBeUndefined();
  release?.();
  release?.();
  expect(receiver.tryAcquireRequest()).toBeDefined();
  expect(receiver.tryAcquireRequest()).toBeUndefined();
});

test.each([false, true])('bucketless histogram, NHCB %s', (convert) => {
  const config: OtlpConfig = {
    translationStrategy: 'UnderscoreEscapingWithSuffixes',
    promoteResourceAttributes: [], promoteAllResourceAttributes: false,
    ignoreResourceAttributes: [], keepIdentifyingResourceAttributes: false,
    convertHistogramsToNHCB: convert, promoteScopeMetadata: false,
    labelNameUnderscoreSanitization: true,
    labelNamePreserveMultipleUnderscores: false,
  };
  const request: OtlpRequest = {
    resourceMetrics: [{
      resourceAttributes: [], schemaUrl: '', scopeMetrics: [{
        scope: { name: '', version: '', attributes: [], schemaUrl: '' },
        schemaUrl: '', metrics: [{
          name: 'latency', description: '', unit: '', data: {
            kind: 'histogram', aggregationTemporality: 2, dataPoints: [{
              attributes: [], startTimeUnixNano: 0n, timeUnixNano: 1_000_000n,
              count: 2n, sum: 3, flags: 0, exemplars: [],
              explicitBounds: [], bucketCounts: [],
            }],
          },
        }],
      }],
    }],
  };
  const result = translateOtlpMetrics(request, config);
  expect(result.rejectedDataPoints).toBe(0);
  expect(result.samples.map(({ labels, value }) => [
    labels.find(({ name }) => name === '__name__')?.value, value,
  ])).toEqual([
    ['latency_sum', 3], ['latency_count', 2], ['latency_bucket', 2],
  ]);
  expect(result.samples[2]?.labels)
    .toContainEqual({ name: 'le', value: '+Inf' });
});
