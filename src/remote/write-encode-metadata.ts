import { findMetricMetadataForSample } from '../relabeling/index.js';
import { getLabel, type Label } from '../model/labels.js';
import { createMetricMetadata, METRIC_TYPES, type MetricMetadata, type MetricType } from '../model/metadata.js';
import { isNativeHistogramSample, type Sample } from '../model/sample.js';

export function nativeHistogramMetadataTypes(samples: readonly Sample[]): ReadonlySet<MetricType> | undefined {
  const histograms = samples.filter(isNativeHistogramSample);
  if (histograms.length === 0) {return undefined;}
  const hints = new Set(histograms.map((sample) => sample.histogram.counterResetHint));
  const hasGaugeHint = hints.has('gauge');
  const hasCounterHint = hints.has('reset') || hints.has('no-reset');
  if (hasGaugeHint && hasCounterHint) {return new Set();}
  if (hasGaugeHint) {return new Set(['gaugehistogram']);}
  if (hasCounterHint) {return new Set(['histogram']);}
  return new Set(['histogram', 'gaugehistogram']);
}

function metadataTypeAllowed(type: MetricType | undefined, histogramTypes: ReadonlySet<MetricType> | undefined): type is MetricType {
  return type !== undefined && (histogramTypes === undefined || histogramTypes.has(type));
}

function resolveMetadataType(
  labelType: MetricType | undefined,
  metadataType: MetricType | undefined,
  histogramTypes: ReadonlySet<MetricType> | undefined,
): MetricType | undefined {
  if (metadataTypeAllowed(labelType, histogramTypes)) {return labelType;}
  if (metadataTypeAllowed(metadataType, histogramTypes)) {return metadataType;}
  if (histogramTypes === undefined) {return undefined;}
  return histogramTypes.has('histogram') ? 'histogram' : 'gaugehistogram';
}

function resolveUntypedMetadata(
  type: MetricType,
  metricName: string,
  help: string,
  requireMetadata: boolean,
): Readonly<{ type: MetricType; help: string }> {
  if (!requireMetadata || type !== 'unknown') {return { type, help };}
  const inferredType = metricName.endsWith('_total') ? 'counter' : 'gauge';
  const inferredHelp = help.length === 0 ? '(type inferred from untyped)' : `${help} (type inferred from untyped)`;
  return { type: inferredType, help: inferredHelp };
}

export function metadataForOutgoingSeries(
  metadata: MetricMetadata | undefined,
  labels: readonly Label[],
  metricName: string | undefined,
  enableTypeAndUnitLabels: boolean,
  requireMetadata: boolean,
  histogramTypes?: ReadonlySet<MetricType>,
): MetricMetadata | undefined {
  if (!enableTypeAndUnitLabels && !requireMetadata) {return metadata;}
  if (!metricName) {return metadata;}
  const typeLabel = enableTypeAndUnitLabels ? getLabel(labels, '__type__') : undefined;
  const unitLabel = enableTypeAndUnitLabels ? getLabel(labels, '__unit__') : undefined;
  if (histogramTypes?.size === 0) {
    if (requireMetadata) {throw new TypeError('Remote write v2 cannot assign one metadata type to conflicting histogram reset hints');}
    return undefined;
  }
  if (!requireMetadata && !metadata && typeLabel === undefined && unitLabel === undefined) {return undefined;}
  const labelType = typeLabel !== undefined && METRIC_TYPES.includes(typeLabel as MetricType)
    ? typeLabel as MetricType
    : undefined;
  const metadataType = metadata?.type;
  const type = resolveMetadataType(labelType, metadataType, histogramTypes) ?? 'unknown';
  const { type: resolvedType, help } = resolveUntypedMetadata(type, metricName, metadata?.help ?? '', requireMetadata);
  return createMetricMetadata({
    metricFamilyName: metricName,
    type: resolvedType,
    help,
    unit: unitLabel ?? metadata?.unit ?? '',
  });
}

export function metadataIndex(entries: readonly MetricMetadata[]): ReadonlyMap<string, readonly MetricMetadata[]> {
  const indexed = new Map<string, Map<string, MetricMetadata>>();
  for (const entry of entries) {
    const variants = indexed.get(entry.metricFamilyName) ?? new Map<string, MetricMetadata>();
    variants.set(JSON.stringify([entry.type, entry.help, entry.unit]), entry);
    indexed.set(entry.metricFamilyName, variants);
  }
  return new Map([...indexed].map(([name, variants]) => [name, Object.freeze([...variants.values()])]));
}

export function isMetadataCatalogMap(
  value: readonly MetricMetadata[] | ReadonlyMap<string, readonly MetricMetadata[]>,
): value is ReadonlyMap<string, readonly MetricMetadata[]> {
  return value instanceof Map;
}

export function metadataCandidatesForSample(
  metadataByName: ReadonlyMap<string, readonly MetricMetadata[]>,
  metricName: string,
): readonly MetricMetadata[] {
  const familyNames = new Set([metricName]);
  for (const suffix of ['_total', '_bucket', '_sum', '_count', '_gsum', '_gcount', '_info']) {
    if (metricName.endsWith(suffix)) {familyNames.add(metricName.slice(0, -suffix.length));}
  }
  return Object.freeze([...familyNames]
    .flatMap((familyName) => metadataByName.get(familyName) ?? [])
    .filter((candidate) => findMetricMetadataForSample(metricName, [candidate]) === candidate));
}

export function metadataForSeriesName(
  metricName: string | undefined,
  metadataByName: ReadonlyMap<string, readonly MetricMetadata[]>,
  metadataBySeriesName: Map<string, readonly MetricMetadata[]>,
): readonly MetricMetadata[] | undefined {
  if (!metricName) {return undefined;}
  const cached = metadataBySeriesName.get(metricName);
  if (cached) {return cached;}
  const candidates = metadataCandidatesForSample(metadataByName, metricName);
  metadataBySeriesName.set(metricName, candidates);
  return candidates;
}

export function matchingMetadataForOutgoingSeries(
  candidates: readonly MetricMetadata[] | undefined,
  labels: readonly Label[],
  enableTypeAndUnitLabels: boolean,
  histogramTypes?: ReadonlySet<MetricType>,
): MetricMetadata | undefined {
  if (!candidates || candidates.length === 0) {return undefined;}
  const typeLabel = enableTypeAndUnitLabels ? getLabel(labels, '__type__') : undefined;
  const unitLabel = enableTypeAndUnitLabels ? getLabel(labels, '__unit__') : undefined;
  const matching = candidates.filter((candidate) =>
    (typeLabel === undefined || candidate.type === typeLabel)
    && (unitLabel === undefined || candidate.unit === unitLabel)
    && (histogramTypes === undefined || histogramTypes.has(candidate.type)));
  if (matching.length === 0) {return undefined;}
  if (matching.length === 1) {return matching[0];}
  const type = matching[0]!.type;
  if (matching.some((candidate) => candidate.type !== type)) {return undefined;}
  const first = matching[0]!;
  return createMetricMetadata({
    metricFamilyName: first.metricFamilyName,
    type,
    help: matching.every((candidate) => candidate.help === first.help) ? first.help : '',
    unit: matching.every((candidate) => candidate.unit === first.unit) ? first.unit : '',
  });
}

