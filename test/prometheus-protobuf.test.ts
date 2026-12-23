import { describe, expect, test } from 'vitest';
import { parsePrometheusProto } from '../src/exposition/prometheus-protobuf.js';

function varint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  if (remaining < 0n) {remaining = BigInt.asUintN(64, remaining);}
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) {byte |= 0x80;}
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function tag(number: number, wire: number): Buffer {
  return varint((number << 3) | wire);
}

function integer(number: number, value: number | bigint): Buffer {
  return Buffer.concat([tag(number, 0), varint(value)]);
}

function signedInteger(number: number, value: number): Buffer {
  const encoded = value >= 0 ? value * 2 : -value * 2 - 1;
  return integer(number, encoded);
}

function bytes(number: number, value: Uint8Array): Buffer {
  return Buffer.concat([tag(number, 2), varint(value.length), Buffer.from(value)]);
}

function repeat(value: Uint8Array, count: number): Buffer {
  const item = Buffer.from(value);
  const output = Buffer.allocUnsafe(item.length * count);
  for (let offset = 0; offset < output.length; offset += item.length) {item.copy(output, offset);}
  return output;
}

function repeatedBytes(number: number, value: Uint8Array, count: number): Buffer {
  return repeat(bytes(number, value), count);
}

function repeatedFrames(value: Uint8Array, count: number): Buffer {
  const frame = Buffer.concat([varint(value.length), Buffer.from(value)]);
  return repeat(frame, count);
}

function string(number: number, value: string): Buffer {
  return bytes(number, Buffer.from(value));
}

function fixed(number: number, value: number): Buffer {
  const content = Buffer.alloc(8);
  content.writeDoubleLE(value);
  return Buffer.concat([tag(number, 1), content]);
}

function fixed32(number: number, value: number): Buffer {
  const content = Buffer.alloc(4);
  content.writeUInt32LE(value);
  return Buffer.concat([tag(number, 5), content]);
}

function packedIntegers(number: number, values: readonly (number | bigint)[]): Buffer {
  return bytes(number, Buffer.concat(values.map(varint)));
}

function packedDoubles(number: number, values: readonly number[]): Buffer {
  const content = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => content.writeDoubleLE(value, index * 8));
  return bytes(number, content);
}

function pair(name: string, value: string): Buffer {
  return Buffer.concat([string(1, name), string(2, value), integer(3, 1)]);
}

function timestamp(seconds: number, nanos = 0): Buffer {
  return Buffer.concat([integer(1, seconds), integer(2, nanos), integer(3, 1)]);
}

function exemplar(labels: readonly [string, string][], value: number, time?: Buffer): Buffer {
  return Buffer.concat([
    ...labels.map(([name, labelValue]) => bytes(1, pair(name, labelValue))),
    fixed(2, value),
    ...(time === undefined ? [] : [bytes(3, time)]),
    integer(4, 1),
  ]);
}

function metricFamily(name: string, type: number, metrics: readonly Buffer[], help = '', unit = ''): Buffer {
  return Buffer.concat([
    string(1, name),
    ...(help ? [string(2, help)] : []),
    integer(3, type),
    ...metrics.map((metric) => bytes(4, metric)),
    ...(unit ? [string(5, unit)] : []),
    integer(6, 1),
  ]);
}

function metric(bytesValue: readonly Uint8Array[]): Buffer {
  return Buffer.concat([
    ...bytesValue.map((value) => Buffer.from(value)),
    integer(20, 1),
    fixed(21, 2),
    bytes(22, Buffer.from([1, 2])),
    fixed32(23, 0x0102_0304),
  ]);
}

function scrape(...families: readonly Buffer[]): Buffer {
  return Buffer.concat(families.flatMap((family) => [varint(family.length), family]));
}

const options = { timestamp: 10_000 } as const;

