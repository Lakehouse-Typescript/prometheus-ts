import {
  CUSTOM_BUCKET_SCHEMA,
  nativeHistogramBuckets,
  type NativeHistogramSample,
} from '../model/histogram.js';
import {
  compareLabelSets,
  labelsFingerprint,
  normalizeLabels,
  type Label,
  type LabelMatcher,
} from '../model/labels.js';
import {
  formatPrometheusFloat,
  isNativeHistogramSample,
  type Sample,
} from '../model/sample.js';
import type { Exemplar } from '../model/exemplar.js';
import type { MetricMetadata } from '../model/metadata.js';
import { parsePromQL } from '../promql/parser.js';
import {
  encodeOpenMetrics2,
  OPENMETRICS2_CONTENT_TYPE,
} from './openmetrics2-encode.js';
import {
  negotiateFederationFormat,
  type FederationFormat,
} from './federation-negotiation.js';

type FederationType = 'UNTYPED' | 'HISTOGRAM' | 'GAUGE_HISTOGRAM';

type FederationMetric = Readonly<{
  name: string;
  type: FederationType;
  sample: Sample;
  labels: readonly Label[];
  exemplars: readonly Exemplar[];
}>;

type FederationFamily = Readonly<{
  name: string;
  type: FederationType;
  metrics: readonly FederationMetric[];
}>;

type ProtoTextField =
  | Readonly<{ name: string; value: string; nested?: undefined }>
  | Readonly<{
      name: string;
      nested: readonly ProtoTextField[];
      value?: undefined;
    }>;

const protoContentTypes: Readonly<
  Record<
    Exclude<FederationFormat, 'text' | 'openmetrics2' | 'openmetrics2-rc'>,
    string
  >
> = Object.freeze({
  'proto-delimited':
    'application/vnd.google.protobuf;proto=' +
    'io.prometheus.client.MetricFamily;enco' +
    'ding=delimited',
  'proto-text':
    'application/vnd.google.protobuf;proto=' +
    'io.prometheus.client.MetricFamily;enco' +
    'ding=text',
  'proto-compact':
    'application/vnd.google.protobuf;proto=' +
    'io.prometheus.client.MetricFamily;enco' +
    'ding=compact-text',
});

const textContentType = 'text/plain; version=0.0.4; charset=utf-8';
const legacyMetricName = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/u;
const legacyLabelName = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;

export function parseFederationMatcherSets(
  parameters: URLSearchParams,
  allowUnquotedUTF8Names = false,
): readonly (readonly LabelMatcher[])[] {
  const selectors = parameters.getAll('match[]');
  if (selectors.length === 0) {
    throw new TypeError('At least one match[] parameter is required');
  }
  return Object.freeze(
    selectors.map((selector) => {
      const expression = parsePromQL(selector, { allowUnquotedUTF8Names });
      if (
        expression.kind !== 'selector' ||
        expression.rangeMs !== undefined ||
        expression.offsetMs !== 0 ||
        expression.offsetExpression !== undefined ||
        expression.at !== undefined
      ) {
        throw new TypeError(
          `Expected a label selector, received ${JSON.stringify(selector)}`,
        );
      }
      return expression.matchers;
    }),
  );
}

function metricName(sample: Sample): string | undefined {
  return sample.labels.find((label) => label.name === '__name__')?.value;
}

function federationLabels(
  sample: Sample,
  externalLabels: Readonly<Record<string, string>>,
): readonly Label[] {
  const labels = new Map(
    sample.labels
      .filter(({ name, value }) => name !== '__name__' && value.length > 0)
      .map(({ name, value }) => [name, value]),
  );
  const globals = Object.entries(externalLabels).filter(
    ([name]) => name !== '__name__',
  );
  if (!globals.some(([name]) => name === 'instance')) {
    globals.push(['instance', '']);
  }
  for (const [name, value] of globals) {
    if (!labels.has(name)) {
      labels.set(name, value);
    }
  }
  return normalizeLabels([...labels].map(([name, value]) => ({ name, value })));
}

