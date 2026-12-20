import { expect, test } from 'vitest';
import { tokenizePromQL } from '../src/promql/lexer.js';

test('decodes escaped UTF-8 and preserves invalid bytes in PromQL strings', () => {
  const cases = [
    [String.raw`"\xc2\xa2"`, '¢'],
    [String.raw`"\xe2\x82\xac"`, '€'],
    [String.raw`"\xf0\x9f\x98\x80"`, '😀'],
    [String.raw`"\xc0\xaf"`, '\udcc0\udcaf'],
    [String.raw`"\xe0\x80\x80"`, '\udce0\udc80\udc80'],
    [String.raw`"\xed\xa0\x80"`, '\udced\udca0\udc80'],
    [String.raw`"\xf4\x90\x80\x80"`, '\udcf4\udc90\udc80\udc80'],
    [String.raw`"\xf0\x9f"`, '\udcf0\udc9f'],
    [String.raw`"\xe2\x28\xa1"`, '\udce2(\udca1'],
  ];
  for (const [source, value] of cases) {
    expect(tokenizePromQL(source!)[0])
      .toEqual({ kind: 'string', value, offset: 0 });
  }
});

test('handles supplementary Unicode names and ASCII-only mode', () => {
  expect(tokenizePromQL('µ𐐀2 + metric', { allowUnquotedUTF8Names: true }))
    .toEqual([
      { kind: 'identifier', value: 'µ𐐀2', offset: 0 },
      { kind: 'operator', value: '+', offset: 5 },
      { kind: 'identifier', value: 'metric', offset: 7 },
      { kind: 'eof', value: '', offset: 13 },
    ]);
  expect(() => tokenizePromQL('µ_total', { allowUnquotedUTF8Names: false }))
    .toThrow('Unexpected character');
  const ascii = tokenizePromQL('metric_2', { allowUnquotedUTF8Names: false });
  expect(ascii[0]?.value).toBe('metric_2');
});
