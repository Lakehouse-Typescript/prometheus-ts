import {
  readField,
  readLengthDelimited,
  readVarint,
  skipField,
  type ProtobufCursor,
} from '../util/protobuf.js';
import type {
  OtlpAttribute,
  OtlpExemplar,
  OtlpHistogramPoint,
  OtlpMetric,
  OtlpMetricData,
  OtlpNumberPoint,
  OtlpRequest,
  OtlpResourceMetrics,
  OtlpScope,
  OtlpScopeMetrics,
  OtlpSummaryPoint,
  OtlpExponentialHistogramPoint,
} from './types.js';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

type ProtoValue = bigint | Buffer;
type ProtoFields = ReadonlyMap<number, readonly Readonly<{ wireType: number; value: ProtoValue }>[]>;

function parseFields(bytes: Buffer, context: string): ProtoFields {
  const fields = new Map<number, { wireType: number; value: ProtoValue }[]>();
  const cursor: ProtobufCursor = { offset: 0 };
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    let value: ProtoValue;
    switch (field.wireType) {
      case 0:
        value = readVarint(bytes, cursor, `${context} field ${field.number}`);
        break;
      case 1:
        if (cursor.offset + 8 > bytes.length) {throw new TypeError(`Truncated ${context} fixed64 field`);}
        value = bytes.subarray(cursor.offset, cursor.offset + 8);
        cursor.offset += 8;
        break;
      case 2:
        value = readLengthDelimited(bytes, cursor, `${context} field ${field.number}`);
        break;
      case 5:
        if (cursor.offset + 4 > bytes.length) {throw new TypeError(`Truncated ${context} fixed32 field`);}
        value = bytes.subarray(cursor.offset, cursor.offset + 4);
        cursor.offset += 4;
        break;
      default:
        skipField(bytes, cursor, field.wireType);
        continue;
    }
    const values = fields.get(field.number) ?? [];
    values.push({ wireType: field.wireType, value });
    fields.set(field.number, values);
  }
  return fields;
}

function values(fields: ProtoFields, number: number): readonly Readonly<{ wireType: number; value: ProtoValue }>[] {
  return fields.get(number) ?? [];
}

function first(fields: ProtoFields, number: number): Readonly<{ wireType: number; value: ProtoValue }> | undefined {
  return values(fields, number)[0];
}

function fieldBytes(fields: ProtoFields, number: number, context: string): readonly Buffer[] {
  return values(fields, number).map((entry) => {
    if (entry.wireType !== 2 || !Buffer.isBuffer(entry.value)) {throw new TypeError(`${context} must be length-delimited`);}
    return entry.value;
  });
}

function stringField(fields: ProtoFields, number: number, context: string, fallback = ''): string {
  const entry = first(fields, number);
  if (!entry) {return fallback;}
  if (entry.wireType !== 2 || !Buffer.isBuffer(entry.value)) {throw new TypeError(`${context} must be a string`);}
  try {
    return utf8Decoder.decode(entry.value);
  } catch (error) {
    throw new TypeError(`${context} is not valid UTF-8`, { cause: error });
  }
}

function varintField(fields: ProtoFields, number: number, context: string, fallback = 0n): bigint {
  const entry = first(fields, number);
  if (!entry) {return fallback;}
  if (entry.wireType !== 0 || typeof entry.value !== 'bigint') {throw new TypeError(`${context} must use varint encoding`);}
  return entry.value;
}

function uint32Field(fields: ProtoFields, number: number, context: string, fallback = 0): number {
  const value = varintField(fields, number, context, BigInt(fallback));
  if (value > 0xffff_ffffn) {throw new RangeError(`${context} exceeds uint32`);}
  return Number(value);
}

function int32Field(fields: ProtoFields, number: number, context: string, fallback = 0): number {
  return Number(BigInt.asIntN(32, varintField(fields, number, context, BigInt(fallback))));
}

function fixed64Field(fields: ProtoFields, number: number, context: string, fallback = 0n): bigint {
  const entry = first(fields, number);
  if (!entry) {return fallback;}
  if (entry.wireType !== 1 || !Buffer.isBuffer(entry.value)) {throw new TypeError(`${context} must use fixed64 encoding`);}
  return entry.value.readBigUInt64LE(0);
}

