import { createHash } from 'node:crypto';
import { normalizeLabels, validateLabelName, type Label } from '../model/labels.js';
import { createMetricMetadata, METRIC_TYPES, type MetricMetadata, type MetricType } from '../model/metadata.js';
import { compilePrometheusRegex, matchesPrometheusRegex, replacePrometheusRegex } from '../util/prometheus-regex.js';

export type RelabelAction =
  | 'replace'
  | 'keep'
  | 'drop'
  | 'keepequal'
  | 'dropequal'
  | 'hashmod'
  | 'labelmap'
  | 'labeldrop'
  | 'labelkeep'
  | 'lowercase'
  | 'uppercase';

export type RelabelConfig = Readonly<{
  sourceLabels: readonly string[];
  separator: string;
  targetLabel?: string;
  regex: string;
  modulus?: number;
  replacement: string;
  action: RelabelAction;
}>;

const actions = new Set<RelabelAction>([
  'replace', 'keep', 'drop', 'keepequal', 'dropequal', 'hashmod', 'labelmap', 'labeldrop', 'labelkeep', 'lowercase', 'uppercase',
]);
const metadataLabelNames = new Set(['__type__', '__unit__', '__help__']);

export type MetricRelabelingResult = Readonly<{
  labels: readonly Label[];
  metadata: MetricMetadata | undefined;
  sourceMetadata: MetricMetadata | undefined;
}>;

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function asOptionalString(value: unknown, fallback: string, context: string): string {
  if (value === undefined) {return fallback;}
  if (typeof value !== 'string') {throw new TypeError(`${context} must be a string`);}
  return value;
}

export function parseRelabelConfigs(value: unknown, context: string): readonly RelabelConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) => parseRelabelConfig(input, `${context}[${index}]`)));
}

function parseSourceLabels(value: unknown, name: string): readonly string[] {
  const sourceValue = value ?? [];
  if (!Array.isArray(sourceValue)) {throw new TypeError(`${name}.source_labels must be a sequence`);}
  return sourceValue.map((label: unknown, index: number) => {
    if (typeof label !== 'string' || label.length === 0) {
      throw new TypeError(`${name}.source_labels[${index}] must be a non-empty string`);
    }
    return label;
  });
}

function parseRelabelAction(value: unknown, name: string): RelabelAction {
  const action = value ?? 'replace';
  if (typeof action !== 'string' || !actions.has(action as RelabelAction)) {
    throw new TypeError(`${name}.action must be a supported relabel action`);
  }
  return action as RelabelAction;
}

function validateTargetLabel(action: RelabelAction, value: unknown, name: string): void {
  const needsTarget = ['replace', 'keepequal', 'dropequal', 'hashmod', 'lowercase', 'uppercase'].includes(action);
  if (needsTarget && (typeof value !== 'string' || value.length === 0)) {
    throw new TypeError(`${name}.target_label is required for ${action}`);
  }
  if (typeof value === 'string' && value.length > 0 && (action !== 'replace' || !value.includes('$'))) {
    validateLabelName(value);
  }
}