describe('Prometheus protobuf exposition', () => {
  test('preserves an explicit zero timestamp', () => {
    const gauge = metric([bytes(2, fixed(1, 1)), integer(6, 0)]);
    const parsed = parsePrometheusProto(
      scrape(metricFamily('gauge', 1, [gauge])), options,
    );
    expect(parsed.samples[0]?.timestamp).toBe(0);
    expect(parsed.explicitTimestampSeries).toHaveLength(1);
  });

  test('decodes counters, gauges, untyped samples, summaries, metadata and timestamps', () => {
    const counterExemplar = exemplar([['trace_id', 'abc']], 2.5, timestamp(8, 500_000_000));
    const counter = metric([
      bytes(1, pair('job', 'api')),
      bytes(3, Buffer.concat([
        fixed(1, 12), bytes(2, counterExemplar), bytes(3, timestamp(3, 250_000_000)), integer(4, 1),
      ])),
      integer(6, 8_500),
    ]);
    const gauge = metric([bytes(2, Buffer.concat([fixed(1, 4.25), integer(2, 1)]))]);
    const untyped = metric([bytes(5, Buffer.concat([fixed(1, -2), integer(2, 1)]))]);
    const quantile = Buffer.concat([fixed(1, 0.9), fixed(2, 8.25), integer(3, 1)]);
    const summary = metric([bytes(4, Buffer.concat([
      integer(1, 5), fixed(2, 20), bytes(3, quantile), bytes(4, timestamp(4)), integer(5, 1),
    ]))]);
    const parsed = parsePrometheusProto(scrape(
      metricFamily('requests_total', 0, [counter], 'Request count', 'requests'),
      metricFamily('temperature', 1, [gauge]),
      metricFamily('legacy', 3, [untyped]),
      metricFamily('latency', 2, [summary]),
    ), { ...options, parseStartTimestamps: true });

    expect(parsed.metadata.map(({ metricFamilyName, type, help, unit }) => [metricFamilyName, type, help, unit])).toEqual([
      ['requests_total', 'counter', 'Request count', 'requests'],
      ['temperature', 'gauge', '', ''],
      ['legacy', 'unknown', '', ''],
      ['latency', 'summary', '', ''],
    ]);
    expect(parsed.samples.map(({ value, timestamp: time, startTimestamp }) => [value, time, startTimestamp])).toEqual([
      [12, 8_500, 3_250], [4.25, 10_000, undefined], [-2, 10_000, undefined],
      [8.25, 10_000, 4_000], [20, 10_000, 4_000], [5, 10_000, 4_000],
    ]);
    expect(parsed.samples[0]?.labels).toContainEqual({ name: 'job', value: 'api' });
    expect(parsed.exemplars).toMatchObject([{ value: 2.5, timestamp: 8_500, labels: [{ name: 'trace_id', value: 'abc' }] }]);
    expect(parsed.explicitTimestampSeries).toHaveLength(1);

    const ignoredTimestamp = parsePrometheusProto(scrape(metricFamily('g', 1, [gauge])), {
      ...options, honorTimestamps: false,
    });
    expect(ignoredTimestamp.samples[0]?.timestamp).toBe(options.timestamp);
  });

  test('preserves negative zero gauge values', () => {
    const gauge = metric([
      bytes(2, Buffer.concat([fixed(1, -0), integer(2, 1)])),
    ]);
    const parsed = parsePrometheusProto(
      scrape(metricFamily('negative_zero', 1, [gauge])),
      options,
    );

    expect(Object.is(parsed.samples[0]?.value, -0)).toBe(true);
  });

  test('writes le and quantile label values in the Prometheus 3 float format', () => {
    const histogram = metric([bytes(7, Buffer.concat([
      integer(1, 3), fixed(2, 1.5),
      bytes(3, Buffer.concat([integer(1, 1), fixed(2, 1)])),
      bytes(3, Buffer.concat([integer(1, 2), fixed(2, 100_000)])),
      bytes(3, Buffer.concat([integer(1, 3), fixed(2, Infinity)])),
    ]))]);
    const summary = metric([bytes(4, Buffer.concat([
      integer(1, 1), fixed(2, 2), bytes(3, Buffer.concat([fixed(1, 1), fixed(2, 2)])),
    ]))]);
    const parsed = parsePrometheusProto(scrape(metricFamily('h', 4, [histogram]), metricFamily('s', 2, [summary])), options);
    const labelValues = (labelName: string): string[] => parsed.samples.flatMap((sample) =>
      sample.labels.filter(({ name }) => name === labelName).map(({ value }) => value));

    expect(labelValues('le')).toEqual(['1.0', '100000.0', '+Inf']);
    expect(labelValues('quantile')).toEqual(['1.0']);
  });

  test('decodes classic and native histograms with integer and float bucket encodings', () => {
    const classicBuckets = [
      bytes(3, Buffer.concat([
        integer(1, 2), fixed(2, 0.5), bytes(3, exemplar([['trace_id', 'bucket']], 1)), integer(5, 1),
      ])),
      bytes(3, Buffer.concat([integer(1, 4), fixed(2, Infinity)])),
    ];
    const classic = metric([bytes(7, Buffer.concat([integer(1, 4), fixed(2, 2.5), ...classicBuckets]))]);
    const integerNative = metric([bytes(7, Buffer.concat([
      integer(1, 6), fixed(2, 3), integer(5, 0), fixed(6, 0.001), integer(7, 1),
      bytes(12, Buffer.concat([integer(1, 0), integer(2, 2), integer(3, 1)])),
      signedInteger(13, 2), signedInteger(13, 1),
      bytes(3, Buffer.concat([integer(1, 2), fixed(2, 0.5)])),
      bytes(16, exemplar([['trace_id', 'native']], 2, timestamp(10))),
      bytes(15, timestamp(5)),
    ]))]);
    const floatNative = metric([bytes(7, Buffer.concat([
      integer(1, 4), fixed(2, 4), signedInteger(5, -2), fixed(6, 0), fixed(8, 1),
      bytes(12, Buffer.concat([integer(1, 0), integer(2, 2)])),
      fixed(14, 2), fixed(14, 1),
    ]))]);
    const parsed = parsePrometheusProto(scrape(
      metricFamily('classic', 4, [classic]),
      metricFamily('native', 4, [integerNative]),
      metricFamily('float_native', 5, [floatNative]),
    ), { ...options, scrapeNativeHistograms: true, alwaysScrapeClassicHistograms: true, parseStartTimestamps: true });

    const names = parsed.samples.map((sample) => sample.labels.find(({ name }) => name === '__name__')?.value);
    expect(names).toEqual([
      'classic_bucket', 'classic_bucket', 'classic_sum', 'classic_count',
      'native', 'native_bucket', 'native_bucket', 'native_sum', 'native_count', 'float_native',
    ]);
    expect(parsed.samples[4]).toMatchObject({ kind: 'histogram', startTimestamp: 5_000, histogram: { representation: 'integer', count: 6n, zeroCount: 1n } });
    expect(parsed.samples[9]).toMatchObject({ kind: 'histogram', histogram: { representation: 'float', count: 4, zeroCount: 1, schema: -2, counterResetHint: 'gauge' } });
    expect(parsed.exemplars).toHaveLength(2);
    expect(parsed.exemplars[0]?.seriesLabels).toContainEqual({ name: 'le', value: '0.5' });
    expect(parsed.exemplars[1]?.timestamp).toBe(10_000);

    const nativeOnly = parsePrometheusProto(scrape(metricFamily('only_native', 4, [integerNative])), {
      ...options, scrapeNativeHistograms: true,
    });
    expect(nativeOnly.samples).toHaveLength(1);
    const classicFallback = parsePrometheusProto(scrape(metricFamily('native_as_classic', 4, [integerNative])), options);
    expect(classicFallback.samples.map((sample) => sample.labels.find(({ name }) => name === '__name__')?.value))
      .toEqual(['native_as_classic_bucket', 'native_as_classic_bucket', 'native_as_classic_sum', 'native_as_classic_count']);
    expect(classicFallback.samples.slice(0, 2)).toMatchObject([
      { labels: expect.arrayContaining([{ name: 'le', value: '0.5' }]), value: 2 },
      { labels: expect.arrayContaining([{ name: 'le', value: '+Inf' }]), value: 6 },
    ]);
  });

  test('adds the implicit overflow bucket to classic protobuf histograms', () => {
    const finiteOnly = metric([bytes(7, Buffer.concat([
      integer(1, 4), fixed(2, 2.5), bytes(3, Buffer.concat([integer(1, 2), fixed(2, 0.5)])),
    ]))]);
    const noBoundaries = metric([bytes(7, Buffer.concat([integer(1, 3), fixed(2, 1.25)]))]);
    const parsed = parsePrometheusProto(scrape(
      metricFamily('finite_only', 4, [finiteOnly]),
      metricFamily('no_boundaries', 4, [noBoundaries]),
    ), options);
    expect(parsed.samples.filter(({ labels }) => labels.some(({ name, value }) => name === '__name__' && value === 'finite_only_bucket')))
      .toMatchObject([
        { labels: expect.arrayContaining([{ name: 'le', value: '0.5' }]), value: 2 },
        { labels: expect.arrayContaining([{ name: 'le', value: '+Inf' }]), value: 4 },
      ]);
    expect(parsed.samples.filter(({ labels }) => labels.some(({ name, value }) => name === '__name__' && value === 'no_boundaries_bucket')))
      .toMatchObject([{ labels: expect.arrayContaining([{ name: 'le', value: '+Inf' }]), value: 3 }]);
  });

  test('covers protobuf histogram variants, optional timestamps, and malformed wire values', () => {
    const parseHistogram = (histogram: Buffer, extraOptions: Record<string, unknown> = {}) =>
      parsePrometheusProto(scrape(metricFamily('hist', 4, [metric([bytes(7, histogram)])])), {
        ...options, ...extraOptions,
      } as any);

    expect(() => parseHistogram(signedInteger(5, 0x8000_0000), { scrapeNativeHistograms: true }))
      .toThrow('exceeds sint32');
    expect(() => parseHistogram(fixed(10, 1), { scrapeNativeHistograms: true })).toThrow('wire type');
    expect(() => parseHistogram(integer(11, 1), { scrapeNativeHistograms: true })).toThrow('wire type');
    expect(() => parseHistogram(bytes(11, Buffer.from([1])), { scrapeNativeHistograms: true }))
      .toThrow('length is not a multiple of eight bytes');
    expect(() => parseHistogram(bytes(12, integer(2, 0x1_0000_0000)), { scrapeNativeHistograms: true }))
      .toThrow('span length exceeds uint32');
    expect(() => parseHistogram(bytes(12, integer(2, 1_000_001)), { scrapeNativeHistograms: true }))
      .toThrow('span exceeds the bucket limit');
    expect(() => parseHistogram(Buffer.concat([fixed(4, NaN), fixed(8, 0)]), { scrapeNativeHistograms: true }))
      .toThrow('float counts must be finite and non-negative');
    expect(() => parseHistogram(Buffer.concat([fixed(4, 1), fixed(8, -1)]), { scrapeNativeHistograms: true }))
      .toThrow('float counts must be finite and non-negative');

    const negativeInteger = parseHistogram(Buffer.concat([
      integer(1, 2), signedInteger(5, 0), bytes(9, Buffer.concat([signedInteger(1, 0), integer(2, 1)])),
      signedInteger(10, 2), integer(17, 1),
    ]), { scrapeNativeHistograms: true });
    expect(negativeInteger.samples[0]).toMatchObject({
      kind: 'histogram', histogram: { representation: 'integer', negativeSpans: [{ offset: 0, length: 1 }], negativeDeltas: [2n] },
    });

    const negativeFloat = parseHistogram(Buffer.concat([
      fixed(4, 1), signedInteger(5, 0), bytes(9, Buffer.concat([signedInteger(1, 0), integer(2, 1)])),
      packedDoubles(11, [0.5]),
    ]), { scrapeNativeHistograms: true });
    expect(negativeFloat.samples[0]).toMatchObject({
      kind: 'histogram', histogram: { representation: 'float', negativeCounts: [0.5] },
    });

    const floatCounts = parseHistogram(Buffer.concat([
      fixed(4, 3.5), signedInteger(5, 0), fixed(8, 0.5),
      bytes(12, Buffer.concat([signedInteger(1, 0), integer(2, 1)])), packedDoubles(14, [1]),
    ]), { scrapeNativeHistograms: true, maxNativeHistogramSchema: 4 });
    expect(floatCounts.samples[0]).toMatchObject({
      kind: 'histogram', histogram: { representation: 'float', count: 3.5, zeroCount: 0.5 },
    });

    const classicWithoutBuckets = parseHistogram(Buffer.concat([integer(1, 4), fixed(2, 2)]));
    expect(classicWithoutBuckets.samples.map((sample) => sample.labels[0]?.value)).toEqual(['hist_bucket', 'hist_sum', 'hist_count']);
    const specialBounds = parseHistogram(Buffer.concat([
      integer(1, 2), fixed(2, 1), bytes(3, fixed(2, NaN)), bytes(3, fixed(2, -Infinity)),
    ]));
    expect(specialBounds.samples.map((sample) => sample.labels.find(({ name }) => name === 'le')?.value))
      .toEqual(['NaN', '-Inf', '+Inf', undefined, undefined]);

    const classicBucket = Buffer.concat([integer(1, 1), fixed(2, 1), fixed(4, NaN)]);
    expect(() => parseHistogram(bytes(3, classicBucket))).toThrow('bucket float count must be finite and non-negative');
    expect(() => parseHistogram(bytes(3, Buffer.concat([integer(1, 1), fixed(2, 1), fixed(4, -1)]))))
      .toThrow('bucket float count must be finite and non-negative');

    const missingLabelName = metric([bytes(1, string(2, 'orphan')), bytes(2, fixed(1, 1))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('g', 1, [missingLabelName])), options))
      .toThrow('label is missing its name');
    const unsafeExemplarTime = metric([bytes(3, Buffer.concat([
      fixed(1, 1), bytes(2, exemplar([], 1, timestamp(Number.MAX_SAFE_INTEGER))),
    ]))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('c', 0, [unsafeExemplarTime])), options))
      .toThrow('exceeds safe integer millisecond precision');
    const manyExemplarLabels = Array.from({ length: 129 }, (_, index) => [`label_${index}`, 'v'] as [string, string]);
    const tooManyExemplarLabels = metric([bytes(3, Buffer.concat([
      fixed(1, 1), bytes(2, exemplar(manyExemplarLabels, 1, timestamp(1))),
    ]))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('c', 0, [tooManyExemplarLabels])), options))
      .toThrow('exceeds 128 labels');

    const noCreatedTimestamp = metric([bytes(4, Buffer.concat([
      integer(1, 2), fixed(2, 3), bytes(3, Buffer.concat([fixed(1, 0.5), fixed(2, 1)])),
    ]))]);
    const summary = parsePrometheusProto(scrape(metricFamily('summary', 2, [noCreatedTimestamp])), {
      ...options, parseStartTimestamps: true,
    });
    expect(summary.samples.every((sample) => sample.startTimestamp === undefined)).toBe(true);
    const counterWithoutCreatedTimestamp = metric([bytes(3, fixed(1, 1))]);
    expect(parsePrometheusProto(scrape(metricFamily('counter', 0, [counterWithoutCreatedTimestamp])), options).samples)
      .toHaveLength(1);
    const counterWithoutExemplarTimestamp = metric([bytes(3, Buffer.concat([
      fixed(1, 1), bytes(2, exemplar([], 2)),
    ]))]);
    expect(parsePrometheusProto(scrape(metricFamily('counter', 0, [counterWithoutExemplarTimestamp])), options).exemplars[0]?.timestamp)
      .toBe(options.timestamp);
    expect(() => parsePrometheusProto(scrape(metricFamily('g', 1, [metric([bytes(1, pair('x', 'y')), bytes(2, fixed(1, 1))])])), {
      timestamp: Number.MAX_SAFE_INTEGER,
    })).not.toThrow();
    expect(() => parsePrometheusProto(scrape(metricFamily('g', 1, [metric([bytes(1, pair('x', 'y')), bytes(2, fixed(1, 1))])])), {
      timestamp: Number.MAX_SAFE_INTEGER + 1,
    })).toThrow('Default timestamp');
  });

  test('enforces protobuf resource caps for nested values', () => {
    const overLimit = 1_000_001;
    const parseHistogram = (histogram: Buffer) => parsePrometheusProto(
      scrape(metricFamily('hist', 4, [metric([bytes(7, histogram)])])),
      { ...options, scrapeNativeHistograms: true },
    );

    expect(() => parseHistogram(repeatedBytes(12, Buffer.alloc(0), overLimit)))
      .toThrow('has too many bucket spans');
    expect(() => parseHistogram(bytes(13, Buffer.alloc(overLimit))))
      .toThrow('positive bucket delta exceeds the bucket limit');
    expect(() => parseHistogram(repeat(integer(13, 0), overLimit)))
      .toThrow('positive bucket delta exceeds the bucket limit');
    expect(() => parseHistogram(bytes(11, Buffer.alloc(overLimit * 8))))
      .toThrow('negative bucket count exceeds the bucket limit');
    expect(() => parseHistogram(repeat(fixed(14, 0), overLimit)))
      .toThrow('positive bucket count exceeds the bucket limit');
  }, 180_000);

  test('enforces protobuf limits for nested samples and families', () => {
    const overLimit = 1_000_001;
    const tooManyQuantiles = metric([bytes(4, repeatedBytes(3, Buffer.alloc(0), overLimit))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('summary', 2, [tooManyQuantiles])), options))
      .toThrow('has too many quantiles');
    const tooManyClassicBuckets = metric([bytes(7, repeatedBytes(3, Buffer.alloc(0), overLimit))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('hist', 4, [tooManyClassicBuckets])), options))
      .toThrow('has too many classic buckets');

    const timestampedExemplar = bytes(3, Buffer.alloc(0));
    const tooManyHistogramExemplars = metric([bytes(7, Buffer.concat([
      repeatedBytes(16, timestampedExemplar, overLimit),
    ]))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('hist', 4, [tooManyHistogramExemplars])), {
      ...options, scrapeNativeHistograms: true,
    })).toThrow('has too many exemplars');

    const tooManyLabels = metric([repeatedBytes(1, pair('a', 'b'), 10_001), bytes(2, fixed(1, 1))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('g', 1, [tooManyLabels])), options))
      .toThrow('exceeds the label limit');
    expect(() => parsePrometheusProto(scrape(string(1, 'too_wide'), integer(3, 0x1_0000_0000n)), options))
      .toThrow('type exceeds uint32');

    const tooManyMetricsFamily = Buffer.concat([
      string(1, 'g'), integer(3, 1), repeatedBytes(4, Buffer.alloc(0), overLimit),
    ]);
    expect(() => parsePrometheusProto(scrape(tooManyMetricsFamily), options)).toThrow('metric limit');
  }, 180_000);

  test('enforces scrape-wide protobuf family, sample, and exemplar caps', () => {
    const overLimit = 1_000_001;
    const family = Buffer.concat([string(1, 'g'), integer(3, 1)]);
    expect(() => parsePrometheusProto(repeatedFrames(family, 100_001), options)).toThrow('metric family limit');

    const summary = Buffer.concat([
      string(1, 'summary'), integer(3, 2),
      repeatedBytes(4, bytes(4, Buffer.alloc(0)), 500_001),
    ]);
    expect(() => parsePrometheusProto(scrape(summary), options)).toThrow('sample limit');

    const counter = Buffer.concat([fixed(1, 1), repeatedBytes(2, Buffer.alloc(0), overLimit)]);
    const metricBody = bytes(3, counter);
    expect(() => parsePrometheusProto(scrape(metricFamily('counter', 0, [metricBody])), options))
      .toThrow('exemplar limit');
  }, 180_000);

  test('projects floating point classic counts and native histograms without classic buckets', () => {
    const floatingClassic = metric([bytes(7, Buffer.concat([
      fixed(4, 3.5), fixed(2, 6), bytes(3, Buffer.concat([fixed(2, 0.5), fixed(4, 1.5)])),
    ]))]);
    const nativeWithoutClassicBuckets = metric([bytes(7, integer(5, 0))]);
    const parsed = parsePrometheusProto(scrape(
      metricFamily('floating', 4, [floatingClassic]),
      metricFamily('native_only', 4, [nativeWithoutClassicBuckets]),
    ), options);

    expect(parsed.samples.map((sample) => [
      sample.labels.find(({ name }) => name === '__name__')?.value,
      sample.labels.find(({ name }) => name === 'le')?.value,
      sample.value,
    ])).toEqual([
      ['floating_bucket', '0.5', 1.5], ['floating_bucket', '+Inf', 3.5],
      ['floating_sum', undefined, 6], ['floating_count', undefined, 3.5],
      ['native_only_bucket', '+Inf', 0], ['native_only_sum', undefined, 0], ['native_only_count', undefined, 0],
    ]);
  });

  test('detects native histograms like Prometheus', () => {
    // A schema field alone does not make a histogram native.
    const schemaOnly = metric([bytes(7, Buffer.concat([
      integer(1, 2), fixed(2, 1), signedInteger(5, 3), fixed(6, 0),
      bytes(3, Buffer.concat([integer(1, 2), fixed(2, 0.5)])),
    ]))]);
    // Observations only in a zero bucket with threshold 0 are native.
    const zeroBucketOnly = metric([bytes(7, Buffer.concat([
      fixed(4, 2), fixed(2, 0), signedInteger(5, 0), fixed(6, 0), fixed(8, 2),
    ]))]);
    const parsed = parsePrometheusProto(scrape(
      metricFamily('schema_only', 4, [schemaOnly]),
      metricFamily('zero_bucket_only', 4, [zeroBucketOnly]),
    ), { ...options, scrapeNativeHistograms: true } as never);
    const names = parsed.samples.map(({ labels }) =>
      labels.find(({ name }) => name === '__name__')?.value);
    expect(names).toEqual([
      'schema_only_bucket', 'schema_only_bucket', 'schema_only_sum',
      'schema_only_count', 'zero_bucket_only',
    ]);
    expect(parsed.samples.at(-1)).toMatchObject({
      histogram: { representation: 'float', count: 2, zeroCount: 2 },
    });
  });

  test('rejects malformed framing, fields, timestamps, values, and histogram combinations', () => {
    expect(() => parsePrometheusProto(scrape(Buffer.alloc(0)), options)).toThrow('missing its name');
    expect(() => parsePrometheusProto(scrape(metricFamily('x', 6, [])), options)).toThrow('Unsupported Prometheus protobuf metric type');
    expect(() => parsePrometheusProto(scrape(metricFamily('counter', 0, [metric([])])), options)).toThrow('has no counter value');
    expect(() => parsePrometheusProto(scrape(metricFamily('gauge', 1, [metric([])])), options)).toThrow('has no value');
    expect(() => parsePrometheusProto(scrape(metricFamily('summary', 2, [metric([])])), options)).toThrow('has no summary value');
    expect(() => parsePrometheusProto(scrape(metricFamily('histogram', 4, [metric([])])), options)).toThrow('has no histogram value');
    expect(() => parsePrometheusProto(scrape(metricFamily('x', 1, [metric([bytes(1, Buffer.concat([integer(1, 1)]))])])), options))
      .toThrow('wire type');
    expect(() => parsePrometheusProto(scrape(metricFamily('x', 1, [metric([bytes(2, Buffer.from([0x09, 0, 0, 0]))])])), options))
      .toThrow('Truncated Prometheus protobuf gauge value double');
    const utf8Label = parsePrometheusProto(
      scrape(
        metricFamily('x', 1, [
          metric([bytes(1, pair('bad\nname', 'v')), bytes(2, fixed(1, 1))]),
        ]),
      ),
      options,
    );
    expect(utf8Label.samples[0]?.labels).toContainEqual({
      name: 'bad\nname',
      value: 'v',
    });
    const invalidUtf8Name = Buffer.concat([
      bytes(1, Buffer.from([0xc0, 0xaf])),
      string(2, 'v'),
    ]);
    expect(() => parsePrometheusProto(scrape(metricFamily('x', 1, [metric([
      bytes(1, invalidUtf8Name), bytes(2, fixed(1, 1)),
    ])])), options)).toThrow();
    expect(() => parsePrometheusProto(scrape(metricFamily('x', 1, [metric([integer(6, Number.MAX_SAFE_INTEGER + 1), bytes(2, fixed(1, 1))])])), options))
      .toThrow('safe integer');
    expect(() => parsePrometheusProto(scrape(metricFamily('x', 1, [metric([bytes(2, fixed(1, 1))])])), { timestamp: Number.MAX_SAFE_INTEGER + 1 }))
      .toThrow('Default timestamp');

    const invalidTimestamp = bytes(3, Buffer.concat([integer(1, 1), integer(2, 1_000_000_000)]));
    const badCounter = metric([bytes(3, Buffer.concat([fixed(1, 1), invalidTimestamp]))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('x', 0, [badCounter])), { ...options, parseStartTimestamps: true }))
      .toThrow('nanos must be between');

    const mixedHistogram = metric([bytes(7, Buffer.concat([
      integer(5, 0), bytes(12, Buffer.concat([integer(2, 1)])), packedIntegers(13, [2]), packedDoubles(14, [1]),
    ]))]);
    expect(() => parsePrometheusProto(scrape(metricFamily('x', 4, [mixedHistogram])), { ...options, scrapeNativeHistograms: true }))
      .toThrow('mixes integer and floating point');
    const missingExemplarTimestamp = metric([bytes(7, Buffer.concat([
      integer(1, 1), integer(5, 0), bytes(12, integer(2, 1)),
      packedIntegers(13, [2]),
      bytes(16, exemplar([['trace_id', 'x']], 1)),
    ]))]);
    const nativeExemplar = parsePrometheusProto(
      scrape(metricFamily('x', 4, [missingExemplarTimestamp])),
      { ...options, scrapeNativeHistograms: true },
    );
    expect(nativeExemplar.exemplars[0]).toMatchObject({
      timestamp: options.timestamp, value: 1,
    });
    expect(() => parsePrometheusProto(Buffer.from([0x05, 0x0a]), options)).toThrow('Truncated Prometheus protobuf metric family field');
  });
});
