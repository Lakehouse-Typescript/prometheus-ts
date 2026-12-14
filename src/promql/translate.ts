import type {
  AggregateExpression,
  BinaryExpression,
  DurationExpression,
  Expression,
  SelectorExpression,
  SubqueryExpression,
  VectorMatching,
} from './ast.js';
import { formatPromQLNumber } from './format.js';
import {
  getPromQLFunctionArity,
  getPromQLFunctionDefinition,
  type PromQLFunctionDefinition,
  type PromQLValueType,
} from './functions.js';

export type PromQLAstOptions = Readonly<{
  enableExperimentalFunctions?: boolean;
  enableBinopFillModifiers?: boolean;
}>;

function expressionType(expression: Expression): PromQLValueType {
  switch (expression.kind) {
    case 'number': return 'scalar';
    case 'string': return 'string';
    case 'selector': return expression.rangeMs === undefined ? 'vector' : 'matrix';
    case 'subquery': return 'matrix';
    case 'unary': return expressionType(expression.expression);
    case 'binary':
      return expressionType(expression.left) === 'scalar' && expressionType(expression.right) === 'scalar'
        ? 'scalar'
        : 'vector';
    case 'aggregate': return 'vector';
    case 'call': return getPromQLFunctionDefinition(expression.name)?.returnType ?? 'vector';
  }
}

function validateDurationExpression(expression: DurationExpression, options: PromQLAstOptions): void {
  if (expression.kind === 'function') {
    if (options.enableExperimentalFunctions !== true) {
      throw new TypeError(`${expression.name}() is experimental and must be enabled with --enable-feature=promql-experimental-functions`);
    }
    for (const argument of expression.arguments) {validateDurationExpression(argument, options);}
  } else if (expression.kind === 'unary') {
    validateDurationExpression(expression.expression, options);
  } else if (expression.kind === 'binary') {
    validateDurationExpression(expression.left, options);
    validateDurationExpression(expression.right, options);
  }
}

function validateFunctionCall(
  name: string,
  args: readonly Expression[],
  definition: PromQLFunctionDefinition,
  options: PromQLAstOptions,
): void {
  if (definition.experimental && options.enableExperimentalFunctions !== true) {
    throw new TypeError(`${name}() is experimental and must be enabled with --enable-feature=promql-experimental-functions`);
  }
  const { minimum, maximum } = getPromQLFunctionArity(name)!;
  if (args.length < minimum || args.length > maximum) {
    let expected: string;
    if (minimum === maximum) {
      expected = `${minimum}`;
    } else if (maximum === Number.POSITIVE_INFINITY) {
      expected = `at least ${minimum}`;
    } else {
      expected = `${minimum} to ${maximum}`;
    }
    throw new TypeError(`${name} expects ${expected} argument${expected === '1' ? '' : 's'}`);
  }
  const infoSelector = name === 'info' ? args[1] : undefined;
  if (
    infoSelector?.kind === 'selector'
    && infoSelector.matchers.length === 0
  ) {
    throw new TypeError(
      'info expects at least one label matcher in its data-label selector',
    );
  }
  const baseCount = definition.argTypes.length;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument) {throw new TypeError(`${name} argument ${index + 1} is missing`);}
    const typeIndex = Math.min(index, Math.max(0, baseCount - 1));
    const expected = definition.argTypes[typeIndex];
    if (expected && expressionType(argument) !== expected) {
      throw new TypeError(`${name} argument ${index + 1} must be ${expected}, received ${expressionType(argument)}`);
    }
    validateExpression(argument, options);
  }
}

function validateAggregate(expression: AggregateExpression, options: PromQLAstOptions): void {
  if ((expression.operator === 'limitk' || expression.operator === 'limit_ratio')
    && options.enableExperimentalFunctions !== true) {
    throw new TypeError(`${expression.operator} is experimental and must be enabled with --enable-feature=promql-experimental-functions`);
  }
  if (expression.parameter) {
    const expected = expression.operator === 'count_values' ? 'string' : 'scalar';
    if (expressionType(expression.parameter) !== expected) {
      throw new TypeError(`${expression.operator} parameter must be ${expected}`);
    }
    validateExpression(expression.parameter, options);
  }
  if (expressionType(expression.expression) !== 'vector') {
    throw new TypeError(`${expression.operator} requires an instant vector`);
  }
  validateExpression(expression.expression, options);
}

