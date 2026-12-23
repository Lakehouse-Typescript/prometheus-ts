import type { Exemplar } from '../model/exemplar.js';
import { labelsFingerprint, normalizeLabels } from '../model/labels.js';
import {
  createMetricMetadata,
  type MetricMetadata,
  type MetricType,
} from '../model/metadata.js';
import { createSample, type Sample } from '../model/sample.js';
import type { OtlpConfig } from '../config/index.js';
import {
  attributeValue,
  labelName,
  timestampMilliseconds,
  type OtlpResourceLabels,
} from './translate-common.js';
import { processMetricPoints } from './translate-metric-points.js';
import { parseOtlpInput } from './errors.js';
import type {
  OtlpAttribute,
  OtlpMetric,
  OtlpRequest,
  OtlpResourceMetrics,
  OtlpScope,
  OtlpTranslationResult,
} from './types.js';

function attributeMap(
  attributes: readonly OtlpAttribute[],
): ReadonlyMap<string, string> {
  return new Map(
    attributes.map((attribute) => [
      attribute.key,
      attributeValue(attribute.value),
    ]),
  );
}

function escapeUnderscores(name: string): string {
  return name
    .replaceAll(/[^a-zA-Z0-9_:]+/gu, '_')
    .replace(/_+/gu, '_')
    .replace(/^[0-9]/u, '_$&');
}

function translateMetricName(name: string, config: OtlpConfig): string {
  return config.translationStrategy === 'UnderscoreEscapingWithSuffixes' ||
    config.translationStrategy === 'UnderscoreEscapingWithoutSuffixes'
    ? escapeUnderscores(name)
    : name;
}

function translateUnit(unit: string, config: OtlpConfig): string {
  const standard: Readonly<Record<string, string>> = {
    d: 'days',
    s: 'seconds',
    ms: 'milliseconds',
    us: 'microseconds',
    ns: 'nanoseconds',
    min: 'minutes',
    h: 'hours',
    m: 'meters',
    By: 'bytes',
    kBy: 'kilobytes',
    KBy: 'kilobytes',
    MBy: 'megabytes',
    GBy: 'gigabytes',
    TBy: 'terabytes',
    KiBy: 'kibibytes',
    MiBy: 'mebibytes',
    GiBy: 'gibibytes',
    TiBy: 'tebibytes',
    V: 'volts',
    A: 'amperes',
    J: 'joules',
    W: 'watts',
    g: 'grams',
    Hz: 'hertz',
    Cel: 'celsius',
    '%': 'percent',
  };
  if (!unit || unit === '1') {
    return '';
  }
  const [rawMain, rawPer] = unit.split('/', 2);
  const mainUnit =
    rawMain && !/[{}]/u.test(rawMain.trim())
      ? (standard[rawMain.trim()] ?? rawMain.trim())
      : '';
  const perUnits: Readonly<Record<string, string>> = {
    s: 'second',
    m: 'minute',
    h: 'hour',
    d: 'day',
    w: 'week',
    mo: 'month',
    y: 'year',
  };
  const perUnit =
    rawPer && !/[{}]/u.test(rawPer.trim())
      ? (perUnits[rawPer.trim()] ?? rawPer.trim())
      : '';
  let translated = [mainUnit, perUnit && `per_${perUnit}`]
    .filter(Boolean)
    .join('_');
  if (
    config.translationStrategy === 'UnderscoreEscapingWithSuffixes' ||
    config.translationStrategy === 'UnderscoreEscapingWithoutSuffixes'
  ) {
    translated = escapeUnderscores(translated).replace(/^_|_$/gu, '');
  }
  return translated;
}

function appendSuffix(name: string, suffix: string): string {
  if (!suffix) {
    return name;
  }
  if (!name) {return suffix;}
  if (name === suffix || name.endsWith(`_${suffix}`)) {return name;}
  return `${name}_${suffix}`;
}

function appendMetricUnit(
  name: string,
  unit: string,
  escapeName: boolean,
): string {
  if (!unit) {return name;}
  const perIndex = unit.indexOf('_per_');
  let main = unit;
  let per = '';
  if (perIndex >= 0) {
    main = unit.slice(0, perIndex);
    per = unit.slice(perIndex + 1);
  } else if (unit.startsWith('per_')) {
    main = '';
    per = unit;
  }
  const hasMain = escapeName
    ? name.split('_').includes(main)
    : name.endsWith(main);
  let result = main && !hasMain ? appendSuffix(name, main) : name;
  if (per) {result = appendSuffix(result, per);}
  return result;
}