function doubleField(fields: ProtoFields, number: number, context: string, fallback = 0): number {
  const entry = first(fields, number);
  if (!entry) {return fallback;}
  if (entry.wireType !== 1 || !Buffer.isBuffer(entry.value)) {throw new TypeError(`${context} must use fixed64 encoding`);}
  return entry.value.readDoubleLE(0);
}

function signedIntegerField(fields: ProtoFields, number: number, context: string): bigint {
  const entry = first(fields, number)!;
  if (entry.wireType === 1 && Buffer.isBuffer(entry.value)) {return BigInt.asIntN(64, entry.value.readBigUInt64LE(0));}
  if (entry.wireType === 0 && typeof entry.value === 'bigint') {return BigInt.asIntN(64, entry.value);}
  throw new TypeError(`${context} must use fixed64 or varint encoding`);
}

function sint32Field(fields: ProtoFields, number: number, context: string, fallback = 0): number {
  const value = varintField(fields, number, context, BigInt(fallback));
  const decoded = Number((value >> 1n) ^ (-(value & 1n)));
  if (!Number.isInteger(decoded) || decoded < -0x8000_0000 || decoded > 0x7fff_ffff) {
    throw new RangeError(`${context} exceeds sint32`);
  }
  return decoded;
}

function packedFixed64(fields: ProtoFields, number: number, context: string): readonly bigint[] {
  const result: bigint[] = [];
  for (const entry of values(fields, number)) {
    if (entry.wireType === 1 && Buffer.isBuffer(entry.value)) {
      result.push(entry.value.readBigUInt64LE(0));
      continue;
    }
    if (entry.wireType !== 2 || !Buffer.isBuffer(entry.value) || entry.value.length % 8 !== 0) {
      throw new TypeError(`${context} must contain fixed64 values`);
    }
    for (let offset = 0; offset < entry.value.length; offset += 8) {result.push(entry.value.readBigUInt64LE(offset));}
  }
  return Object.freeze(result);
}

function packedVarints(fields: ProtoFields, number: number, context: string): readonly bigint[] {
  const result: bigint[] = [];
  for (const entry of values(fields, number)) {
    if (entry.wireType === 0 && typeof entry.value === 'bigint') {
      result.push(entry.value);
      continue;
    }
    if (entry.wireType !== 2 || !Buffer.isBuffer(entry.value)) {throw new TypeError(`${context} must contain varints`);}
    const cursor: ProtobufCursor = { offset: 0 };
    while (cursor.offset < entry.value.length) {result.push(readVarint(entry.value, cursor, context));}
  }
  return Object.freeze(result);
}

function packedDoubles(fields: ProtoFields, number: number, context: string): readonly number[] {
  const result: number[] = [];
  for (const entry of values(fields, number)) {
    if (entry.wireType === 1 && Buffer.isBuffer(entry.value)) {
      result.push(entry.value.readDoubleLE(0));
      continue;
    }
    if (entry.wireType !== 2 || !Buffer.isBuffer(entry.value) || entry.value.length % 8 !== 0) {
      throw new TypeError(`${context} must contain doubles`);
    }
    for (let offset = 0; offset < entry.value.length; offset += 8) {result.push(entry.value.readDoubleLE(offset));}
  }
  return Object.freeze(result);
}