function validateBinaryExpression(expression: BinaryExpression, options: PromQLAstOptions): void {
  const left = expressionType(expression.left);
  const right = expressionType(expression.right);
  const setOperator = ['and', 'or', 'unless'].includes(expression.operator);
  const invalidOperands = setOperator
    ? left !== 'vector' || right !== 'vector'
    : !(['scalar', 'vector'].includes(left) && ['scalar', 'vector'].includes(right));
  if (invalidOperands) {
    throw new TypeError(`Binary operator ${expression.operator} does not accept ${left} and ${right} operands`);
  }
  const comparisonOperator = ['==', '!=', '>', '<', '>=', '<='].includes(expression.operator);
  if (expression.bool && !comparisonOperator) {
    throw new TypeError('The bool modifier can only be used with comparison operators');
  }
  if (!expression.bool && comparisonOperator && left === 'scalar' && right === 'scalar') {
    throw new TypeError('comparisons between scalars must use BOOL modifier');
  }
  if (expression.vectorMatching?.fillValues && options.enableBinopFillModifiers !== true) {
    throw new TypeError('Fill modifiers are experimental and must be enabled with --enable-feature=promql-binop-fill-modifiers');
  }
  validateExpression(expression.left, options);
  validateExpression(expression.right, options);
}

function validateExpression(expression: Expression, options: PromQLAstOptions): void {
  switch (expression.kind) {
    case 'number':
    case 'string':
      return;
    case 'selector':
      if (expression.rangeExpression) {validateDurationExpression(expression.rangeExpression, options);}
      if (expression.offsetExpression) {validateDurationExpression(expression.offsetExpression, options);}
      return;
    case 'subquery':
      if (expressionType(expression.expression) !== 'vector') {
        throw new TypeError('A subquery requires an instant vector');
      }
      validateExpression(expression.expression, options);
      if (expression.rangeExpression) {validateDurationExpression(expression.rangeExpression, options);}
      if (expression.stepExpression) {validateDurationExpression(expression.stepExpression, options);}
      if (expression.offsetExpression) {validateDurationExpression(expression.offsetExpression, options);}
      return;
    case 'unary': {
      const type = expressionType(expression.expression);
      if (type !== 'scalar' && type !== 'vector') {throw new TypeError('Unary expressions require a scalar or instant vector');}
      validateExpression(expression.expression, options);
      return;
    }
    case 'binary': {
      validateBinaryExpression(expression, options);
      return;
    }
    case 'aggregate':
      validateAggregate(expression, options);
      return;
    case 'call': {
      const definition = getPromQLFunctionDefinition(expression.name);
      if (!definition) {throw new TypeError(`Function ${JSON.stringify(expression.name)} is not defined`);}
      validateFunctionCall(expression.name, expression.arguments, definition, options);
    }
  }
}

export function validatePromQLExpression(expression: Expression, options: PromQLAstOptions = {}): void {
  validateExpression(expression, options);
}

function selectorName(expression: SelectorExpression): string {
  return expression.name ?? '';
}

function selectorAt(expression: SelectorExpression): Readonly<{ timestamp: number | null; startOrEnd: string | null }> {
  if (!expression.at) {return { timestamp: null, startOrEnd: null };}
  return expression.at.kind === 'timestamp'
    ? { timestamp: expression.at.timestampMs, startOrEnd: null }
    : { timestamp: null, startOrEnd: expression.at.kind };
}

function translateMatchers(expression: SelectorExpression): readonly Readonly<{ name: string; value: string; type: string }>[] {
  return expression.matchers.map((matcher) => ({
    name: matcher.name,
    value: matcher.value,
    type: matcher.operator,
  }));
}

function translateDurationExpression(expression: DurationExpression | undefined): unknown {
  if (!expression) {return null;}
  if (expression.kind === 'literal') {
    return {
      type: 'numberLiteral',
      val: formatPromQLNumber(expression.seconds),
      duration: expression.durationLiteral === true,
    };
  }
  if (expression.kind === 'unary') {
    return {
      type: 'durationExpr',
      op: expression.operator,
      lhs: null,
      rhs: translateDurationExpression(expression.expression),
      wrapped: expression.wrapped === true,
    };
  }
  if (expression.kind === 'binary') {
    return {
      type: 'durationExpr',
      op: expression.operator,
      lhs: translateDurationExpression(expression.left),
      rhs: translateDurationExpression(expression.right),
      wrapped: expression.wrapped === true,
    };
  }
  if (expression.name === 'step' || expression.name === 'range') {
    return {
      type: 'durationExpr',
      op: expression.name,
      lhs: null,
      rhs: null,
      wrapped: expression.wrapped === true,
    };
  }
  return {
    type: 'durationExpr',
    op: expression.name,
    lhs: translateDurationExpression(expression.arguments[0]),
    rhs: translateDurationExpression(expression.arguments[1]),
    wrapped: expression.wrapped === true,
  };
}

