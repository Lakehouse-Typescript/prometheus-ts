import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { OtlpConfig } from '../src/config/index.js';
import { decodeOtlpMetricsRequestJson } from '../src/otlp/json.js';
import { decodeOtlpMetricsRequestProtobuf } from '../src/otlp/protobuf.js';
import { OtlpDeltaToCumulativeProcessor } from '../src/otlp/delta.js';
import {
  OtlpMetricsReceiver,
  MAX_OTLP_REQUEST_BYTES,
} from '../src/otlp/receiver.js';
import { translateOtlpMetrics } from '../src/otlp/translate.js';
import type {
  OtlpAttribute,
  OtlpExponentialHistogramPoint,
  OtlpExemplar,
  OtlpHistogramPoint,
  OtlpMetric,
  OtlpNumberPoint,
  OtlpRequest,
} from '../src/otlp/types.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

const directories: string[] = [];
const time = BigInt(Date.now()) * 1_000_000n;
const start = time - 1_000_000_000n;

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const config: OtlpConfig = {
  translationStrategy: 'UnderscoreEscapingWithSuffixes',
  promoteResourceAttributes: ['cloud.region'],
  promoteAllResourceAttributes: false,
  ignoreResourceAttributes: [],
  keepIdentifyingResourceAttributes: true,
  convertHistogramsToNHCB: false,
  promoteScopeMetadata: true,
  labelNameUnderscoreSanitization: true,
  labelNamePreserveMultipleUnderscores: false,
};

const resourceAttributes: readonly OtlpAttribute[] = [
  { key: 'service.name', value: 'gateway' },
  { key: 'service.namespace', value: 'payments' },
  { key: 'service.instance.id', value: 'gateway-1' },
  { key: 'cloud.region', value: 'eu-west-1' },
  { key: 'host.name', value: 'node-a' },
];

const scope = {
  name: 'instrumentation',
  version: '2.1',
  schemaUrl: 'https://schema.example/v1',
  attributes: [{ key: 'tenant.id', value: 42 }],
} as const;

function numberPoint(
  value: number | undefined,
  overrides: Partial<OtlpNumberPoint> = {},
): OtlpNumberPoint {
  return {
    attributes: [{ key: 'http.method', value: 'GET' }],
    startTimeUnixNano: start,
    timeUnixNano: time,
    flags: 0,
    exemplars: [],
    ...(value === undefined ? {} : { value }),
    ...overrides,
  };
}

function request(
  metrics: readonly OtlpMetric[],
  attributes = resourceAttributes,
): OtlpRequest {
  return {
    resourceMetrics: [
      {
        resourceAttributes: attributes,
        schemaUrl: 'https://resource.example/v1',
        scopeMetrics: [
          { scope, schemaUrl: 'https://scope-metrics.example/v1', metrics },
        ],
      },
    ],
  };
}

function names(sample: {
  labels: readonly { name: string; value: string }[];
}): Readonly<Record<string, string>> {
  return Object.fromEntries(
    sample.labels.map(({ name, value }) => [name, value]),
  );
}