function parseAnyValue(bytes: Buffer): unknown {
  const fields = parseFields(bytes, 'OTLP AnyValue');
  const selected = ([1, 2, 3, 4, 5, 6, 7] as const).map((number) => [number, first(fields, number)] as const)
    .find(([, entry]) => entry !== undefined);
  if (!selected) {return null;}
  const [number, selectedEntry] = selected;
  const entry = selectedEntry!;
  switch (number) {
    case 1: {
      if (!Buffer.isBuffer(entry.value)) {throw new TypeError('OTLP AnyValue string must be length-delimited');}
      return utf8Decoder.decode(entry.value);
    }
    case 2:
      if (typeof entry.value !== 'bigint') {throw new TypeError('OTLP AnyValue bool must be a varint');}
      return entry.value !== 0n;
    case 3:
      if (typeof entry.value !== 'bigint') {throw new TypeError('OTLP AnyValue int must be a varint');}
      return BigInt.asIntN(64, entry.value).toString();
    case 4:
      if (!Buffer.isBuffer(entry.value)) {throw new TypeError('OTLP AnyValue double must use fixed64 encoding');}
      return entry.value.readDoubleLE(0);
    case 5: {
      if (!Buffer.isBuffer(entry.value)) {throw new TypeError('OTLP AnyValue array must be length-delimited');}
      const arrayFields = parseFields(entry.value, 'OTLP ArrayValue');
      return Object.freeze(fieldBytes(arrayFields, 1, 'OTLP ArrayValue entry').map(parseAnyValue));
    }
    case 6: {
      if (!Buffer.isBuffer(entry.value)) {throw new TypeError('OTLP AnyValue kvlist must be length-delimited');}
      const listFields = parseFields(entry.value, 'OTLP KeyValueList');
      return Object.freeze(fieldBytes(listFields, 1, 'OTLP KeyValueList entry').map((item) => {
        const pair = parseFields(item, 'OTLP KeyValue');
        return Object.freeze({ key: stringField(pair, 1, 'OTLP KeyValue key'), value: first(pair, 2)
          ? parseAnyValue(fieldBytes(pair, 2, 'OTLP KeyValue value')[0]!)
          : null });
      }));
    }
    case 7:
      if (!Buffer.isBuffer(entry.value)) {throw new TypeError('OTLP AnyValue bytes must be length-delimited');}
      return entry.value.toString('base64');
  }
}

function parseAttributes(bytes: readonly Buffer[], context: string): readonly OtlpAttribute[] {
  const seen = new Set<string>();
  return Object.freeze(bytes.map((item) => {
    const fields = parseFields(item, context);
    const key = stringField(fields, 1, `${context} key`);
    if (!key) {throw new TypeError(`${context} key must not be empty`);}
    if (seen.has(key)) {throw new TypeError(`${context} contains duplicate key ${JSON.stringify(key)}`);}
    seen.add(key);
    const valueBytes = fieldBytes(fields, 2, `${context} value`)[0];
    return Object.freeze({ key, value: valueBytes === undefined ? null : parseAnyValue(valueBytes) });
  }));
}

function parseProtoExemplar(bytes: Buffer): OtlpExemplar {
  const fields = parseFields(bytes, 'OTLP Exemplar');
  let valueField: number | undefined;
  if (first(fields, 3)) {
    valueField = doubleField(fields, 3, 'OTLP exemplar as_double');
  } else if (first(fields, 6)) {
    valueField = Number(signedIntegerField(fields, 6, 'OTLP exemplar as_int'));
  }
  const spanId = fieldBytes(fields, 4, 'OTLP exemplar span_id')[0]?.toString('hex');
  const traceId = fieldBytes(fields, 5, 'OTLP exemplar trace_id')[0]?.toString('hex');
  if (spanId !== undefined && spanId.length !== 16) {throw new TypeError('OTLP exemplar span_id must contain 8 bytes');}
  if (traceId !== undefined && traceId.length !== 32) {throw new TypeError('OTLP exemplar trace_id must contain 16 bytes');}
  return Object.freeze({
    attributes: parseAttributes(fieldBytes(fields, 7, 'OTLP exemplar filtered_attributes'), 'OTLP exemplar attribute'),
    timeUnixNano: fixed64Field(fields, 2, 'OTLP exemplar time_unix_nano'),
    ...(valueField === undefined ? {} : { value: valueField }),
    ...(spanId === undefined ? {} : { spanId }),
    ...(traceId === undefined ? {} : { traceId }),
  });
}

