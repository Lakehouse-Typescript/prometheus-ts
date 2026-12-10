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

export function createExemplar(input: ExemplarInput): Exemplar {
  if (!Number.isSafeInteger(input.timestamp)) {
    throw new RangeError('Exemplar timestamp must be a safe integer millisecond value');
  }
  if (typeof input.value !== 'number') {throw new TypeError('Exemplar value must be a number');}
  const labels = normalizeLabels(input.labels);
  const labelSetLength = labels.reduce(
    (total, label) => total + [...label.name].length + [...label.value].length,
    0,
  );
  if (labelSetLength > MAX_EXEMPLAR_LABEL_SET_LENGTH) {
    throw new RangeError(`Exemplar labels exceed ${MAX_EXEMPLAR_LABEL_SET_LENGTH} characters`);
  }
  return Object.freeze({
    seriesLabels: normalizeLabels(input.seriesLabels),
    labels,
    value: input.value,
    timestamp: input.timestamp,
  });
}