describe('OTLP JSON decoding', () => {
  test('decodes resource, scope, metric data, AnyValue forms, and exemplar identifiers', () => {
    const payload = {
      resourceMetrics: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'gateway' } },
              { key: 'healthy', value: { boolValue: true } },
              { key: 'sequence', value: { intValue: '7' } },
              { key: 'ratio', value: { doubleValue: 0.5 } },
              { key: 'binary', value: { bytesValue: 'AQI=' } },
              {
                key: 'array',
                value: {
                  arrayValue: {
                    values: [{ stringValue: 'a' }, { intValue: '2' }],
                  },
                },
              },
              {
                key: 'object',
                value: {
                  kvlistValue: {
                    values: [{ key: 'k', value: { stringValue: 'v' } }],
                  },
                },
              },
            ],
          },
          scopeMetrics: [
            {
              scope: {
                name: 'sdk',
                version: '1',
                attributes: [
                  { key: 'scope.attr', value: { stringValue: 'v' } },
                ],
              },
              schemaUrl: 'https://schema.example/v1',
              metrics: [
                {
                  name: 'requests',
                  description: 'Requests received',
                  unit: '1',
                  sum: {
                    aggregationTemporality: 2,
                    isMonotonic: true,
                    dataPoints: [
                      {
                        attributes: [
                          { key: 'route', value: { stringValue: '/v1' } },
                        ],
                        startTimeUnixNano: String(start),
                        timeUnixNano: String(time),
                        asDouble: 4,
                        flags: 0,
                        exemplars: [
                          {
                            filteredAttributes: [
                              {
                                key: 'trace_id',
                                value: { stringValue: 'abc' },
                              },
                            ],
                            timeUnixNano: String(time),
                            asInt: '2',
                            spanId: '0102030405060708',
                            traceId: '00112233445566778899aabbccddeeff',
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const decoded = decodeOtlpMetricsRequestJson(
      Buffer.from(JSON.stringify(payload)),
    );
    expect(decoded.resourceMetrics[0]).toMatchObject({
      resourceAttributes: [
        { key: 'service.name', value: 'gateway' },
        { key: 'healthy', value: true },
        { key: 'sequence', value: '7' },
        { key: 'ratio', value: 0.5 },
        { key: 'binary', value: 'AQI=' },
        { key: 'array', value: ['a', '2'] },
        { key: 'object', value: [{ key: 'k', value: 'v' }] },
      ],
    });
    expect(
      decoded.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      kind: 'sum',
      aggregationTemporality: 2,
      isMonotonic: true,
      dataPoints: [
        {
          value: 4,
          exemplars: [
            {
              value: 2,
              spanId: '0102030405060708',
              traceId: '00112233445566778899aabbccddeeff',
            },
          ],
        },
      ],
    });
  });

  test('applies defaults to omitted fields and preserves primitive AnyValues', () => {
    const decoded = decodeOtlpMetricsRequestJson(
      Buffer.from(
        JSON.stringify({
          resourceMetrics: [
            {
              resource: {
                attributes: [
                  { key: 'empty', value: {} },
                  { key: 'null', value: null },
                  { key: 'raw', value: 'direct value' },
                  {
                    key: 'array',
                    value: {
                      arrayValue: { values: [null, { boolValue: false }] },
                    },
                  },
                ],
              },
              scopeMetrics: [
                {
                  metrics: [
                    { name: 'default_gauge', gauge: { dataPoints: [{}] } },
                    { name: 'default_sum', sum: {} },
                    {
                      name: 'default_exponential',
                      exponentialHistogram: { dataPoints: [{}] },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    );

    expect(decoded.resourceMetrics[0]?.resourceAttributes).toEqual([
      { key: 'empty', value: null },
      { key: 'null', value: null },
      { key: 'raw', value: 'direct value' },
      { key: 'array', value: [null, false] },
    ]);
    expect(decoded.resourceMetrics[0]?.scopeMetrics[0]?.scope).toEqual({
      name: '',
      version: '',
      attributes: [],
      schemaUrl: '',
    });
    expect(decoded.resourceMetrics[0]?.scopeMetrics[0]?.metrics).toMatchObject([
      {
        name: 'default_gauge',
        data: { kind: 'gauge', dataPoints: [{ flags: 0, exemplars: [] }] },
      },
      {
        name: 'default_sum',
        data: {
          kind: 'sum',
          aggregationTemporality: 0,
          isMonotonic: false,
          dataPoints: [],
        },
      },
      {
        name: 'default_exponential',
        data: {
          kind: 'exponentialHistogram',
          dataPoints: [
            {
              positive: { offset: 0, bucketCounts: [] },
              negative: { offset: 0, bucketCounts: [] },
            },
          ],
        },
      },
    ]);
  });

  test('rejects malformed payloads, values, timestamps, attributes, and metric unions', () => {
    expect(() => decodeOtlpMetricsRequestJson(Buffer.from([0xff]))).toThrow(
      'not valid UTF-8',
    );
    expect(() => decodeOtlpMetricsRequestJson(Buffer.from('{'))).toThrow(
      SyntaxError,
    );
    expect(() => decodeOtlpMetricsRequestJson(Buffer.from('[]'))).toThrow(
      'must be an object',
    );
    expect(() =>
      decodeOtlpMetricsRequestJson(
        Buffer.from(JSON.stringify({ resourceMetrics: 'bad' })),
      ),
    ).toThrow('resourceMetrics must be an array');
    const decodeMetric = (metric: object) =>
      decodeOtlpMetricsRequestJson(
        Buffer.from(
          JSON.stringify({
            resourceMetrics: [{ scopeMetrics: [{ metrics: [metric] }] }],
          }),
        ),
      );
    expect(() => decodeMetric({ name: 'x', gauge: {}, sum: {} })).toThrow(
      'one supported data field',
    );
    expect(() => decodeMetric({ name: 'x' })).toThrow(
      'one supported data field',
    );
    expect(() => decodeMetric({ name: '', gauge: {} })).toThrow(
      'name must not be empty',
    );
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: { dataPoints: [{ asDouble: 1, asInt: 1 }] },
      }),
    ).toThrow('must contain one value field');
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: {
          dataPoints: [
            {
              attributes: [
                { key: 'a', value: { stringValue: '1' } },
                { key: 'a', value: { stringValue: '2' } },
              ],
            },
          ],
        },
      }),
    ).toThrow('duplicate key');
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: { dataPoints: [{ attributes: [{ key: '', value: null }] }] },
      }),
    ).toThrow('key must not be empty');
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: {
          dataPoints: [
            {
              attributes: [
                { key: 'x', value: { stringValue: 'a', intValue: '1' } },
              ],
            },
          ],
        },
      }),
    ).toThrow('exactly one value field');
    expect(() =>
      decodeMetric({ name: 'x', sum: { aggregationTemporality: 1.5 } }),
    ).toThrow('enum value');
    expect(() =>
      decodeMetric({
        name: 'x',
        summary: { dataPoints: [{ quantileValues: [{ quantile: 'bad' }] }] },
      }),
    ).toThrow('must be a number');
    expect(() =>
      decodeMetric({ name: 'x', description: 1, gauge: {} }),
    ).toThrow('description must be a string');
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: { dataPoints: [{ startTimeUnixNano: {} }] },
      }),
    ).toThrow('must be an integer');
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: { dataPoints: [{ startTimeUnixNano: 1.5 }] },
      }),
    ).toThrow('must be an integer');
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: { dataPoints: [{ startTimeUnixNano: '1.5' }] },
      }),
    ).toThrow('must be an integer');
    expect(() =>
      decodeMetric({ name: 'x', gauge: { dataPoints: [{ asInt: '1.5' }] } }),
    ).toThrow('must be an integer');
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: {
          dataPoints: [
            { attributes: [{ key: 'bool', value: { boolValue: 'true' } }] },
          ],
        },
      }),
    ).toThrow('boolValue must be a boolean');
    expect(() =>
      decodeMetric({ name: 'x', histogram: { dataPoints: [{ sum: {} }] } }),
    ).toThrow('must be a number');
    expect(() =>
      decodeMetric({
        name: 'x',
        histogram: { dataPoints: [{ sum: '-Infinity' }] },
      }),
    ).not.toThrow();
    expect(() =>
      decodeMetric({ name: 'x', sum: { isMonotonic: 'true' } }),
    ).toThrow('must be a boolean');
    expect(() =>
      decodeMetric({ name: 'x', sum: { aggregationTemporality: 2 ** 31 } }),
    ).toThrow('exceeds int32');
    expect(() =>
      decodeMetric({ name: 'x', gauge: { dataPoints: [{ flags: '0' }] } }),
    ).toThrow('must be a number');
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: { dataPoints: [{ exemplars: [{ filteredAttributes: [] }] }] },
      }),
    ).not.toThrow();
    expect(() =>
      decodeMetric({
        name: 'x',
        gauge: { dataPoints: [{ exemplars: [{ asInt: 1.5 }] }] },
      }),
    ).toThrow('must be an integer');
  });

  test('decodes every OTLP JSON datapoint family and validates typed integer boundaries', () => {
    const decoded = decodeOtlpMetricsRequestJson(
      Buffer.from(
        JSON.stringify({
          resourceMetrics: [
            {
              scopeMetrics: [
                {
                  metrics: [
                    {
                      name: 'gauge',
                      gauge: {
                        dataPoints: [
                          {
                            attributes: [],
                            timeUnixNano: String(time),
                            asInt: '-2',
                          },
                        ],
                      },
                    },
                    {
                      name: 'histogram',
                      histogram: {
                        aggregationTemporality: 2,
                        dataPoints: [
                          {
                            count: '3',
                            sum: 'Infinity',
                            bucketCounts: ['1', '2'],
                            explicitBounds: ['0.5'],
                            exemplars: [
                              {
                                timeUnixNano: String(time),
                                asDouble: 'NaN',
                                filteredAttributes: [],
                              },
                            ],
                          },
                        ],
                      },
                    },
                    {
                      name: 'exponential',
                      exponentialHistogram: {
                        aggregationTemporality: 1,
                        dataPoints: [
                          {
                            count: '5',
                            sum: 4,
                            scale: -2,
                            zeroCount: '1',
                            zeroThreshold: 0.25,
                            positive: { offset: 1, bucketCounts: ['2'] },
                            negative: { offset: -1, bucketCounts: ['2'] },
                            exemplars: [],
                          },
                        ],
                      },
                    },
                    {
                      name: 'summary',
                      summary: {
                        dataPoints: [
                          {
                            count: '2',
                            sum: 1.5,
                            quantileValues: [{ quantile: 0.5, value: 1 }],
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    );

    const metrics = decoded.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
    expect(metrics.map(({ data }) => data.kind)).toEqual([
      'gauge',
      'histogram',
      'exponentialHistogram',
      'summary',
    ]);
    expect(metrics[0]?.data).toMatchObject({
      kind: 'gauge',
      dataPoints: [{ value: -2, timeUnixNano: time }],
    });
    expect(metrics[1]?.data).toMatchObject({
      kind: 'histogram',
      dataPoints: [{ count: 3n, sum: Infinity, bucketCounts: [1n, 2n] }],
    });
    expect(metrics[2]?.data).toMatchObject({
      kind: 'exponentialHistogram',
      dataPoints: [
        {
          count: 5n,
          scale: -2,
          positive: { offset: 1, bucketCounts: [2n] },
          negative: { offset: -1, bucketCounts: [2n] },
        },
      ],
    });
    expect(metrics[3]?.data).toMatchObject({
      kind: 'summary',
      dataPoints: [{ count: 2n, quantiles: [{ quantile: 0.5, value: 1 }] }],
    });
    expect(decoded.resourceMetrics[0]?.scopeMetrics[0]?.scope).toMatchObject({
      name: '',
      version: '',
      attributes: [],
    });

    const decodeMetric = (metric: object) =>
      decodeOtlpMetricsRequestJson(
        Buffer.from(
          JSON.stringify({
            resourceMetrics: [{ scopeMetrics: [{ metrics: [metric] }] }],
          }),
        ),
      );
    expect(() =>
      decodeMetric({
        name: 'g',
        gauge: { dataPoints: [{ asInt: '-9223372036854775809' }] },
      }),
    ).toThrow('must be an integer');
    expect(() =>
      decodeMetric({
        name: 'g',
        gauge: { dataPoints: [{ flags: -1, asDouble: 1 }] },
      }),
    ).toThrow('exceeds uint32');
    expect(() =>
      decodeMetric({
        name: 'g',
        gauge: { dataPoints: [{ flags: 1.5, asDouble: 1 }] },
      }),
    ).toThrow('safe integer');
    expect(() =>
      decodeMetric({ name: 'h', histogram: { dataPoints: [{ count: '-1' }] } }),
    ).toThrow('non-negative');
    expect(() =>
      decodeMetric({
        name: 'h',
        histogram: { dataPoints: [{ count: '18446744073709551616' }] },
      }),
    ).toThrow('exceeds uint64');
    expect(() =>
      decodeMetric({
        name: 'e',
        exponentialHistogram: { dataPoints: [{ scale: 2 ** 31 }] },
      }),
    ).toThrow('exceeds int32');
    expect(() =>
      decodeMetric({
        name: 'e',
        exponentialHistogram: { dataPoints: [{ positive: { offset: 1.5 } }] },
      }),
    ).toThrow('safe integer');
    expect(() =>
      decodeMetric({
        name: 'g',
        gauge: { dataPoints: [{ exemplars: [{ spanId: 'bad' }] }] },
      }),
    ).toThrow('8-byte hexadecimal');
    expect(() =>
      decodeMetric({
        name: 'g',
        gauge: { dataPoints: [{ exemplars: [{ asInt: '1', asDouble: 1 }] }] },
      }),
    ).toThrow('must contain one value field');
    expect(() =>
      decodeOtlpMetricsRequestJson(
        Buffer.from(
          JSON.stringify({
            resourceMetrics: [{ resource: { attributes: 1 } }],
          }),
        ),
      ),
    ).toThrow('must be an array');
  });
});

describe('OTLP translation', () => {
  test('translates gauges, counters, histograms, exponential histograms, summaries, and target metadata', () => {
    const exemplar: OtlpExemplar = {
      attributes: [{ key: 'trace_id', value: 'trace' }],
      timeUnixNano: time,
      value: 0.75,
      spanId: '0102030405060708',
      traceId: '00112233445566778899aabbccddeeff',
    };
    const result = translateOtlpMetrics(
      request([
        {
          name: 'temperature',
          description: 'Ambient temperature',
          unit: 'Cel',
          data: {
            kind: 'gauge',
            dataPoints: [
              numberPoint(21.5, { exemplars: [exemplar] }),
              numberPoint(undefined, { flags: 1 }),
            ],
          },
        },
        {
          name: 'requests',
          description: 'Request count',
          unit: 'By/s',
          data: {
            kind: 'sum',
            aggregationTemporality: 2,
            isMonotonic: true,
            dataPoints: [numberPoint(7)],
          },
        },
        {
          name: 'latency',
          description: 'Request latency',
          unit: 's',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: start,
                timeUnixNano: time,
                count: 3n,
                sum: 2,
                bucketCounts: [1n, 1n, 1n],
                explicitBounds: [0.5, 1],
                flags: 0,
                exemplars: [exemplar],
              },
            ],
          },
        },
        {
          name: 'size',
          description: 'Distribution',
          unit: 'By',
          data: {
            kind: 'exponentialHistogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: start,
                timeUnixNano: time,
                count: 3n,
                sum: 4,
                scale: 0,
                zeroCount: 1n,
                positive: { offset: 2, bucketCounts: [1n] },
                negative: { offset: -1, bucketCounts: [1n] },
                zeroThreshold: 0.5,
                flags: 0,
                exemplars: [],
              },
            ],
          },
        },
        {
          name: 'duration',
          description: 'Operation duration',
          unit: 's',
          data: {
            kind: 'summary',
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 2n,
                sum: 3,
                quantiles: [
                  { quantile: 0.5, value: 1 },
                  { quantile: 0.9, value: 2 },
                ],
                flags: 0,
              },
              {
                attributes: [],
                startTimeUnixNano: start,
                timeUnixNano: time,
                count: 2n,
                sum: 3,
                quantiles: [
                  { quantile: 0.5, value: 1 },
                  { quantile: 0.9, value: 2 },
                ],
                flags: 0,
              },
            ],
          },
        },
      ]),
      config,
      undefined,
      false,
      true,
    );

    expect(result.rejectedDataPoints).toBe(0);
    expect(
      result.metadata.map(({ metricFamilyName, type }) => [
        metricFamilyName,
        type,
      ]),
    ).toEqual([
      // Prometheus records target_info as a gauge.
      ['target_info', 'gauge'],
      ['temperature_celsius', 'gauge'],
      ['requests_bytes_per_second', 'counter'],
      ['latency_seconds', 'histogram'],
      ['size_bytes', 'histogram'],
      ['duration_seconds', 'summary'],
    ]);
    const byName = new Map(
      result.samples.map((sample) => [names(sample)['__name__'], sample]),
    );
    expect(names(byName.get('temperature_celsius')!)).toMatchObject({
      __unit__: 'Cel',
      __type__: 'gauge',
      cloud_region: 'eu-west-1',
      http_method: 'GET',
    });
    expect(names(byName.get('temperature_celsius')!)).toMatchObject({
      job: 'payments/gateway',
      instance: 'gateway-1',
    });
    expect(names(byName.get('requests_bytes_per_second_total')!)).toMatchObject(
      {
        __unit__: 'By/s',
        __type__: 'counter',
        otel_scope_name: 'instrumentation',
        otel_scope_version: '2.1',
      },
    );
    expect(names(byName.get('target_info')!)).toMatchObject({
      job: 'payments/gateway',
      instance: 'gateway-1',
      host_name: 'node-a',
    });
    expect(names(byName.get('target_info')!)).not.toHaveProperty('__type__');
    expect(
      result.samples.some(
        (sample) =>
          sample.kind === 'histogram' &&
          names(sample)['__name__'] === 'size_bytes',
      ),
    ).toBe(true);
    expect(byName.get('latency_seconds_count')?.value).toBe(3);
    expect(
      result.samples.find(
        (sample) =>
          names(sample)['__name__'] === 'latency_seconds_bucket' &&
          names(sample).le === '0.5',
      )?.value,
    ).toBe(1);
    expect(result.exemplars).toHaveLength(2);
    expect(result.exemplars[0]?.labels).toContainEqual({
      name: 'trace_id',
      value: '00112233445566778899aabbccddeeff',
    });
  });

  test('builds target_info from resource attributes like Prometheus', () => {
    const metric: OtlpMetric = {
      name: 'up',
      description: '',
      unit: '',
      data: { kind: 'gauge', dataPoints: [numberPoint(1)] },
    };
    const targetInfo = (
      attributes: readonly OtlpAttribute[],
      keepIdentifyingResourceAttributes: boolean,
    ) => translateOtlpMetrics(
      request([metric], attributes),
      { ...config, keepIdentifyingResourceAttributes },
    ).samples.find((sample) => names(sample).__name__ === 'target_info');
    // Promoted attributes stay on target_info as well as on the samples.
    expect(names(targetInfo(resourceAttributes, false)!)).toMatchObject({
      cloud_region: 'eu-west-1',
      host_name: 'node-a',
      job: 'payments/gateway',
    });
    // With only identifying attributes, target_info adds nothing.
    const identifyingOnly = resourceAttributes.slice(0, 3);
    expect(targetInfo(identifyingOnly, false)).toBeUndefined();
    expect(names(targetInfo(identifyingOnly, true)!)).toMatchObject({
      service_name: 'gateway',
      job: 'payments/gateway',
      instance: 'gateway-1',
    });
  });

  test('supports no-suffix and no-translation modes, promoted resources, stale points, and rejected datapoints', () => {
    const withoutSuffixes = {
      ...config,
      translationStrategy: 'UnderscoreEscapingWithoutSuffixes' as const,
      promoteAllResourceAttributes: true,
      ignoreResourceAttributes: ['host.name'],
    };
    const result = translateOtlpMetrics(
      request([
        {
          name: '9 requests',
          description: '',
          unit: '1',
          data: {
            kind: 'sum',
            aggregationTemporality: 2,
            isMonotonic: false,
            dataPoints: [numberPoint(2)],
          },
        },
        {
          name: 'bad',
          description: '',
          unit: '',
          data: {
            kind: 'gauge',
            dataPoints: [
              numberPoint(undefined),
              numberPoint(1, { timeUnixNano: 0n }),
              numberPoint(3, { startTimeUnixNano: time + 1n }),
            ],
          },
        },
        {
          name: 'bad_interval',
          description: '',
          unit: '',
          data: {
            kind: 'sum',
            aggregationTemporality: 2,
            isMonotonic: true,
            dataPoints: [numberPoint(1, { startTimeUnixNano: time + 1n })],
          },
        },
      ]),
      withoutSuffixes,
      (point) => (point === undefined ? undefined : undefined),
    );
    expect(result.samples.map((sample) => names(sample)['__name__'])).toContain(
      '_9_requests',
    );
    expect(
      result.samples.some(
        (sample) => names(sample)['__name__'] === 'target_info',
      ),
    ).toBe(true);
    expect(result.rejectedDataPoints).toBe(3);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        'OTLP NumberDataPoint is missing a value',
        'OTLP datapoint timeUnixNano must be set',
        'OTLP datapoint startTimeUnixNano must not be later than timeUnixNano',
      ]),
    );

    const noTranslation = {
      ...config,
      translationStrategy: 'NoTranslation' as const,
      promoteScopeMetadata: false,
    };
    const unicode = translateOtlpMetrics(
      request(
        [
          {
            name: 'métric',
            description: '',
            unit: '1',
            data: { kind: 'gauge', dataPoints: [numberPoint(1)] },
          },
        ],
        [],
      ),
      noTranslation,
    );
    expect(unicode.samples[0]?.labels).toContainEqual({
      name: '__name__',
      value: 'métric',
    });
  });

  test('converts explicit histograms to native custom buckets and rejects invalid temporal and bucket data', () => {
    const point = {
      attributes: [],
      startTimeUnixNano: start,
      timeUnixNano: time,
      count: 3n,
      sum: 2,
      bucketCounts: [1n, 1n, 1n],
      explicitBounds: [0.5, 1],
      flags: 0,
      exemplars: [],
    } as const;
    const converted = translateOtlpMetrics(
      request([
        {
          name: 'duration',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              point,
              {
                ...point,
                startTimeUnixNano: 0n,
                attributes: [{ key: 'timestamp', value: 'unset' }],
              },
            ],
          },
        },
      ]),
      { ...config, convertHistogramsToNHCB: true },
    );
    expect(
      converted.samples.find((sample) => sample.kind === 'histogram'),
    ).toMatchObject({
      kind: 'histogram',
      histogram: { schema: -53, customValues: [0.5, 1] },
    });

    const invalid = translateOtlpMetrics(
      request([
        {
          name: 'duration',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 1,
            dataPoints: [point],
          },
        },
        {
          name: 'sum',
          description: '',
          unit: '',
          data: {
            kind: 'sum',
            aggregationTemporality: 3,
            isMonotonic: true,
            dataPoints: [numberPoint(1)],
          },
        },
        {
          name: 'empty',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [{ ...point, explicitBounds: [1, 0.5] }],
          },
        },
      ]),
      config,
    );
    expect(invalid.rejectedDataPoints).toBe(3);
    expect(invalid.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Delta OTLP histograms require'),
        expect.stringContaining(
          'Sum aggregationTemporality must be cumulative',
        ),
        expect.stringContaining('explicitBounds must be strictly increasing'),
      ]),
    );
  });

  test('rejects malformed translated histograms, summaries, and native delta data', () => {
    const explicitPoint: OtlpHistogramPoint = {
      attributes: [],
      startTimeUnixNano: start,
      timeUnixNano: time,
      count: 1n,
      sum: 1,
      bucketCounts: [1n],
      explicitBounds: [],
      flags: 0,
      exemplars: [],
    };
    const exponentialPoint: OtlpExponentialHistogramPoint = {
      attributes: [],
      startTimeUnixNano: start,
      timeUnixNano: time,
      count: 1n,
      sum: 1,
      scale: 0,
      zeroCount: 0n,
      positive: { offset: 0, bucketCounts: [1n] },
      negative: { offset: 0, bucketCounts: [] },
      zeroThreshold: 0,
      flags: 0,
      exemplars: [],
    };
    const result = translateOtlpMetrics(
      request([
        {
          name: 'delta_sum',
          description: '',
          unit: '',
          data: {
            kind: 'sum',
            aggregationTemporality: 1,
            isMonotonic: true,
            dataPoints: [numberPoint(1)],
          },
        },
        {
          name: 'delta_exp',
          description: '',
          unit: '',
          data: {
            kind: 'exponentialHistogram',
            aggregationTemporality: 1,
            dataPoints: [exponentialPoint],
          },
        },
        {
          name: 'bad_summary',
          description: '',
          unit: '',
          data: {
            kind: 'summary',
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: start,
                timeUnixNano: time,
                count: 2n,
                sum: 1,
                quantiles: [{ quantile: 0.5, value: -1 }],
                flags: 0,
              },
            ],
          },
        },
        {
          name: 'bad_zero_threshold',
          description: '',
          unit: '',
          data: {
            kind: 'exponentialHistogram',
            aggregationTemporality: 2,
            dataPoints: [{ ...exponentialPoint, zeroThreshold: Number.NaN }],
          },
        },
        {
          name: 'bad_exp_buckets',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [{ ...explicitPoint, bucketCounts: [1n, 0n] }],
          },
        },
        {
          name: 'bad_exp_bounds',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              { ...explicitPoint, bucketCounts: [], explicitBounds: [1] },
            ],
          },
        },
        {
          name: 'bad_bound_finiteness',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                ...explicitPoint,
                bucketCounts: [0n, 1n],
                explicitBounds: [Infinity],
              },
            ],
          },
        },
        {
          name: 'bad_bucket_total',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [{ ...explicitPoint, count: 2n }],
          },
        },
        {
          name: 'bad_zero_count_sum',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              { ...explicitPoint, count: 0n, sum: 1, bucketCounts: [] },
            ],
          },
        },
        {
          name: 'bad_quantile_order',
          description: '',
          unit: '',
          data: {
            kind: 'summary',
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: start,
                timeUnixNano: time,
                count: 2n,
                sum: 1,
                quantiles: [
                  { quantile: 0.5, value: 0 },
                  { quantile: 0.5, value: 1 },
                ],
                flags: 0,
              },
            ],
          },
        },
      ]),
      config,
    );

    expect(result.rejectedDataPoints).toBe(10);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Delta OTLP sums require'),
        expect.stringContaining('Delta OTLP exponential histograms require'),
        expect.stringContaining('zeroThreshold must be finite'),
        expect.stringContaining('bucketCounts must have one more entry'),
        expect.stringContaining('quantile values must be non-negative'),
      ]),
    );
  });

  test('emits stale explicit and exponential histograms as stale samples', () => {
    const staleExplicit: OtlpHistogramPoint = {
      attributes: [],
      startTimeUnixNano: 20n,
      timeUnixNano: 10n,
      count: 0n,
      sum: 0,
      bucketCounts: [],
      explicitBounds: [],
      flags: 1,
      exemplars: [],
    };
    const staleExponential: OtlpExponentialHistogramPoint = {
      attributes: [],
      startTimeUnixNano: 20n,
      timeUnixNano: 10n,
      count: 0n,
      sum: 0,
      scale: 0,
      zeroCount: 0n,
      positive: { offset: 0, bucketCounts: [] },
      negative: { offset: 0, bucketCounts: [] },
      zeroThreshold: 0,
      flags: 1,
      exemplars: [],
    };
    const translated = translateOtlpMetrics(
      request([
        {
          name: 'stale_explicit',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [staleExplicit],
          },
        },
        {
          name: 'stale_exponential',
          description: '',
          unit: '',
          data: {
            kind: 'exponentialHistogram',
            aggregationTemporality: 2,
            dataPoints: [staleExponential],
          },
        },
      ]),
      config,
    );

    expect(translated.rejectedDataPoints).toBe(0);
    expect(translated.samples.filter(({ stale }) => stale)).toHaveLength(4);

    const staleNative = translateOtlpMetrics(
      request([
        {
          name: 'stale_nhcb',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [{ ...staleExplicit, bucketCounts: [0n] }],
          },
        },
      ]),
      { ...config, convertHistogramsToNHCB: true },
    );
    expect(
      staleNative.samples.find((sample) => sample.kind === 'histogram'),
    ).toMatchObject({
      kind: 'histogram',
      stale: true,
    });
  });

  test('translates arbitrary OTLP attributes to safe Prometheus label names and values', () => {
    const translated = translateOtlpMetrics(
      request(
        [
          {
            name: 'attributes',
            description: '',
            unit: '',
            data: {
              kind: 'gauge',
              dataPoints: [
                numberPoint(1, {
                  attributes: [{ key: '_point', value: { nested: true } }],
                }),
              ],
            },
          },
        ],
        [
          { key: '_leading', value: 'promoted' },
          { key: 'nullable.value', value: null },
          { key: 'object.value', value: { nested: true } },
          { key: 'undefined.value', value: undefined },
        ],
      ),
      { ...config, promoteAllResourceAttributes: true },
    );

    expect(translated.samples[0]?.labels).toEqual(
      expect.arrayContaining([
        { name: 'key_leading', value: 'promoted' },
        { name: 'nullable_value', value: '' },
        { name: 'object_value', value: '{"nested":true}' },
        { name: 'undefined_value', value: '' },
        { name: 'key_point', value: '{"nested":true}' },
      ]),
    );
  });

  test('covers suffix, unit, label, resource, and exemplar translation boundaries', () => {
    const exemplarInputs: OtlpExemplar[] = [
      { attributes: [], timeUnixNano: time },
      { attributes: [], timeUnixNano: 0n, value: 1 },
      { attributes: [], timeUnixNano: time, value: 2 },
    ];
    const translated = translateOtlpMetrics(
      request(
        [
          {
            name: 'seconds',
            description: '',
            unit: 's',
            data: {
              kind: 'gauge',
              dataPoints: [
                numberPoint(1, {
                  attributes: [
                    { key: '9.label', value: Symbol('value') },
                    { key: 'a..b', value: false },
                    { key: 'plain', value: 12 },
                    { key: '_leading', value: 13n },
                  ],
                  exemplars: exemplarInputs,
                }),
              ],
            },
          },
          {
            name: 'requests_seconds',
            description: '',
            unit: 's',
            data: { kind: 'gauge', dataPoints: [numberPoint(1)] },
          },
          {
            name: 'unknown_units',
            description: '',
            unit: 'widgets/widgets',
            data: { kind: 'gauge', dataPoints: [numberPoint(1)] },
          },
          {
            name: 'braced_units',
            description: '',
            unit: '{request}/{time}',
            data: { kind: 'gauge', dataPoints: [numberPoint(1)] },
          },
          {
            name: 'missing_main_unit',
            description: '',
            unit: '/s',
            data: { kind: 'gauge', dataPoints: [numberPoint(1)] },
          },
        ],
        [
          { key: 'service.name', value: 'gateway' },
          { key: 'service.instance.id', value: 'gateway-1' },
          { key: 'host.name', value: 'node-a' },
          { key: 'symbol.value', value: Symbol('resource') },
        ],
      ),
      {
        ...config,
        labelNamePreserveMultipleUnderscores: true,
        keepIdentifyingResourceAttributes: false,
      },
      undefined,
      false,
      true,
    );

    expect(
      translated.metadata.map(({ metricFamilyName }) => metricFamilyName),
    ).toEqual([
      'target_info',
      'seconds',
      'requests_seconds',
      'unknown_units_widgets_per_widgets',
      'braced_units',
      'missing_main_unit_per_second',
    ]);
    const seconds = translated.samples.find(
      (sample) => names(sample).__name__ === 'seconds',
    );
    expect(seconds?.labels).toEqual(
      expect.arrayContaining([
        { name: 'key_9_label', value: 'Symbol(value)' },
        { name: 'a__b', value: 'false' },
        { name: 'plain', value: '12' },
        { name: 'key_leading', value: '13' },
      ]),
    );
    expect(
      names(
        translated.samples.find(
          (sample) => names(sample).__name__ === 'target_info',
        )!,
      ),
    ).toMatchObject({
      job: 'gateway',
      instance: 'gateway-1',
      host_name: 'node-a',
      symbol_value: 'Symbol(resource)',
    });
    expect(translated.exemplars).toHaveLength(1);
    expect(translated.exemplars[0]?.labels).toEqual([]);

    const untranslated = translateOtlpMetrics(
      request(
        [
          {
            name: 'raw.metric',
            description: '',
            unit: 'widgets/widgets',
            data: {
              kind: 'gauge',
              dataPoints: [
                numberPoint(1, {
                  attributes: [{ key: 'raw.label', value: 'v' }],
                }),
              ],
            },
          },
        ],
        [],
      ),
      {
        ...config,
        translationStrategy: 'NoUTF8EscapingWithSuffixes',
        promoteScopeMetadata: false,
      },
    );
    expect(untranslated.metadata[0]?.metricFamilyName).toBe(
      'raw.metric_widgets_per_widgets',
    );
    expect(untranslated.samples[0]?.labels).toContainEqual({
      name: 'raw.label',
      value: 'v',
    });
  });

  test('handles unsafe times, invalid counts, sparse buckets, and stale summaries', () => {
    const unsafeMilliseconds = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    const unsafeNanos = unsafeMilliseconds * 1_000_000n;
    const maximumUint64 = (1n << 64n) - 1n;
    const invalid = translateOtlpMetrics(
      request(
        [
          {
            name: 'bad_time',
            description: '',
            unit: '',
            data: {
              kind: 'gauge',
              dataPoints: [numberPoint(1, { timeUnixNano: unsafeNanos })],
            },
          },
          {
            name: 'negative_time',
            description: '',
            unit: '',
            data: {
              kind: 'gauge',
              dataPoints: [numberPoint(1, { timeUnixNano: -1n })],
            },
          },
          ...[-1n, maximumUint64 + 1n].map((count, index) => ({
            name: 'bad_count_' + index,
            description: '',
            unit: '',
            data: {
              kind: 'histogram' as const,
              aggregationTemporality: 2,
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count,
                  sum: 0,
                  bucketCounts: [count],
                  explicitBounds: [],
                  flags: 0,
                  exemplars: [],
                },
              ],
            },
          })),
          {
            name: 'zero_summary',
            description: '',
            unit: '',
            data: {
              kind: 'summary',
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count: 0n,
                  sum: 0,
                  quantiles: [],
                  flags: 0,
                },
              ],
            },
          },
          {
            name: 'bad_zero_summary',
            description: '',
            unit: '',
            data: {
              kind: 'summary',
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count: 0n,
                  sum: 1,
                  quantiles: [],
                  flags: 0,
                },
              ],
            },
          },
          {
            name: 'stale_summary',
            description: '',
            unit: '',
            data: {
              kind: 'summary',
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count: 0n,
                  sum: 0,
                  quantiles: [{ quantile: 0.5, value: 1 }],
                  flags: 1,
                },
              ],
            },
          },
          {
            name: 'bad_exp_scale',
            description: '',
            unit: '',
            data: {
              kind: 'exponentialHistogram',
              aggregationTemporality: 2,
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count: 0n,
                  sum: 0,
                  scale: -5,
                  zeroCount: 0n,
                  positive: { offset: 0, bucketCounts: [] },
                  negative: { offset: 0, bucketCounts: [] },
                  zeroThreshold: 0,
                  flags: 0,
                  exemplars: [],
                },
              ],
            },
          },
          {
            name: 'bad_exp_zero_sum',
            description: '',
            unit: '',
            data: {
              kind: 'exponentialHistogram',
              aggregationTemporality: 2,
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count: 0n,
                  sum: 1,
                  scale: 0,
                  zeroCount: 0n,
                  positive: { offset: 0, bucketCounts: [] },
                  negative: { offset: 0, bucketCounts: [] },
                  zeroThreshold: 0,
                  flags: 0,
                  exemplars: [],
                },
              ],
            },
          },
          {
            name: 'bad_exp_total',
            description: '',
            unit: '',
            data: {
              kind: 'exponentialHistogram',
              aggregationTemporality: 2,
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count: 1n,
                  sum: 1,
                  scale: 0,
                  zeroCount: 0n,
                  positive: { offset: 0, bucketCounts: [] },
                  negative: { offset: 0, bucketCounts: [] },
                  zeroThreshold: 0,
                  flags: 0,
                  exemplars: [],
                },
              ],
            },
          },
          {
            name: 'bad_hist_temporality',
            description: '',
            unit: '',
            data: {
              kind: 'histogram',
              aggregationTemporality: 3,
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count: 1n,
                  sum: 1,
                  bucketCounts: [1n],
                  explicitBounds: [],
                  flags: 0,
                  exemplars: [],
                },
              ],
            },
          },
          {
            name: 'bad_exp_temporality',
            description: '',
            unit: '',
            data: {
              kind: 'exponentialHistogram',
              aggregationTemporality: 3,
              dataPoints: [
                {
                  attributes: [],
                  startTimeUnixNano: start,
                  timeUnixNano: time,
                  count: 1n,
                  sum: 1,
                  scale: 0,
                  zeroCount: 1n,
                  positive: { offset: 0, bucketCounts: [] },
                  negative: { offset: 0, bucketCounts: [] },
                  zeroThreshold: 0,
                  flags: 0,
                  exemplars: [],
                },
              ],
            },
          },
        ],
        [],
      ),
      config,
    );
    expect(invalid.rejectedDataPoints).toBe(10);
    expect(invalid.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('exceeds safe millisecond precision'),
        expect.stringContaining('must be uint64'),
        expect.stringContaining('sum must be zero when count is zero'),
      ]),
    );
    expect(invalid.samples.filter(({ stale }) => stale)).toHaveLength(2);

    const sparseBucketCounts: bigint[] = new Array(2);
    sparseBucketCounts[1] = 0n;
    const changingBounds = [1, 2];
    let boundReads = 0;
    Object.defineProperty(changingBounds, '0', {
      configurable: true,
      enumerable: true,
      get: () => {
        boundReads += 1;
        return boundReads === 2 || boundReads === 4 ? undefined : 1;
      },
    });
    const changingExponentialBuckets: bigint[] = [0n];
    let exponentialBucketReads = 0;
    Object.defineProperty(changingExponentialBuckets, '0', {
      configurable: true,
      enumerable: true,
      get: () => (++exponentialBucketReads === 1 ? 0n : undefined),
    });
    const sparse = translateOtlpMetrics(
      request([
        {
          name: 'sparse_bucket',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 0n,
                sum: 0,
                bucketCounts: sparseBucketCounts,
                explicitBounds: [1],
                flags: 0,
                exemplars: [],
              },
            ],
          },
        },
        {
          name: 'changing_bound',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 0n,
                sum: 0,
                bucketCounts: [0n, 0n, 0n],
                explicitBounds: changingBounds,
                flags: 0,
                exemplars: [],
              },
            ],
          },
        },
        {
          name: 'sparse_bound',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 0n,
                sum: 0,
                bucketCounts: [0n, 0n],
                explicitBounds: new Array<number>(1),
                flags: 0,
                exemplars: [],
              },
            ],
          },
        },
        {
          name: 'sparse_exp',
          description: '',
          unit: '',
          data: {
            kind: 'exponentialHistogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 0n,
                sum: 0,
                scale: 61,
                zeroCount: 0n,
                positive: {
                  offset: -1,
                  bucketCounts: changingExponentialBuckets,
                },
                negative: { offset: 0, bucketCounts: [0n] },
                zeroThreshold: 0,
                flags: 0,
                exemplars: [],
              },
            ],
          },
        },
        {
          name: 'scaled_exp',
          description: '',
          unit: '',
          data: {
            kind: 'exponentialHistogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 5n,
                sum: 1,
                scale: 0,
                zeroCount: 0n,
                positive: { offset: -1, bucketCounts: [1n, 1n, 1n] },
                negative: { offset: 0, bucketCounts: [1n, 0n, 1n] },
                zeroThreshold: 0,
                flags: 0,
                exemplars: [],
              },
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 2n,
                sum: 1,
                scale: 9,
                zeroCount: 0n,
                positive: { offset: 0, bucketCounts: [1n, 0n, 0n, 0n, 1n] },
                negative: { offset: 0, bucketCounts: [] },
                zeroThreshold: 0,
                flags: 0,
                exemplars: [],
              },
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 2n,
                sum: 1,
                scale: 61,
                zeroCount: 0n,
                positive: { offset: -1, bucketCounts: [1n, 1n] },
                negative: { offset: 0, bucketCounts: [] },
                zeroThreshold: 0,
                flags: 0,
                exemplars: [],
              },
            ],
          },
        },
      ]),
      config,
    );
    expect(sparse.rejectedDataPoints).toBe(1);
    expect(sparse.samples).toHaveLength(11);
  });

  test('routes exemplars to classic histogram buckets and records thrown point errors', () => {
    const exemplars: OtlpExemplar[] = [
      { attributes: [], timeUnixNano: time, value: 3 },
      { attributes: [], timeUnixNano: 0n, value: 0.5 },
      { attributes: [], timeUnixNano: time },
    ];
    const histogram = translateOtlpMetrics(
      request([
        {
          name: 'latency',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 2,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: 0n,
                timeUnixNano: time,
                count: 1n,
                sum: 1,
                bucketCounts: [0n, 1n],
                explicitBounds: [1],
                flags: 0,
                exemplars,
              },
            ],
          },
        },
      ]),
      config,
    );
    expect(histogram.exemplars).toHaveLength(1);
    const exemplarSeriesLabels = Object.fromEntries(
      histogram.exemplars[0]!.seriesLabels.map(({ name, value }) => [
        name,
        value,
      ]),
    );
    expect(exemplarSeriesLabels.le).toBe('+Inf');

    const failure = translateOtlpMetrics(
      request([
        {
          name: 'callback_error',
          description: '',
          unit: '',
          data: { kind: 'gauge', dataPoints: [numberPoint(1)] },
        },
      ]),
      config,
      () => {
        throw 'rejected by callback';
      },
    );
    expect(failure.rejectedDataPoints).toBe(1);
    expect(failure.warnings).toContain('rejected by callback');
  });

  test('stores raw delta metric families with unknown metadata when native ingestion is enabled', () => {
    const exemplar: OtlpExemplar = {
      attributes: [],
      timeUnixNano: time,
      value: 2,
    };
    const translated = translateOtlpMetrics(
      request([
        {
          name: 'delta_requests',
          description: '',
          unit: '',
          data: {
            kind: 'sum',
            aggregationTemporality: 1,
            isMonotonic: true,
            dataPoints: [numberPoint(2, { exemplars: [exemplar] })],
          },
        },
        {
          name: 'cumulative_requests',
          description: '',
          unit: '',
          data: {
            kind: 'sum',
            aggregationTemporality: 2,
            isMonotonic: true,
            dataPoints: [numberPoint(3)],
          },
        },
        {
          name: 'delta_latency',
          description: '',
          unit: '',
          data: {
            kind: 'histogram',
            aggregationTemporality: 1,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: start,
                timeUnixNano: time,
                count: 1n,
                sum: 1,
                bucketCounts: [1n],
                explicitBounds: [],
                flags: 0,
                exemplars: [],
              },
            ],
          },
        },
        {
          name: 'delta_size',
          description: '',
          unit: '',
          data: {
            kind: 'exponentialHistogram',
            aggregationTemporality: 1,
            dataPoints: [
              {
                attributes: [],
                startTimeUnixNano: start,
                timeUnixNano: time,
                count: 1n,
                sum: 1,
                scale: 0,
                zeroCount: 0n,
                positive: { offset: 0, bucketCounts: [1n] },
                negative: { offset: 0, bucketCounts: [] },
                zeroThreshold: 0,
                flags: 0,
                exemplars: [],
              },
            ],
          },
        },
        {
          name: 'temperature',
          description: '',
          unit: '',
          data: { kind: 'gauge', dataPoints: [numberPoint(21)] },
        },
      ]),
      config,
      undefined,
      true,
      true,
    );

    expect(translated.rejectedDataPoints).toBe(0);
    expect(
      translated.metadata.find(
        ({ metricFamilyName }) => metricFamilyName === 'delta_requests',
      )?.type,
    ).toBe('unknown');
    expect(
      translated.metadata.find(
        ({ metricFamilyName }) => metricFamilyName === 'delta_latency',
      )?.type,
    ).toBe('unknown');
    expect(
      translated.metadata.find(
        ({ metricFamilyName }) => metricFamilyName === 'delta_size',
      )?.type,
    ).toBe('unknown');
    expect(
      translated.metadata.find(
        ({ metricFamilyName }) => metricFamilyName === 'cumulative_requests',
      )?.type,
    ).toBe('counter');
    const deltaSample = translated.samples.find(
      (sample) => names(sample).__name__ === 'delta_requests_total',
    );
    expect(
      deltaSample?.labels.some(
        ({ name }) => name === '__type__' || name === '__unit__',
      ),
    ).toBe(false);
    expect(translated.exemplars[0]?.seriesLabels).toEqual(deltaSample?.labels);
  });
});

