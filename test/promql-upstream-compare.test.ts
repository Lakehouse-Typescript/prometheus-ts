import { describe, expect, test } from 'vitest';
import { compareResult } from '../benchmarks/promql/upstream-compare.js';
import { createSample } from '../src/model/sample.js';

describe('upstream PromQL result comparison', () => {
  test('compares string results with their quoted expectations', () => {
    expect(() => compareResult({ kind: 'string', value: ' Foo ' }, [
      'expect string ` Foo `',
    ], 0, 1)).not.toThrow();
    expect(() => compareResult({ kind: 'string', value: '' }, [
      'expect string ""',
    ], 0, 1)).not.toThrow();
    expect(() => compareResult({ kind: 'string', value: 'actual' }, [
      'expect string "expected"',
    ], 0, 1)).toThrow('String differs');
    expect(() => compareResult({ kind: 'string', value: '' }, [], 0, 1))
      .toThrow('Expected string result');
  });

  test('uses the upstream tolerance for rounded float expectations', () => {
    const result = {
      kind: 'vector' as const,
      samples: [
        createSample({ labels: [], timestamp: 0, value: Math.sqrt(10.56) }),
      ],
    };
    expect(() => compareResult(result, ['{} 3.249615'], 0, 1)).not.toThrow();
    expect(() => compareResult(result, ['{} 3.2496'], 0, 1)).toThrow();
  });
});