function typeOf(sample: Sample): FederationType {
  if (!isNativeHistogramSample(sample)) {
    return 'UNTYPED';
  }
  return sample.histogram.counterResetHint === 'gauge'
    ? 'GAUGE_HISTOGRAM'
    : 'HISTOGRAM';
}

function familiesFor(
  samples: readonly Sample[],
  exemplars: readonly Exemplar[],
  externalLabels: Readonly<Record<string, string>>,
): readonly FederationFamily[] {
  const exemplarGroups = new Map<string, Exemplar[]>();
  for (const exemplar of exemplars) {
    const key = labelsFingerprint(exemplar.seriesLabels);
    const group = exemplarGroups.get(key) ?? [];
    group.push(exemplar);
    exemplarGroups.set(key, group);
  }
  const groups = new Map<
    string,
    { name: string; type: FederationType; metrics: FederationMetric[] }
  >();
  for (const sample of samples) {
    if (sample.stale) {
      continue;
    }
    const name = metricName(sample);
    if (!name) {
      continue;
    }
    const type = typeOf(sample);
    const key = JSON.stringify([name, type]);
    const group = groups.get(key) ?? { name, type, metrics: [] };
    const selectedExemplars = isNativeHistogramSample(sample)
      ? (exemplarGroups.get(labelsFingerprint(sample.labels)) ?? []).filter(
          (exemplar) => exemplar.timestamp <= sample.timestamp,
        )
      : [];
    group.metrics.push(
      Object.freeze({
        name,
        type,
        sample,
        labels: federationLabels(sample, externalLabels),
        exemplars: Object.freeze(selectedExemplars),
      }),
    );
    groups.set(key, group);
  }
  return Object.freeze(
    [...groups.values()]
      .map((group) =>
        Object.freeze({
          name: group.name,
          type: group.type,
          metrics: Object.freeze(
            group.metrics.sort((left, right) =>
              compareLabelSets(left.labels, right.labels),
            ),
          ),
        }),
      )
      .sort(
        (left, right) =>
          left.name.localeCompare(right.name) ||
          left.type.localeCompare(right.type),
      ),
  );
}

function varint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  if (remaining < 0n) {
    remaining = BigInt.asUintN(64, remaining);
  }
  const bytes: number[] = [];
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function tag(field: number, wireType: number): Buffer {
  return varint((field << 3) | wireType);
}

function varintField(field: number, value: number | bigint): Buffer {
  return Buffer.concat([tag(field, 0), varint(value)]);
}

function bytesField(field: number, value: Buffer): Buffer {
  return Buffer.concat([tag(field, 2), varint(value.length), value]);
}

function stringField(field: number, value: string): Buffer {
  return bytesField(field, Buffer.from(value, 'utf8'));
}

function doubleField(field: number, value: number): Buffer {
  const encoded = Buffer.allocUnsafe(8);
  encoded.writeDoubleLE(value);
  return Buffer.concat([tag(field, 1), encoded]);
}

function zigZag(value: bigint): bigint {
  return (value << 1n) ^ (value >> 63n);
}

function labelPairMessage(label: Label): Buffer {
  return Buffer.concat([
    stringField(1, label.name),
    stringField(2, label.value),
  ]);
}

function spanMessage(
  span: Readonly<{ offset: number; length: number }>,
): Buffer {
  return Buffer.concat([
    varintField(1, zigZag(BigInt(span.offset))),
    varintField(2, span.length),
  ]);
}

function countString(count: bigint | number): string {
  return typeof count === 'bigint'
    ? count.toString()
    : formatPrometheusFloat(count);
}

function classicHistogramBuckets(
  sample: NativeHistogramSample,
): readonly Readonly<{ bound: number; count: bigint | number }>[] {
  const histogram = sample.histogram;
  const countsByIndex = new Map(
    nativeHistogramBuckets(histogram)
      .filter((bucket) => bucket.side === 'custom')
      .map((bucket) => [bucket.index, bucket.count]),
  );
  const result: { bound: number; count: bigint | number }[] = [];
  let cumulative: bigint | number =
    histogram.representation === 'integer' ? 0n : 0;
  for (let index = 0; index < histogram.customValues.length; index += 1) {
    const count = countsByIndex.get(index);
    if (count !== undefined) {
      cumulative =
        typeof cumulative === 'bigint'
          ? cumulative + BigInt(count)
          : cumulative + Number(count);
    }
    result.push({ bound: histogram.customValues[index]!, count: cumulative });
  }
  return Object.freeze(result);
}