function translatedMetricNames(
  metric: OtlpMetric,
  config: OtlpConfig,
): Readonly<{
  familyName: string;
  metricName: string;
  metricType: MetricType;
}> {
  let base = translateMetricName(metric.name, config);
  let type: MetricType;
  if (metric.data.kind === 'sum') {
    type = metric.data.isMonotonic ? 'counter' : 'gauge';
  } else if (
    metric.data.kind === 'histogram' ||
    metric.data.kind === 'exponentialHistogram'
  ) {
    type = 'histogram';
  } else if (metric.data.kind === 'summary') {
    type = 'summary';
  } else {
    type = 'gauge';
  }
  const strategyAddsSuffixes =
    config.translationStrategy === 'UnderscoreEscapingWithSuffixes' ||
    config.translationStrategy === 'NoUTF8EscapingWithSuffixes';
  const escapeName =
    config.translationStrategy === 'UnderscoreEscapingWithSuffixes';
  let typeSuffix = '';
  if (strategyAddsSuffixes && type === 'counter') {
    typeSuffix = 'total';
  } else if (strategyAddsSuffixes && type === 'gauge' && metric.unit === '1') {
    typeSuffix = 'ratio';
  }
  if (typeSuffix) {
    if (escapeName) {
      base = base.split('_').filter((token) => token !== typeSuffix).join('_');
    } else if (
      base.endsWith(typeSuffix) && base.length > typeSuffix.length + 1
    ) {
      base = base.slice(0, -typeSuffix.length - 1);
    }
  }
  const unit = strategyAddsSuffixes ? translateUnit(metric.unit, config) : '';
  const familyName = appendMetricUnit(base, unit, escapeName);
  const fullMetricName = appendSuffix(familyName, typeSuffix);
  return Object.freeze({
    familyName: typeSuffix === 'ratio' ? fullMetricName : familyName,
    metricName: fullMetricName,
    metricType: type,
  });
}

function translateResourceAttributes(
  resource: OtlpResourceMetrics,
  config: OtlpConfig,
): Readonly<{
  labels: OtlpResourceLabels;
  targetInfoLabels: ReadonlyMap<string, string> | undefined;
}> {
  const attributes = attributeMap(resource.resourceAttributes);
  const serviceName = attributes.get('service.name');
  const serviceNamespace = attributes.get('service.namespace');
  const serviceInstanceId = attributes.get('service.instance.id');
  const identify = new Map<string, string>();
  if (serviceName) {
    identify.set(
      'job',
      serviceNamespace ? `${serviceNamespace}/${serviceName}` : serviceName,
    );
  }
  if (serviceInstanceId) {
    identify.set('instance', serviceInstanceId);
  }
  const promoted = new Map<string, string>();
  // As in Prometheus, target_info carries every resource attribute, promoted
  // ones included, and the identifying ones only when asked to keep them.
  const targetInfo = new Map<string, string>();
  let nonIdentifyingAttributes = 0;
  const specific = new Set(config.promoteResourceAttributes);
  const ignored = new Set(config.ignoreResourceAttributes);
  for (const [name, value] of attributes) {
    const isIdentifying =
      name === 'service.name' ||
      name === 'service.namespace' ||
      name === 'service.instance.id';
    if (!isIdentifying) {
      nonIdentifyingAttributes += 1;
    }
    if (
      config.promoteAllResourceAttributes
        ? !ignored.has(name)
        : specific.has(name)
    ) {
      promoted.set(labelName(name, config), value);
    }
    if (!isIdentifying || config.keepIdentifyingResourceAttributes) {
      targetInfo.set(labelName(name, config), value);
    }
  }
  for (const [name, value] of identify) {
    targetInfo.set(name, value);
  }
  // With only job and instance to offer, target_info is not useful.
  const emitTargetInfo = attributes.size > 0 &&
    (nonIdentifyingAttributes > 0 || config.keepIdentifyingResourceAttributes);
  return Object.freeze({
    labels: { promoted, identifying: identify },
    targetInfoLabels: emitTargetInfo ? targetInfo : undefined,
  });
}

function translateScopeAttributes(
  scope: OtlpScope,
  config: OtlpConfig,
): ReadonlyMap<string, string> {
  if (!config.promoteScopeMetadata) {
    return new Map();
  }
  const labels = new Map<string, string>();
  if (scope.name) {
    labels.set('otel_scope_name', scope.name);
  }
  if (scope.version) {
    labels.set('otel_scope_version', scope.version);
  }
  if (scope.schemaUrl) {
    labels.set('otel_scope_schema_url', scope.schemaUrl);
  }
  for (const attribute of scope.attributes) {
    labels.set(
      labelName(`otel_scope_${attribute.key}`, config),
      attributeValue(attribute.value),
    );
  }
  return labels;
}

function metadataFor(
  names: Readonly<{ familyName: string; metricType: MetricType }>,
  metric: OtlpMetric,
): MetricMetadata {
  return createMetricMetadata({
    metricFamilyName: names.familyName,
    type: names.metricType,
    help: metric.description,
    unit: metric.unit,
  });
}

function addMetadata(
  output: Map<string, MetricMetadata>,
  names: Readonly<{ familyName: string; metricType: MetricType }>,
  metric: OtlpMetric,
): void {
  const entry = metadataFor(names, metric);
  output.set(
    JSON.stringify([
      entry.metricFamilyName,
      entry.type,
      entry.help,
      entry.unit,
    ]),
    entry,
  );
}

