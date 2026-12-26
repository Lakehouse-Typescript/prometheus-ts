import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { estimateLabelSetBytes } from '../src/storage/query-memory.js';

test('reuses UTF-8 estimates only for fully immutable label sets', () => {
  const label = { name: 'job', value: '語' };
  const labels = Object.freeze([label]);
  const normalized = normalizeLabels(labels);
  expect(estimateLabelSetBytes(normalized)).toBe(188);
  expect(estimateLabelSetBytes(labels)).toBe(188);
  label.value = '🚀';
  expect(estimateLabelSetBytes(labels)).toBe(190);
  expect(estimateLabelSetBytes(normalized)).toBe(188);
});
