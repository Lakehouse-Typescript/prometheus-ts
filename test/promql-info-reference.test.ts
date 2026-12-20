import { expect, test } from 'vitest';
import {
  infoReference, infoReferenceTime,
} from '../src/promql/engine/engine-info-reference.js';
import { parsePromQL } from '../src/promql/parser.js';

const bounds = { queryStart: 1_000, queryEnd: 10_000 };

test.each([
  ['metric @ 120 offset 1m', { timestamp: 120_000, offset: 60_000 }],
  ['metric @ start() offset -1s', { timestamp: 1_000, offset: -1_000 }],
  ['metric @ end()', { timestamp: 10_000, offset: 0 }],
  ['-metric @ 120', { timestamp: 120_000, offset: 0 }],
  ['sum(metric @ 120)', { timestamp: 120_000, offset: 0 }],
  ['abs(metric @ 120)', { timestamp: 120_000, offset: 0 }],
  ['metric offset 2m', { offset: 120_000 }],
  ['last_over_time((metric offset 1m)[10m:1m] @ 180)',
    { timestamp: 180_000, offset: 60_000 }],
  ['last_over_time((metric offset 1m)[10m:1m] offset 2m)',
    { offset: 180_000 }],
  ['last_over_time((metric @ 120 offset 1m)[10m:1m] offset 2m)',
    { timestamp: 120_000, offset: 60_000 }],
  ['metric @ 180 offset 1m or other @ 120',
    { timestamp: 180_000, offset: 60_000 }],
  ['metric @ 120 or other', { offset: 0 }],
  ['vector(1) or metric @ 120', { offset: 0 }],
  ['scalar(metric @ 120) * other', { offset: 0 }],
  ['info(metric @ 120, {job="api"} @ 99)',
    { timestamp: 120_000, offset: 0 }],
  ['vector(1)', { offset: 0 }],
])('resolves the shared info reference for %s', (query, expected) => {
  expect(infoReference(parsePromQL(query), bounds)).toEqual(expected);
});

test('applies the reference to evaluation times', () => {
  expect(infoReferenceTime({ timestamp: 120_000, offset: 60_000 }, 5_000))
    .toBe(60_000);
  expect(infoReferenceTime({ offset: -1_000 }, 5_000)).toBe(6_000);
});
