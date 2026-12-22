import type {
  OtlpAttribute,
  OtlpExemplar,
  OtlpExponentialHistogramPoint,
  OtlpHistogramPoint,
  OtlpMetric,
  OtlpMetricData,
  OtlpNumberPoint,
  OtlpRequest,
  OtlpResourceMetrics,
  OtlpScope,
  OtlpScopeMetrics,
  OtlpSummaryPoint,
} from './types.js';

function record(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { throw new TypeError(`${context} must be an object`); }
  const result = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(result)) { if (entry === null) { delete result[key]; } }
  return result;
}

function array(value: unknown, context: string): readonly unknown[] {
  if (value === undefined) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be an array`);}
  return value;
}

function string(value: unknown, context: string, fallback = ''): string {
  if (value === undefined) {return fallback;}
  if (typeof value !== 'string') {throw new TypeError(`${context} must be a string`);}
  return value;
}

function bigint(value: unknown, context: string, fallback = 0n): bigint {
  if (value === undefined) {return fallback;}
  if ((typeof value !== 'string' && typeof value !== 'number')
    || (typeof value === 'number' && !Number.isSafeInteger(value))
    || !/^-?\d+$/u.test(String(value))) {
    throw new TypeError(`${context} must be an integer`);
  }
  const parsed = BigInt(value);
  if (parsed < 0n) {throw new RangeError(`${context} must be non-negative`);}
  if (parsed > (1n << 64n) - 1n) {throw new RangeError(`${context} exceeds uint64`);}
  return parsed;
}

function signedBigint(value: unknown, context: string): bigint {
  if ((typeof value !== 'string' && typeof value !== 'number')
    || (typeof value === 'number' && !Number.isSafeInteger(value))
    || !/^-?\d+$/u.test(String(value))) {
    throw new TypeError(`${context} must be an integer`);
  }
  try {
    const parsed = BigInt(value);
    if (parsed < -(1n << 63n) || parsed > (1n << 63n) - 1n) {throw new RangeError(`${context} exceeds int64`);}
    return parsed;
  } catch (error) {
    throw new TypeError(`${context} must be an integer`, { cause: error });
  }
}

function number(value: unknown, context: string, fallback = 0): number {
  if (value === undefined) {return fallback;}
  if (typeof value !== 'number' && typeof value !== 'string') {throw new TypeError(`${context} must be a number`);}
  let parsed: number;
  if (value === 'NaN') {
    parsed = Number.NaN;
  } else if (value === 'Infinity' || value === '+Infinity') {
    parsed = Number.POSITIVE_INFINITY;
  } else if (value === '-Infinity') {
    parsed = Number.NEGATIVE_INFINITY;
  } else {
    parsed = Number(value);
  }
  if (Number.isNaN(parsed) && value !== 'NaN') {throw new TypeError(`${context} must be a number`);}
  return parsed;
}

function integer(value: unknown, context: string, fallback = 0): number {
  if (value === undefined) {return fallback;}
  if (typeof value !== 'number') {throw new TypeError(`${context} must be a number`);}
  const parsed = number(value, context);
  if (!Number.isSafeInteger(parsed)) {throw new RangeError(`${context} must be a safe integer`);}
  return parsed;
}

function signed32(value: unknown, context: string, fallback = 0): number {
  const parsed = integer(value, context, fallback);
  if (parsed < -0x8000_0000 || parsed > 0x7fff_ffff) {throw new RangeError(`${context} exceeds int32`);}
  return parsed;
}

function unsigned32(value: unknown, context: string, fallback = 0): number {
  const parsed = integer(value, context, fallback);
  if (parsed < 0 || parsed > 0xffff_ffff) {throw new RangeError(`${context} exceeds uint32`);}
  return parsed;
}

function boolean(value: unknown, context: string, fallback = false): boolean {
  if (value === undefined) {return fallback;}
  if (typeof value !== 'boolean') {throw new TypeError(`${context} must be a boolean`);}
  return value;
}

function enumValue(value: unknown, context: string): number {
  if (value === undefined) {return 0;}
  if (typeof value === 'number' && Number.isInteger(value)) {
    if (value < -0x8000_0000 || value > 0x7fff_ffff) {throw new RangeError(`${context} exceeds int32`);}
    return value;
  }
  throw new TypeError(`${context} must be an integer enum value`);
}

function anyValue(value: unknown): unknown {
  if (value === undefined || value === null) {return null;}
  if (typeof value !== 'object' || Array.isArray(value)) {return value;}
  const source = record(value, 'OTLP AnyValue');
  const valueFields = (['stringValue', 'boolValue', 'intValue', 'doubleValue', 'bytesValue', 'arrayValue', 'kvlistValue'] as const)
    .filter((key) => key in source);
  if (valueFields.length > 1) {throw new TypeError('OTLP AnyValue must contain exactly one value field');}
  if (valueFields.length === 0) {return null;}
  switch (valueFields[0]!) {
    case 'stringValue':
      return string(source.stringValue, 'OTLP AnyValue stringValue');
    case 'boolValue':
      if (typeof source.boolValue !== 'boolean') {throw new TypeError('OTLP AnyValue boolValue must be a boolean');}
      return source.boolValue;
    case 'intValue':
      return signedBigint(source.intValue, 'OTLP AnyValue intValue').toString();
    case 'doubleValue':
      return number(source.doubleValue, 'OTLP AnyValue doubleValue');
    case 'bytesValue': {
      const encoded = string(source.bytesValue, 'OTLP AnyValue bytesValue');
      return Buffer.from(encoded, 'base64').toString('base64');
    }
    case 'arrayValue': {
      const arraySource = record(source.arrayValue, 'OTLP AnyValue arrayValue');
      return Object.freeze(array(arraySource.values, 'OTLP AnyValue array values').map(anyValue));
    }
    case 'kvlistValue': {
      const listSource = record(source.kvlistValue, 'OTLP AnyValue kvlistValue');
      return Object.freeze(array(listSource.values, 'OTLP AnyValue kvlist values').map((entry) => {
        const pair = record(entry, 'OTLP AnyValue key/value entry');
        return Object.freeze({ key: string(pair.key, 'OTLP AnyValue key'), value: anyValue(pair.value) });
      }));
    }
  }
}

function attributes(value: unknown, context: string): readonly OtlpAttribute[] {
  const seen = new Set<string>();
  return Object.freeze(array(value, context).map((entry) => {
    const pair = record(entry, `${context} entry`);
    const key = string(pair.key, `${context} key`);
    if (!key) {throw new TypeError(`${context} key must not be empty`);}
    if (seen.has(key)) {throw new TypeError(`${context} contains duplicate key ${JSON.stringify(key)}`);}
    seen.add(key);
    return Object.freeze({ key, value: anyValue(pair.value) });
  }));
}

function bytesHex(value: unknown, context: string, expectedLength: number): string | undefined {
  if (value === undefined) {return undefined;}
  const encoded = string(value, context);
  if (!new RegExp(`^(?:[0-9a-fA-F]{2}){${expectedLength}}$`, 'u').test(encoded)) {
    throw new TypeError(`${context} must be a ${expectedLength}-byte hexadecimal string`);
  }
  return encoded.toLowerCase();
}

function parseExemplar(value: unknown): OtlpExemplar {
  const source = record(value, 'OTLP Exemplar');
  if (source.asDouble !== undefined && source.asInt !== undefined) {
    throw new TypeError('OTLP Exemplar must contain one value field');
  }
  let exemplarValue: number | undefined;
  if (source.asDouble !== undefined) {
    exemplarValue = number(source.asDouble, 'OTLP exemplar asDouble');
  } else if (source.asInt !== undefined) {
    exemplarValue = Number(signedBigint(source.asInt, 'OTLP exemplar asInt'));
  }
  const spanId = bytesHex(source.spanId, 'OTLP exemplar spanId', 8);
  const traceId = bytesHex(source.traceId, 'OTLP exemplar traceId', 16);
  return Object.freeze({
    attributes: attributes(source.filteredAttributes, 'OTLP Exemplar filteredAttributes'),
    timeUnixNano: bigint(source.timeUnixNano, 'OTLP exemplar timeUnixNano'),
    ...(exemplarValue === undefined ? {} : { value: exemplarValue }),
    ...(spanId === undefined ? {} : { spanId }),
    ...(traceId === undefined ? {} : { traceId }),
  });
}

function parseNumberPoint(value: unknown): OtlpNumberPoint {
  const source = record(value, 'OTLP NumberDataPoint');
  if (source.asDouble !== undefined && source.asInt !== undefined) {
    throw new TypeError('OTLP NumberDataPoint must contain one value field');
  }
  let pointValue: number | undefined;
  if (source.asDouble !== undefined) {
    pointValue = number(source.asDouble, 'OTLP NumberDataPoint asDouble');
  } else if (source.asInt !== undefined) {
    pointValue = Number(signedBigint(source.asInt, 'OTLP NumberDataPoint asInt'));
  }
  return Object.freeze({
    attributes: attributes(source.attributes, 'OTLP NumberDataPoint attributes'),
    startTimeUnixNano: bigint(source.startTimeUnixNano, 'OTLP NumberDataPoint startTimeUnixNano'),
    timeUnixNano: bigint(source.timeUnixNano, 'OTLP NumberDataPoint timeUnixNano'),
    flags: unsigned32(source.flags, 'OTLP NumberDataPoint flags'),
    exemplars: Object.freeze(array(source.exemplars, 'OTLP NumberDataPoint exemplars').map(parseExemplar)),
    ...(pointValue === undefined ? {} : { value: pointValue }),
  });
}

function parseHistogramPoint(value: unknown): OtlpHistogramPoint {
  const source = record(value, 'OTLP HistogramDataPoint');
  return Object.freeze({
    attributes: attributes(source.attributes, 'OTLP HistogramDataPoint attributes'),
    startTimeUnixNano: bigint(source.startTimeUnixNano, 'OTLP HistogramDataPoint startTimeUnixNano'),
    timeUnixNano: bigint(source.timeUnixNano, 'OTLP HistogramDataPoint timeUnixNano'),
    count: bigint(source.count, 'OTLP HistogramDataPoint count'),
    ...(source.sum === undefined
      ? {}
      : { sum: number(source.sum, 'OTLP HistogramDataPoint sum') }),
    bucketCounts: Object.freeze(array(source.bucketCounts, 'OTLP HistogramDataPoint bucketCounts')
      .map((entry) => bigint(entry, 'OTLP HistogramDataPoint bucket count'))),
    explicitBounds: Object.freeze(array(source.explicitBounds, 'OTLP HistogramDataPoint explicitBounds')
      .map((entry) => number(entry, 'OTLP HistogramDataPoint explicit bound'))),
    flags: unsigned32(source.flags, 'OTLP HistogramDataPoint flags'),
    exemplars: Object.freeze(array(source.exemplars, 'OTLP HistogramDataPoint exemplars').map(parseExemplar)),
  });
}

function parseBuckets(value: unknown, context: string): Readonly<{ offset: number; bucketCounts: readonly bigint[] }> {
  const source = record(value, context);
  return Object.freeze({
    offset: signed32(source.offset, `${context} offset`),
    bucketCounts: Object.freeze(array(source.bucketCounts, `${context} bucketCounts`)
      .map((entry) => bigint(entry, `${context} bucket count`))),
  });
}

function parseExponentialHistogramPoint(value: unknown): OtlpExponentialHistogramPoint {
  const source = record(value, 'OTLP ExponentialHistogramDataPoint');
  return Object.freeze({
    attributes: attributes(source.attributes, 'OTLP ExponentialHistogramDataPoint attributes'),
    startTimeUnixNano: bigint(source.startTimeUnixNano, 'OTLP ExponentialHistogramDataPoint startTimeUnixNano'),
    timeUnixNano: bigint(source.timeUnixNano, 'OTLP ExponentialHistogramDataPoint timeUnixNano'),
    count: bigint(source.count, 'OTLP ExponentialHistogramDataPoint count'),
    sum: number(source.sum, 'OTLP ExponentialHistogramDataPoint sum'),
    scale: signed32(source.scale, 'OTLP ExponentialHistogramDataPoint scale'),
    zeroCount: bigint(source.zeroCount, 'OTLP ExponentialHistogramDataPoint zeroCount'),
    positive: source.positive === undefined
      ? Object.freeze({ offset: 0, bucketCounts: Object.freeze([]) })
      : parseBuckets(source.positive, 'OTLP ExponentialHistogramDataPoint positive'),
    negative: source.negative === undefined
      ? Object.freeze({ offset: 0, bucketCounts: Object.freeze([]) })
      : parseBuckets(source.negative, 'OTLP ExponentialHistogramDataPoint negative'),
    zeroThreshold: number(source.zeroThreshold, 'OTLP ExponentialHistogramDataPoint zeroThreshold'),
    flags: unsigned32(source.flags, 'OTLP ExponentialHistogramDataPoint flags'),
    exemplars: Object.freeze(array(source.exemplars, 'OTLP ExponentialHistogramDataPoint exemplars').map(parseExemplar)),
  });
}

function parseSummaryPoint(value: unknown): OtlpSummaryPoint {
  const source = record(value, 'OTLP SummaryDataPoint');
  return Object.freeze({
    attributes: attributes(source.attributes, 'OTLP SummaryDataPoint attributes'),
    startTimeUnixNano: bigint(source.startTimeUnixNano, 'OTLP SummaryDataPoint startTimeUnixNano'),
    timeUnixNano: bigint(source.timeUnixNano, 'OTLP SummaryDataPoint timeUnixNano'),
    count: bigint(source.count, 'OTLP SummaryDataPoint count'),
    sum: number(source.sum, 'OTLP SummaryDataPoint sum'),
    quantiles: Object.freeze(array(source.quantileValues, 'OTLP SummaryDataPoint quantileValues').map((entry) => {
      const quantile = record(entry, 'OTLP ValueAtQuantile');
      return Object.freeze({
        quantile: number(quantile.quantile, 'OTLP ValueAtQuantile quantile'),
        value: number(quantile.value, 'OTLP ValueAtQuantile value'),
      });
    })),
    flags: unsigned32(source.flags, 'OTLP SummaryDataPoint flags'),
  });
}

function parseMetric(value: unknown): OtlpMetric {
  const source = record(value, 'OTLP Metric');
  const name = string(source.name, 'OTLP Metric name');
  if (!name) {throw new TypeError('OTLP Metric name must not be empty');}
  const base = { name, description: string(source.description, 'OTLP Metric description'), unit: string(source.unit, 'OTLP Metric unit') };
  const dataFields = (['gauge', 'sum', 'histogram', 'exponentialHistogram', 'summary'] as const)
    .filter((field) => source[field] !== undefined);
  if (dataFields.length !== 1) {throw new TypeError(`OTLP Metric ${JSON.stringify(name)} must contain one supported data field`);}
  switch (dataFields[0]!) {
    case 'gauge': {
      const gauge = record(source.gauge, 'OTLP Gauge');
      return Object.freeze({ ...base, data: Object.freeze({
        kind: 'gauge',
        dataPoints: Object.freeze(array(gauge.dataPoints, 'OTLP Gauge dataPoints').map(parseNumberPoint)),
      }) });
    }
    case 'sum': {
      const sum = record(source.sum, 'OTLP Sum');
      return Object.freeze({ ...base, data: Object.freeze({
        kind: 'sum',
        aggregationTemporality: enumValue(sum.aggregationTemporality, 'OTLP Sum aggregationTemporality'),
        isMonotonic: boolean(sum.isMonotonic, 'OTLP Sum isMonotonic'),
        dataPoints: Object.freeze(array(sum.dataPoints, 'OTLP Sum dataPoints').map(parseNumberPoint)),
      }) });
    }
    case 'histogram': {
      const histogram = record(source.histogram, 'OTLP Histogram');
      return Object.freeze({ ...base, data: Object.freeze({
        kind: 'histogram',
        aggregationTemporality: enumValue(histogram.aggregationTemporality, 'OTLP Histogram aggregationTemporality'),
        dataPoints: Object.freeze(array(histogram.dataPoints, 'OTLP Histogram dataPoints').map(parseHistogramPoint)),
      }) });
    }
    case 'exponentialHistogram': {
      const histogram = record(source.exponentialHistogram, 'OTLP ExponentialHistogram');
      return Object.freeze({ ...base, data: Object.freeze({
        kind: 'exponentialHistogram',
        aggregationTemporality: enumValue(histogram.aggregationTemporality, 'OTLP ExponentialHistogram aggregationTemporality'),
        dataPoints: Object.freeze(array(histogram.dataPoints, 'OTLP ExponentialHistogram dataPoints').map(parseExponentialHistogramPoint)),
      }) });
    }
    case 'summary': {
      const summary = record(source.summary, 'OTLP Summary');
      return Object.freeze({ ...base, data: Object.freeze({
        kind: 'summary',
        dataPoints: Object.freeze(array(summary.dataPoints, 'OTLP Summary dataPoints').map(parseSummaryPoint)),
      }) });
    }
  }
}

function parseScope(value: unknown): OtlpScope {
  if (value === undefined) {return Object.freeze({ name: '', version: '', attributes: Object.freeze([]), schemaUrl: '' });}
  const source = record(value, 'OTLP InstrumentationScope');
  return Object.freeze({
    name: string(source.name, 'OTLP InstrumentationScope name'),
    version: string(source.version, 'OTLP InstrumentationScope version'),
    attributes: attributes(source.attributes, 'OTLP InstrumentationScope attributes'),
    schemaUrl: string(source.schemaUrl, 'OTLP InstrumentationScope schemaUrl'),
  });
}

function parseScopeMetrics(value: unknown): OtlpScopeMetrics {
  const source = record(value, 'OTLP ScopeMetrics');
  return Object.freeze({
    scope: parseScope(source.scope),
    schemaUrl: string(source.schemaUrl, 'OTLP ScopeMetrics schemaUrl'),
    metrics: Object.freeze(array(source.metrics, 'OTLP ScopeMetrics metrics').map(parseMetric)),
  });
}

function parseResourceMetrics(value: unknown): OtlpResourceMetrics {
  const source = record(value, 'OTLP ResourceMetrics');
  const resource = source.resource === undefined ? undefined : record(source.resource, 'OTLP Resource');
  return Object.freeze({
    resourceAttributes: attributes(resource?.attributes, 'OTLP Resource attributes'),
    schemaUrl: string(source.schemaUrl, 'OTLP ResourceMetrics schemaUrl'),
    scopeMetrics: Object.freeze(array(source.scopeMetrics, 'OTLP ResourceMetrics scopeMetrics').map(parseScopeMetrics)),
  });
}

export function decodeOtlpMetricsRequestJson(bytes: Buffer): OtlpRequest {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof SyntaxError) {throw error;}
    throw new TypeError('OTLP JSON request is not valid UTF-8', { cause: error });
  }
  const request = record(raw, 'OTLP ExportMetricsServiceRequest');
  return Object.freeze({
    resourceMetrics: Object.freeze(array(request.resourceMetrics, 'OTLP ExportMetricsServiceRequest resourceMetrics')
      .map(parseResourceMetrics)),
  });
}

export type { OtlpMetricData };
