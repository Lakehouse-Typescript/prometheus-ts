import { type MetricNameValidationScheme } from "../model/labels.js";
import { type ScrapeProtocol, type MetricNameEscapingScheme, supportedScrapeProtocols, openMetrics2ScrapeProtocols } from './config-discovery-types.js';

export function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

export function asString(value: unknown, context: string): string {
  if (typeof value !== 'string' || value.length === 0) {throw new TypeError(`${context} must be a non-empty string`);}
  return value;
}

export function asBoolean(value: unknown, fallback: boolean, context: string): boolean {
  if (value === undefined) {return fallback;}
  if (typeof value !== 'boolean') {throw new TypeError(`${context} must be a boolean`);}
  return value;
}

export function parseLabelMap(value: unknown, context: string): Readonly<Record<string, string>> {
  if (value === undefined) {return {};}
  const record = asRecord(value, context);
  const labels: Record<string, string> = {};
  for (const [name, labelValue] of Object.entries(record)) {
    if (typeof labelValue !== 'string') {throw new TypeError(`${context}.${name} must be a string`);}
    labels[name] = labelValue;
  }
  return Object.freeze(labels);
}

export function parseScrapeParams(value: unknown, context: string): Readonly<Record<string, readonly string[]>> {
  if (value === undefined) {return Object.freeze({});}
  const record = asRecord(value, context);
  const params = Object.fromEntries(Object.entries(record).map(([name, rawValues]) => {
    if (!Array.isArray(rawValues)) {throw new TypeError(context + '.' + name + ' must be a sequence');}
    const values = rawValues.map((rawValue, index) => {
      if (typeof rawValue !== 'string') {
        throw new TypeError(context + '.' + name + '[' + index + '] must be a string');
      }
      return rawValue;
    });
    return [name, Object.freeze(values)];
  }));
  return Object.freeze(params);
}

export function rejectUnsupportedKeys(record: Record<string, unknown>, supported: readonly string[], context: string): void {
  const allowed = new Set(supported);
  const unsupported = Object.keys(record).find((key) => !allowed.has(key));
  if (unsupported) {throw new TypeError(`${context}.${unsupported} is not supported`);}
}

export function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined) {return undefined;}
  if (typeof value !== 'string') {throw new TypeError(`${context} must be a string`);}
  return value;
}

export function optionalNonEmptyString(
  record: Readonly<Record<string, unknown>>,
  key: string,
  context: string,
): string | undefined {
  return record[key] === undefined ? undefined : asString(record[key], `${context}.${key}`);
}

export function optionalProperty<K extends string, V>(
  key: K,
  value: V | undefined,
): Partial<Record<K, V>> {
  return value === undefined ? {} : { [key]: value } as Partial<Record<K, V>>;
}

export function parseScrapeProtocolList(
  value: unknown,
  context: string,
  enableOpenMetrics2 = false,
): readonly ScrapeProtocol[] | undefined {
  if (value === undefined) {return undefined;}
  if (!Array.isArray(value) || value.length === 0) {throw new TypeError(`${context} must be a non-empty sequence`);}
  const allowedProtocols: readonly ScrapeProtocol[] = enableOpenMetrics2
    ? [...supportedScrapeProtocols, ...openMetrics2ScrapeProtocols]
    : supportedScrapeProtocols;
  const seen = new Set<string>();
  return Object.freeze(value.map((entry, index) => {
    const protocol = asString(entry, `${context}[${index}]`);
    if (!allowedProtocols.includes(protocol as ScrapeProtocol)) {
      throw new TypeError(`${context}[${index}] must be one of ${allowedProtocols.join(', ')}`);
    }
    if (seen.has(protocol)) {throw new TypeError(`${context} contains duplicate protocol ${JSON.stringify(protocol)}`);}
    seen.add(protocol);
    return protocol as ScrapeProtocol;
  }));
}

export function parseScrapeProtocol(value: unknown, context: string, enableOpenMetrics2 = false): ScrapeProtocol | undefined {
  if (value === undefined) {return undefined;}
  const protocol = asString(value, context);
  const allowedProtocols: readonly ScrapeProtocol[] = enableOpenMetrics2
    ? [...supportedScrapeProtocols, ...openMetrics2ScrapeProtocols]
    : supportedScrapeProtocols;
  if (!allowedProtocols.includes(protocol as ScrapeProtocol)) {
    throw new TypeError(`${context} must be one of ${allowedProtocols.join(', ')}`);
  }
  return protocol as ScrapeProtocol;
}

export function parseMetricNameValidationScheme(value: unknown, context: string): MetricNameValidationScheme {
  if (value === undefined) {return 'utf8';}
  if (value !== 'utf8' && value !== 'legacy') {
    throw new TypeError(`${context} must be utf8 or legacy`);
  }
  return value;
}

export function defaultMetricNameEscapingScheme(scheme: MetricNameValidationScheme): MetricNameEscapingScheme {
  return scheme === 'legacy' ? 'underscores' : 'allow-utf-8';
}

export function parseMetricNameEscapingScheme(
  value: unknown,
  context: string,
  fallback: MetricNameEscapingScheme = 'allow-utf-8',
): MetricNameEscapingScheme {
  if (value === undefined) {return fallback;}
  if (value !== 'allow-utf-8' && value !== 'underscores' && value !== 'dots' && value !== 'values') {
    throw new TypeError(`${context} must be allow-utf-8, underscores, dots, or values`);
  }
  return value;
}

export function parseByteSize(value: unknown, context: string): number {
  if (typeof value !== 'string') {throw new TypeError(`${context} must be a size with a unit`);}
  const match = /^(0|[1-9]\d*)(B|KB|MB|GB|TB|PB|EB)$/u.exec(value);
  if (!match) {throw new TypeError(`${context} must use B, KB, MB, GB, TB, PB, or EB`);}
  const amount = Number(match[1]);
  const unit = match[2]!;
  const exponent = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB'].indexOf(unit);
  const bytes = amount * (1_024 ** exponent);
  if (!Number.isSafeInteger(bytes)) {throw new RangeError(`${context} exceeds the safe byte range`);}
  return bytes;
}

export function parseNonNegativeLimit(value: unknown, fallback: number, context: string): number {
  const limit = value === undefined ? fallback : value;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError(`${context} must be a non-negative safe integer`);
  }
  return limit;
}

export function parseNonNegativeFloat(value: unknown, fallback: number, context: string): number {
  const result = value === undefined ? fallback : value;
  if (typeof result !== 'number' || !Number.isFinite(result) || result < 0) {
    throw new RangeError(`${context} must be a finite non-negative number`);
  }
  return result;
}

export function parseStringChoice(
  record: Record<string, unknown>,
  inlineKey: string,
  fileKey: string,
  context: string,
): Readonly<{ inline?: string; file?: string }> {
  const inline = optionalString(record[inlineKey], `${context}.${inlineKey}`);
  const file = record[fileKey] === undefined ? undefined : asString(record[fileKey], `${context}.${fileKey}`);
  if (inline !== undefined && file !== undefined) {
    throw new TypeError(`${context}.${inlineKey} and ${context}.${fileKey} are mutually exclusive`);
  }
  return Object.freeze({
    ...(inline === undefined ? {} : { inline }),
    ...(file === undefined ? {} : { file }),
  });
}
