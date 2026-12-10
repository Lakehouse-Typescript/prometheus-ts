import { type Exemplar } from '../../model/exemplar.js';
import { labelsFingerprint, validateLabelNames, validateMetricName } from '../../model/labels.js';
import { createMetricMetadata, type MetricMetadata } from '../../model/metadata.js';
import { type Sample } from '../../model/sample.js';
import { readLengthDelimited, type ProtobufCursor } from '../../util/protobuf.js';
import { consumeCooperativeStepsAsync, consumeCooperativeStepsSync } from '../../util/cooperative.js';
import { type PrometheusProtoOptions, type ParsedPrometheusProto, maxMetricFamilies } from './types.js';
import { readMetricFamilySteps } from './family.js';
import { decodeMetric } from './decoding.js';

export function* recordExplicitTimestampSteps(
  samples: readonly Sample[],
  firstSample: number,
  fingerprints: Set<string>,
  work: number,
): Generator<boolean, number, void> {
  for (let index = firstSample; index < samples.length; index += 1) {
    fingerprints.add(labelsFingerprint(samples[index]!.labels));
    work += 1;
    if (work % 1_024 === 0) {yield true;}
  }
  return work;
}

export function* parsePrometheusProtoSteps(
  bytes: Uint8Array,
  options: PrometheusProtoOptions,
): Generator<boolean, ParsedPrometheusProto, void> {
  if (!Number.isSafeInteger(options.timestamp)) {throw new TypeError('Default timestamp must be safe integer milliseconds');}
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cursor: ProtobufCursor = { offset: 0 };
  const samples: Sample[] = [];
  const exemplars: Exemplar[] = [];
  const metadata: MetricMetadata[] = [];
  const explicitTimestampSeries = new Set<string>();
  let familyCount = 0;
  let work = 0;
  while (cursor.offset < source.length) {
    const familyBytes = readLengthDelimited(source, cursor, 'Prometheus protobuf metric family');
    const family = yield* readMetricFamilySteps(familyBytes);
    familyCount += 1;
    if (familyCount > maxMetricFamilies) {throw new RangeError('Prometheus protobuf scrape exceeds the metric family limit');}
    metadata.push(createMetricMetadata({
      metricFamilyName: family.name,
      type: family.type,
      help: family.help,
      unit: family.unit,
    }));
    for (const metric of family.metrics) {
      const firstSample = samples.length;
      decodeMetric(samples, exemplars, family, metric, options);
      if (metric.timestamp !== undefined) {
        work = yield* recordExplicitTimestampSteps(samples, firstSample, explicitTimestampSeries, work);
      }
      if (++work % 1_024 === 0) {yield true;}
    }
    if (familyCount % 1_024 === 0) {yield true;}
  }
  const validationScheme = options.metricNameValidationScheme ?? 'utf8';
  for (const sample of samples) {
    validateLabelNames(sample.labels, validationScheme);
    if (++work % 1_024 === 0) {yield true;}
  }
  for (const exemplar of exemplars) {
    validateLabelNames(exemplar.seriesLabels, validationScheme);
    validateLabelNames(exemplar.labels, validationScheme);
    if (++work % 1_024 === 0) {yield true;}
  }
  for (const entry of metadata) {
    validateMetricName(entry.metricFamilyName, validationScheme);
    if (++work % 1_024 === 0) {yield true;}
  }
  const explicitTimestampSeriesResult: string[] = [];
  for (const fingerprint of explicitTimestampSeries) {
    explicitTimestampSeriesResult.push(fingerprint);
    if (++work % 1_024 === 0) {yield true;}
  }
  return Object.freeze({
    samples: Object.freeze(samples),
    exemplars: Object.freeze(exemplars),
    metadata: Object.freeze(metadata),
    explicitTimestampSeries: Object.freeze(explicitTimestampSeriesResult),
  });
}

export function parsePrometheusProto(bytes: Uint8Array, options: PrometheusProtoOptions): ParsedPrometheusProto {
  return consumeCooperativeStepsSync(parsePrometheusProtoSteps(bytes, options));
}

export async function parsePrometheusProtoAsync(
  bytes: Uint8Array,
  options: PrometheusProtoOptions,
  signal?: AbortSignal,
): Promise<ParsedPrometheusProto> {
  return consumeCooperativeStepsAsync(
    parsePrometheusProtoSteps(bytes, options),
    signal,
    'Prometheus protobuf parsing was cancelled',
  );
}