function classicHistogramCount(sample: NativeHistogramSample): bigint | number {
  const histogram = sample.histogram;
  if (histogram.representation === 'integer') {
    return histogram.count;
  }
  // PromQL computes a float histogram's count apart from its buckets, so
  // rounding can leave it marginally below their sum. The +Inf bucket is the
  // count, so use the bucket sum then to keep the buckets cumulative.
  let bucketTotal = 0;
  for (const bucket of nativeHistogramBuckets(histogram)) {
    if (bucket.side === 'custom') {
      bucketTotal += Number(bucket.count);
    }
  }
  return bucketTotal > histogram.count ? bucketTotal : histogram.count;
}

function exemplarTimestampMessage(timestampMs: number): Buffer {
  const seconds = Math.floor(timestampMs / 1_000);
  const nanos = (timestampMs - seconds * 1_000) * 1_000_000;
  return Buffer.concat([varintField(1, seconds), varintField(2, nanos)]);
}

function exemplarMessage(exemplar: Exemplar): Buffer {
  return Buffer.concat([
    ...exemplar.labels.map((label) => bytesField(1, labelPairMessage(label))),
    doubleField(2, exemplar.value),
    bytesField(3, exemplarTimestampMessage(exemplar.timestamp)),
  ]);
}

function nativeHistogramMessage(
  sample: NativeHistogramSample,
  exemplars: readonly Exemplar[],
): Buffer {
  const histogram = sample.histogram;
  if (histogram.schema === CUSTOM_BUCKET_SCHEMA) {
    const buckets = classicHistogramBuckets(sample);
    const totalCount = classicHistogramCount(sample);
    return Buffer.concat([
      typeof totalCount === 'bigint'
        ? varintField(1, totalCount)
        : doubleField(4, totalCount),
      doubleField(2, histogram.sum),
      ...buckets
        .map((bucket) =>
          Buffer.concat([
            typeof bucket.count === 'bigint'
              ? varintField(1, bucket.count)
              : doubleField(4, bucket.count),
            doubleField(2, bucket.bound),
          ]),
        )
        .map((bucket) => bytesField(3, bucket)),
    ]);
  }
  const parts: Buffer[] = [
    histogram.representation === 'integer'
      ? varintField(1, histogram.count)
      : doubleField(4, histogram.count),
    doubleField(2, histogram.sum),
    varintField(5, zigZag(BigInt(histogram.schema))),
    doubleField(6, histogram.zeroThreshold),
    histogram.representation === 'integer'
      ? varintField(7, histogram.zeroCount)
      : doubleField(8, histogram.zeroCount),
  ];
  for (const span of histogram.negativeSpans) {
    parts.push(bytesField(9, spanMessage(span)));
  }
  if (histogram.representation === 'integer') {
    for (const delta of histogram.negativeDeltas) {
      parts.push(varintField(10, zigZag(delta)));
    }
  } else {
    for (const count of histogram.negativeCounts) {
      parts.push(doubleField(11, count));
    }
  }
  for (const span of histogram.positiveSpans) {
    parts.push(bytesField(12, spanMessage(span)));
  }
  if (histogram.representation === 'integer') {
    for (const delta of histogram.positiveDeltas) {
      parts.push(varintField(13, zigZag(delta)));
    }
  } else {
    for (const count of histogram.positiveCounts) {
      parts.push(doubleField(14, count));
    }
  }
  for (const exemplar of exemplars) {
    parts.push(bytesField(16, exemplarMessage(exemplar)));
  }
  return Buffer.concat(parts);
}

