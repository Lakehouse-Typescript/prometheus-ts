import { normalizeLabels, type Label } from './labels.js';

export type Exemplar = Readonly<{
  seriesLabels: readonly Label[];
  labels: readonly Label[];
  value: number;
  timestamp: number;
}>;

export type ExemplarInput = Readonly<{
  seriesLabels: readonly Label[];
  labels: readonly Label[];
  value: number;
  timestamp: number;
}>;

export const MAX_EXEMPLAR_LABEL_SET_LENGTH = 128;

// Prometheus counts Unicode code points in the label names and values.
// Stop at the limit instead of expanding a long attribute into an array.
export function fitsExemplarLabels(labels: readonly Label[]): boolean {
  let remaining = MAX_EXEMPLAR_LABEL_SET_LENGTH;
  for (const label of labels) {
    for (const text of [label.name, label.value]) {
      if (text.length > remaining * 2) {return false;}
      for (let i = 0; i < text.length; i++) {
        if (--remaining < 0) {return false;}
        if (text.codePointAt(i)! > 0xffff) {i++;}
      }
    }
  }
  return true;
}

export function createExemplar(input: ExemplarInput): Exemplar {
  if (!Number.isSafeInteger(input.timestamp)) {
    throw new RangeError('Exemplar timestamp must be a safe integer millisecond value');
  }
  if (typeof input.value !== 'number') {throw new TypeError('Exemplar value must be a number');}
  const labels = normalizeLabels(input.labels);
  if (!fitsExemplarLabels(labels)) {
    throw new RangeError(`Exemplar labels exceed ${MAX_EXEMPLAR_LABEL_SET_LENGTH} characters`);
  }
  return Object.freeze({
    seriesLabels: normalizeLabels(input.seriesLabels),
    labels,
    value: input.value,
    timestamp: input.timestamp,
  });
}
