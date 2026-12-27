import {
  validateLabelName as validateModelLabelName,
  validateMetricName as validateModelMetricName,
} from '../model/labels.js';
import {
  compilePrometheusRegex,
  matchesPrometheusRegex,
} from '../util/prometheus-regex.js';
import type {
  AtModifier,
  DurationExpression,
  Expression,
  SelectorExpression,
  SubqueryExpression,
} from './ast.js';
import {
  durationPrecedence,
  parsePromQLDuration,
  parsePromQLNumber,
  staticDurationMilliseconds,
  type PromQLParserOptions,
} from './parser-internals.js';
import {
  isUnquotedPromQLLabelName,
  isUnquotedPromQLMetricName,
} from './unicode-names.js';
import { tokenizePromQL, type Token } from './lexer.js';

export abstract class PromQLSelectorParser {
  protected readonly source: string;
  protected readonly tokens: readonly Token[];
  protected index = 0;
  protected readonly options: PromQLParserOptions;

  constructor(source: string, options: PromQLParserOptions) {
    this.source = source;
    this.options = options;
    this.tokens = tokenizePromQL(source, options);
  }

  protected parseSelector(
    metricName?: string,
    allowEmptyMatchers = false,
  ): Expression {
    const matchers = this.parseMatchers(metricName, allowEmptyMatchers);
    return this.parseSelectorRange(metricName ?? '', matchers);
  }

  protected parseMatchers(metricName?: string, allowEmptyMatchers = false) {
    const matchers = this.parseSelectorMatchers(metricName);
    if (metricName !== undefined) {
      this.validateMetricName(metricName, true);
    }
    this.validateSelectorMatchers(matchers, metricName, allowEmptyMatchers);
    return matchers;
  }

  private parseSelectorMatchers(
    metricName?: string,
  ): SelectorExpression['matchers'][number][] {
    const matchers: SelectorExpression['matchers'][number][] = [];
    if (metricName !== undefined) {
      this.validateMetricName(metricName);
      matchers.push({ name: '__name__', operator: '=', value: metricName });
    }
    if (this.consumePunctuation('{')) {
      this.parseSelectorMatcherList(matchers);
      this.expectPunctuation('}');
    }
    return matchers;
  }

  private parseSelectorMatcherList(
    matchers: SelectorExpression['matchers'][number][],
  ): void {
    let sawQuotedMetricName = false;
    while (this.current().value !== '}') {
      const nameToken = this.current();
      if (this.isQuotedMetricName(nameToken)) {
        if (sawQuotedMetricName) {
          this.fail('A selector can only contain one quoted metric name');
        }
        this.validateMetricName(nameToken.value);
        matchers.push({
          name: '__name__',
          operator: '=',
          value: nameToken.value,
        });
        sawQuotedMetricName = true;
        this.index += 1;
        if (this.consumePunctuation(',')) {
          continue;
        }
        if (this.current().value !== '}') {
          this.fail(
            'Expected a comma or closing brace after a quoted metric name',
          );
        }
        break;
      }
      this.parseLabelMatcher(matchers);
      if (!this.consumePunctuation(',')) {
        break;
      }
    }
  }

  private isQuotedMetricName(token: Token): boolean {
    return (
      token.kind === 'string' &&
      !['=', '!=', '=~', '!~'].includes(this.peek(1).value)
    );
  }

  private parseLabelMatcher(
    matchers: SelectorExpression['matchers'][number][],
  ): void {
    const nameToken = this.current();
    if (nameToken.kind !== 'identifier' && nameToken.kind !== 'string') {
      this.fail('Expected a label name');
    }
    this.index += 1;
    const operatorToken = this.current();
    if (
      operatorToken.kind !== 'operator' ||
      !['=', '!=', '=~', '!~'].includes(operatorToken.value)
    ) {
      this.fail('Expected a label matcher operator');
    }
    this.index += 1;
    const valueToken = this.current();
    if (valueToken.kind !== 'string') {
      this.fail('Expected a quoted label value');
    }
    this.index += 1;
    this.validateLabelName(nameToken.value, nameToken.kind === 'identifier');
    this.validateMatcherRegex(operatorToken.value, valueToken.value);
    matchers.push({
      name: nameToken.value,
      operator: operatorToken.value as '=' | '!=' | '=~' | '!~',
      value: valueToken.value,
    });
  }

