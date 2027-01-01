import { expect, it } from 'vitest';
import { parseTimestamp } from '../src/util/duration.js';

it('rounds fractional Unix seconds like Prometheus parseTime', () => {
  expect(parseTimestamp('-0.0005')).toBe(-1);
  expect(parseTimestamp('-1.0625')).toBe(-1063);
  expect(parseTimestamp('1.0625')).toBe(1063);
  expect(parseTimestamp('1.0005')).toBe(1000);
  expect(parseTimestamp('-0.0001')).toBe(0);
  expect(parseTimestamp('1.9999')).toBe(2000);
  expect(parseTimestamp('', 42)).toBe(42);
});

it('preserves early years and truncates RFC3339 fractions with offsets', () => {
  expect(parseTimestamp('0099-01-01T00:00:00Z')).toBe(Date.parse('0099-01-01T00:00:00Z'));
  expect(parseTimestamp('2000-02-29T00:00:00.123999999+05:30')).toBe(Date.UTC(2000, 1, 28, 18, 30, 0, 123));
  expect(() => parseTimestamp('1900-02-29T00:00:00Z')).toThrow(TypeError);
});