function parseModulus(action: RelabelAction, value: unknown, name: string): number | undefined {
  if (action !== 'hashmod') {return undefined;}
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name}.modulus must be a positive safe integer for hashmod`);
  }
  return value;
}

function validateActionFields(
  action: RelabelAction,
  sourceLabels: readonly string[],
  targetLabel: unknown,
  regex: string,
  separator: string,
  replacement: string,
  modulus: unknown,
  name: string,
): void {
  if (['keepequal', 'dropequal'].includes(action)
    && (regex !== '(.*)' || separator !== ';' || replacement !== '$1' || modulus !== undefined)) {
    throw new TypeError(`${name}.${action} accepts only source_labels and target_label`);
  }
  if (['labeldrop', 'labelkeep'].includes(action)
    && (sourceLabels.length > 0 || targetLabel !== undefined || separator !== ';' || replacement !== '$1' || modulus !== undefined)) {
    throw new TypeError(`${name}.${action} accepts only regex`);
  }
  if (['lowercase', 'uppercase'].includes(action) && replacement !== '$1') {
    throw new TypeError(`${name}.replacement is not supported for ${action}`);
  }
  if (action === 'labelmap' && replacement === '') {
    throw new TypeError(
      `${name}.replacement must be a label name for labelmap`,
    );
  }
  // Prometheus 3.17 rejects static __type__ values that are not metric types.
  if (
    action === 'replace'
    && targetLabel === '__type__'
    && !replacement.includes('$')
    && replacement !== ''
    && !METRIC_TYPES.includes(replacement as MetricType)
  ) {
    throw new TypeError(
      `${name}.replacement ${JSON.stringify(replacement)} is not a metric type`,
    );
  }
}

function parseRelabelConfig(input: unknown, name: string): RelabelConfig {
  const record = asRecord(input, name);
  for (const key of Object.keys(record)) {
    if (!['source_labels', 'separator', 'target_label', 'regex', 'modulus', 'replacement', 'action'].includes(key)) {
      throw new TypeError(`${name} contains unsupported key ${JSON.stringify(key)}`);
    }
  }
  const sourceLabels = parseSourceLabels(record.source_labels, name);
  const action = parseRelabelAction(record.action, name);
  const targetLabel = record.target_label;
  validateTargetLabel(action, targetLabel, name);
  const modulus = parseModulus(action, record.modulus, name);
  const regex = asOptionalString(record.regex, '(.*)', `${name}.regex`);
  compilePrometheusRegex(regex);
  const separator = asOptionalString(record.separator, ';', `${name}.separator`);
  const replacement = asOptionalString(record.replacement, '$1', `${name}.replacement`);
  validateActionFields(action, sourceLabels, targetLabel, regex, separator, replacement, record.modulus, name);
  return Object.freeze({
    sourceLabels: Object.freeze(sourceLabels),
    separator,
    ...(typeof targetLabel === 'string' && targetLabel.length > 0 ? { targetLabel } : {}),
    regex,
    ...(modulus === undefined ? {} : { modulus }),
    replacement,
    action,
  });
}

function sourceValue(labels: ReadonlyMap<string, string>, config: RelabelConfig): string {
  return config.sourceLabels.map((name) => labels.get(name) ?? '').join(config.separator);
}

function hashmod(value: string, modulus: number): string {
  const digest = createHash('md5').update(value).digest();
  return String(digest.readBigUInt64BE(8) % BigInt(modulus));
}

type SetRelabelLabel = (name: string, value: string) => void;

function applyReplace(
  labels: Map<string, string>,
  config: RelabelConfig,
  value: string,
  setLabel: SetRelabelLabel,
): void {
  const target = replacePrometheusRegex(value, config.regex, config.targetLabel ?? '');
  const replaced = replacePrometheusRegex(value, config.regex, config.replacement);
  if (!target || replaced === undefined) {return;}
  try {
    validateLabelName(target);
  } catch {
    return;
  }
  if (replaced === '') {
    labels.delete(target);
  } else {
    setLabel(target, replaced);
  }
}

function applyLabelMap(
  labels: Map<string, string>,
  config: RelabelConfig,
  metadataLabelsAreVirtual: boolean,
  setLabel: SetRelabelLabel,
): void {
  for (const [name, value] of Array.from(labels)) {
    if (metadataLabelsAreVirtual && metadataLabelNames.has(name)) {continue;}
    const mapped = replacePrometheusRegex(name, config.regex, config.replacement);
    if (mapped === undefined) {continue;}
    if (metadataLabelsAreVirtual && metadataLabelNames.has(mapped)) {continue;}
    validateLabelName(mapped);
    setLabel(mapped, value);
  }
}

function applyLabelFilter(
  labels: Map<string, string>,
  config: RelabelConfig,
  metadataLabelsAreVirtual: boolean,
): void {
  for (const name of labels.keys()) {
    if (metadataLabelsAreVirtual && metadataLabelNames.has(name)) {continue;}
    const shouldDelete = config.action === 'labeldrop'
      ? matchesPrometheusRegex(config.regex, name)
      : !matchesPrometheusRegex(config.regex, name);
    if (shouldDelete) {labels.delete(name);}
  }
}

function applyOneRelabelConfig(
  labels: Map<string, string>,
  config: RelabelConfig,
  value: string,
  metadataLabelsAreVirtual: boolean,
  setLabel: SetRelabelLabel,
): boolean {
  switch (config.action) {
    case 'replace':
      applyReplace(labels, config, value, setLabel);
      return false;
    case 'keep':
      return !matchesPrometheusRegex(config.regex, value);
    case 'drop':
      return matchesPrometheusRegex(config.regex, value);
    case 'keepequal':
      return value !== (labels.get(config.targetLabel ?? '') ?? '');
    case 'dropequal':
      return value === (labels.get(config.targetLabel ?? '') ?? '');
    case 'hashmod':
      setLabel(config.targetLabel ?? '', hashmod(value, config.modulus ?? 1));
      return false;
    case 'labelmap':
      applyLabelMap(labels, config, metadataLabelsAreVirtual, setLabel);
      return false;
    case 'labeldrop':
    case 'labelkeep':
      applyLabelFilter(labels, config, metadataLabelsAreVirtual);
      return false;
    case 'lowercase':
      setLabel(config.targetLabel ?? '', value.toLowerCase());
      return false;
    case 'uppercase':
      setLabel(config.targetLabel ?? '', value.toUpperCase());
      return false;
  }
}

function applyRelabelConfigsToMap(
  source: readonly Label[],
  configs: readonly RelabelConfig[],
  metadataLabelsAreVirtual = false,
): Map<string, string> | undefined {
  // Like Prometheus labels.Builder, an empty value deletes the label.
  const labels = new Map(source.filter(({ value }) => value !== '').map(({ name, value }) => [name, value]));
  const setLabel = (name: string, value: string): void => {
    if (value === '' || (metadataLabelsAreVirtual && name === '__type__' && value === 'unknown')) {
      labels.delete(name);
      return;
    }
    labels.set(name, value);
  };
  for (const config of configs) {
    const value = sourceValue(labels, config);
    if (applyOneRelabelConfig(labels, config, value, metadataLabelsAreVirtual, setLabel)) {return undefined;}
  }
  return labels;
}

export function applyRelabelConfigs(
  source: readonly Label[],
  configs: readonly RelabelConfig[],
): readonly Label[] | undefined {
  if (configs.length === 0) {return normalizeLabels(source);}
  const labels = applyRelabelConfigsToMap(source, configs);
  if (!labels) {return undefined;}
  if (source.length === labels.size && source.every(({ name, value }) => labels.get(name) === value)) {
    return Object.freeze([...labels].map(([name, value]) => Object.freeze({ name, value })));
  }
  return normalizeLabels([...labels].map(([name, value]) => ({ name, value })));
}

function familySuffix(name: string, familyName: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => name === `${familyName}${suffix}`);
}

function isSeriesPartOfFamily(name: string, familyName: string, type: MetricType): boolean {
  if (!name.startsWith(familyName)) {return false;}
  if (type === 'counter' || type === 'info') {
    const suffix = type === 'counter' ? '_total' : '_info';
    const normalizedFamilyName = familyName.endsWith(suffix) ? familyName.slice(0, -suffix.length) : familyName;
    const normalizedName = name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
    return normalizedName === normalizedFamilyName;
  }
  switch (type) {
    case 'histogram':
      return familySuffix(name, familyName, ['_bucket', '_sum', '_count']);
    case 'gaugehistogram':
      return familySuffix(name, familyName, ['_bucket', '_gsum', '_gcount']);
    case 'summary':
      return familySuffix(name, familyName, ['_sum', '_count']);
    default:
      return name === familyName;
  }
}

function hasFamilySuffix(name: string, familyName: string): boolean {
  return familySuffix(name, familyName, [
    '_total', '_bucket', '_sum', '_count', '_gsum', '_gcount', '_info',
  ]);
}

export function findMetricMetadataForSample(
  sampleName: string,
  metadata: readonly MetricMetadata[],
): MetricMetadata | undefined {
  const unknownCandidates = metadata
    .filter(({ metricFamilyName, type }) => type === 'unknown' && hasFamilySuffix(sampleName, metricFamilyName))
    .sort((left, right) => right.metricFamilyName.length - left.metricFamilyName.length);
  return metadata.find(({ metricFamilyName }) => sampleName === metricFamilyName)
    ?? metadata.find(({ metricFamilyName, type }) => isSeriesPartOfFamily(sampleName, metricFamilyName, type))
    ?? unknownCandidates[0];
}

const familyNameSuffixes = [
  '_total', '_bucket', '_sum', '_count', '_gsum', '_gcount', '_info',
] as const;

function indexFamilies(
  metadata: readonly MetricMetadata[],
): Map<string, number[]> {
  const indexesByFamily = new Map<string, number[]>();
  for (let index = 0; index < metadata.length; index += 1) {
    const familyName = metadata[index]!.metricFamilyName;
    const indexes = indexesByFamily.get(familyName);
    if (indexes) {
      indexes.push(index);
    } else {
      indexesByFamily.set(familyName, [index]);
    }
  }
  return indexesByFamily;
}

// Gives the same result as findMetricMetadataForSample, but only checks the
// families a sample name can belong to and remembers each name's answer.
export function createMetricMetadataLookup(
  metadata: readonly MetricMetadata[],
): (sampleName: string) => MetricMetadata | undefined {
  // Built on first use, since many scrapes never look metadata up.
  let indexesByFamily: Map<string, number[]> | undefined;
  const results = new Map<string, MetricMetadata | undefined>();
  return (sampleName) => {
    if (results.has(sampleName)) {return results.get(sampleName);}
    indexesByFamily ??= indexFamilies(metadata);
    const candidates = new Set(indexesByFamily.get(sampleName));
    for (const suffix of familyNameSuffixes) {
      if (!sampleName.endsWith(suffix)) {continue;}
      const familyName = sampleName.slice(0, -suffix.length);
      for (const index of indexesByFamily.get(familyName) ?? []) {
        candidates.add(index);
      }
    }
    const result = candidates.size === 0
      ? undefined
      : findMetricMetadataForSample(
        sampleName,
        [...candidates]
          .sort((left, right) => left - right)
          .map((index) => metadata[index]!),
      );
    results.set(sampleName, result);
    return result;
  };
}

// Prometheus keeps target metadata under post-relabel family names when
// metric_relabel_configs are set, and only for series that were kept.
export function metricMetadataAfterRelabeling(
  namesBySourceName: ReadonlyMap<string, ReadonlySet<string>>,
  metadataFor: (sampleName: string) => MetricMetadata | undefined,
): readonly MetricMetadata[] {
  const byFamily = new Map<string, MetricMetadata>();
  for (const [preName, postNames] of namesBySourceName) {
    const source = metadataFor(preName);
    if (!source) {continue;}
    for (const postName of postNames) {
      const familyName = postRelabelFamilyName(
        preName, source.metricFamilyName, postName, source.type,
      );
      if (familyName === '') {continue;}
      byFamily.set(familyName, familyName === source.metricFamilyName
        ? source
        : createMetricMetadata({ ...source, metricFamilyName: familyName }));
    }
  }
  return Object.freeze([...byFamily.values()]);
}

function postRelabelFamilyName(
  preName: string,
  preFamilyName: string,
  postName: string,
  postType: MetricType,
): string {
  if (preFamilyName && preName === preFamilyName) {return postName;}
  if (preFamilyName && preName === postName) {return preFamilyName;}
  if (preFamilyName && preName.startsWith(preFamilyName)) {
    const suffix = preName.slice(preFamilyName.length);
    if (suffix && postName.endsWith(suffix)) {return postName.slice(0, -suffix.length);}
  }
  if (postType === 'histogram') {
    for (const suffix of ['_bucket', '_sum', '_count']) {
      if (postName.endsWith(suffix)) {return postName.slice(0, -suffix.length);}
    }
  }
  if (postType === 'gaugehistogram') {
    for (const suffix of ['_bucket', '_gsum', '_gcount']) {
      if (postName.endsWith(suffix)) {return postName.slice(0, -suffix.length);}
    }
  }
  if (postType === 'summary') {
    for (const suffix of ['_sum', '_count']) {
      if (postName.endsWith(suffix)) {return postName.slice(0, -suffix.length);}
    }
  }
  return postName;
}

function applyMetricRelabelConfigsOnce(
  source: readonly Label[],
  metadata: MetricMetadata | undefined,
  configs: readonly RelabelConfig[],
): MetricRelabelingResult | undefined {
  const sourceLabels = new Map(source.map(({ name, value }) => [name, value]));
  const preName = sourceLabels.get('__name__') ?? '';
  const labels = new Map(sourceLabels);
  for (const name of metadataLabelNames) {labels.delete(name);}
  if (metadata) {
    if (metadata.type !== 'unknown') {labels.set('__type__', metadata.type);}
    if (metadata.unit !== '') {labels.set('__unit__', metadata.unit);}
    if (metadata.help !== '') {labels.set('__help__', metadata.help);}
  }
  const relabeled = applyRelabelConfigsToMap(
    [...labels].map(([name, value]) => ({ name, value })),
    configs,
    true,
  );
  if (!relabeled) {return undefined;}

  const postName = relabeled.get('__name__') ?? '';
  const typeValue = relabeled.get('__type__') ?? '';
  const type: MetricType = METRIC_TYPES.includes(typeValue as MetricType)
    ? typeValue as MetricType
    : 'unknown';
  const unit = relabeled.get('__unit__') ?? '';
  const help = relabeled.get('__help__') ?? '';
  const outputLabels = normalizeLabels([...relabeled]
    .filter(([name]) => !metadataLabelNames.has(name))
    .map(([name, value]) => ({ name, value })));
  if (postName === '') {
    return Object.freeze({ labels: outputLabels, metadata: undefined, sourceMetadata: undefined });
  }
  const hasMetadata = metadata !== undefined || type !== 'unknown' || unit !== '' || help !== '';
  if (!hasMetadata) {
    return Object.freeze({ labels: outputLabels, metadata: undefined, sourceMetadata: undefined });
  }

  const familyName = postRelabelFamilyName(preName, metadata?.metricFamilyName ?? '', postName, type);
  if (familyName === '') {
    return Object.freeze({ labels: outputLabels, metadata: undefined, sourceMetadata: undefined });
  }
  const metadataResult = createMetricMetadata({ metricFamilyName: familyName, type, unit, help });
  const sourceFamilyName = postRelabelFamilyName(preName, '', preName, type);
  const sourceMetadata = sourceFamilyName === '' ? undefined : createMetricMetadata({
    metricFamilyName: sourceFamilyName,
    type,
    unit,
    help,
  });
  return Object.freeze({ labels: outputLabels, metadata: metadataResult, sourceMetadata });
}

export function applyMetricRelabelConfigs(
  source: readonly Label[],
  metadata: MetricMetadata | undefined,
  configs: readonly RelabelConfig[],
): MetricRelabelingResult | undefined {
  const preName = source.find(({ name }) => name === '__name__')?.value ?? '';
  const isUnknownFamilyCandidate = metadata !== undefined
    && metadata.type === 'unknown'
    && preName !== metadata.metricFamilyName
    && hasFamilySuffix(preName, metadata.metricFamilyName);
  if (!isUnknownFamilyCandidate || !metadata) {
    return applyMetricRelabelConfigsOnce(source, metadata, configs);
  }

  const candidate = applyMetricRelabelConfigsOnce(source, metadata, configs);
  if (candidate && (
    isSeriesPartOfFamily(preName, metadata.metricFamilyName, candidate.metadata?.type ?? 'unknown')
    || (metadata.help === '' && metadata.unit === '')
  )) {
    return candidate;
  }
  return applyMetricRelabelConfigsOnce(source, undefined, configs);
}