  private validateMatcherRegex(operator: string, value: string): void {
    if (operator !== '=~' && operator !== '!~') {
      return;
    }
    try {
      compilePrometheusRegex(value);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  private validateSelectorMatchers(
    matchers: SelectorExpression['matchers'][number][],
    metricName: string | undefined,
    allowEmptyMatchers: boolean,
  ): void {
    if (matchers.length === 0 && !allowEmptyMatchers) {
      this.fail('A selector needs a metric name or at least one label matcher');
    }
    if (
      !allowEmptyMatchers &&
      metricName === undefined &&
      !matchers.some((matcher) => this.matchesEmpty(matcher) === false)
    ) {
      this.fail(
        'A selector must include a matcher that ' +
          'does not match the empty string',
      );
    }
  }

  private parseSelectorRange(
    selectorName: string,
    matchers: SelectorExpression['matchers'][number][],
  ): Expression {
    let rangeMs: number | undefined;
    let rangeExpression: DurationExpression | undefined;
    if (this.consumePunctuation('[')) {
      const parsedRange = this.parseDurationExpression();
      const staticRangeMs = staticDurationMilliseconds(parsedRange);
      rangeMs = staticRangeMs ?? 0;
      if (staticRangeMs === undefined) {
        rangeExpression = parsedRange;
      }
      if (staticRangeMs !== undefined && staticRangeMs <= 0) {
        this.fail('A range selector range must be greater than zero');
      }
      if (this.consumePunctuation(':')) {
        return this.parseSelectorSubquery(
          selectorName,
          matchers,
          parsedRange,
          staticRangeMs,
        );
      }
      this.expectPunctuation(']');
    }
    const modifiers = this.parseSelectorModifiers();
    return {
      kind: 'selector',
      name: selectorName,
      matchers,
      ...(rangeMs === undefined ? {} : { rangeMs }),
      ...(rangeExpression === undefined ? {} : { rangeExpression }),
      ...modifiers,
    };
  }

  private parseSelectorSubquery(
    selectorName: string,
    matchers: SelectorExpression['matchers'][number][],
    rangeExpression: DurationExpression,
    staticRangeMs: number | undefined,
  ): SubqueryExpression {
    const { stepExpression, stepMs } = this.parseSubqueryStep();
    this.expectPunctuation(']');
    const modifiers = this.parseSelectorModifiers();
    if (modifiers.rangeModifier !== undefined) {
      this.fail('Extended range selectors are not supported for subqueries');
    }
    return {
      kind: 'subquery',
      expression: {
        kind: 'selector',
        name: selectorName,
        matchers,
        offsetMs: 0,
      },
      rangeMs: staticRangeMs ?? 0,
      ...(staticRangeMs === undefined ? { rangeExpression } : {}),
      ...(stepMs === undefined ? {} : { stepMs }),
      ...(stepExpression === undefined ||
      staticDurationMilliseconds(stepExpression) !== undefined
        ? {}
        : { stepExpression }),
      ...modifiers,
    };
  }

  private parseSubqueryStep(): {
    stepExpression?: DurationExpression;
    stepMs?: number;
  } {
    if (this.current().kind === 'punctuation' && this.current().value === ']') {
      return {};
    }
    const stepExpression = this.parseDurationExpression();
    const staticStepMs = staticDurationMilliseconds(stepExpression);
    const stepMs = staticStepMs ?? 0;
    if (staticStepMs !== undefined && staticStepMs <= 0) {
      this.fail('A subquery resolution must be greater than zero');
    }
    return { stepExpression, stepMs };
  }

  protected parseSelectorModifiers(): {
    offsetMs: number;
    offsetExpression?: DurationExpression;
    at?: AtModifier;
    rangeModifier?: 'anchored' | 'smoothed';
  } {
    let offsetMs = 0;
    let offsetExpression: DurationExpression | undefined;
    let hasOffset = false;
    let at: AtModifier | undefined;
    let rangeModifier: 'anchored' | 'smoothed' | undefined;
    while (true) {
      if (
        this.current().kind === 'identifier' &&
        this.current().value.toLowerCase() === 'offset'
      ) {
        if (hasOffset) {
          this.fail('A selector can only have one offset modifier');
        }
        const parsedOffset = this.parseOffset();
        offsetMs = parsedOffset.offsetMs;
        offsetExpression = parsedOffset.offsetExpression;
        hasOffset = true;
      } else if (
        this.current().kind === 'punctuation' &&
        this.current().value === '@'
      ) {
        if (at) {
          this.fail('A selector can only have one @ modifier');
        }
        at = this.parseAtModifier();
      } else if (
        this.current().kind === 'identifier' &&
        ['anchored', 'smoothed'].includes(this.current().value.toLowerCase())
      ) {
        if (rangeModifier !== undefined) {
          this.fail('A selector can only have one extended range modifier');
        }
        rangeModifier = this.current().value.toLowerCase() as
          'anchored' | 'smoothed';
        this.index += 1;
      } else {
        break;
      }
    }
    return {
      offsetMs,
      ...(offsetExpression === undefined ? {} : { offsetExpression }),
      ...(at === undefined ? {} : { at }),
      ...(rangeModifier === undefined ? {} : { rangeModifier }),
    };
  }

  protected parseAtModifier(): AtModifier {
    this.expectPunctuation('@');
    const atKeyword = this.current().value.toLowerCase();
    if (
      this.current().kind === 'identifier' &&
      (atKeyword === 'start' || atKeyword === 'end')
    ) {
      const kind = atKeyword as 'start' | 'end';
      this.index += 1;
      this.expectPunctuation('(');
      this.expectPunctuation(')');
      return { kind };
    }
    let sign = 1;
    if (this.consumeOperator('-')) {
      sign = -1;
    } else {
      this.consumeOperator('+');
    }
    const value = this.current();
    if (value.kind !== 'number' && value.kind !== 'duration') {
      this.fail('Expected a timestamp, start(), or end() after @');
    }
    const timestampMs =
      value.kind === 'duration'
        ? sign * parsePromQLDuration(value.value)
        : Math.round(sign * parsePromQLNumber(value.value) * 1_000);
    if (!Number.isSafeInteger(timestampMs)) {
      this.fail('The @ timestamp must be a safe millisecond integer');
    }
    this.index += 1;
    return { kind: 'timestamp', timestampMs };
  }

  protected parseOffset(): {
    offsetMs: number;
    offsetExpression?: DurationExpression;
  } {
    this.index += 1; // parseSelectorModifiers matched the offset keyword.
    let expression: DurationExpression;
    if (this.current().kind === 'punctuation' && this.current().value === '(') {
      // Keep the parentheses so formatting does not change precedence.
      expression = this.parseDurationPrimary();
    } else {
      let sign: '+' | '-' | undefined;
      if (this.consumeOperator('-')) {
        sign = '-';
      } else if (this.consumeOperator('+')) {
        sign = '+';
      }
      expression = this.parseDurationPrimary();
      if (sign) {
        expression = { kind: 'unary', operator: sign, expression };
      }
    }
    const milliseconds = staticDurationMilliseconds(expression);
    return milliseconds === undefined
      ? { offsetMs: 0, offsetExpression: expression }
      : { offsetMs: milliseconds };
  }

  protected parseDurationExpression(minimumPrecedence = 1): DurationExpression {
    let left = this.parseDurationUnary();
    while (true) {
      const token = this.current();
      const operator = token.kind === 'operator' ? token.value : '';
      const rank = durationPrecedence[operator];
      if (rank === undefined || rank < minimumPrecedence) {
        break;
      }
      this.index += 1;
      const nextMinimum = operator === '^' ? rank : rank + 1;
      const right = this.parseDurationExpression(nextMinimum);
      left = {
        kind: 'binary',
        operator: operator as '+' | '-' | '*' | '/' | '%' | '^',
        left,
        right,
      };
    }
    return left;
  }

  protected parseDurationUnary(): DurationExpression {
    if (this.consumeOperator('-')) {
      return {
        kind: 'unary',
        operator: '-',
        expression: this.parseDurationExpression(durationPrecedence['^']!),
      };
    }
    if (this.consumeOperator('+')) {
      return {
        kind: 'unary',
        operator: '+',
        expression: this.parseDurationExpression(durationPrecedence['^']!),
      };
    }
    return this.parseDurationPrimary();
  }

  protected parseDurationPrimary(): DurationExpression {
    const token = this.current();
    if (token.kind === 'duration') {
      this.index += 1;
      return {
        kind: 'literal',
        seconds: parsePromQLDuration(token.value) / 1_000,
        durationLiteral: true,
      };
    }
    if (token.kind === 'number') {
      this.index += 1;
      const seconds = parsePromQLNumber(token.value);
      if (!Number.isFinite(seconds)) {
        this.fail('A duration number must be finite');
      }
      return { kind: 'literal', seconds, durationLiteral: false };
    }
    if (token.kind === 'punctuation' && token.value === '(') {
      this.index += 1;
      const expression = this.parseDurationExpression();
      this.expectPunctuation(')');
      if (expression.kind === 'literal') {
        return { kind: 'unary', operator: '+', expression, wrapped: true };
      }
      return { ...expression, wrapped: true };
    }
    const durationFunctionName = token.value.toLowerCase();
    if (
      token.kind === 'identifier' &&
      ['step', 'range', 'min_of', 'max_of'].includes(durationFunctionName) &&
      this.tokens[this.index + 1]?.value === '('
    ) {
      this.index += 1;
      this.expectPunctuation('(');
      const args: DurationExpression[] = [];
      if (this.current().value !== ')') {
        args.push(this.parseDurationExpression());
        while (this.consumePunctuation(',')) {
          args.push(this.parseDurationExpression());
        }
      }
      this.expectPunctuation(')');
      const expected =
        durationFunctionName === 'min_of' || durationFunctionName === 'max_of'
          ? 2
          : 0;
      if (args.length !== expected) {
        this.fail(`${token.value} expects ${expected} duration arguments`);
      }
      return {
        kind: 'function',
        name: durationFunctionName as 'step' | 'range' | 'min_of' | 'max_of',
        arguments: args,
      };
    }
    this.fail(
      `Expected a duration value, found ${JSON.stringify(token.value)}`,
    );
  }

  protected parseLabelList(): readonly string[] {
    this.expectPunctuation('(');
    const labels: string[] = [];
    if (this.current().value !== ')') {
      const first = this.current();
      if (first.kind !== 'identifier' && first.kind !== 'string') {
        this.fail('Expected a grouping label');
      }
      this.validateLabelName(first.value, first.kind === 'identifier');
      labels.push(first.value);
      this.index += 1;
      while (this.consumePunctuation(',')) {
        if (
          this.current().kind === 'punctuation' &&
          this.current().value === ')'
        ) {
          break;
        }
        const label = this.current();
        if (label.kind !== 'identifier' && label.kind !== 'string') {
          this.fail('Expected a grouping label');
        }
        this.validateLabelName(label.value, label.kind === 'identifier');
        labels.push(label.value);
        this.index += 1;
      }
    }
    this.expectPunctuation(')');
    return labels;
  }

  protected matchesEmpty(
    matcher: SelectorExpression['matchers'][number],
  ): boolean {
    switch (matcher.operator) {
      case '=':
        return matcher.value === '';
      case '!=':
        return matcher.value !== '';
      case '=~':
        return matchesPrometheusRegex(matcher.value, '');
      case '!~':
        return !matchesPrometheusRegex(matcher.value, '');
    }
  }

  protected validateMetricName(name: string, unquoted = false): void {
    if (
      unquoted &&
      !isUnquotedPromQLMetricName(
        name,
        this.options.allowUnquotedUTF8Names ?? true,
      )
    ) {
      this.fail(`Invalid unquoted metric name: ${JSON.stringify(name)}`);
    }
    try {
      validateModelMetricName(name);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  protected validateLabelName(name: string, unquoted: boolean): void {
    if (
      unquoted &&
      !isUnquotedPromQLLabelName(
        name,
        this.options.allowUnquotedUTF8Names ?? true,
      )
    ) {
      this.fail(`Invalid unquoted label name: ${JSON.stringify(name)}`);
    }
    try {
      validateModelLabelName(name);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  protected current(): Token {
    return this.tokens[this.index]!;
  }

  protected peek(distance: number): Token {
    return this.tokens[this.index + distance]!;
  }

  protected expectPunctuation(value: string): void {
    if (!this.consumePunctuation(value)) {
      this.fail(`Expected ${JSON.stringify(value)}`);
    }
  }

  protected consumePunctuation(value: string): boolean {
    if (
      this.current().kind !== 'punctuation' ||
      this.current().value !== value
    ) {
      return false;
    }
    this.index += 1;
    return true;
  }

  protected consumeOperator(value: string): boolean {
    if (this.current().kind !== 'operator' || this.current().value !== value) {
      return false;
    }
    this.index += 1;
    return true;
  }

  protected consumeIdentifier(value: string): boolean {
    if (
      this.current().kind !== 'identifier' ||
      this.current().value.toLowerCase() !== value.toLowerCase()
    ) {
      return false;
    }
    this.index += 1;
    return true;
  }

  protected fail(message: string): never {
    throw new SyntaxError(`${message} at offset ${this.current().offset}`);
  }
}