function addTargetInfo(
  output: Sample[],
  metadata: Map<string, MetricMetadata>,
  resource: OtlpResourceMetrics,
  latestTime: bigint,
  config: OtlpConfig,
): void {
  const { targetInfoLabels } = translateResourceAttributes(resource, config);
  if (!targetInfoLabels) {
    return;
  }
  const job = targetInfoLabels.get('job');
  const instance = targetInfoLabels.get('instance');
  if (!job && !instance) {
    return;
  }
  const labels = new Map<string, string>([['__name__', 'target_info']]);
  for (const [name, value] of targetInfoLabels) {
    labels.set(name, value);
  }
  // Prometheus records target_info as a gauge and gives it no __type__ or
  // __unit__ labels.
  const entry = createMetricMetadata({
    metricFamilyName: 'target_info',
    type: 'gauge',
    help: 'Target metadata',
    unit: '',
  });
  const outputLabels = parseOtlpInput(() =>
    normalizeLabels([...labels].map(([name, value]) => ({ name, value }))),
  );
  const timestamp = parseOtlpInput(() =>
    timestampMilliseconds(latestTime, 'OTLP target_info timestamp'),
  );
  output.push(createSample({ labels: outputLabels, timestamp, value: 1 }));
  metadata.set(
    JSON.stringify([
      entry.metricFamilyName,
      entry.type,
      entry.help,
      entry.unit,
    ]),
    entry,
  );
}

function latestResourceTimestamp(resource: OtlpResourceMetrics): bigint {
  let latest = 0n;
  for (const scope of resource.scopeMetrics) {
    for (const metric of scope.metrics) {
      for (const point of metric.data.dataPoints) {
        if (point.timeUnixNano > latest) {
          latest = point.timeUnixNano;
        }
      }
    }
  }
  return latest;
}

function processMetric(
  metric: OtlpMetric,
  resourceLabels: OtlpResourceLabels,
  scopeLabels: ReadonlyMap<string, string>,
  config: OtlpConfig,
  options: Readonly<{
    getPointRejection?: ((point: object) => string | undefined) | undefined;
    enableNativeDeltaIngestion: boolean;
    enableTypeAndUnitLabels: boolean;
  }>,
  output: Readonly<{
    samples: Sample[];
    exemplars: Exemplar[];
    metadata: Map<string, MetricMetadata>;
    rejectedMessages: string[];
  }>,
): number {
  const names = translatedMetricNames(metric, config);
  const data = metric.data;
  const isNativeDelta =
    options.enableNativeDeltaIngestion &&
    (data.kind === 'sum' ||
      data.kind === 'histogram' ||
      data.kind === 'exponentialHistogram') &&
    data.aggregationTemporality === 1;
  const effectiveNames = isNativeDelta
    ? { ...names, metricType: 'unknown' as const }
    : names;
  const pointMetadata = metadataFor(effectiveNames, metric);
  addMetadata(output.metadata, effectiveNames, metric);
  return processMetricPoints(metric, names, pointMetadata, {
    resourceLabels,
    scopeLabels,
    config,
    ...(options.getPointRejection === undefined
      ? {}
      : { getPointRejection: options.getPointRejection }),
    enableNativeDeltaIngestion: options.enableNativeDeltaIngestion,
    enableTypeAndUnitLabels: options.enableTypeAndUnitLabels,
    samples: output.samples,
    exemplars: output.exemplars,
    rejectedMessages: output.rejectedMessages,
  });
}

export function translateOtlpMetrics(
  request: OtlpRequest,
  config: OtlpConfig,
  getPointRejection?: (point: object) => string | undefined,
  enableNativeDeltaIngestion = false,
  enableTypeAndUnitLabels = false,
): OtlpTranslationResult {
  const samples: Sample[] = [];
  const exemplars: Exemplar[] = [];
  const metadata = new Map<string, MetricMetadata>();
  const rejectedMessages: string[] = [];
  let rejectedDataPoints = 0;
  const options = {
    getPointRejection,
    enableNativeDeltaIngestion,
    enableTypeAndUnitLabels,
  };
  const output = { samples, exemplars, metadata, rejectedMessages };

  for (const resource of request.resourceMetrics) {
    const translatedResource = translateResourceAttributes(resource, config);
    const latestTime = latestResourceTimestamp(resource);
    if (latestTime > 0n) {
      addTargetInfo(
        samples,
        metadata,
        resource,
        latestTime,
        config,
      );
    }
    for (const scope of resource.scopeMetrics) {
      const scopeLabels = translateScopeAttributes(scope.scope, config);
      for (const metric of scope.metrics) {
        rejectedDataPoints += processMetric(
          metric,
          translatedResource.labels,
          scopeLabels,
          config,
          options,
          output,
        );
      }
    }
  }

  const uniqueSamples = new Map<string, Sample>();
  for (const sample of samples) {
    const key = `${labelsFingerprint(sample.labels)}:${sample.timestamp}`;
    uniqueSamples.set(key, sample);
  }
  return Object.freeze({
    samples: Object.freeze([...uniqueSamples.values()]),
    exemplars: Object.freeze(exemplars),
    metadata: Object.freeze([...metadata.values()]),
    rejectedDataPoints,
    warnings: Object.freeze(rejectedMessages),
  });
}