function translateSelector(expression: SelectorExpression, matrix: boolean): Readonly<Record<string, unknown>> {
  const at = selectorAt(expression);
  if (matrix) {
    return {
      type: 'matrixSelector',
      name: selectorName(expression),
      // The caller selects the matrix form only when rangeMs is defined.
      range: expression.rangeMs,
      rangeExpr: translateDurationExpression(expression.rangeExpression),
      offset: expression.offsetMs,
      offsetExpr: translateDurationExpression(expression.offsetExpression),
      matchers: translateMatchers(expression),
      timestamp: at.timestamp,
      startOrEnd: at.startOrEnd,
      anchored: expression.rangeModifier === 'anchored',
      smoothed: expression.rangeModifier === 'smoothed',
    };
  }
  return {
    type: 'vectorSelector',
    name: selectorName(expression),
    offset: expression.offsetMs,
    offsetExpr: translateDurationExpression(expression.offsetExpression),
    matchers: translateMatchers(expression),
    timestamp: at.timestamp,
    startOrEnd: at.startOrEnd,
    anchored: expression.rangeModifier === 'anchored',
    smoothed: expression.rangeModifier === 'smoothed',
  };
}

function translateSubquery(expression: SubqueryExpression): Readonly<Record<string, unknown>> {
  const at = expression.at?.kind === 'timestamp'
    ? { timestamp: expression.at.timestampMs, startOrEnd: null }
    : { timestamp: null, startOrEnd: expression.at?.kind ?? null };
  return {
    type: 'subquery',
    expr: translatePromQLAst(expression.expression),
    range: expression.rangeMs,
    rangeExpr: translateDurationExpression(expression.rangeExpression),
    offset: expression.offsetMs,
    offsetExpr: translateDurationExpression(expression.offsetExpression),
    step: expression.stepMs ?? 0,
    stepExpr: translateDurationExpression(expression.stepExpression),
    timestamp: at.timestamp,
    startOrEnd: at.startOrEnd,
  };
}

function matchingCardinality(expression: BinaryExpression, matching: VectorMatching | undefined): string {
  if (matching?.cardinality === 'many-to-one') {return 'many-to-one';}
  if (matching?.cardinality === 'one-to-many') {return 'one-to-many';}
  return ['and', 'or', 'unless'].includes(expression.operator) ? 'many-to-many' : 'one-to-one';
}

function translateVectorMatching(expression: BinaryExpression): Readonly<Record<string, unknown>> | null {
  if (expressionType(expression.left) !== 'vector' || expressionType(expression.right) !== 'vector') {return null;}
  const matching = expression.vectorMatching;
  return {
    card: matchingCardinality(expression, matching),
    include: matching?.include ?? [],
    labels: matching?.labels ?? [],
    on: matching?.mode === 'on',
    fillValues: {
      lhs: matching?.fillValues?.left ?? null,
      rhs: matching?.fillValues?.right ?? null,
    },
  };
}

function translateAggregate(expression: AggregateExpression): Readonly<Record<string, unknown>> {
  return {
    type: 'aggregation',
    op: expression.operator,
    expr: translatePromQLAst(expression.expression),
    param: expression.parameter ? translatePromQLAst(expression.parameter) : null,
    grouping: expression.grouping?.labels ?? [],
    without: expression.grouping?.mode === 'without',
  };
}

export function translatePromQLAst(expression: Expression): unknown {
  switch (expression.kind) {
    case 'number':
      return { type: 'numberLiteral', val: formatPromQLNumber(expression.value) };
    case 'string':
      return { type: 'stringLiteral', val: expression.value };
    case 'selector':
      return translateSelector(expression, expression.rangeMs !== undefined);
    case 'subquery':
      return translateSubquery(expression);
    case 'unary':
      return { type: 'unaryExpr', op: expression.operator, expr: translatePromQLAst(expression.expression) };
    case 'binary':
      return {
        type: 'binaryExpr',
        op: expression.operator,
        lhs: translatePromQLAst(expression.left),
        rhs: translatePromQLAst(expression.right),
        matching: translateVectorMatching(expression),
        bool: expression.bool,
      };
    case 'aggregate':
      return translateAggregate(expression);
    case 'call': {
      const definition = getPromQLFunctionDefinition(expression.name);
      if (!definition) {throw new TypeError(`Function ${JSON.stringify(expression.name)} is not defined`);}
      return {
        type: 'call',
        func: {
          name: definition.name,
          argTypes: definition.argTypes,
          variadic: definition.variadic,
          returnType: definition.returnType,
        },
        args: expression.arguments.map(translatePromQLAst),
      };
    }
  }
}