function metricMessage(metric: FederationMetric): Buffer {
  const fields: Buffer[] = metric.labels.map((label) =>
    bytesField(1, labelPairMessage(label)),
  );
  fields.push(varintField(6, metric.sample.timestamp));
  if (isNativeHistogramSample(metric.sample)) {
    fields.push(
      bytesField(7, nativeHistogramMessage(metric.sample, metric.exemplars)),
    );
  } else {
    fields.push(bytesField(5, doubleField(1, metric.sample.value)));
  }
  return Buffer.concat(fields);
}

function metricFamilyMessage(family: FederationFamily): Buffer {
  let typeNumber = 5;
  if (family.type === 'UNTYPED') {
    typeNumber = 3;
  } else if (family.type === 'HISTOGRAM') {
    typeNumber = 4;
  }
  return Buffer.concat([
    stringField(1, family.name),
    varintField(3, typeNumber),
    ...family.metrics.map((metric) => bytesField(4, metricMessage(metric))),
  ]);
}

function encodeDelimited(families: readonly FederationFamily[]): Buffer {
  const frames: Buffer[] = [];
  for (const family of families) {
    const message = metricFamilyMessage(family);
    frames.push(varint(message.length), message);
  }
  return Buffer.concat(frames);
}

function protoNumber(value: number): string {
  if (Number.isNaN(value)) {
    return 'nan';
  }
  if (value === Number.POSITIVE_INFINITY) {
    return 'inf';
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return '-inf';
  }
  if (Object.is(value, -0)) {
    return '-0';
  }
  return String(value);
}

function textScalar(name: string, value: string): ProtoTextField {
  return Object.freeze({ name, value });
}

function textNested(
  name: string,
  nested: readonly ProtoTextField[],
): ProtoTextField {
  return Object.freeze({ name, nested });
}

function spanText(
  span: Readonly<{ offset: number; length: number }>,
): readonly ProtoTextField[] {
  return [
    textScalar('offset', String(span.offset)),
    textScalar('length', String(span.length)),
  ];
}

function exemplarText(exemplar: Exemplar): readonly ProtoTextField[] {
  const seconds = Math.floor(exemplar.timestamp / 1_000);
  const nanos = (exemplar.timestamp - seconds * 1_000) * 1_000_000;
  return [
    ...exemplar.labels.map((label) =>
      textNested('label', [
        textScalar('name', JSON.stringify(label.name)),
        textScalar('value', JSON.stringify(label.value)),
      ]),
    ),
    textScalar('value', protoNumber(exemplar.value)),
    textNested('timestamp', [
      textScalar('seconds', String(seconds)),
      textScalar('nanos', String(nanos)),
    ]),
  ];
}

function histogramText(
  sample: NativeHistogramSample,
  exemplars: readonly Exemplar[],
): readonly ProtoTextField[] {
  const histogram = sample.histogram;
  if (histogram.schema === CUSTOM_BUCKET_SCHEMA) {
    const buckets = classicHistogramBuckets(sample);
    const totalCount = classicHistogramCount(sample);
    return [
      textScalar(
        typeof totalCount === 'bigint' ? 'sample_count' : 'sample_count_float',
        countString(totalCount),
      ),
      textScalar('sample_sum', protoNumber(histogram.sum)),
      ...buckets.map((bucket) =>
        textNested('bucket', [
          textScalar(
            typeof bucket.count === 'bigint'
              ? 'cumulative_count'
              : 'cumulative_count_float',
            countString(bucket.count),
          ),
          textScalar('upper_bound', protoNumber(bucket.bound)),
        ]),
      ),
    ];
  }
  const fields: ProtoTextField[] = [
    textScalar(
      histogram.representation === 'integer'
        ? 'sample_count'
        : 'sample_count_float',
      countString(histogram.count),
    ),
    textScalar('sample_sum', protoNumber(histogram.sum)),
    textScalar('schema', String(histogram.schema)),
    textScalar('zero_threshold', protoNumber(histogram.zeroThreshold)),
    textScalar(
      histogram.representation === 'integer'
        ? 'zero_count'
        : 'zero_count_float',
      countString(histogram.zeroCount),
    ),
  ];
  for (const span of histogram.negativeSpans) {
    fields.push(textNested('negative_span', spanText(span)));
  }
  if (histogram.representation === 'integer') {
    for (const delta of histogram.negativeDeltas) {
      fields.push(textScalar('negative_delta', delta.toString()));
    }
  } else {
    for (const count of histogram.negativeCounts) {
      fields.push(textScalar('negative_count', protoNumber(count)));
    }
  }
  for (const span of histogram.positiveSpans) {
    fields.push(textNested('positive_span', spanText(span)));
  }
  if (histogram.representation === 'integer') {
    for (const delta of histogram.positiveDeltas) {
      fields.push(textScalar('positive_delta', delta.toString()));
    }
  } else {
    for (const count of histogram.positiveCounts) {
      fields.push(textScalar('positive_count', protoNumber(count)));
    }
  }
  for (const exemplar of exemplars) {
    fields.push(textNested('exemplars', exemplarText(exemplar)));
  }
  return fields;
}

