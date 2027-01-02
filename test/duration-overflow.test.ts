import { expect, it } from 'vitest';
import { parseDuration } from '../src/util/duration.js';

it('accepts the largest whole millisecond duration supported by Prometheus', () => {
  expect(parseDuration('9223372036854ms')).toBe(9_223_372_036_854);
  expect(parseDuration('9223372036s854ms')).toBe(9_223_372_036_854);
  expect(parseDuration('1y1w1d1h1m1s1ms')).toBe(32_230_861_001);
});

it('rejects overflow in one unit or across multiple units', () => {
  for (const input of ['293y', '9223372036855ms', '9223372036s855ms', '9'.repeat(400) + 's']) {
    expect(() => parseDuration(input)).toThrow(TypeError);
  }
});
