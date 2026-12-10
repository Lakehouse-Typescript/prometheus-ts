import { type Label } from '../../model/labels.js';
import { type MetricType } from '../../model/metadata.js';
import { readField, readLengthDelimited, readSafeInt64, readString, readVarint, requireWireType, skipField, type ProtobufCursor } from '../../util/protobuf.js';
import { type RawMetric, type RawCounter, type RawSummary, type RawHistogram, maxLabelsPerMetric, type RawMetricFamily, maxMetrics } from './types.js';
import { readLabelPair, readScalar, readCounter, readSummary } from './primitives.js';
import { readHistogram } from './histogram.js';

export function protoMetricType(value: number): MetricType {
  switch (value) {
    case 0: return 'counter';
    case 1: return 'gauge';
    case 2: return 'summary';
    case 3: return 'unknown';
    case 4: return 'histogram';
    case 5: return 'gaugehistogram';
    default: throw new TypeError(`Unsupported Prometheus protobuf metric type ${value}`);
  }
}

export function readMetric(bytes: Buffer): RawMetric {
  const cursor: ProtobufCursor = { offset: 0 };
  const labels: Label[] = [];
  let timestamp: number | undefined;
  let gauge: number | undefined;
  let counter: RawCounter | undefined;
  let summary: RawSummary | undefined;
  let untyped: number | undefined;
  let histogram: RawHistogram | undefined;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      labels.push(readLabelPair(readLengthDelimited(bytes, cursor, 'Prometheus protobuf metric label')));
      if (labels.length > maxLabelsPerMetric) {throw new RangeError('Prometheus protobuf metric exceeds the label limit');}
    } else if (field.number === 2) {
      requireWireType(field, 2);
      gauge = readScalar(readLengthDelimited(bytes, cursor, 'Prometheus protobuf gauge'), 'Prometheus protobuf gauge value');
    } else if (field.number === 3) {
      requireWireType(field, 2);
      counter = readCounter(readLengthDelimited(bytes, cursor, 'Prometheus protobuf counter'));
    } else if (field.number === 4) {
      requireWireType(field, 2);
      summary = readSummary(readLengthDelimited(bytes, cursor, 'Prometheus protobuf summary'));
    } else if (field.number === 5) {
      requireWireType(field, 2);
      untyped = readScalar(readLengthDelimited(bytes, cursor, 'Prometheus protobuf untyped metric'), 'Prometheus protobuf untyped value');
    } else if (field.number === 6) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(bytes, cursor, 'Prometheus protobuf sample timestamp');
    } else if (field.number === 7) {
      requireWireType(field, 2);
      histogram = readHistogram(readLengthDelimited(bytes, cursor, 'Prometheus protobuf histogram'));
    } else {skipField(bytes, cursor, field.wireType);}
  }
  return Object.freeze({
    labels: Object.freeze(labels),
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(gauge === undefined ? {} : { gauge }),
    ...(counter === undefined ? {} : { counter }),
    ...(summary === undefined ? {} : { summary }),
    ...(untyped === undefined ? {} : { untyped }),
    ...(histogram === undefined ? {} : { histogram }),
  });
}

export function* readMetricFamilySteps(bytes: Buffer): Generator<boolean, RawMetricFamily, void> {
  const cursor: ProtobufCursor = { offset: 0 };
  let name: string | undefined;
  let help = '';
  let type = 0;
  let unit = '';
  const metrics: RawMetric[] = [];
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      name = readString(bytes, cursor, 'Prometheus protobuf metric family name');
    } else if (field.number === 2) {
      requireWireType(field, 2);
      help = readString(bytes, cursor, 'Prometheus protobuf metric family help');
    } else if (field.number === 3) {
      requireWireType(field, 0);
      const value = readVarint(bytes, cursor, 'Prometheus protobuf metric family type');
      if (value > 0xffff_ffffn) {throw new RangeError('Prometheus protobuf metric family type exceeds uint32');}
      type = Number(value);
    } else if (field.number === 4) {
      requireWireType(field, 2);
      metrics.push(readMetric(readLengthDelimited(bytes, cursor, 'Prometheus protobuf metric')));
      if (metrics.length > maxMetrics) {throw new RangeError('Prometheus protobuf scrape exceeds the metric limit');}
      if (metrics.length % 1_024 === 0) {yield true;}
    } else if (field.number === 5) {
      requireWireType(field, 2);
      unit = readString(bytes, cursor, 'Prometheus protobuf metric family unit');
    } else {skipField(bytes, cursor, field.wireType);}
  }
  if (name === undefined) {throw new TypeError('Prometheus protobuf metric family is missing its name');}
  return Object.freeze({ name, help, type: protoMetricType(type), unit, metrics: Object.freeze(metrics) });
}
