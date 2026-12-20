import type { AtModifier, Expression, SubqueryExpression } from '../ast.js';
import { expressionType } from '../translate.js';

type QueryBounds = Readonly<{ queryStart: number; queryEnd: number }>;
type InfoReference = Readonly<{ timestamp?: number; offset: number }>;

function modifierTimestamp(
  at: AtModifier, bounds: QueryBounds,
): number {
  if (at.kind === 'timestamp') {return at.timestampMs;}
  return at.kind === 'start' ? bounds.queryStart : bounds.queryEnd;
}

function sameReference(left: InfoReference, right: InfoReference): boolean {
  if (left.timestamp === undefined || right.timestamp === undefined) {
    return left.timestamp === right.timestamp && left.offset === right.offset;
  }
  return left.timestamp - left.offset === right.timestamp - right.offset;
}

export function infoReference(
  expression: Expression, bounds: QueryBounds,
): InfoReference {
  let first: InfoReference | undefined;
  let uniform = true;
  let referenceFree = false;

  const visit = (
    node: Expression, subqueries: readonly SubqueryExpression[],
  ): boolean => {
    const type = expressionType(node);
    if (type !== 'vector' && type !== 'matrix') {return false;}
    if (node.kind === 'selector') {
      let at = node.at;
      let offset = node.offsetMs;
      for (let index = subqueries.length - 1; !at && index >= 0; index -= 1) {
        const subquery = subqueries[index]!;
        offset += subquery.offsetMs;
        at = subquery.at;
      }
      const reference: InfoReference = at
        ? { timestamp: modifierTimestamp(at, bounds), offset }
        : { offset };
      if (!first) {first = reference;}
      else if (!sameReference(first, reference)) {uniform = false;}
      return true;
    }
    let found = false;
    if (node.kind === 'subquery') {
      found = visit(node.expression, [...subqueries, node]);
    } else if (node.kind === 'unary') {
      found = visit(node.expression, subqueries);
    } else if (node.kind === 'aggregate') {
      found = visit(node.expression, subqueries);
    } else if (node.kind === 'binary') {
      const left = visit(node.left, subqueries);
      const right = visit(node.right, subqueries);
      found = left || right;
    } else if (node.kind === 'call') {
      const args = node.name === 'info'
        ? node.arguments.slice(0, 1) : node.arguments;
      for (const argument of args) {
        if (visit(argument, subqueries)) {found = true;}
      }
    }
    if (!found) {referenceFree = true;}
    return found;
  };

  visit(expression, []);
  return first && uniform && !referenceFree ? first : { offset: 0 };
}

export function infoReferenceTime(
  reference: InfoReference, timestamp: number,
): number {
  return (reference.timestamp ?? timestamp) - reference.offset;
}