test('avoids repeating OTLP units and places type suffixes last', () => {
  const metric = (
    name: string, unit: string, counter = false,
  ): OtlpMetric => ({
    name, unit, description: '',
    data: counter
      ? {
          kind: 'sum', aggregationTemporality: 2, isMonotonic: true,
          dataPoints: [numberPoint(1)],
        }
      : { kind: 'gauge', dataPoints: [numberPoint(1)] },
  });
  const result = translateOtlpMetrics(request([
    metric('seconds_remaining', 's'),
    metric('cpu_seconds_total', 's', true),
    metric('cpu_ratio_usage', '1'),
    metric('ratio', '1'),
    metric('throughput_bytes_count', 'By/s'),
  ], []), config);
  expect(result.samples.map((sample) => names(sample).__name__)).toEqual([
    'seconds_remaining', 'cpu_seconds_total', 'cpu_usage_ratio', 'ratio',
    'throughput_bytes_count_per_second',
  ]);
  const utf8 = translateOtlpMetrics(request([
    metric('cpu.ratio', '1'),
    metric('cpu_seconds_total', 's', true),
  ], []), { ...config, translationStrategy: 'NoUTF8EscapingWithSuffixes' });
  expect(utf8.samples.map((sample) => names(sample).__name__)).toEqual([
    'cpu_ratio', 'cpu_seconds_total',
  ]);
});