function renderProtoTextFields(
  fields: readonly ProtoTextField[],
  compact: boolean,
  indent = 0,
): string {
  return fields
    .map((field) => {
      const prefix = compact ? '' : ' '.repeat(indent);
      if (field.nested !== undefined) {
        if (compact) {
          return (
            `${field.name}` +
            ' { ' +
            `${renderProtoTextFields(field.nested, true)}` +
            ' }'
          );
        }
        return (
          `${prefix}` +
          `${field.name}` +
          ' {\n' +
          `${renderProtoTextFields(field.nested, false, indent + 2)}` +
          '\n' +
          `${prefix}` +
          '}'
        );
      }
      return `${prefix}${field.name}: ${field.value}`;
    })
    .join(compact ? ' ' : '\n');
}

function metricText(metric: FederationMetric): readonly ProtoTextField[] {
  const fields: ProtoTextField[] = metric.labels.map((label) =>
    textNested('label', [
      textScalar('name', JSON.stringify(label.name)),
      textScalar('value', JSON.stringify(label.value)),
    ]),
  );
  fields.push(textScalar('timestamp_ms', String(metric.sample.timestamp)));
  if (isNativeHistogramSample(metric.sample)) {
    fields.push(
      textNested('histogram', histogramText(metric.sample, metric.exemplars)),
    );
  } else {
    fields.push(
      textNested('untyped', [
        textScalar('value', protoNumber(metric.sample.value)),
      ]),
    );
  }
  return fields;
}

function familyText(family: FederationFamily, compact: boolean): string {
  const fields: ProtoTextField[] = [
    textScalar('name', JSON.stringify(family.name)),
    textScalar('type', family.type),
    ...family.metrics.map((metric) => textNested('metric', metricText(metric))),
  ];
  return renderProtoTextFields(fields, compact);
}

function escapeLabelValue(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n');
}

function quotedTextName(name: string): string {
  return `"${escapeLabelValue(name)}"`;
}

function encodedMetricName(name: string): string {
  return legacyMetricName.test(name) ? name : quotedTextName(name);
}

function encodedLabelName(name: string): string {
  return legacyLabelName.test(name) ? name : quotedTextName(name);
}

function textLabels(labels: readonly Label[]): string {
  return `{${labels
    .map(
      ({ name, value }) =>
        `${encodedLabelName(name)}="${escapeLabelValue(value)}"`,
    )
    .join(',')}}`;
}

function textSample(
  name: string,
  labels: readonly Label[],
  value: string,
  timestamp: number,
): string {
  if (legacyMetricName.test(name)) {
    return `${name}${textLabels(labels)} ${value} ${timestamp}`;
  }
  const labelSet = textLabels(labels).slice(1, -1);
  const metricAndLabels = labelSet
    ? `${quotedTextName(name)},${labelSet}`
    : quotedTextName(name);
  return `{${metricAndLabels}} ${value} ${timestamp}`;
}

