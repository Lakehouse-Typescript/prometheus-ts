import { labelsFingerprint, normalizeLabels, getLabel,
  type Label } from '../model/labels.js';
import { createNativeHistogramSample } from '../model/histogram.js';
import {
  createSample,
  isNativeHistogramSample,
  type Sample,
} from '../model/sample.js';
import {
  addMetricTypeAndUnitLabels,
  createMetricMetadata,
  METRIC_TYPES,
  type MetricMetadata,
  type MetricType,
} from '../model/metadata.js';
import type { PromQLValue, PromQLVector } from '../promql/ast.js';
import type { RecordingRule, Rule, RuleGroup } from './parser.js';
import type { MutableAlert } from './manager-types.js';
import { compareUtf8Strings } from '../util/utf8.js';

export function asRecord(labels: Readonly<Record<string, string>>): Label[] {
  return Object.entries(labels).map(([name, value]) => ({ name, value }));
}

export function mergeRecord(
  ...records: readonly Readonly<Record<string, string>>[]
): Readonly<Record<string, string>> {
  return Object.freeze(Object.assign({}, ...records));
}

function metricLabels(
  name: string,
  labels: Readonly<Record<string, string>>,
): readonly Label[] {
  return normalizeLabels([
    { name: '__name__', value: name },
    ...asRecord(labels),
  ]);
}

export function staleMetric(
  name: string,
  labels: Readonly<Record<string, string>>,
  timestamp: number,
): Sample {
  return createSample({
    labels: metricLabels(name, labels),
    timestamp,
    value: Number.NaN,
    stale: true,
  });
}

export function asVector(
  value: unknown,
  ruleName: string,
  timestamp: number,
): PromQLVector {
  if (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'scalar'
  ) {
    return {
      kind: 'vector',
      samples: [
        {
          labels: [],
          timestamp,
          value: (value as Extract<PromQLValue, { kind: 'scalar' }>).value,
        },
      ],
    };
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    !('kind' in value) ||
    value.kind !== 'vector'
  ) {
    throw new TypeError(
      `Rule ${JSON.stringify(ruleName)} must evaluate to an instant vector`,
    );
  }
  return value as PromQLVector;
}

export function ruleName(rule: Rule): string {
  return rule.kind === 'recording' ? rule.record : rule.alert;
}

// Rule groups are identified by file and name, since two files may each define a
// group with the same name.
export function ruleGroupKey(group: Pick<RuleGroup, 'file' | 'name'>): string {
  return group.file + '\u0000' + group.name;
}

export function ruleIdentity(rule: Rule): string {
  const labels = Object.entries(rule.labels).sort(([left], [right]) =>
    compareUtf8Strings(left, right),
  );
  return JSON.stringify([rule.kind, ruleName(rule), labels]);
}

export function ruleKey(groupKey: string, index: number): string {
  return groupKey + '\u0000' + index;
}

export function alertKey(
  groupKey: string, index: number, labels: Readonly<Record<string, string>>,
): string {
  return ruleKey(groupKey, index) + '\u0000' +
    labelsFingerprint(normalizeLabels(asRecord(labels)));
}

function applyLabels(
  sampleLabels: readonly Label[],
  groupLabels: Readonly<Record<string, string>>,
  ruleLabels: Readonly<Record<string, string>>,
  metricName: string,
): readonly Label[] {
  const result = new Map(
    sampleLabels
      .filter(({ name }) => name !== '__name__')
      .map(({ name, value }) => [name, value]),
  );
  for (const [name, value] of Object.entries(groupLabels)) {
    result.set(name, value);
  }
  for (const [name, value] of Object.entries(ruleLabels)) {
    result.set(name, value);
  }
  result.set('__name__', metricName);
  return normalizeLabels([...result].map(([name, value]) => ({ name, value })));
}

export function makeRecordingSamples(
  rule: RecordingRule,
  group: RuleGroup,
  vector: PromQLVector,
  timestamp: number,
  enableTypeAndUnitLabels: boolean,
  autoRecordingMetadata: boolean,
): Readonly<{ samples: Sample[]; metadata: MetricMetadata[] }> {
  if (group.limit > 0 && vector.samples.length > group.limit) {
    throw new RangeError(
      'Rule ' +
        `${rule.record}` +
        ' produced ' +
        `${vector.samples.length}` +
        ' series, above the group limit ' +
        `${group.limit}`,
    );
  }
  const samples: Sample[] = [];
  const metadata: MetricMetadata[] = [];
  for (const sample of vector.samples) {
    const metricMetadata = recordingSampleMetadata(
      rule,
      sample,
      enableTypeAndUnitLabels,
      autoRecordingMetadata,
    );
    let labels = applyLabels(
      sample.labels,
      group.labels,
      rule.labels,
      rule.record,
    );
    if (enableTypeAndUnitLabels && metricMetadata) {
      labels = addMetricTypeAndUnitLabels(labels, metricMetadata);
    }
    samples.push(
      isNativeHistogramSample(sample)
        ? createNativeHistogramSample({
            labels,
            timestamp,
            histogram: sample.histogram,
          })
        : createSample({ labels, timestamp, value: sample.value }),
    );
    if (metricMetadata) {
      metadata.push(metricMetadata);
    }
  }
  return { samples, metadata };
}