describe('OTLP histogram field presence', () => {
  test('keeps an omitted sum distinct from zero in JSON and protobuf', () => {
    const json = decodeOtlpMetricsRequestJson(Buffer.from(JSON.stringify({
      resourceMetrics: [{
        scopeMetrics: [{
          metrics: [{
            name: 'latency',
            histogram: {
              aggregationTemporality: 2,
              dataPoints: [
                { timeUnixNano: '1000000000', count: '2' },
                { timeUnixNano: '2000000000', count: '0', sum: 0 },
              ],
            },
          }],
        }],
      }],
    })));
    const jsonData = json.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.data;
    expect(jsonData).toMatchObject({
      dataPoints: [{ count: 2n }, { count: 0n, sum: 0 }],
    });
    if (jsonData.kind !== 'histogram') {throw new Error('Expected histogram');}
    expect(jsonData.dataPoints[0]).not.toHaveProperty('sum');
    const translated = translateOtlpMetrics(json, config).samples;
    expect(translated.map(names)).toEqual(expect.arrayContaining([
      expect.objectContaining({ __name__: 'latency_count' }),
      expect.objectContaining({ __name__: 'latency_bucket', le: '+Inf' }),
      expect.objectContaining({ __name__: 'latency_sum' }),
    ]));
    const sums = translated.filter(
      (sample) => names(sample).__name__ === 'latency_sum',
    );
    expect(sums).toHaveLength(1);
    expect(translated.filter((sample) => names(sample).le === '+Inf')
      .map((sample) => sample.value)).toEqual([2, 0]);

    const field = (tag: number, bytes: Buffer) =>
      Buffer.concat([Buffer.from([tag * 8 + 2, bytes.length]), bytes]);
    const fixed = (tag: number, value: bigint) => {
      const bytes = Buffer.alloc(9);
      bytes[0] = tag * 8 + 1;
      bytes.writeBigUInt64LE(value, 1);
      return bytes;
    };
    const point = Buffer.concat([fixed(3, 1_000_000_000n), fixed(4, 2n)]);
    const histogram = Buffer.concat([
      field(1, point), Buffer.from([0x10, 0x02]),
    ]);
    const metric = Buffer.concat([
      field(1, Buffer.from('latency')), field(9, histogram),
    ]);
    const proto = decodeOtlpMetricsRequestProtobuf(
      field(1, field(2, field(2, metric))),
    );
    const protoData =
      proto.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.data;
    if (protoData.kind !== 'histogram') {throw new Error('Expected histogram');}
    expect(protoData.dataPoints[0]).not.toHaveProperty('sum');
    expect(translateOtlpMetrics(proto, config).samples.map(names))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ __name__: 'latency_bucket', le: '+Inf' }),
      ]));
  });

  test('marks histogram buckets stale and keeps unknown delta sums unknown', () => {
    const point: OtlpHistogramPoint = {
      attributes: [],
      startTimeUnixNano: 10n,
      timeUnixNano: 20n,
      count: 2n,
      bucketCounts: [1n, 1n],
      explicitBounds: [1],
      flags: 0,
      exemplars: [],
    };
    const metric = (
      value: OtlpHistogramPoint, temporality: number,
    ): OtlpMetric => ({
      name: 'latency',
      description: '',
      unit: '',
      data: {
        kind: 'histogram',
        aggregationTemporality: temporality,
        dataPoints: [value],
      },
    });
    const stale = translateOtlpMetrics(request([
      metric({ ...point, flags: 1 }, 2),
    ]), config).samples.filter((sample) => sample.stale);
    expect(stale).toHaveLength(3);
    expect(stale.every((sample) => sample.stale)).toBe(true);
    expect(stale.filter((sample) => names(sample).le !== undefined))
      .toHaveLength(2);

    const processor = new OtlpDeltaToCumulativeProcessor();
    processor.transform(request([metric(point, 1)]));
    const next = processor.transform(request([metric({
      ...point, startTimeUnixNano: 20n, timeUnixNano: 30n, sum: 3,
    }, 1)]));
    const nextData = next.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.data;
    if (nextData.kind !== 'histogram') {throw new Error('Expected histogram');}
    expect(nextData.dataPoints[0]).not.toHaveProperty('sum');
    const reset = processor.transform(request([metric({
      ...point, startTimeUnixNano: 40n, timeUnixNano: 50n, sum: 3,
    }, 1)]));
    expect(reset.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data)
      .toMatchObject({ dataPoints: [{ sum: 3 }] });
  });
});

