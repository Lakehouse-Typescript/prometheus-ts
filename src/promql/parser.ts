import type {
  AggregateExpression,
  BinaryExpression,
  CallExpression,
  DurationExpression,
  Expression,
  SelectorExpression,
  SubqueryExpression,
  VectorMatching,
} from './ast.js';
import {
  aggregateOperators,
  parsePromQLDuration,
  parsePromQLNumber,
  precedence,
  reservedMetricNames,
  staticDurationMilliseconds,
  type PromQLParserOptions,
} from './parser-internals.js';
import { PromQLSelectorParser } from './parser-selector.js';
import {
  recordAggregateExpressionPosition, recordAggregateParameterPosition,
  recordBinaryPosition, recordCallPosition, recordSelectorPosition,
} from './expression-position.js';
import { PromQLParseError } from '../error-definitions.js';


export type { PromQLParserOptions } from './parser-internals.js';

class PromQLParser extends PromQLSelectorParser {
  parseMetricSelector(): SelectorExpression['matchers'] {
    const token = this.current();
    let metricName: string | undefined;
    if (token.kind === 'identifier') {
      const name = token.value.toLowerCase();
      if (reservedMetricNames.has(name) || name === 'inf' || name === 'nan') {
        this.fail('Expected a metric name');
      }
      metricName = token.value;
      this.index += 1;
    }
    const matchers = this.parseMatchers(metricName);
    if (this.current().kind !== 'eof') {
      this.fail('Expected a label selector');
    }
    return matchers;
  }

  parse(): Expression {
    const expression = this.parseBinary(1);
    if (this.current().kind !== 'eof') {
      this.fail(`Unexpected token ${JSON.stringify(this.current().value)}`);
    }
    return expression;
  }

  private parseBinary(minimumPrecedence: number): Expression {
    const offset = this.current().offset;
    let left = this.parseUnary();
    while (true) {
      const token = this.current();
      const rawOperator =
        token.kind === 'identifier' || token.kind === 'operator'
          ? token.value
          : '';
      const operator =
        token.kind === 'identifier' ? rawOperator.toLowerCase() : rawOperator;
      const rank = precedence[operator];
      if (rank === undefined || rank < minimumPrecedence) {
        break;
      }
      this.index += 1;
      const comparison = ['==', '!=', '>', '<', '>=', '<='].includes(operator);
      const bool = comparison && this.consumeIdentifier('bool');
      const vectorMatching = this.parseVectorMatching();
      if (
        vectorMatching?.fillValues !== undefined &&
        ['and', 'or', 'unless'].includes(operator)
      ) {
        this.fail('Fill modifiers cannot be used with set operators');
      }
      const nextMinimum = operator === '^' ? rank : rank + 1;
      const right = this.parseBinary(nextMinimum);
      const expression: BinaryExpression = {
        kind: 'binary',
        operator,
        bool,
        left,
        right,
        ...(vectorMatching === undefined ? {} : { vectorMatching }),
      };
      left = recordBinaryPosition(expression, this.source, offset);
    }
    return left;
  }

