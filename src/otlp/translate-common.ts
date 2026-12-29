import {
  createExemplar, fitsExemplarLabels, type Exemplar,
} from '../model/exemplar.js';
import { normalizeLabels, type Label } from '../model/labels.js';
import { createSample, type FloatSample } from '../model/sample.js';
import type { OtlpConfig } from '../config/index.js';
import type { OtlpAttribute, OtlpExemplar } from './types.js';

export const NO_RECORDED_VALUE_MASK = 1;

const uint64Max = (1n << 64n) - 1n;

export type OtlpResourceLabels = Readonly<{
  promoted: ReadonlyMap<string, string>;
  identifying: ReadonlyMap<string, string>;
}>;

export function attributeValue(value: unknown): string {
  if (typeof value === 'string') {return value;}
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'bigint') {return String(value);}
  if (value === null || value === undefined) {return '';}
  return JSON.stringify(value) ?? String(value);
}

export function labelName(name: string, config: OtlpConfig): string {
  if (config.translationStrategy === 'NoTranslation' || config.translationStrategy === 'NoUTF8EscapingWithSuffixes') {
    return name;
  }
  let translated = name.replaceAll(/[^a-zA-Z0-9_]/gu, '_');
  if (/^[0-9]/u.test(translated)) {translated = `key_${translated}`;}
  if (config.labelNameUnderscoreSanitization && translated.startsWith('_') && !translated.startsWith('__')) {
    translated = `key${translated}`;
  }
  if (!config.labelNamePreserveMultipleUnderscores) {translated = translated.replace(/_+/gu, '_');}
  return translated;
}

export function timestampMilliseconds(nanoseconds: bigint, context: string): number {
  if (nanoseconds <= 0n) {throw new RangeError(`${context} must be a positive Unix timestamp`);}
  const value = nanoseconds / 1_000_000n;
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {throw new RangeError(`${context} exceeds safe millisecond precision`);}
  return Number(value);
}

export function startTimestampMilliseconds(nanoseconds: bigint): number | undefined {
  if (nanoseconds === 0n) {return undefined;}
  const value = nanoseconds / 1_000_000n;
  return Number(value);
}

export function pointLabels(
  metric: string,
  resourceLabels: OtlpResourceLabels,
  scopeLabels: ReadonlyMap<string, string>,
  pointAttributes: readonly OtlpAttribute[],
  config: OtlpConfig,
  additions: readonly Label[] = [],
): readonly Label[] {
  const labels = new Map<string, string>();
  // Sort before joining attributes whose names collide after sanitization.
  const attributes = [...pointAttributes].sort((left, right) => {
    if (left.key < right.key) {return -1;}
    return Number(left.key > right.key);
  });
  for (const attribute of attributes) {
    const name = labelName(attribute.key, config);
    const value = attributeValue(attribute.value);
    const previous = labels.get(name);
    labels.set(name, previous ? `${previous};${value}` : value);
  }
  for (const [name, value] of resourceLabels.promoted) {
    if (!labels.get(name)) {labels.set(name, value);}
  }
  for (const [name, value] of resourceLabels.identifying) {
    labels.set(name, value);
  }
  for (const [name, value] of scopeLabels) {labels.set(name, value);}
  for (const addition of additions) {labels.set(addition.name, addition.value);}
  labels.set('__name__', metric);
  return normalizeLabels([...labels].map(([name, value]) => ({ name, value })));
}

function exemplarLabels(exemplar: OtlpExemplar): readonly Label[] {
  const labels: Label[] = [];
  const { traceId, spanId } = exemplar;
  const hasTrace = traceId && traceId !== '00000000000000000000000000000000';
  const hasSpan = spanId && spanId !== '0000000000000000';
  if (hasTrace) {labels.push({ name: 'trace_id', value: traceId });}
  if (hasSpan) {labels.push({ name: 'span_id', value: spanId });}
  const contextSize = labels.length;
  if (exemplar.attributes.length === 0) {return labels;}

  for (const { key, value } of exemplar.attributes) {
    if ((hasTrace && key === 'trace_id') || (hasSpan && key === 'span_id')) {
      continue;
    }
    labels.push({ name: key, value: attributeValue(value) });
  }
  // Retain trace context when the entire filtered attribute set cannot fit.
  if (!fitsExemplarLabels(labels)) {labels.length = contextSize;}
  return labels;
}

export function appendExemplars(
  output: Exemplar[],
  pointExemplars: readonly OtlpExemplar[],
  seriesLabels: readonly Label[] | ((value: number) => readonly Label[]),
): void {
  for (const exemplar of pointExemplars) {
    if (exemplar.value === undefined || exemplar.timeUnixNano === 0n) {continue;}
    output.push(createExemplar({
      seriesLabels: typeof seriesLabels === 'function'
        ? seriesLabels(exemplar.value)
        : seriesLabels,
      labels: exemplarLabels(exemplar),
      value: exemplar.value,
      timestamp: timestampMilliseconds(exemplar.timeUnixNano, 'OTLP Exemplar timeUnixNano'),
    }));
  }
}

export function toNumber(count: bigint, context: string): number {
  if (count < 0n || count > uint64Max) {throw new RangeError(`${context} must be uint64`);}
  return Number(count);
}

export function isStale(flags: number): boolean {
  return (flags & NO_RECORDED_VALUE_MASK) !== 0;
}

export function makeFloatSample(
  labels: readonly Label[],
  point: Readonly<{ timeUnixNano: bigint; startTimeUnixNano: bigint; flags: number }>,
  value: number,
  context: string,
): FloatSample {
  const timestamp = timestampMilliseconds(point.timeUnixNano, `${context} timeUnixNano`);
  const stale = (point.flags & NO_RECORDED_VALUE_MASK) !== 0;
  const startTimestamp = stale
    ? undefined
    : startTimestampMilliseconds(point.startTimeUnixNano);
  return createSample({
    labels,
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value: stale ? Number.NaN : value,
    ...(stale ? { stale: true } : {}),
  });
}