function customHistogramText(
  metric: FederationMetric,
  sample: NativeHistogramSample,
): readonly string[] {
  const buckets = classicHistogramBuckets(sample);
  const totalCount = classicHistogramCount(sample);
  const lines = buckets.map((bucket) => {
    const labels = normalizeLabels([
      ...metric.labels.filter(({ name }) => name !== 'le'),
      { name: 'le', value: formatPrometheusFloat(bucket.bound) },
    ]);
    return textSample(
      `${metric.name}_bucket`,
      labels,
      countString(bucket.count),
      sample.timestamp,
    );
  });
  const baseLabels = metric.labels.filter(({ name }) => name !== 'le');
  const overflowLabels = normalizeLabels([
    ...baseLabels,
    { name: 'le', value: '+Inf' },
  ]);
  lines.push(
    textSample(
      `${metric.name}_bucket`,
      overflowLabels,
      countString(totalCount),
      sample.timestamp,
    ),
  );
  lines.push(
    textSample(
      `${metric.name}_sum`,
      baseLabels,
      formatPrometheusFloat(sample.histogram.sum),
      sample.timestamp,
    ),
  );
  lines.push(
    textSample(
      `${metric.name}_count`,
      baseLabels,
      countString(totalCount),
      sample.timestamp,
    ),
  );
  return lines;
}

function encodeText(families: readonly FederationFamily[]): Buffer {
  const lines: string[] = [];
  for (const family of families) {
    let typeName = 'histogram';
    if (family.type === 'UNTYPED') {
      typeName = 'untyped';
    } else if (family.type === 'GAUGE_HISTOGRAM') {
      typeName = 'gaugehistogram';
    }
    lines.push(`# TYPE ${encodedMetricName(family.name)} ${typeName}`);
    for (const metric of family.metrics) {
      if (isNativeHistogramSample(metric.sample)) {
        if (metric.sample.histogram.schema !== CUSTOM_BUCKET_SCHEMA) {
          continue;
        }
        for (const line of customHistogramText(metric, metric.sample)) {
          lines.push(line);
        }
        continue;
      }
      lines.push(
        textSample(
          metric.name,
          metric.labels,
          formatPrometheusFloat(metric.sample.value),
          metric.sample.timestamp,
        ),
      );
    }
  }
  return Buffer.from(lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
}

export function renderFederationResponse(
  samples: readonly Sample[],
  exemplars: readonly Exemplar[],
  externalLabels: Readonly<Record<string, string>>,
  acceptHeader: string | undefined,
  enableOpenMetrics2 = false,
  metadata: readonly MetricMetadata[] = [],
): Readonly<{ contentType: string; body: Buffer }> {
  const format = negotiateFederationFormat(acceptHeader, enableOpenMetrics2);
  if (format === 'openmetrics2' || format === 'openmetrics2-rc') {
    const contentType =
      format === 'openmetrics2'
        ? OPENMETRICS2_CONTENT_TYPE
        : OPENMETRICS2_CONTENT_TYPE.replace(
            'version=2.0.0',
            'version=2.0.0-rc',
          );
    return Object.freeze({
      contentType,
      body: Buffer.from(
        encodeOpenMetrics2({ samples, exemplars, externalLabels, metadata }),
        'utf8',
      ),
    });
  }
  const families = familiesFor(samples, exemplars, externalLabels);
  const contentType =
    format === 'text' ? textContentType : protoContentTypes[format];
  let body: Buffer;
  if (format === 'text') {
    body = encodeText(families);
  } else if (format === 'proto-delimited') {
    body = encodeDelimited(families);
  } else {
    body = Buffer.from(
      families
        .map((family) => familyText(family, format === 'proto-compact'))
        .filter(Boolean)
        .join('\n'),
      'utf8',
    );
  }
  return Object.freeze({ contentType, body });
}

export function collectFederationExemplars(
  exemplars: readonly Exemplar[],
): readonly Exemplar[] {
  const unique = new Map<string, Exemplar>();
  for (const exemplar of exemplars) {
    const key = JSON.stringify([
      labelsFingerprint(exemplar.seriesLabels),
      exemplar.timestamp,
      labelsFingerprint(exemplar.labels),
      formatPrometheusFloat(exemplar.value),
    ]);
    unique.set(key, exemplar);
  }
  return Object.freeze([...unique.values()]);
}