function parseNumberPoint(bytes: Buffer): OtlpNumberPoint {
  const fields = parseFields(bytes, 'OTLP NumberDataPoint');
  let value: number | undefined;
  if (first(fields, 4)) {
    value = doubleField(fields, 4, 'OTLP NumberDataPoint as_double');
  } else if (first(fields, 6)) {
    value = Number(signedIntegerField(fields, 6, 'OTLP NumberDataPoint as_int'));
  }
  return Object.freeze({
    attributes: parseAttributes(fieldBytes(fields, 7, 'OTLP NumberDataPoint attributes'), 'OTLP NumberDataPoint attribute'),
    startTimeUnixNano: fixed64Field(fields, 2, 'OTLP NumberDataPoint start_time_unix_nano'),
    timeUnixNano: fixed64Field(fields, 3, 'OTLP NumberDataPoint time_unix_nano'),
    flags: uint32Field(fields, 8, 'OTLP NumberDataPoint flags'),
    exemplars: Object.freeze(fieldBytes(fields, 5, 'OTLP NumberDataPoint exemplars').map(parseProtoExemplar)),
    ...(value === undefined ? {} : { value }),
  });
}

function parseHistogramPoint(bytes: Buffer): OtlpHistogramPoint {
  const fields = parseFields(bytes, 'OTLP HistogramDataPoint');
  return Object.freeze({
    attributes: parseAttributes(fieldBytes(fields, 9, 'OTLP HistogramDataPoint attributes'), 'OTLP HistogramDataPoint attribute'),
    startTimeUnixNano: fixed64Field(fields, 2, 'OTLP HistogramDataPoint start_time_unix_nano'),
    timeUnixNano: fixed64Field(fields, 3, 'OTLP HistogramDataPoint time_unix_nano'),
    count: fixed64Field(fields, 4, 'OTLP HistogramDataPoint count'),
    ...(first(fields, 5) === undefined
      ? {}
      : { sum: doubleField(fields, 5, 'OTLP HistogramDataPoint sum') }),
    bucketCounts: packedFixed64(fields, 6, 'OTLP HistogramDataPoint bucket_counts'),
    explicitBounds: packedDoubles(fields, 7, 'OTLP HistogramDataPoint explicit_bounds'),
    flags: uint32Field(fields, 10, 'OTLP HistogramDataPoint flags'),
    exemplars: Object.freeze(fieldBytes(fields, 8, 'OTLP HistogramDataPoint exemplars').map(parseProtoExemplar)),
  });
}

function parseExponentialBuckets(bytes: Buffer, context: string): Readonly<{ offset: number; bucketCounts: readonly bigint[] }> {
  const fields = parseFields(bytes, context);
  const encodedOffset = varintField(fields, 1, `${context} offset`);
  const offset = Number((encodedOffset >> 1n) ^ (-(encodedOffset & 1n)));
  if (offset < -0x8000_0000 || offset > 0x7fff_ffff) {throw new RangeError(`${context} offset exceeds sint32`);}
  return Object.freeze({ offset, bucketCounts: packedVarints(fields, 2, `${context} bucket_counts`) });
}

function parseExponentialHistogramPoint(bytes: Buffer): OtlpExponentialHistogramPoint {
  const fields = parseFields(bytes, 'OTLP ExponentialHistogramDataPoint');
  const positiveBytes = fieldBytes(fields, 8, 'OTLP ExponentialHistogramDataPoint positive')[0];
  const negativeBytes = fieldBytes(fields, 9, 'OTLP ExponentialHistogramDataPoint negative')[0];
  return Object.freeze({
    attributes: parseAttributes(fieldBytes(fields, 1, 'OTLP ExponentialHistogramDataPoint attributes'), 'OTLP ExponentialHistogramDataPoint attribute'),
    startTimeUnixNano: fixed64Field(fields, 2, 'OTLP ExponentialHistogramDataPoint start_time_unix_nano'),
    timeUnixNano: fixed64Field(fields, 3, 'OTLP ExponentialHistogramDataPoint time_unix_nano'),
    count: fixed64Field(fields, 4, 'OTLP ExponentialHistogramDataPoint count'),
    sum: doubleField(fields, 5, 'OTLP ExponentialHistogramDataPoint sum'),
    scale: sint32Field(fields, 6, 'OTLP ExponentialHistogramDataPoint scale'),
    zeroCount: fixed64Field(fields, 7, 'OTLP ExponentialHistogramDataPoint zero_count'),
    positive: positiveBytes === undefined ? Object.freeze({ offset: 0, bucketCounts: Object.freeze([]) }) : parseExponentialBuckets(positiveBytes, 'OTLP positive buckets'),
    negative: negativeBytes === undefined ? Object.freeze({ offset: 0, bucketCounts: Object.freeze([]) }) : parseExponentialBuckets(negativeBytes, 'OTLP negative buckets'),
    zeroThreshold: doubleField(fields, 14, 'OTLP ExponentialHistogramDataPoint zero_threshold'),
    flags: uint32Field(fields, 10, 'OTLP ExponentialHistogramDataPoint flags'),
    exemplars: Object.freeze(fieldBytes(fields, 11, 'OTLP ExponentialHistogramDataPoint exemplars').map(parseProtoExemplar)),
  });
}

