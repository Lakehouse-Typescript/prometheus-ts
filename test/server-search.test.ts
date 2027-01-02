import { describe, expect, test } from 'vitest';
import {
  parseSearchExpression,
  scoreSearchExpression,
  scoreSearchValue,
  type SearchFuzzAlgorithm,
  type SearchMatchOptions,
} from '../src/server/search.js';

function options(
  searches: readonly string[],
  fuzzAlgorithm: SearchFuzzAlgorithm = 'subsequence',
  fuzzThreshold = 0,
  caseSensitive = false,
): SearchMatchOptions {
  return { searches, fuzzThreshold, fuzzAlgorithm, caseSensitive };
}

describe('search scoring and boolean expressions', () => {
  test('scores partial subsequences, Jaro-Winkler boundaries, and competing matches', () => {
    expect(scoreSearchValue('axc', options(['abc'], 'subsequence', 50))).toBeUndefined();
    expect(scoreSearchValue('', options(['abc'], 'jarowinkler', 50))).toBeUndefined();
    expect(scoreSearchValue('axc', options(['abc'], 'jarowinkler', 20))).toBeGreaterThan(0.7);
    expect(scoreSearchValue('apple', options(['app'], 'jarowinkler', 50))).toBe(1);
    expect(scoreSearchValue('metric_alpha', options(['ha', 'metric', 'm']))).toBe(1);
    expect(scoreSearchValue('Metric', options(['Metric'], 'substring', 0, true))).toBe(1);
  });

  test('requires quotes to delimit a term', () => {
    expect(() => parseSearchExpression('cpu"usage')).toThrow('unterminated');
    expect(() => parseSearchExpression('cpu"usage"')).toThrow('unexpected token');
    expect(parseSearchExpression(String.raw`"cpu\"usage"`)).toEqual({ kind: 'term', value: 'cpu"usage' });
  });

  test('keeps earlier matches when later starts cannot finish', () => {
    expect(scoreSearchValue('a'.repeat(5000), options(['az']))).toBeUndefined();
    expect(scoreSearchValue('xazax', options(['az']))).toBeGreaterThan(0);
  });

  test('handles trailing escapes and validates accepting paths in boolean searches', () => {
    const trailingEscape = String.fromCharCode(34) + 'hello' + String.fromCharCode(92);
    expect(() => parseSearchExpression(trailingEscape)).toThrow('only supports');
    expect(parseSearchExpression('NOT alpha AND beta')).toMatchObject({ kind: 'and' });
    expect(() => parseSearchExpression('NOT alpha AND NOT beta'))
      .toThrow('every accepting search_expr path must contain a positive term');

    const expression = parseSearchExpression('alpha AND NOT beta');
    expect(scoreSearchExpression('alpha beta', expression, options([], 'substring'))).toBeUndefined();
    expect(scoreSearchExpression('alpha gamma', expression, options([], 'substring'))).toBe(1);
  });
});