  private parseUnary(): Expression {
    if (this.consumeOperator('+')) {
      return {
        kind: 'unary',
        operator: '+',
        expression: this.parseBinary(precedence['^']!),
      };
    }
    if (this.consumeOperator('-')) {
      return {
        kind: 'unary',
        operator: '-',
        expression: this.parseBinary(precedence['^']!),
      };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Expression {
    const token = this.current();
    let expression: Expression;
    if (token.kind === 'duration') {
      this.index += 1;
      expression = {
        kind: 'number',
        value: parsePromQLDuration(token.value) / 1_000,
      };
    } else if (token.kind === 'string') {
      this.index += 1;
      expression = { kind: 'string', value: token.value };
    } else if (token.kind === 'number') {
      this.index += 1;
      expression = { kind: 'number', value: parsePromQLNumber(token.value) };
    } else if (token.kind === 'punctuation' && token.value === '(') {
      this.index += 1;
      expression = this.parseBinary(1);
      this.expectPunctuation(')');
    } else if (token.kind === 'punctuation' && token.value === '{') {
      expression = this.parseSelector();
    } else if (token.kind === 'identifier') {
      this.index += 1;
      const identifier = token.value.toLowerCase();
      if (identifier === 'nan') {
        expression = { kind: 'number', value: Number.NaN };
      } else if (identifier === 'inf') {
        expression = { kind: 'number', value: Infinity };
      } else if (aggregateOperators.has(identifier)) {
        expression = this.parseAggregate(identifier);
      } else if (this.current().value === '(') {
        expression = this.parseCall(identifier, token.offset);
      } else {
        if (reservedMetricNames.has(identifier)) {
          this.fail(
            'Reserved PromQL keyword ' +
              `${JSON.stringify(token.value)}` +
              ' cannot be used as an unquoted metric ' +
              'name',
          );
        }
        expression = this.parseSelector(token.value);
      }
    } else {
      this.fail(`Expected an expression, found ${JSON.stringify(token.value)}`);
    }
    if (expression.kind === 'selector'
      && (token.kind === 'identifier' || token.value === '{')) {
      recordSelectorPosition(expression, this.source, token.offset);
    }
    return this.parsePostfix(expression);
  }

  private parsePostfix(expression: Expression): Expression {
    if (!this.consumePunctuation('[')) {
      return expression;
    }
    const rangeExpression = this.parseDurationExpression();
    const staticRangeMs = staticDurationMilliseconds(rangeExpression);
    if (staticRangeMs !== undefined && staticRangeMs <= 0) {
      this.fail('A subquery range must be greater than zero');
    }
    if (!this.consumePunctuation(':')) {
      this.fail(
        'A range selector can only follow a ' +
          'vector selector; use a subquery with ' +
          '":" for expressions',
      );
    }
    if (this.containsExtendedRangeSelector(expression)) {
      this.fail('Extended range selectors are not supported for subqueries');
    }
    let stepMs: number | undefined;
    let stepExpression: DurationExpression | undefined;
    if (!(
      this.current().kind === 'punctuation' && this.current().value === ']'
    )) {
      stepExpression = this.parseDurationExpression();
      stepMs = staticDurationMilliseconds(stepExpression) ?? 0;
      if (
        stepMs <= 0 &&
        staticDurationMilliseconds(stepExpression) !== undefined
      ) {
        this.fail('A subquery resolution must be greater than zero');
      }
    }
    this.expectPunctuation(']');
    const modifiers = this.parseSelectorModifiers();
    if (modifiers.rangeModifier !== undefined) {
      this.fail('Extended range selectors are not supported for subqueries');
    }
    const subquery: SubqueryExpression = {
      kind: 'subquery',
      expression,
      rangeMs: staticRangeMs ?? 0,
      ...(staticRangeMs === undefined ? { rangeExpression } : {}),
      ...(stepMs === undefined ? {} : { stepMs }),
      ...(stepExpression === undefined ||
      staticDurationMilliseconds(stepExpression) !== undefined
        ? {}
        : { stepExpression }),
      ...modifiers,
    };
    return subquery;
  }

  private containsExtendedRangeSelector(expression: Expression): boolean {
    switch (expression.kind) {
      case 'selector':
        return expression.rangeModifier !== undefined;
      case 'subquery':
        return this.containsExtendedRangeSelector(expression.expression);
      case 'unary':
        return this.containsExtendedRangeSelector(expression.expression);
      case 'binary':
        return (
          this.containsExtendedRangeSelector(expression.left) ||
          this.containsExtendedRangeSelector(expression.right)
        );
      case 'aggregate':
        return (
          this.containsExtendedRangeSelector(expression.expression) ||
          (expression.parameter !== undefined &&
            this.containsExtendedRangeSelector(expression.parameter))
        );
      case 'call':
        return expression.arguments.some((argument) =>
          this.containsExtendedRangeSelector(argument),
        );
      case 'number':
      case 'string':
        return false;
    }
  }

  private parseAggregate(operator: string): AggregateExpression {
    let grouping: AggregateExpression['grouping'];
    const firstGrouping = this.current().value.toLowerCase();
    if (
      this.current().kind === 'identifier' &&
      (firstGrouping === 'by' || firstGrouping === 'without')
    ) {
      const mode = firstGrouping as 'by' | 'without';
      this.index += 1;
      grouping = { mode, labels: this.parseLabelList() };
    }
    this.expectPunctuation('(');
    const parameterOffset = this.current().offset;
    let expressionOffset = parameterOffset;
    const args: Expression[] = [];
    if (this.current().value !== ')') {
      args.push(this.parseBinary(1));
      while (this.consumePunctuation(',')) {
        expressionOffset = this.current().offset;
        args.push(this.parseBinary(1));
      }
    }
    this.expectPunctuation(')');

    const parameterized =
      operator === 'topk' ||
      operator === 'bottomk' ||
      operator === 'quantile' ||
      operator === 'count_values' ||
      operator === 'limitk' ||
      operator === 'limit_ratio';
    const expected = parameterized ? 2 : 1;
    if (args.length !== expected) {
      const argumentWord = expected === 1 ? 'argument' : 'arguments';
      this.fail(`${operator} expects ${expected} ${argumentWord}`);
    }
    const expression = args[expected - 1]!;
    const parameter = parameterized ? args[0] : undefined;
    const trailingGrouping = this.current().value.toLowerCase();
    if (
      this.current().kind === 'identifier' &&
      (trailingGrouping === 'by' || trailingGrouping === 'without')
    ) {
      if (grouping !== undefined) {
        this.fail('An aggregation can only have one grouping modifier');
      }
      const mode = trailingGrouping as 'by' | 'without';
      this.index += 1;
      grouping = { mode, labels: this.parseLabelList() };
    }
    const aggregate: AggregateExpression = {
      kind: 'aggregate',
      operator,
      ...(grouping === undefined ? {} : { grouping }),
      ...(parameter === undefined ? {} : { parameter }),
      expression,
    };
    recordAggregateExpressionPosition(aggregate, this.source, expressionOffset);
    if (parameter === undefined) {return aggregate;}
    return recordAggregateParameterPosition(
      aggregate, this.source, parameterOffset,
    );
  }

  private parseCall(name: string, offset: number): CallExpression {
    this.expectPunctuation('(');
    const argumentOffset = this.current().offset;
    const args: Expression[] = [];
    const argumentOffsets: number[] = [];
    if (this.current().value !== ')') {
      argumentOffsets.push(this.current().offset);
      args.push(this.parseBinary(1));
      while (this.consumePunctuation(',')) {
        argumentOffsets.push(this.current().offset);
        args.push(
          name === 'info' && args.length === 1
            ? this.parseInfoSelectorArgument()
            : this.parseBinary(1),
        );
      }
    }
    this.expectPunctuation(')');
    return recordCallPosition(
      { kind: 'call', name, arguments: args }, this.source, offset,
      argumentOffset, argumentOffsets,
    );
  }

  private parseInfoSelectorArgument(): SelectorExpression {
    if (this.current().value !== '{') {
      this.fail('info expects a label selector as its second argument');
    }
    const selectorOffset = this.current().offset;
    const selector = this.parseSelector(undefined, true);
    if (selector.kind === 'selector' && selector.matchers.length === 0) {
      // Prometheus 3.17 rejects `{}`; omitting the argument selects all data
      // labels instead.
      throw new SyntaxError(
        'info data label selector must contain at least one label matcher ' +
          `at offset ${selectorOffset}`,
      );
    }
    if (
      selector.kind !== 'selector' ||
      selector.rangeMs !== undefined
    ) {
      this.fail('info expects an instant label selector ' +
        'as its second argument');
    }
    return selector;
  }

  private parseVectorMatching(): VectorMatching | undefined {
    let mode: 'on' | 'ignoring' | undefined;
    let labels: readonly string[] = [];
    const matchingMode = this.current().value.toLowerCase();
    if (
      this.current().kind === 'identifier' &&
      (matchingMode === 'on' || matchingMode === 'ignoring')
    ) {
      mode = matchingMode as 'on' | 'ignoring';
      this.index += 1;
      labels = this.parseLabelList();
    }
    let cardinality: VectorMatching['cardinality'];
    let include: readonly string[] = [];
    const group = this.current().value.toLowerCase();
    if (
      this.current().kind === 'identifier' &&
      (group === 'group_left' || group === 'group_right')
    ) {
      this.index += 1;
      cardinality = group === 'group_left' ? 'many-to-one' : 'one-to-many';
      if (this.current().value === '(') {
        include = this.parseLabelList();
      }
    }
    let fillValues: VectorMatching['fillValues'];
    if (this.isFillModifierStart()) {
      const firstModifier = this.current().value.toLowerCase();
      this.index += 1;
      const firstValue = this.parseFillValue();
      if (firstModifier === 'fill') {
        fillValues = { left: firstValue, right: firstValue };
      } else if (firstModifier === 'fill_left') {
        let right: number | undefined;
        if (this.isFillModifierStart()) {
          if (this.current().value.toLowerCase() !== 'fill_right') {
            this.fail('fill_left can only be combined with fill_right');
          }
          this.index += 1;
          right = this.parseFillValue();
        }
        fillValues = {
          left: firstValue,
          ...(right === undefined ? {} : { right }),
        };
      } else {
        let left: number | undefined;
        if (this.isFillModifierStart()) {
          if (this.current().value.toLowerCase() !== 'fill_left') {
            this.fail('fill_right can only be combined with fill_left');
          }
          this.index += 1;
          left = this.parseFillValue();
        }
        fillValues = {
          ...(left === undefined ? {} : { left }),
          right: firstValue,
        };
      }
      if (this.isFillModifierStart()) {
        this.fail('Fill modifiers can be specified once per side');
      }
    }
    if (
      mode === undefined &&
      cardinality === undefined &&
      fillValues === undefined
    ) {
      return undefined;
    }
    return {
      mode: mode ?? 'ignoring',
      labels,
      ...(cardinality === undefined ? {} : { cardinality }),
      include,
      ...(fillValues === undefined ? {} : { fillValues }),
    };
  }

  private isFillModifierStart(): boolean {
    return (
      this.current().kind === 'identifier' &&
      ['fill', 'fill_left', 'fill_right'].includes(
        this.current().value.toLowerCase(),
      ) &&
      this.peek(1).value === '('
    );
  }

  private parseFillValue(): number {
    this.expectPunctuation('(');
    let sign = 1;
    if (this.consumeOperator('-')) {
      sign = -1;
    } else {
      this.consumeOperator('+');
    }
    const token = this.current();
    let value: number;
    if (token.kind === 'number') {
      value = parsePromQLNumber(token.value);
    } else if (token.kind === 'duration') {
      value = parsePromQLDuration(token.value) / 1_000;
    } else if (
      token.kind === 'identifier' &&
      token.value.toLowerCase() === 'nan'
    ) {
      value = Number.NaN;
    } else if (
      token.kind === 'identifier' &&
      token.value.toLowerCase() === 'inf'
    ) {
      value = Infinity;
    } else {
      this.fail('A fill value must be a numeric literal');
    }
    this.index += 1;
    this.expectPunctuation(')');
    return sign * value;
  }
}

export { PromQLParseError } from '../error-definitions.js';

export function parseMetricSelector(
  source: string,
  options: PromQLParserOptions = {},
): SelectorExpression['matchers'] {
  return parseInput(source, options, (parser) => parser.parseMetricSelector());
}

export function parsePromQL(
  source: string,
  options: PromQLParserOptions = {},
): Expression {
  return parseInput(source, options, (parser) => parser.parse());
}

function parseInput<T>(
  source: string,
  options: PromQLParserOptions,
  parse: (parser: PromQLParser) => T,
): T {
  try {
    if (source.length === 0) {
      throw new SyntaxError('PromQL expression is empty');
    }
    if (source.length > 16_384) {
      throw new SyntaxError('PromQL expression exceeds 16384 characters');
    }
    // UTF-8 identifiers are accepted on input. The flag controls printing.
    return parse(new PromQLParser(source, {
      ...options,
      allowUnquotedUTF8Names: true,
    }));
  } catch (error) {
    if (
      error instanceof PromQLParseError ||
      !(
        error instanceof SyntaxError ||
        error instanceof TypeError ||
        error instanceof RangeError
      )
    ) {
      throw error;
    }
    throw new PromQLParseError(error.message, { cause: error });
  }
}