function sampleTypeCompatible(
  type: MetricType | undefined,
  nativeHistogram: boolean,
): type is MetricType {
  if (type === undefined || type === 'unknown') {
    return false;
  }
  return !nativeHistogram || type === 'histogram' || type === 'gaugehistogram';
}

function preservedRecordingType(
  sample: PromQLVector['samples'][number],
  enabled: boolean,
  preservesSchema: boolean,
): MetricType | undefined {
  if (!enabled || !preservesSchema) {
    return undefined;
  }
  const value = getLabel(sample.labels, '__type__');
  if (
    value === undefined ||
    !METRIC_TYPES.includes(value as MetricType) ||
    value === 'unknown'
  ) {
    return undefined;
  }
  return value as MetricType;
}

function suffixRecordingType(
  sourceName: string | undefined,
  preservesSchema: boolean,
  nativeHistogram: boolean,
): MetricType | undefined {
  if (!preservesSchema || nativeHistogram || !sourceName) {
    return undefined;
  }
  if (sourceName.endsWith('_total')) {
    return 'counter';
  }
  if (sourceName.endsWith('_bucket')) {
    return 'histogram';
  }
  if (sourceName.endsWith('_info')) {
    return 'info';
  }
  return undefined;
}

function inferredRecordingType(
  sample: PromQLVector['samples'][number],
  configuredType: MetricType | undefined,
  preservedType: MetricType | undefined,
  suffixType: MetricType | undefined,
): MetricType {
  const nativeHistogram = isNativeHistogramSample(sample);
  if (sampleTypeCompatible(configuredType, nativeHistogram)) {
    return configuredType;
  }
  if (sampleTypeCompatible(preservedType, nativeHistogram)) {
    return preservedType;
  }
  if (sampleTypeCompatible(suffixType, nativeHistogram)) {
    return suffixType;
  }
  if (isNativeHistogramSample(sample)) {
    return sample.histogram.counterResetHint === 'gauge'
      ? 'gaugehistogram'
      : 'histogram';
  }
  return 'gauge';
}

function recordingSampleMetadata(
  rule: RecordingRule,
  sample: PromQLVector['samples'][number],
  enableTypeAndUnitLabels: boolean,
  autoRecordingMetadata: boolean,
): MetricMetadata | undefined {
  const configured = rule.metadata;
  if (!autoRecordingMetadata) {
    if (configured === undefined) {
      return undefined;
    }
    return createMetricMetadata({
      metricFamilyName: rule.record,
      type: configured.type ?? 'unknown',
      help: configured.help ?? '',
      unit: configured.unit ?? '',
    });
  }

  const nativeHistogram = isNativeHistogramSample(sample);
  const sourceMetricName = getLabel(sample.labels, '__name__');
  const preservesSchema =
    rule.preservesSchema && sourceMetricName !== undefined;
  const preservedType = preservedRecordingType(
    sample,
    enableTypeAndUnitLabels,
    preservesSchema,
  );
  const suffixType = suffixRecordingType(
    sourceMetricName,
    preservesSchema,
    nativeHistogram,
  );
  const type = inferredRecordingType(
    sample,
    configured?.type,
    preservedType,
    suffixType,
  );

  const preservedUnit =
    enableTypeAndUnitLabels && preservesSchema
      ? getLabel(sample.labels, '__unit__')
      : undefined;
  return createMetricMetadata({
    metricFamilyName: rule.record,
    type,
    help: configured?.help ?? '',
    unit: configured?.unit ?? preservedUnit ?? '',
  });
}

export function alertSeries(alert: MutableAlert, timestamp: number): Sample[] {
  const alertLabels = { ...alert.labels, alertstate: alert.state };
  return [
    createSample({
      labels: metricLabels('ALERTS', alertLabels),
      timestamp,
      value: 1,
    }),
    createSample({
      labels: metricLabels('ALERTS_FOR_STATE', alert.labels),
      timestamp,
      value: alert.activeAt / 1_000,
    }),
  ];
}
