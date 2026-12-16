import { parseValues } from '../../src/promtool/rule-test-parser.js';
import {
  combineNativeHistograms,
  scaleNativeHistogram,
} from '../../src/promql/engine/engine-histogram-operations.js';

type Value = ReturnType<typeof parseValues>[number];

export function upstreamValues(source: string): readonly Value[] {
  const pattern = new RegExp(
    String.raw`\{\{.*?\}\}(?:[+-]\{\{.*?\}\})?` + String.raw`(?:x\d+)?|\S+`,
    'gu',
  );
  const tokens = source.match(pattern) ?? [];
  const result: Value[] = [];
  for (const token of tokens) {
    const expansion = /^(\{\{.*?\}\})([+-])(\{\{.*?\}\})x(\d+)$/u.exec(token);
    if (!expansion) {
      result.push(...parseValues(token, 'upstream values', true));
      continue;
    }
    const first = parseValues(expansion[1]!, 'upstream values', true)[0];
    const delta = parseValues(expansion[3]!, 'upstream values', true)[0];
    if (first?.kind !== 'histogram' || delta?.kind !== 'histogram') {
      throw new Error('Invalid histogram expansion');
    }
    const increment =
      expansion[2] === '-'
        ? scaleNativeHistogram(delta.histogram, -1)
        : delta.histogram;
    if (!increment) {
      throw new Error('Invalid histogram delta');
    }
    let histogram = first.histogram;
    result.push(first);
    const count = Number(expansion[4]);
    if (count > 1_000_000) {
      throw new Error('Histogram expansion is too large');
    }
    for (let index = 0; index < count; index += 1) {
      const next = combineNativeHistograms([histogram, increment]);
      if (!next) {
        throw new Error('Incompatible histogram expansion');
      }
      histogram = next;
      result.push({ kind: 'histogram', histogram });
    }
  }
  return result;
}