describe('OTLP delta to cumulative conversion', () => {
  test('accumulates contiguous sums and histograms and resets after gaps', () => {
    const processor = new OtlpDeltaToCumulativeProcessor();
    const sum = (
      startTimeUnixNano: bigint,
      timeUnixNano: bigint,
      value: number,
    ): OtlpMetric => ({
      name: 'requests',
      description: '',
      unit: '1',
      data: {
        kind: 'sum',
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [numberPoint(value, { startTimeUnixNano, timeUnixNano })],
      },
    });
    const firstRequest = processor.transform(request([sum(10n, 20n, 2)]));
    const secondRequest = processor.transform(request([sum(20n, 30n, 3)]));
    const resetRequest = processor.transform(request([sum(40n, 50n, 1)]));
    expect(
      firstRequest.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      aggregationTemporality: 2,
      dataPoints: [{ value: 2, startTimeUnixNano: 10n }],
    });
    expect(
      secondRequest.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({ dataPoints: [{ value: 5, startTimeUnixNano: 10n }] });
    expect(
      resetRequest.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({ dataPoints: [{ value: 1, startTimeUnixNano: 40n }] });

    const histogramMetric = (
      startTimeUnixNano: bigint,
      timeUnixNano: bigint,
      bucketCounts: readonly bigint[],
    ): OtlpMetric => ({
      name: 'latency',
      description: '',
      unit: '',
      data: {
        kind: 'histogram',
        aggregationTemporality: 1,
        dataPoints: [
          {
            attributes: [],
            startTimeUnixNano,
            timeUnixNano,
            count: bucketCounts.reduce((a, b) => a + b, 0n),
            sum: 1,
            bucketCounts,
            explicitBounds: [1],
            flags: 0,
            exemplars: [],
          },
        ],
      },
    });
    processor.transform(request([histogramMetric(20n, 30n, [1n, 2n])]));
    const cumulative = processor.transform(
      request([histogramMetric(30n, 40n, [1n, 1n])]),
    );
    expect(
      cumulative.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({ dataPoints: [{ count: 5n, bucketCounts: [2n, 3n] }] });
  });

  test('leaves cumulative metrics unchanged and records rejected delta points', () => {
    const processor = new OtlpDeltaToCumulativeProcessor();
    const cumulative: OtlpMetric = {
      name: 'cumulative',
      description: '',
      unit: '',
      data: {
        kind: 'sum',
        aggregationTemporality: 2,
        isMonotonic: true,
        dataPoints: [numberPoint(5)],
      },
    };
    const invalidPoint = numberPoint(undefined, { timeUnixNano: 0n });
    const invalid: OtlpMetric = {
      name: 'invalid',
      description: '',
      unit: '',
      data: {
        kind: 'sum',
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [invalidPoint],
      },
    };
    const transformed = processor.transform(request([cumulative, invalid]));
    expect(transformed.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]).toBe(
      cumulative,
    );
    const rejected =
      transformed.resourceMetrics[0]?.scopeMetrics[0]?.metrics[1]?.data;
    const point = rejected?.kind === 'sum' ? rejected.dataPoints[0] : undefined;
    expect(point).toBe(invalidPoint);
    expect(point && processor.getRejection(point)).toContain(
      'valid time interval',
    );
  });

  test('validates histogram deltas, preserves stale points, and resets incompatible bucket layouts', () => {
    const histogramPoint = (
      overrides: Partial<OtlpHistogramPoint> = {},
    ): OtlpHistogramPoint => ({
      attributes: [],
      startTimeUnixNano: 10n,
      timeUnixNano: 20n,
      count: 1n,
      sum: 1,
      bucketCounts: [1n],
      explicitBounds: [],
      flags: 0,
      exemplars: [],
      ...overrides,
    });
    const metric = (point: OtlpHistogramPoint): OtlpMetric => ({
      name: 'latency',
      description: '',
      unit: 's',
      data: {
        kind: 'histogram',
        aggregationTemporality: 1,
        dataPoints: [point],
      },
    });
    const invalidCases: readonly Readonly<{
      overrides: Partial<OtlpHistogramPoint>;
      message: string;
    }>[] = [
      { overrides: { timeUnixNano: 0n }, message: 'valid time interval' },
      {
        overrides: { count: -1n, bucketCounts: [-1n] },
        message: 'counts must be uint64',
      },
      {
        overrides: { count: 0n, sum: 1, bucketCounts: [] },
        message: 'sum must be zero when count is zero',
      },
      {
        overrides: { bucketCounts: [1n, 0n] },
        message: 'one more entry than explicitBounds',
      },
      {
        overrides: { explicitBounds: [1], bucketCounts: [] },
        message: 'explicitBounds require bucketCounts',
      },
      {
        overrides: {
          explicitBounds: [Number.POSITIVE_INFINITY],
          bucketCounts: [1n, 0n],
        },
        message: 'explicitBounds must be finite and strictly increasing',
      },
      {
        overrides: { explicitBounds: [2, 1], bucketCounts: [1n, 0n, 0n] },
        message: 'explicitBounds must be finite and strictly increasing',
      },
      { overrides: { count: 2n }, message: 'bucket counts must equal count' },
    ];
    for (const { overrides, message } of invalidCases) {
      const processor = new OtlpDeltaToCumulativeProcessor();
      const point = histogramPoint(overrides);
      processor.transform(request([metric(point)]));
      expect(processor.getRejection(point), message).toContain(message);
    }

    const staleProcessor = new OtlpDeltaToCumulativeProcessor();
    const stale = histogramPoint({
      startTimeUnixNano: 30n,
      timeUnixNano: 25n,
      flags: 1,
    });
    const staleResult = staleProcessor.transform(request([metric(stale)]));
    expect(
      staleResult.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      dataPoints: [stale],
    });
    expect(staleProcessor.getRejection(stale)).toBeUndefined();

    const processor = new OtlpDeltaToCumulativeProcessor();
    const maximum = (1n << 64n) - 1n;
    processor.transform(
      request([
        metric(histogramPoint({ count: maximum, bucketCounts: [maximum] })),
      ]),
    );
    const overflow = histogramPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
    });
    processor.transform(request([metric(overflow)]));
    expect(processor.getRejection(overflow)).toContain('counts exceed uint64');

    const resetProcessor = new OtlpDeltaToCumulativeProcessor();
    resetProcessor.transform(
      request([
        metric(histogramPoint({ explicitBounds: [1], bucketCounts: [1n, 0n] })),
      ]),
    );
    const changedBounds = histogramPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
      count: 2n,
      sum: 2,
      explicitBounds: [2],
      bucketCounts: [2n, 0n],
    });
    const reset = resetProcessor.transform(request([metric(changedBounds)]));
    expect(
      reset.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      dataPoints: [
        { count: 2n, sum: 2, bucketCounts: [2n, 0n], startTimeUnixNano: 20n },
      ],
    });
  });

  test('downscales and validates exponential histogram deltas without losing bucket counts', () => {
    const exponentialPoint = (
      overrides: Partial<OtlpExponentialHistogramPoint> = {},
    ): OtlpExponentialHistogramPoint => ({
      attributes: [],
      startTimeUnixNano: 10n,
      timeUnixNano: 20n,
      count: 2n,
      sum: 1,
      scale: 2,
      zeroCount: 0n,
      positive: { offset: 0, bucketCounts: [1n, 1n] },
      negative: { offset: 0, bucketCounts: [] },
      zeroThreshold: 0,
      flags: 0,
      exemplars: [],
      ...overrides,
    });
    const metric = (point: OtlpExponentialHistogramPoint): OtlpMetric => ({
      name: 'size',
      description: '',
      unit: 'By',
      data: {
        kind: 'exponentialHistogram',
        aggregationTemporality: 1,
        dataPoints: [point],
      },
    });
    const processor = new OtlpDeltaToCumulativeProcessor();
    processor.transform(request([metric(exponentialPoint())]));
    const downscaled = exponentialPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
      count: 1n,
      scale: 1,
      positive: { offset: 0, bucketCounts: [1n] },
    });
    const cumulative = processor.transform(request([metric(downscaled)]))
      .resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data;
    expect(cumulative).toMatchObject({
      aggregationTemporality: 2,
      dataPoints: [
        {
          scale: 1,
          count: 3n,
          positive: { offset: 0, bucketCounts: [3n] },
          startTimeUnixNano: 10n,
        },
      ],
    });

    const invalidCases: readonly Readonly<{
      overrides: Partial<OtlpExponentialHistogramPoint>;
      message: string;
    }>[] = [
      { overrides: { timeUnixNano: 0n }, message: 'valid time interval' },
      { overrides: { scale: -5 }, message: 'below the Prometheus minimum' },
      {
        overrides: { zeroThreshold: -1 },
        message: 'zeroThreshold must be finite and non-negative',
      },
      {
        overrides: {
          count: -1n,
          positive: { offset: 0, bucketCounts: [-1n, 1n] },
        },
        message: 'counts must be uint64',
      },
      {
        overrides: {
          count: 0n,
          sum: 1,
          positive: { offset: 0, bucketCounts: [] },
        },
        message: 'sum must be zero when count is zero',
      },
      { overrides: { count: 1n }, message: 'bucket counts must equal count' },
    ];
    for (const { overrides, message } of invalidCases) {
      const invalidProcessor = new OtlpDeltaToCumulativeProcessor();
      const point = exponentialPoint(overrides);
      invalidProcessor.transform(request([metric(point)]));
      expect(invalidProcessor.getRejection(point), message).toContain(message);
    }

    const staleProcessor = new OtlpDeltaToCumulativeProcessor();
    const stale = exponentialPoint({
      startTimeUnixNano: 30n,
      timeUnixNano: 25n,
      flags: 1,
    });
    staleProcessor.transform(request([metric(stale)]));
    expect(staleProcessor.getRejection(stale)).toBeUndefined();

    const overflowProcessor = new OtlpDeltaToCumulativeProcessor();
    overflowProcessor.transform(
      request([
        metric(
          exponentialPoint({
            count: 1n,
            positive: { offset: 0, bucketCounts: [1n] },
          }),
        ),
      ]),
    );
    const sparse = exponentialPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
      count: 1n,
      positive: { offset: 1_000_001, bucketCounts: [1n] },
    });
    overflowProcessor.transform(request([metric(sparse)]));
    expect(overflowProcessor.getRejection(sparse)).toContain(
      'span exceeds one million buckets',
    );

    const unchangedProcessor = new OtlpDeltaToCumulativeProcessor();
    const gauge: OtlpMetric = {
      name: 'temperature',
      description: '',
      unit: '',
      data: { kind: 'gauge', dataPoints: [numberPoint(1)] },
    };
    const summary: OtlpMetric = {
      name: 'requests',
      description: '',
      unit: '',
      data: { kind: 'summary', dataPoints: [] },
    };
    const unchanged = unchangedProcessor.transform(request([gauge, summary]));
    expect(unchanged.resourceMetrics[0]?.scopeMetrics[0]?.metrics).toEqual([
      gauge,
      summary,
    ]);
  });

  test('covers delta sum attribute encodings, stale points, and changing value accessors', () => {
    const processor = new OtlpDeltaToCumulativeProcessor();
    const values: readonly unknown[] = [
      false,
      12,
      13n,
      { nested: true },
      undefined,
      Symbol('label'),
    ];
    const points = values.map((value, index) =>
      numberPoint(1, {
        attributes: [{ key: 'value', value }],
        startTimeUnixNano: BigInt(index + 1),
        timeUnixNano: BigInt(index + 2),
      }),
    );
    const metric: OtlpMetric = {
      name: 'encoded_attributes',
      description: '',
      unit: '',
      data: {
        kind: 'sum',
        aggregationTemporality: 1,
        isMonotonic: false,
        dataPoints: points,
      },
    };
    processor.transform(request([metric]));
    for (const point of points) {
      expect(processor.getRejection(point)).toBeUndefined();
    }

    const missing = numberPoint(undefined, {
      startTimeUnixNano: 10n,
      timeUnixNano: 20n,
    });
    processor.transform(
      request([
        {
          ...metric,
          data: { ...metric.data, dataPoints: [missing] },
        },
      ]),
    );
    expect(processor.getRejection(missing)).toContain('missing a value');

    const stale = numberPoint(undefined, {
      startTimeUnixNano: 30n,
      timeUnixNano: 25n,
      flags: 1,
    });
    const staleResult = processor.transform(
      request([
        {
          ...metric,
          data: { ...metric.data, dataPoints: [stale] },
        },
      ]),
    );
    expect(
      staleResult.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({ dataPoints: [stale] });
    expect(processor.getRejection(stale)).toBeUndefined();

    const changingValue = numberPoint(1, {
      startTimeUnixNano: 40n,
      timeUnixNano: 50n,
    });
    let reads = 0;
    Object.defineProperty(changingValue, 'value', {
      configurable: true,
      enumerable: true,
      get: () => (++reads === 1 ? 1 : undefined),
    });
    processor.transform(
      request([
        {
          ...metric,
          data: { ...metric.data, dataPoints: [changingValue] },
        },
      ]),
    );
    expect(processor.getRejection(changingValue)).toContain('missing a value');
  });

  test('covers histogram size limits, compatible empty buckets, and cumulative inputs', () => {
    const histogramPoint = (
      overrides: Partial<OtlpHistogramPoint> = {},
    ): OtlpHistogramPoint => ({
      attributes: [],
      startTimeUnixNano: 10n,
      timeUnixNano: 20n,
      count: 1n,
      sum: 1,
      bucketCounts: [1n],
      explicitBounds: [],
      flags: 0,
      exemplars: [],
      ...overrides,
    });
    const metric = (
      point: OtlpHistogramPoint,
      aggregationTemporality = 1,
    ): OtlpMetric => ({
      name: 'histogram_edges',
      description: '',
      unit: '',
      data: { kind: 'histogram', aggregationTemporality, dataPoints: [point] },
    });

    const oversized = histogramPoint({
      count: 0n,
      sum: 0,
      bucketCounts: Array(1_000_001).fill(0n),
    });
    const oversizedProcessor = new OtlpDeltaToCumulativeProcessor();
    oversizedProcessor.transform(request([metric(oversized)]));
    expect(oversizedProcessor.getRejection(oversized)).toContain(
      'exceeds one million buckets',
    );

    const emptyCountsProcessor = new OtlpDeltaToCumulativeProcessor();
    emptyCountsProcessor.transform(
      request([metric(histogramPoint({ count: 1n, bucketCounts: [] }))]),
    );
    const afterEmptyCounts = histogramPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
    });
    const afterEmptyResult = emptyCountsProcessor.transform(
      request([metric(afterEmptyCounts)]),
    );
    expect(
      afterEmptyResult.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      dataPoints: [{ count: 2n, bucketCounts: [2n] }],
    });
    for (const convertHistogramsToNHCB of [true, false]) {
      const translated = translateOtlpMetrics(afterEmptyResult, {
        ...config, convertHistogramsToNHCB,
      });
      expect(translated.rejectedDataPoints).toBe(0);
    }

    const accessedBounds = [1, 2];
    let firstBoundReads = 0;
    Object.defineProperty(accessedBounds, '0', {
      configurable: true,
      enumerable: true,
      get: () => (++firstBoundReads === 1 ? 1 : undefined),
    });
    const changingBounds = histogramPoint({
      explicitBounds: accessedBounds,
      bucketCounts: [1n, 0n, 0n],
    });
    const boundsProcessor = new OtlpDeltaToCumulativeProcessor();
    boundsProcessor.transform(request([metric(changingBounds)]));
    expect(boundsProcessor.getRejection(changingBounds)).toBeUndefined();

    const cumulativePoint = histogramPoint();
    const cumulativeMetric = metric(cumulativePoint, 2);
    const cumulativeProcessor = new OtlpDeltaToCumulativeProcessor();
    const unchanged = cumulativeProcessor.transform(
      request([cumulativeMetric]),
    );
    expect(unchanged.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]).toBe(
      cumulativeMetric,
    );
  });

  test('covers exponential histogram zero buckets, extreme downscales, and size rejections', () => {
    const exponentialPoint = (
      overrides: Partial<OtlpExponentialHistogramPoint> = {},
    ): OtlpExponentialHistogramPoint => ({
      attributes: [],
      startTimeUnixNano: 10n,
      timeUnixNano: 20n,
      count: 1n,
      sum: 1,
      scale: 0,
      zeroCount: 0n,
      positive: { offset: 0, bucketCounts: [1n] },
      negative: { offset: 0, bucketCounts: [] },
      zeroThreshold: 0,
      flags: 0,
      exemplars: [],
      ...overrides,
    });
    const metric = (
      point: OtlpExponentialHistogramPoint,
      aggregationTemporality = 1,
    ): OtlpMetric => ({
      name: 'exponential_edges',
      description: '',
      unit: '',
      data: {
        kind: 'exponentialHistogram',
        aggregationTemporality,
        dataPoints: [point],
      },
    });

    const largePrevious = exponentialPoint({
      scale: 60,
      positive: { offset: -1, bucketCounts: [1n] },
    });
    const smallCurrent = exponentialPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
      scale: 7,
      positive: { offset: 1, bucketCounts: [0n, 1n] },
    });
    const negativeIndexProcessor = new OtlpDeltaToCumulativeProcessor();
    negativeIndexProcessor.transform(request([metric(largePrevious)]));
    const negativeIndexResult = negativeIndexProcessor.transform(
      request([metric(smallCurrent)]),
    );
    expect(
      negativeIndexResult.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      dataPoints: [
        {
          scale: 7,
          count: 2n,
          positive: { offset: -1, bucketCounts: [1n, 0n, 0n, 1n] },
        },
      ],
    });

    const smallPrevious = exponentialPoint({ scale: 7 });
    const largeCurrent = exponentialPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
      scale: 60,
      positive: { offset: 0, bucketCounts: [0n, 1n] },
    });
    const nonnegativeIndexProcessor = new OtlpDeltaToCumulativeProcessor();
    nonnegativeIndexProcessor.transform(request([metric(smallPrevious)]));
    const nonnegativeIndexResult = nonnegativeIndexProcessor.transform(
      request([metric(largeCurrent)]),
    );
    expect(
      nonnegativeIndexResult.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]
        ?.data,
    ).toMatchObject({
      dataPoints: [
        { scale: 7, count: 2n, positive: { offset: 0, bucketCounts: [2n] } },
      ],
    });

    const oversized = exponentialPoint({
      count: 0n,
      sum: 0,
      positive: { offset: 0, bucketCounts: Array(1_000_001).fill(0n) },
    });
    const oversizedProcessor = new OtlpDeltaToCumulativeProcessor();
    oversizedProcessor.transform(request([metric(oversized)]));
    expect(oversizedProcessor.getRejection(oversized)).toContain(
      'exceeds one million buckets',
    );

    const cumulativePoint = exponentialPoint();
    const cumulativeMetric = metric(cumulativePoint, 2);
    const cumulativeProcessor = new OtlpDeltaToCumulativeProcessor();
    const unchanged = cumulativeProcessor.transform(
      request([cumulativeMetric]),
    );
    expect(unchanged.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]).toBe(
      cumulativeMetric,
    );
  });

  test('rejects cumulative exponential histogram overflow and combined bucket spans', () => {
    const maximum = (1n << 64n) - 1n;
    const exponentialPoint = (
      overrides: Partial<OtlpExponentialHistogramPoint> = {},
    ): OtlpExponentialHistogramPoint => ({
      attributes: [],
      startTimeUnixNano: 10n,
      timeUnixNano: 20n,
      count: 1n,
      sum: 1,
      scale: 0,
      zeroCount: 0n,
      positive: { offset: 0, bucketCounts: [1n] },
      negative: { offset: 0, bucketCounts: [] },
      zeroThreshold: 0,
      flags: 0,
      exemplars: [],
      ...overrides,
    });
    const metric = (point: OtlpExponentialHistogramPoint): OtlpMetric => ({
      name: 'overflow_edges',
      description: '',
      unit: '',
      data: {
        kind: 'exponentialHistogram',
        aggregationTemporality: 1,
        dataPoints: [point],
      },
    });

    const countProcessor = new OtlpDeltaToCumulativeProcessor();
    countProcessor.transform(
      request([
        metric(
          exponentialPoint({
            count: maximum,
            positive: { offset: 0, bucketCounts: [maximum] },
          }),
        ),
      ]),
    );
    const overflow = exponentialPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
    });
    countProcessor.transform(request([metric(overflow)]));
    expect(countProcessor.getRejection(overflow)).toContain(
      'counts exceed uint64',
    );

    const spanProcessor = new OtlpDeltaToCumulativeProcessor();
    spanProcessor.transform(
      request([
        metric(
          exponentialPoint({
            count: 2n,
            positive: { offset: 0, bucketCounts: [1n] },
            negative: { offset: 0, bucketCounts: [1n] },
          }),
        ),
      ]),
    );
    const combinedSpan = exponentialPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
      count: 2n,
      positive: { offset: 500_000, bucketCounts: [1n] },
      negative: { offset: 500_000, bucketCounts: [1n] },
    });
    spanProcessor.transform(request([metric(combinedSpan)]));
    expect(spanProcessor.getRejection(combinedSpan)).toContain(
      'exceeds one million buckets',
    );
  });

  test('preserves delta recovery for inconsistent internal maps and evicts oldest state', () => {
    const exponentialPoint = (
      overrides: Partial<OtlpExponentialHistogramPoint> = {},
    ): OtlpExponentialHistogramPoint => ({
      attributes: [],
      startTimeUnixNano: 10n,
      timeUnixNano: 20n,
      count: 1n,
      sum: 1,
      scale: 0,
      zeroCount: 0n,
      positive: { offset: 0, bucketCounts: [1n] },
      negative: { offset: 0, bucketCounts: [] },
      zeroThreshold: 0,
      flags: 0,
      exemplars: [],
      ...overrides,
    });
    const exponentialMetric = (
      point: OtlpExponentialHistogramPoint,
    ): OtlpMetric => ({
      name: 'internal_recovery',
      description: '',
      unit: '',
      data: {
        kind: 'exponentialHistogram',
        aggregationTemporality: 1,
        dataPoints: [point],
      },
    });
    type InternalState = {
      kind: string;
      endTime: bigint;
      startTime: bigint;
      scale: number;
      zeroThreshold: number;
      count: bigint;
      sum: number;
      zeroCount: bigint;
      positive: ReadonlyMap<number, bigint>;
      negative: ReadonlyMap<number, bigint>;
    };
    const statesOf = (
      processor: OtlpDeltaToCumulativeProcessor,
    ): Map<string, InternalState> =>
      (processor as unknown as { states: Map<string, InternalState> }).states;

    const recoveryProcessor = new OtlpDeltaToCumulativeProcessor();
    recoveryProcessor.transform(
      request([exponentialMetric(exponentialPoint())]),
    );
    const recoveryStates = statesOf(recoveryProcessor);
    const recoveryEntry = recoveryStates.entries().next().value;
    expect(recoveryEntry).toBeDefined();
    if (recoveryEntry === undefined) {
      return;
    }
    const [recoveryKey, recoveryState] = recoveryEntry;
    const inconsistentMap = {
      size: 1,
      keys: () => [][Symbol.iterator](),
      get: (index: number) => (index === 0 ? 1n : undefined),
      [Symbol.iterator]: () => [[0, 1n]][Symbol.iterator](),
    } as unknown as ReadonlyMap<number, bigint>;
    recoveryStates.set(recoveryKey, {
      ...recoveryState,
      positive: inconsistentMap,
    });
    const recoveredPoint = exponentialPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
    });
    const recovered = recoveryProcessor.transform(
      request([exponentialMetric(recoveredPoint)]),
    );
    expect(recoveryProcessor.getRejection(recoveredPoint)).toBeUndefined();
    expect(
      recovered.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      dataPoints: [{ count: 2n, positive: { offset: 0, bucketCounts: [2n] } }],
    });

    const nonErrorProcessor = new OtlpDeltaToCumulativeProcessor();
    nonErrorProcessor.transform(
      request([exponentialMetric(exponentialPoint())]),
    );
    const rejectedPoint = exponentialPoint({
      startTimeUnixNano: 20n,
      timeUnixNano: 30n,
    });
    const arrayConstructor = Array as unknown as {
      from: (...args: unknown[]) => unknown;
    };
    const originalFrom = arrayConstructor.from;
    let denseCalls = 0;
    arrayConstructor.from = (...args) => {
      denseCalls += 1;
      if (denseCalls === 1) {
        throw 'malformed bucket array';
      }
      return originalFrom(...args);
    };
    try {
      nonErrorProcessor.transform(request([exponentialMetric(rejectedPoint)]));
    } finally {
      arrayConstructor.from = originalFrom;
    }
    expect(nonErrorProcessor.getRejection(rejectedPoint)).toBe(
      'malformed bucket array',
    );

    const evictionProcessor = new OtlpDeltaToCumulativeProcessor();
    const seedMetric: OtlpMetric = {
      name: 'seed',
      description: '',
      unit: '',
      data: {
        kind: 'sum',
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [numberPoint(1)],
      },
    };
    evictionProcessor.transform(request([seedMetric]));
    const evictionStates = (
      evictionProcessor as unknown as { states: Map<string, unknown> }
    ).states;
    const evictionState = evictionStates.values().next().value;
    expect(evictionState).toBeDefined();
    if (evictionState === undefined) {
      return;
    }
    const firstKey = evictionStates.keys().next().value;
    for (let index = 0; index < 100_000; index += 1) {
      evictionStates.set(`seed:${index}`, evictionState);
    }
    const internals = evictionProcessor as unknown as {
      remember: (key: string, state: unknown) => void;
    };
    internals.remember('normal-eviction', evictionState);
    expect(evictionStates.size).toBe(100_000);
    expect(firstKey === undefined ? false : evictionStates.has(firstKey)).toBe(
      false,
    );
    expect(evictionStates.has('seed:0')).toBe(false);

    const originalKeys = evictionStates.keys.bind(evictionStates);
    evictionStates.keys = (() => ({
      next: () => ({ value: undefined, done: true as const }),
      [Symbol.iterator]() {
        return this;
      },
    })) as typeof evictionStates.keys;
    try {
      internals.remember('guarded-eviction', evictionState);
      expect(evictionStates.size).toBe(100_001);
    } finally {
      evictionStates.keys = originalKeys;
    }
  });
});