function parseSummaryPoint(bytes: Buffer): OtlpSummaryPoint {
  const fields = parseFields(bytes, 'OTLP SummaryDataPoint');
  return Object.freeze({
    attributes: parseAttributes(fieldBytes(fields, 7, 'OTLP SummaryDataPoint attributes'), 'OTLP SummaryDataPoint attribute'),
    startTimeUnixNano: fixed64Field(fields, 2, 'OTLP SummaryDataPoint start_time_unix_nano'),
    timeUnixNano: fixed64Field(fields, 3, 'OTLP SummaryDataPoint time_unix_nano'),
    count: fixed64Field(fields, 4, 'OTLP SummaryDataPoint count'),
    sum: doubleField(fields, 5, 'OTLP SummaryDataPoint sum'),
    quantiles: Object.freeze(fieldBytes(fields, 6, 'OTLP SummaryDataPoint quantile_values').map((item) => {
      const quantile = parseFields(item, 'OTLP ValueAtQuantile');
      return Object.freeze({
        quantile: doubleField(quantile, 1, 'OTLP ValueAtQuantile quantile'),
        value: doubleField(quantile, 2, 'OTLP ValueAtQuantile value'),
      });
    })),
    flags: uint32Field(fields, 8, 'OTLP SummaryDataPoint flags'),
  });
}

function parseMetric(bytes: Buffer): OtlpMetric {
  const fields = parseFields(bytes, 'OTLP Metric');
  const name = stringField(fields, 1, 'OTLP Metric name');
  if (!name) {throw new TypeError('OTLP Metric name must not be empty');}
  const description = stringField(fields, 2, 'OTLP Metric description');
  const unit = stringField(fields, 3, 'OTLP Metric unit');
  const gaugeBytes = fieldBytes(fields, 5, 'OTLP Metric gauge')[0];
  if (gaugeBytes) {
    const gauge = parseFields(gaugeBytes, 'OTLP Gauge');
    return Object.freeze({
      name,
      description,
      unit,
      data: Object.freeze({
        kind: 'gauge',
        dataPoints: Object.freeze(fieldBytes(gauge, 1, 'OTLP Gauge data_points').map(parseNumberPoint)),
      }),
    });
  }
  const sumBytes = fieldBytes(fields, 7, 'OTLP Metric sum')[0];
  if (sumBytes) {
    const sum = parseFields(sumBytes, 'OTLP Sum');
    return Object.freeze({
      name,
      description,
      unit,
      data: Object.freeze({
        kind: 'sum',
        aggregationTemporality: int32Field(sum, 2, 'OTLP Sum aggregation_temporality'),
        isMonotonic: varintField(sum, 3, 'OTLP Sum is_monotonic') !== 0n,
        dataPoints: Object.freeze(fieldBytes(sum, 1, 'OTLP Sum data_points').map(parseNumberPoint)),
      }),
    });
  }
  const histogramBytes = fieldBytes(fields, 9, 'OTLP Metric histogram')[0];
  if (histogramBytes) {
    const histogram = parseFields(histogramBytes, 'OTLP Histogram');
    return Object.freeze({
      name,
      description,
      unit,
      data: Object.freeze({
        kind: 'histogram',
        aggregationTemporality: int32Field(histogram, 2, 'OTLP Histogram aggregation_temporality'),
        dataPoints: Object.freeze(fieldBytes(histogram, 1, 'OTLP Histogram data_points').map(parseHistogramPoint)),
      }),
    });
  }
  const exponentialBytes = fieldBytes(fields, 10, 'OTLP Metric exponential_histogram')[0];
  if (exponentialBytes) {
    const histogram = parseFields(exponentialBytes, 'OTLP ExponentialHistogram');
    return Object.freeze({
      name,
      description,
      unit,
      data: Object.freeze({
        kind: 'exponentialHistogram',
        aggregationTemporality: int32Field(histogram, 2, 'OTLP ExponentialHistogram aggregation_temporality'),
        dataPoints: Object.freeze(fieldBytes(histogram, 1, 'OTLP ExponentialHistogram data_points').map(parseExponentialHistogramPoint)),
      }),
    });
  }
  const summaryBytes = fieldBytes(fields, 11, 'OTLP Metric summary')[0];
  if (summaryBytes) {
    const summary = parseFields(summaryBytes, 'OTLP Summary');
    return Object.freeze({
      name,
      description,
      unit,
      data: Object.freeze({
        kind: 'summary',
        dataPoints: Object.freeze(fieldBytes(summary, 1, 'OTLP Summary data_points').map(parseSummaryPoint)),
      }),
    });
  }
  throw new TypeError(`OTLP Metric ${JSON.stringify(name)} has no supported data field`);
}

