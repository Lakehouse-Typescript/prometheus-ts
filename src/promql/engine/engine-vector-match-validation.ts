import type { Label } from '../../model/labels.js';
import type { PromQLVectorSample, VectorMatching } from '../ast.js';
import { labelsForMatching } from './engine-label-matching.js';

type MatchIndex = ReadonlyMap<string, readonly PromQLVectorSample[]>;
type Cardinality = NonNullable<VectorMatching['cardinality']> | 'one-to-one';

function formatLabels(labels: readonly Label[]): string {
  return `{${labels.map(({ name, value }) => {
    const key = /^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(name)
      ? name : JSON.stringify(name);
    return `${key}=${JSON.stringify(value)}`;
  }).join(', ')}}`;
}

export function* validateVectorMatchGroups(
  left: MatchIndex,
  right: MatchIndex,
  cardinality: Cardinality,
  matching: VectorMatching | undefined,
  dropTypeAndUnitLabels: boolean,
): Generator<void> {
  if ((!left.size || !right.size) && !matching?.fillValues) {return;}
  const oneSide = cardinality === 'one-to-many' ? left : right;
  const side = cardinality === 'one-to-many' ? 'left' : 'right';
  for (const group of oneSide.values()) {
    yield;
    if (group.length < 2) {continue;}
    const first = group[0]!;
    const second = group[1]!;
    const matched = formatLabels(labelsForMatching(
      first.labels, matching, dropTypeAndUnitLabels,
    ));
    const duplicates = [formatLabels(first.labels), formatLabels(second.labels)]
      .sort();
    throw new TypeError(
      `found duplicate series for the match group ${matched} on the ` +
      `${side} hand-side of the operation: [${duplicates.join(', ')}]` +
      ';many-to-many matching not allowed: matching labels must be unique ' +
      'on one side',
    );
  }
  if (cardinality !== 'one-to-one') {return;}
  for (const [key, group] of left) {
    yield;
    if (group.length > 1
      && (right.has(key) || matching?.fillValues?.right !== undefined)) {
      throw new TypeError(
        'multiple matches for labels: many-to-one matching must be explicit ' +
        '(group_left/group_right)',
      );
    }
  }
}