describe('OTLP protobuf decoding and receiving', () => {
  test('accepts instrumentation scope dropped attribute counts', () => {
    const payload = Buffer.from([
      0x0a, 0x0b, 0x12, 0x09, 0x0a, 0x07,
      0x0a, 0x03, 0x73, 0x64, 0x6b, 0x20, 0x01,
    ]);
    const decoded = decodeOtlpMetricsRequestProtobuf(payload);
    expect(decoded.resourceMetrics[0]?.scopeMetrics[0]?.scope.name).toBe('sdk');
  });

  test('decodes a protobuf gauge with resource attributes and datapoint labels', () => {
    const wireVarint = (value: bigint): Buffer => {
      const bytes: number[] = [];
      let remaining = value;
      while (remaining > 0x7fn) {
        bytes.push(Number((remaining & 0x7fn) | 0x80n));
        remaining >>= 7n;
      }
      bytes.push(Number(remaining));
      return Buffer.from(bytes);
    };
    const field = (number: number, wireType: number) =>
      wireVarint(BigInt((number << 3) | wireType));
    const bytes = (number: number, value: Buffer) =>
      Buffer.concat([
        field(number, 2),
        wireVarint(BigInt(value.length)),
        value,
      ]);
    const string = (number: number, value: string) =>
      bytes(number, Buffer.from(value));
    const fixed = (number: number, value: bigint) => {
      const encoded = Buffer.alloc(8);
      encoded.writeBigUInt64LE(value);
      return Buffer.concat([field(number, 1), encoded]);
    };
    const double = (number: number, value: number) => {
      const encoded = Buffer.alloc(8);
      encoded.writeDoubleLE(value);
      return Buffer.concat([field(number, 1), encoded]);
    };
    const attribute = (key: string, value: string) =>
      Buffer.concat([string(1, key), bytes(2, string(1, value))]);
    const point = Buffer.concat([
      fixed(2, start),
      fixed(3, time),
      double(4, 5),
      bytes(7, attribute('route', '/v1')),
    ]);
    const metric = Buffer.concat([
      string(1, 'requests'),
      string(2, 'Requests'),
      string(3, '1'),
      bytes(5, bytes(1, point)),
    ]);
    const scope = Buffer.concat([string(1, '\uFEFFsdk'), string(2, '1')]);
    const scopeMetrics = Buffer.concat([bytes(1, scope), bytes(2, metric)]);
    const resource = bytes(1, attribute('service.name', '\uFEFFapi'));
    const resourceMetrics = Buffer.concat([
      bytes(1, resource),
      bytes(2, scopeMetrics),
    ]);
    const decoded = decodeOtlpMetricsRequestProtobuf(bytes(1, resourceMetrics));
    expect(decoded.resourceMetrics[0]).toMatchObject({
      resourceAttributes: [{ key: 'service.name', value: '\uFEFFapi' }],
      scopeMetrics: [
        {
          scope: { name: '\uFEFFsdk', version: '1' },
          metrics: [
            {
              name: 'requests',
              data: {
                kind: 'gauge',
                dataPoints: [
                  { value: 5, attributes: [{ key: 'route', value: '/v1' }] },
                ],
              },
            },
          ],
        },
      ],
    });
  });

  test('decodes protobuf AnyValue, scope metadata, all metric point types and packed fields', () => {
    const wireVarint = (value: bigint | number): Buffer => {
      let remaining = BigInt(value);
      if (remaining < 0n) {
        remaining = BigInt.asUintN(64, remaining);
      }
      const output: number[] = [];
      do {
        let byte = Number(remaining & 0x7fn);
        remaining >>= 7n;
        if (remaining > 0n) {
          byte |= 0x80;
        }
        output.push(byte);
      } while (remaining > 0n);
      return Buffer.from(output);
    };
    const field = (number: number, wireType: number) =>
      wireVarint(BigInt((number << 3) | wireType));
    const bytes = (number: number, value: Buffer) =>
      Buffer.concat([field(number, 2), wireVarint(value.length), value]);
    const string = (number: number, value: string) =>
      bytes(number, Buffer.from(value));
    const integer = (number: number, value: bigint | number) =>
      Buffer.concat([field(number, 0), wireVarint(value)]);
    const fixed = (number: number, value: bigint | number) => {
      const encoded = Buffer.alloc(8);
      encoded.writeBigUInt64LE(BigInt(value));
      return Buffer.concat([field(number, 1), encoded]);
    };
    const double = (number: number, value: number) => {
      const encoded = Buffer.alloc(8);
      encoded.writeDoubleLE(value);
      return Buffer.concat([field(number, 1), encoded]);
    };
    const packed = (number: number, values: readonly (bigint | number)[]) =>
      bytes(number, Buffer.concat(values.map(wireVarint)));
    const packedFixed = (number: number, values: readonly bigint[]) => {
      const encoded = Buffer.alloc(values.length * 8);
      values.forEach((value, index) =>
        encoded.writeBigUInt64LE(value, index * 8),
      );
      return bytes(number, encoded);
    };
    const packedDoubles = (number: number, values: readonly number[]) => {
      const encoded = Buffer.alloc(values.length * 8);
      values.forEach((value, index) => encoded.writeDoubleLE(value, index * 8));
      return bytes(number, encoded);
    };
    const anyString = (value: string) => string(1, value);
    const anyBool = (value: boolean) => integer(2, value ? 1 : 0);
    const anyInt = (value: bigint) => integer(3, value);
    const anyDouble = (value: number) => double(4, value);
    const anyArray = (values: readonly Buffer[]) =>
      bytes(5, Buffer.concat(values.map((value) => bytes(1, value))));
    const anyKvList = (values: readonly [string, Buffer][]) =>
      bytes(
        6,
        Buffer.concat(
          values.map(([key, value]) =>
            bytes(1, Buffer.concat([string(1, key), bytes(2, value)])),
          ),
        ),
      );
    const anyBytes = (value: Buffer) => bytes(7, value);
    const attribute = (key: string, value: Buffer) =>
      Buffer.concat([string(1, key), bytes(2, value)]);
    const exemplarMessage = Buffer.concat([
      fixed(2, 9_000_000_000n),
      double(3, 0.75),
      bytes(4, Buffer.from('0102030405060708', 'hex')),
      bytes(5, Buffer.from('00112233445566778899aabbccddeeff', 'hex')),
      bytes(7, attribute('trace_id', anyString('filtered'))),
    ]);
    const numberPoint = Buffer.concat([
      fixed(2, 1_000_000_000n),
      fixed(3, 2_000_000_000n),
      double(4, 1.25),
      bytes(5, exemplarMessage),
      bytes(7, attribute('route', anyString('/api'))),
      integer(8, 1),
    ]);
    const integerPoint = Buffer.concat([
      fixed(2, 1_000_000_000n),
      fixed(3, 2_000_000_000n),
      integer(6, -4),
    ]);
    const histogramPoint = Buffer.concat([
      fixed(2, 1_000_000_000n),
      fixed(3, 2_000_000_000n),
      fixed(4, 3n),
      double(5, 4.5),
      packedFixed(6, [1n, 2n]),
      packedDoubles(7, [0.5, 1.5]),
      bytes(8, exemplarMessage),
      bytes(9, attribute('zone', anyString('west'))),
      integer(10, 2),
    ]);
    const buckets = Buffer.concat([integer(1, 3), packed(2, [2n, 4n])]);
    const negativeBuckets = Buffer.concat([integer(1, 2), packed(2, [1n])]);
    const exponentialPoint = Buffer.concat([
      bytes(1, attribute('rack', anyString('r1'))),
      fixed(2, 1_000_000_000n),
      fixed(3, 2_000_000_000n),
      fixed(4, 4n),
      double(5, 5),
      integer(6, 10),
      fixed(7, 1n),
      bytes(8, buckets),
      bytes(9, negativeBuckets),
      integer(10, 3),
      bytes(11, exemplarMessage),
      double(14, 0.25),
    ]);
    const quantile = Buffer.concat([double(1, 0.95), double(2, 99)]);
    const summaryPoint = Buffer.concat([
      fixed(2, 1_000_000_000n),
      fixed(3, 2_000_000_000n),
      fixed(4, 3n),
      double(5, 12),
      bytes(6, quantile),
      bytes(7, attribute('service', anyString('edge'))),
      integer(8, 4),
    ]);
    const gauge = Buffer.concat([bytes(1, numberPoint)]);
    const sum = Buffer.concat([
      bytes(1, integerPoint),
      integer(2, 1),
      integer(3, 1),
    ]);
    const histogram = Buffer.concat([bytes(1, histogramPoint), integer(2, 2)]);
    const exponential = Buffer.concat([
      bytes(1, exponentialPoint),
      integer(2, 1),
    ]);
    const summary = bytes(1, summaryPoint);
    const metric = (name: string, dataField: number, data: Buffer) =>
      Buffer.concat([
        string(1, name),
        string(2, 'description'),
        string(3, 'unit'),
        bytes(dataField, data),
      ]);
    const scope = Buffer.concat([
      string(1, 'sdk'),
      string(2, '1.2'),
      bytes(3, attribute('scope.version', anyInt(2n))),
      string(4, 'https://scope.example/v1'),
    ]);
    const resource = Buffer.concat([
      bytes(1, attribute('text', anyString('hello'))),
      bytes(1, attribute('flag', anyBool(true))),
      bytes(1, attribute('count', anyInt(42n))),
      bytes(1, attribute('ratio', anyDouble(0.5))),
      bytes(1, attribute('list', anyArray([anyString('one'), anyInt(2n)]))),
      bytes(1, attribute('object', anyKvList([['nested', anyBool(false)]]))),
      bytes(1, attribute('binary', anyBytes(Buffer.from([1, 2, 3])))),
    ]);
    const scopeMetrics = Buffer.concat([
      bytes(1, scope),
      bytes(2, metric('gauge', 5, gauge)),
      bytes(2, metric('sum', 7, sum)),
      bytes(2, metric('histogram', 9, histogram)),
      bytes(2, metric('exponential', 10, exponential)),
      bytes(2, metric('summary', 11, summary)),
      string(3, 'https://metrics.example/v1'),
    ]);
    const resourceMetrics = Buffer.concat([
      bytes(1, resource),
      bytes(2, scopeMetrics),
      string(3, 'https://resource.example/v1'),
    ]);
    const decoded = decodeOtlpMetricsRequestProtobuf(bytes(1, resourceMetrics));
    expect(decoded.resourceMetrics[0]).toMatchObject({
      resourceAttributes: [
        { key: 'text', value: 'hello' },
        { key: 'flag', value: true },
        { key: 'count', value: '42' },
        { key: 'ratio', value: 0.5 },
        { key: 'list', value: ['one', '2'] },
        { key: 'object', value: [{ key: 'nested', value: false }] },
        { key: 'binary', value: 'AQID' },
      ],
      schemaUrl: 'https://resource.example/v1',
      scopeMetrics: [
        {
          scope: {
            name: 'sdk',
            version: '1.2',
            schemaUrl: 'https://scope.example/v1',
            attributes: [{ key: 'scope.version', value: '2' }],
          },
          schemaUrl: 'https://metrics.example/v1',
          metrics: [
            {
              name: 'gauge',
              data: {
                kind: 'gauge',
                dataPoints: [
                  {
                    value: 1.25,
                    flags: 1,
                    attributes: [{ key: 'route', value: '/api' }],
                    exemplars: [
                      {
                        value: 0.75,
                        spanId: '0102030405060708',
                        traceId: '00112233445566778899aabbccddeeff',
                      },
                    ],
                  },
                ],
              },
            },
            {
              name: 'sum',
              data: {
                kind: 'sum',
                aggregationTemporality: 1,
                isMonotonic: true,
                dataPoints: [{ value: -4 }],
              },
            },
            {
              name: 'histogram',
              data: {
                kind: 'histogram',
                aggregationTemporality: 2,
                dataPoints: [
                  {
                    count: 3n,
                    bucketCounts: [1n, 2n],
                    explicitBounds: [0.5, 1.5],
                    flags: 2,
                  },
                ],
              },
            },
            {
              name: 'exponential',
              data: {
                kind: 'exponentialHistogram',
                aggregationTemporality: 1,
                dataPoints: [
                  {
                    scale: 5,
                    count: 4n,
                    positive: { offset: -2, bucketCounts: [2n, 4n] },
                    negative: { offset: 1, bucketCounts: [1n] },
                    flags: 3,
                    zeroThreshold: 0.25,
                  },
                ],
              },
            },
            {
              name: 'summary',
              data: {
                kind: 'summary',
                dataPoints: [
                  {
                    count: 3n,
                    sum: 12,
                    quantiles: [{ quantile: 0.95, value: 99 }],
                    flags: 4,
                  },
                ],
              },
            },
          ],
        },
      ],
    });
  });

  test('rejects malformed protobuf tags, wire types, lengths, values and attributes', () => {
    const malformed = (message: Buffer) =>
      decodeOtlpMetricsRequestProtobuf(message);
    expect(() => malformed(Buffer.from([0x0b]))).toThrow(
      'Unsupported protobuf wire type 3',
    );
    expect(() => malformed(Buffer.from([0x0a, 0x05, 0x0a]))).toThrow(
      'Truncated OTLP ExportMetricsServiceRequest',
    );
    const v = (number: number, value: number) =>
      Buffer.concat([Buffer.from([number << 3]), Buffer.from([value])]);
    const b = (number: number, value: Buffer) =>
      Buffer.concat([Buffer.from([(number << 3) | 2, value.length]), value]);
    const s = (number: number, value: string) => b(number, Buffer.from(value));
    const d = (number: number, value: number) => {
      const content = Buffer.alloc(8);
      content.writeDoubleLE(value);
      return Buffer.concat([Buffer.from([(number << 3) | 1]), content]);
    };
    const fixed = (number: number, value: bigint) => {
      const content = Buffer.alloc(8);
      content.writeBigUInt64LE(value);
      return Buffer.concat([Buffer.from([(number << 3) | 1]), content]);
    };
    const makeMetric = (body: Buffer) => b(1, b(2, b(2, body)));
    expect(() => malformed(makeMetric(s(1, '')))).toThrow(
      'name must not be empty',
    );
    expect(() =>
      malformed(makeMetric(Buffer.concat([s(1, 'x'), v(5, 1)]))),
    ).toThrow('must be length-delimited');
    expect(() =>
      malformed(
        makeMetric(
          Buffer.concat([
            s(1, 'x'),
            b(
              5,
              Buffer.concat([
                v(1, 0),
                b(1, Buffer.concat([s(1, 'k'), b(2, Buffer.from([0xff]))])),
              ]),
            ),
          ]),
        ),
      ),
    ).toThrow();
    expect(() =>
      malformed(
        makeMetric(
          Buffer.concat([
            s(1, 'x'),
            b(5, b(1, Buffer.from([(8 << 3) | 5, 0, 0]))),
          ]),
        ),
      ),
    ).toThrow('Truncated OTLP NumberDataPoint fixed32 field');
    const duplicateAttribute = Buffer.concat([s(1, 'dup'), b(2, s(1, 'a'))]);
    const invalidMetric = Buffer.concat([
      s(1, 'x'),
      b(
        5,
        b(
          1,
          Buffer.concat([b(7, duplicateAttribute), b(7, duplicateAttribute)]),
        ),
      ),
    ]);
    expect(() => malformed(makeMetric(invalidMetric))).toThrow('duplicate key');
    const badPacked = Buffer.concat([
      s(1, 'x'),
      b(9, b(1, Buffer.concat([fixed(4, 1n), b(6, Buffer.from([0, 1, 2]))]))),
    ]);
    expect(() => malformed(makeMetric(badPacked))).toThrow(
      'must contain fixed64 values',
    );
    const invalidExemplar = Buffer.concat([
      s(1, 'x'),
      b(5, b(1, b(5, Buffer.concat([d(3, 1), b(4, Buffer.from([1]))])))),
    ]);
    expect(() => malformed(makeMetric(invalidExemplar))).toThrow(
      'must contain 8 bytes',
    );
    expect(() =>
      malformed(Buffer.from([0x0a, 0x02, 0x0a, 0x01, 0xff])),
    ).toThrow();
  });

  test('decodes protobuf extension encodings and rejects invalid optional fields', () => {
    const malformed = (message: Buffer) =>
      decodeOtlpMetricsRequestProtobuf(message);
    const varint = (value: number | bigint): Buffer => {
      let remaining = BigInt(value);
      const encoded: number[] = [];
      while (remaining >= 0x80n) {
        encoded.push(Number(remaining & 0x7fn) | 0x80);
        remaining >>= 7n;
      }
      encoded.push(Number(remaining));
      return Buffer.from(encoded);
    };
    const key = (number: number, wireType: number) =>
      varint((number << 3) | wireType);
    const integer = (number: number, value: number | bigint) =>
      Buffer.concat([key(number, 0), varint(value)]);
    const bytes = (number: number, value: Buffer) =>
      Buffer.concat([key(number, 2), varint(value.length), value]);
    const string = (number: number, value: string) =>
      bytes(number, Buffer.from(value));
    const double = (number: number, value: number) => {
      const encoded = Buffer.alloc(8);
      encoded.writeDoubleLE(value);
      return Buffer.concat([key(number, 1), encoded]);
    };
    const fixed64 = (number: number, value: bigint) => {
      const encoded = Buffer.alloc(8);
      encoded.writeBigUInt64LE(value);
      return Buffer.concat([key(number, 1), encoded]);
    };
    const fixed32 = (number: number) =>
      Buffer.concat([key(number, 5), Buffer.alloc(4)]);
    const requestWithMetric = (metric: Buffer) =>
      bytes(1, bytes(2, bytes(2, metric)));

    const gaugeMetric = Buffer.concat([
      string(1, 'gauge'),
      bytes(
        5,
        bytes(
          1,
          bytes(
            7,
            Buffer.concat([string(1, 'fallback'), bytes(2, integer(8, 1))]),
          ),
        ),
      ),
    ]);
    const withUnknownFixed32 = Buffer.concat([
      requestWithMetric(gaugeMetric),
      fixed32(99),
    ]);
    expect(
      malformed(withUnknownFixed32).resourceMetrics[0]?.scopeMetrics[0]
        ?.metrics[0]?.data,
    ).toMatchObject({
      kind: 'gauge',
      dataPoints: [{ attributes: [{ key: 'fallback', value: null }] }],
    });

    const invalidName = Buffer.concat([
      key(1, 2),
      varint(1),
      Buffer.from([0xff]),
    ]);
    expect(() => malformed(requestWithMetric(invalidName))).toThrow(
      'not valid UTF-8',
    );
    expect(() => malformed(requestWithMetric(string(1, 'empty')))).toThrow(
      'has no supported data field',
    );

    const invalidSignedValue = Buffer.concat([
      string(1, 'g'),
      bytes(5, bytes(1, bytes(5, bytes(6, Buffer.from([1]))))),
    ]);
    expect(() => malformed(requestWithMetric(invalidSignedValue))).toThrow(
      'must use fixed64 or varint encoding',
    );
    const invalidScale = Buffer.concat([
      string(1, 'exp'),
      bytes(10, bytes(1, integer(6, 4_294_967_296n))),
    ]);
    expect(() => malformed(requestWithMetric(invalidScale))).toThrow(
      'exceeds sint32',
    );

    const histogram = Buffer.concat([
      string(1, 'histogram'),
      bytes(9, bytes(1, Buffer.concat([fixed64(6, 2n), double(7, 1.5)]))),
    ]);
    expect(
      malformed(requestWithMetric(histogram)).resourceMetrics[0]
        ?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      kind: 'histogram',
      dataPoints: [{ bucketCounts: [2n], explicitBounds: [1.5] }],
    });
    const invalidBounds = Buffer.concat([
      string(1, 'histogram'),
      bytes(9, bytes(1, integer(7, 1))),
    ]);
    expect(() => malformed(requestWithMetric(invalidBounds))).toThrow(
      'must contain doubles',
    );

    const exponential = Buffer.concat([
      string(1, 'exp'),
      bytes(
        10,
        bytes(
          1,
          Buffer.concat([
            integer(6, 2),
            bytes(8, Buffer.concat([integer(1, 0), integer(2, 3)])),
          ]),
        ),
      ),
    ]);
    expect(
      malformed(requestWithMetric(exponential)).resourceMetrics[0]
        ?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      kind: 'exponentialHistogram',
      dataPoints: [{ scale: 1, positive: { bucketCounts: [3n] } }],
    });

    const numberMetric = (point: Buffer) =>
      Buffer.concat([string(1, 'point'), bytes(5, bytes(1, point))]);
    const expectPointError = (point: Buffer, message: string) => {
      expect(() => malformed(requestWithMetric(numberMetric(point)))).toThrow(
        message,
      );
    };
    expect(() => malformed(requestWithMetric(integer(1, 1)))).toThrow(
      'OTLP Metric name must be a string',
    );
    expect(() =>
      malformed(
        requestWithMetric(
          Buffer.concat([
            string(1, 'sum'),
            bytes(7, bytes(3, Buffer.alloc(0))),
          ]),
        ),
      ),
    ).toThrow('OTLP Sum is_monotonic must use varint encoding');
    expectPointError(
      Buffer.concat([key(4, 1), Buffer.from([1, 2, 3])]),
      'Truncated OTLP NumberDataPoint fixed64 field',
    );
    expectPointError(
      integer(2, 1),
      'OTLP NumberDataPoint start_time_unix_nano must use fixed64 encoding',
    );
    expectPointError(
      integer(4, 1),
      'OTLP NumberDataPoint as_double must use fixed64 encoding',
    );
    expectPointError(
      integer(8, 4_294_967_296n),
      'OTLP NumberDataPoint flags exceeds uint32',
    );

    const invalidAnyValues: readonly Readonly<{
      encoded: Buffer;
      message: string;
    }>[] = [
      {
        encoded: integer(1, 1),
        message: 'OTLP AnyValue string must be length-delimited',
      },
      {
        encoded: bytes(2, Buffer.alloc(0)),
        message: 'OTLP AnyValue bool must be a varint',
      },
      {
        encoded: fixed64(3, 1n),
        message: 'OTLP AnyValue int must be a varint',
      },
      {
        encoded: integer(4, 1),
        message: 'OTLP AnyValue double must use fixed64 encoding',
      },
      {
        encoded: integer(5, 1),
        message: 'OTLP AnyValue array must be length-delimited',
      },
      {
        encoded: integer(6, 1),
        message: 'OTLP AnyValue kvlist must be length-delimited',
      },
      {
        encoded: integer(7, 1),
        message: 'OTLP AnyValue bytes must be length-delimited',
      },
    ];
    for (const { encoded, message } of invalidAnyValues) {
      expectPointError(
        bytes(7, Buffer.concat([string(1, 'invalid'), bytes(2, encoded)])),
        message,
      );
    }

    expectPointError(
      bytes(7, string(1, '')),
      'OTLP NumberDataPoint attribute key must not be empty',
    );
    const missingValueAttribute = bytes(7, string(1, 'missing_value'));
    const missingKvValue = bytes(
      7,
      Buffer.concat([
        string(1, 'nested'),
        bytes(2, bytes(6, bytes(1, string(1, 'no_value')))),
      ]),
    );
    const optionalAttributes = malformed(
      requestWithMetric(
        numberMetric(Buffer.concat([missingValueAttribute, missingKvValue])),
      ),
    ).resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data;
    expect(optionalAttributes).toMatchObject({
      kind: 'gauge',
      dataPoints: [
        {
          attributes: [
            { key: 'missing_value', value: null },
            { key: 'nested', value: [{ key: 'no_value', value: null }] },
          ],
        },
      ],
    });

    const fixedIntegerExemplar = Buffer.concat([
      fixed64(2, 10n),
      fixed64(6, 42n),
    ]);
    const emptyExemplar = fixed64(2, 11n);
    const exemplars = malformed(
      requestWithMetric(
        numberMetric(
          Buffer.concat([
            bytes(5, fixedIntegerExemplar),
            bytes(5, emptyExemplar),
          ]),
        ),
      ),
    ).resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.data;
    expect(exemplars).toMatchObject({
      kind: 'gauge',
      dataPoints: [
        {
          exemplars: [{ timeUnixNano: 10n, value: 42 }, { timeUnixNano: 11n }],
        },
      ],
    });
    const badTraceId = Buffer.concat([
      fixed64(2, 1n),
      bytes(5, Buffer.from([1])),
    ]);
    expectPointError(
      bytes(5, badTraceId),
      'OTLP exemplar trace_id must contain 16 bytes',
    );

    const invalidPackedVarints = Buffer.concat([
      string(1, 'exp'),
      bytes(
        10,
        bytes(1, bytes(8, Buffer.concat([integer(1, 0), fixed64(2, 3n)]))),
      ),
    ]);
    expect(() => malformed(requestWithMetric(invalidPackedVarints))).toThrow(
      'OTLP positive buckets bucket_counts must contain varints',
    );
    const invalidBucketOffset = Buffer.concat([
      string(1, 'exp'),
      bytes(10, bytes(1, bytes(8, integer(1, 4_294_967_296n)))),
    ]);
    expect(() => malformed(requestWithMetric(invalidBucketOffset))).toThrow(
      'OTLP positive buckets offset exceeds sint32',
    );
    const defaultPositiveBuckets = Buffer.concat([
      string(1, 'exp'),
      bytes(10, bytes(1, Buffer.alloc(0))),
    ]);
    expect(
      malformed(requestWithMetric(defaultPositiveBuckets)).resourceMetrics[0]
        ?.scopeMetrics[0]?.metrics[0]?.data,
    ).toMatchObject({
      kind: 'exponentialHistogram',
      dataPoints: [{ positive: { offset: 0, bucketCounts: [] } }],
    });
  });

  test('ingests OTLP JSON into TSDB and reports accepted, rejected, and failed requests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-otlp-'));
    directories.push(directory);
    const database = await TimeSeriesDatabase.open({ directory });
    const receiver = new OtlpMetricsReceiver(database, false, false, true);
    expect(MAX_OTLP_REQUEST_BYTES).toBe(8 * 1024 * 1024);
    expect(() => new OtlpMetricsReceiver(database, true, true)).toThrow(
      'cannot be enabled together',
    );

    const payload = Buffer.from(
      JSON.stringify({
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'load',
                    description: '',
                    unit: '1',
                    gauge: {
                      dataPoints: [
                        {
                          timeUnixNano: String(time),
                          asDouble: 0.5,
                          attributes: [
                            { key: 'host', value: { stringValue: 'api' } },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const translated = await receiver.ingest(payload, 'json', config);
    expect(translated.samples).toHaveLength(1);
    const ingestedSample = translated.samples[0]!;
    const metricName = ingestedSample.labels.find(
      ({ name }) => name === '__name__',
    )?.value;
    expect(metricName).toBeDefined();
    expect(
      database.selectInstant(
        [{ name: '__name__', operator: '=', value: metricName! }],
        ingestedSample.timestamp,
        1,
      ),
    ).toHaveLength(1);
    await expect(
      receiver.ingest(Buffer.from('{'), 'json', config),
    ).rejects.toThrow();
    const metrics = receiver.getMetrics();
    expect(metrics).toMatchObject({
      requests: 2,
      errors: 1,
      acceptedDataPoints: 1,
      rejectedDataPoints: 0,
    });
    expect(metrics.requestDurationSeconds).toBeGreaterThan(0);
    await database.close();
  });

  test('limits OTLP samples and exemplars to ten minutes in the future', async () => {
    const now = 1_700_000_000_000;
    const maxTimestamp = now + 10 * 60 * 1_000;
    const writes: {
      samples: readonly { timestamp: number }[];
      exemplars: readonly { timestamp: number }[];
    }[] = [];
    const database = {
      appendWithData: async (
        samples: readonly { timestamp: number }[],
        exemplars: readonly { timestamp: number }[] = [],
      ) => {
        writes.push({ samples, exemplars });
        return exemplars.length;
      },
    } as unknown as TimeSeriesDatabase;
    const receiver = new OtlpMetricsReceiver(database);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const payload = (
      sampleTimestamp: number,
      exemplarTimestamps: readonly number[] = [],
    ) =>
      Buffer.from(
        JSON.stringify({
          resourceMetrics: [
            {
              scopeMetrics: [
                {
                  metrics: [
                    {
                      name: 'future_bound',
                      description: '',
                      unit: '1',
                      gauge: {
                        dataPoints: [
                          {
                            timeUnixNano: String(
                              BigInt(sampleTimestamp) * 1_000_000n,
                            ),
                            asDouble: 1,
                            exemplars: exemplarTimestamps.map((timestamp) => ({
                              timeUnixNano: String(
                                BigInt(timestamp) * 1_000_000n,
                              ),
                              asDouble: 2,
                            })),
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      );

    try {
      const accepted = await receiver.ingest(
        payload(maxTimestamp, [maxTimestamp, maxTimestamp + 1]),
        'json',
        config,
      );
      expect(accepted.samples.map(({ timestamp }) => timestamp)).toEqual([
        maxTimestamp,
      ]);
      expect(accepted.exemplars.map(({ timestamp }) => timestamp)).toEqual([
        maxTimestamp,
      ]);
      expect(writes[0]?.exemplars.map(({ timestamp }) => timestamp)).toEqual([
        maxTimestamp,
      ]);
      await expect(
        receiver.ingest(payload(maxTimestamp + 1), 'json', config),
      ).rejects.toThrow('OTLP sample timestamp is too far in the future');
      expect(writes).toHaveLength(1);
      expect(nowSpy).toHaveBeenCalledTimes(2);
      expect(receiver.getMetrics()).toMatchObject({
        requests: 2,
        errors: 1,
        acceptedDataPoints: 1,
        rejectedDataPoints: 0,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('handles protobuf payloads, rejected delta points, and request size limits', async () => {
    const directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-otlp-receiver-edges-'),
    );
    directories.push(directory);
    const database = await TimeSeriesDatabase.open({ directory });
    const receiver = new OtlpMetricsReceiver(database, true);
    const invalidDelta = Buffer.from(
      JSON.stringify({
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'requests',
                    sum: {
                      aggregationTemporality: 1,
                      isMonotonic: true,
                      dataPoints: [
                        {
                          timeUnixNano: '0',
                          asDouble: 1,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    await expect(
      receiver.ingest(invalidDelta, 'json', config),
    ).resolves.toMatchObject({ rejectedDataPoints: 1 });
    await expect(
      receiver.ingest(Buffer.alloc(0), 'protobuf', config),
    ).resolves.toMatchObject({ samples: [] });
    await expect(
      receiver.ingest(Buffer.alloc(MAX_OTLP_REQUEST_BYTES + 1), 'json', config),
    ).rejects.toThrow('OTLP request exceeds');
    expect(receiver.getMetrics()).toMatchObject({
      requests: 3,
      errors: 1,
      acceptedDataPoints: 0,
      rejectedDataPoints: 1,
    });
    await database.close();
  });
});