function parseScope(bytes: Buffer): OtlpScope {
  const fields = parseFields(bytes, 'OTLP InstrumentationScope');
  const fourthField = first(fields, 4);
  if (fourthField?.wireType === 0) {
    uint32Field(
      fields, 4, 'OTLP InstrumentationScope dropped_attributes_count',
    );
  }
  return Object.freeze({
    name: stringField(fields, 1, 'OTLP InstrumentationScope name'),
    version: stringField(fields, 2, 'OTLP InstrumentationScope version'),
    attributes: parseAttributes(fieldBytes(fields, 3, 'OTLP InstrumentationScope attributes'), 'OTLP InstrumentationScope attribute'),
    schemaUrl: fourthField?.wireType === 2
      ? stringField(fields, 4, 'OTLP InstrumentationScope schema_url') : '',
  });
}

function parseScopeMetrics(bytes: Buffer): OtlpScopeMetrics {
  const fields = parseFields(bytes, 'OTLP ScopeMetrics');
  const scopeBytes = fieldBytes(fields, 1, 'OTLP ScopeMetrics scope')[0];
  return Object.freeze({
    scope: scopeBytes === undefined
      ? Object.freeze({ name: '', version: '', attributes: Object.freeze([]), schemaUrl: '' })
      : parseScope(scopeBytes),
    schemaUrl: stringField(fields, 3, 'OTLP ScopeMetrics schema_url'),
    metrics: Object.freeze(fieldBytes(fields, 2, 'OTLP ScopeMetrics metrics').map(parseMetric)),
  });
}

function parseResourceMetrics(bytes: Buffer): OtlpResourceMetrics {
  const fields = parseFields(bytes, 'OTLP ResourceMetrics');
  const resourceBytes = fieldBytes(fields, 1, 'OTLP ResourceMetrics resource')[0];
  const resourceAttributes = resourceBytes === undefined
    ? Object.freeze([])
    : parseAttributes(fieldBytes(parseFields(resourceBytes, 'OTLP Resource'), 1, 'OTLP Resource attributes'), 'OTLP Resource attribute');
  return Object.freeze({
    resourceAttributes,
    schemaUrl: stringField(fields, 3, 'OTLP ResourceMetrics schema_url'),
    scopeMetrics: Object.freeze(fieldBytes(fields, 2, 'OTLP ResourceMetrics scope_metrics').map(parseScopeMetrics)),
  });
}

export function decodeOtlpMetricsRequestProtobuf(bytes: Buffer): OtlpRequest {
  const fields = parseFields(bytes, 'OTLP ExportMetricsServiceRequest');
  return Object.freeze({
    resourceMetrics: Object.freeze(fieldBytes(fields, 1, 'OTLP ExportMetricsServiceRequest resource_metrics').map(parseResourceMetrics)),
  });
}

export type { OtlpMetricData };
