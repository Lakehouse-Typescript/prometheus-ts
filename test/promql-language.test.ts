import { describe, expect, test, vi } from 'vitest';
import {
  formatPromQL,
  formatPrometheusDuration,
  parsePromQL,
  tokenizePromQL,
  translatePromQLAst,
  validatePromQLExpression,
} from '../src/promql/index.js';
import { formatPromQLNumber } from '../src/promql/format.js';
import type {
  DurationExpression,
  Expression,
  SelectorExpression,
} from '../src/promql/ast.js';
import * as modelLabels from '../src/model/labels.js';
import * as prometheusRegex from '../src/util/prometheus-regex.js';

describe('PromQL lexer', () => {
  test('tokenizes identifiers, numbers, durations, operators, comments and strings', () => {
    const tokens = tokenizePromQL(
      'up + 1_000 + .5 + 0xff + 5e-1 # comment\nmetric[5m]',
    );
    expect(tokens.map(({ kind, value }) => [kind, value])).toEqual([
      ['identifier', 'up'],
      ['operator', '+'],
      ['number', '1_000'],
      ['operator', '+'],
      ['number', '.5'],
      ['operator', '+'],
      ['number', '0xff'],
      ['operator', '+'],
      ['number', '5e-1'],
      ['identifier', 'metric'],
      ['punctuation', '['],
      ['duration', '5m'],
      ['punctuation', ']'],
      ['eof', ''],
    ]);
    expect(
      tokenizePromQL("\"a\\n\\x41\\u03bb\" 'b\\'c' `raw\\n`").map(
        ({ value }) => value,
      ),
    ).toEqual(['a\nAλ', "b'c", 'raw\\n', '']);
    expect(
      tokenizePromQL('"\\101\\U0001F600"').map(({ value }) => value),
    ).toEqual(['A😀', '']);
    expect(tokenizePromQL('"\\xc3\\xa9"')[0]?.value).toBe('é');
    expect(tokenizePromQL('"ÿ"')[0]?.value).toBe('ÿ');
    const invalidUtf8 = tokenizePromQL('"\\xff"')[0]?.value;
    expect(invalidUtf8).toBe(String.fromCharCode(0xdcff));
    expect(() => modelLabels.validateLabelName(invalidUtf8 ?? '')).toThrow(
      'Invalid label name',
    );
    expect(tokenizePromQL('µ_total')[0]?.value).toBe('µ_total');
  });

  test('rejects malformed strings, escapes, numbers and durations', () => {
    for (const source of [
      '"unterminated',
      '`unterminated',
      '"line\nbreak"',
      '"\\q"',
      '"\\40"',
      '"\\xG0"',
      '"\\400"',
      '"\\uD800"',
    ]) {
      expect(() => tokenizePromQL(source)).toThrow();
    }
  });
});

describe('PromQL parser', () => {
  test('parses selectors, matchers, quoted names and range selectors', () => {
    const selector = parsePromQL(
      'http_requests_total{job="api",instance' +
        '!="",zone=~"west|east"}[5m] offset -1h ' +
        '@ -1.5 anchored',
    );
    expect(selector).toMatchObject({
      kind: 'selector',
      name: 'http_requests_total',
      rangeMs: 300_000,
      offsetMs: -3_600_000,
      at: { kind: 'timestamp', timestampMs: -1_500 },
      rangeModifier: 'anchored',
    });
    expect(parsePromQL('{"metric-name",job="api"}')).toMatchObject({
      kind: 'selector',
      matchers: [
        { name: '__name__', value: 'metric-name' },
        { name: 'job', operator: '=', value: 'api' },
      ],
    });
    expect(parsePromQL('{"metric-name"}')).toMatchObject({
      kind: 'selector',
      matchers: [{ name: '__name__', value: 'metric-name' }],
    });
    expect(parsePromQL('{"job name"="api"}')).toMatchObject({
      kind: 'selector',
      matchers: [{ name: 'job name', value: 'api' }],
    });
    expect(parsePromQL('metric[5m] smoothed')).toMatchObject({
      rangeModifier: 'smoothed',
    });
    expect(() => parsePromQL('{job=""}')).toThrow(
      'does not match the empty string',
    );
    expect(() => parsePromQL('{job=~".*"}')).toThrow(
      'does not match the empty string',
    );
    expect(() => parsePromQL('{job=~"["}')).toThrow();
    expect(() => parsePromQL('bool')).toThrow('Reserved PromQL keyword');
    expect(() => parsePromQL('metric[0s]')).toThrow('greater than zero');
    expect(parsePromQL('metric anchored')).toMatchObject({
      kind: 'selector', rangeModifier: 'anchored',
    });
    expect(() => parsePromQL('metric[5ms2s]')).toThrow(
      'Invalid duration unit order',
    );
  });

  test('parses aggregate forms, grouping and parameterized operators', () => {
    expect(parsePromQL('sum by(job, region) (up)')).toMatchObject({
      kind: 'aggregate',
      operator: 'sum',
      grouping: { mode: 'by', labels: ['job', 'region'] },
    });
    expect(parsePromQL('max(up) without (instance,)')).toMatchObject({
      kind: 'aggregate',
      operator: 'max',
      grouping: { mode: 'without', labels: ['instance'] },
    });
    expect(parsePromQL('topk(3, up) by(job)')).toMatchObject({
      kind: 'aggregate',
      operator: 'topk',
      parameter: { kind: 'number', value: 3 },
    });
    expect(parsePromQL('count_values("kind", up)')).toMatchObject({
      kind: 'aggregate',
      operator: 'count_values',
      parameter: { kind: 'string', value: 'kind' },
    });
    expect(() => parsePromQL('sum()')).toThrow('expects 1 argument');
    expect(() => parsePromQL('topk(up)')).toThrow('expects 2 arguments');
    expect(() => parsePromQL('sum by(job) (up) without(instance)')).toThrow(
      'one grouping modifier',
    );
  });

  test('parses binary matching, bool, group cardinality and fill modifiers', () => {
    const expression = parsePromQL(
      'left > bool on(instance) ' +
        'group_left(job) fill_left(0) ' +
        'fill_right(-1) right',
    );
    expect(expression).toMatchObject({
      kind: 'binary',
      operator: '>',
      bool: true,
      vectorMatching: {
        mode: 'on',
        labels: ['instance'],
        cardinality: 'many-to-one',
        include: ['job'],
        fillValues: { left: 0, right: -1 },
      },
    });
    expect(
      parsePromQL('left + ignoring(zone) group_right fill(NaN) right'),
    ).toMatchObject({
      vectorMatching: {
        mode: 'ignoring',
        labels: ['zone'],
        cardinality: 'one-to-many',
        fillValues: { left: NaN, right: NaN },
      },
    });
    expect(() => parsePromQL('left and fill(1) right')).toThrow(
      'Fill modifiers cannot be used with set operators',
    );
    expect(() => parsePromQL('left + fill_left(1) fill_left(2) right')).toThrow(
      'only be combined with fill_right',
    );
    expect(() =>
      parsePromQL('left + fill_right(1) fill_left(2) fill_right(3) right'),
    ).toThrow('specified once per side');
  });

  test('parses functions, info selectors, subqueries and dynamic duration expressions', () => {
    expect(parsePromQL('rate(http_requests_total[5m])')).toMatchObject({
      kind: 'call',
      name: 'rate',
    });
    expect(parsePromQL('info(up, {job="api"})')).toMatchObject({
      kind: 'call',
      name: 'info',
      arguments: [
        { kind: 'selector', name: 'up' },
        { kind: 'selector', name: '' },
      ],
    });
    expect(() => parsePromQL('info(up, job)')).toThrow(
      'label selector as its second argument',
    );
    expect(parsePromQL('info(up, {job="api"} offset 1m)')).toMatchObject({
      kind: 'call',
      arguments: [{ kind: 'selector' }, { kind: 'selector', offsetMs: 60_000 }],
    });
    expect(
      parsePromQL('rate(http_requests_total[5m])[1h:5m] @ start() offset 1m'),
    ).toMatchObject({
      kind: 'subquery',
      rangeMs: 3_600_000,
      stepMs: 300_000,
      at: { kind: 'start' },
      offsetMs: 60_000,
    });
    expect(parsePromQL('metric[range():step()]')).toMatchObject({
      kind: 'subquery',
      rangeMs: 0,
      stepMs: 0,
    });
    expect(parsePromQL('metric[5m] offset (min_of(1m, 2m))')).toMatchObject({
      kind: 'selector',
      offsetExpression: { kind: 'function', name: 'min_of' },
    });
    expect(parsePromQL('up[5m]')).toMatchObject({
      kind: 'selector',
      rangeMs: 300_000,
    });
    expect(() => parsePromQL('sum(up)[5m]')).toThrow('subquery with ":"');
    expect(() => parsePromQL('metric[5m:0s]')).toThrow(
      'resolution must be greater than zero',
    );
    expect(() => parsePromQL('abs(up)[5m:0s]')).toThrow(
      'resolution must be greater than zero',
    );
    expect(() => parsePromQL('abs(up)[5m:1m] anchored')).toThrow(
      'Extended range selectors',
    );
    expect(() => parsePromQL('metric[5m:] anchored')).toThrow(
      'Extended range selectors',
    );
    expect(() => parsePromQL('metric[5m] offset 1m offset 2m')).toThrow(
      'only have one offset',
    );
    expect(() => parsePromQL('metric @ start() @ end()')).toThrow(
      'only have one @ modifier',
    );
    expect(() => parsePromQL('metric[5m] anchored smoothed')).toThrow(
      'only have one extended range modifier',
    );
  });

  test('parses every static duration operator, matcher emptiness rule, and fill literal form', () => {
    const ranges = [
      ['metric[1h + 2m]', 3_720_000],
      ['metric[1h - 2m]', 3_480_000],
      ['metric[30s * 2]', 60_000],
      ['metric[2m / 2]', 60_000],
      ['metric[5m % 2m]', 60_000],
      ['metric[2 ^ 3]', 8_000],
    ] as const;
    for (const [source, rangeMs] of ranges) {
      expect(parsePromQL(source)).toMatchObject({ rangeMs });
    }
    expect(parsePromQL('metric[+(5m)]')).toMatchObject({ rangeMs: 300_000 });
    expect(parsePromQL('metric offset -(5m)')).toMatchObject({
      offsetMs: -300_000,
    });
    expect(parsePromQL('metric[5m + range()]')).toMatchObject({
      rangeMs: 0,
      rangeExpression: { kind: 'binary' },
    });
    expect(parsePromQL('metric[5m:step()]')).toMatchObject({
      kind: 'subquery',
      stepMs: 0,
      stepExpression: { kind: 'function', name: 'step' },
    });

    expect(parsePromQL('{job!=""}')).toMatchObject({ kind: 'selector' });
    expect(parsePromQL('{job!~".*"}')).toMatchObject({ kind: 'selector' });
    expect(() => parsePromQL('{job!~"api"}')).toThrow(
      'does not match the empty string',
    );
    expect(parsePromQL('left + fill(+Inf) right')).toMatchObject({
      vectorMatching: { fillValues: { left: Infinity, right: Infinity } },
    });
    expect(parsePromQL('left + fill(-Inf) right')).toMatchObject({
      vectorMatching: { fillValues: { left: -Infinity, right: -Infinity } },
    });
    expect(parsePromQL('left + fill(5m) right')).toMatchObject({
      vectorMatching: { fillValues: { left: 300, right: 300 } },
    });
    expect(() => parsePromQL('left + fill("bad") right')).toThrow(
      'numeric literal',
    );
    expect(() => parsePromQL('left + fill_left(1) fill(2) right')).toThrow(
      'only be combined with fill_right',
    );
    expect(() => parsePromQL('left + fill_right(1) fill(2) right')).toThrow(
      'only be combined with fill_left',
    );
  });

  test('rejects extended range modifiers anywhere inside a subquery expression', () => {
    const expressions = [
      '(metric[5m] smoothed)[1h:1m]',
      '(-(metric[5m] anchored))[1h:1m]',
      '((metric[5m] smoothed) + up)[1h:1m]',
      'sum(metric[5m] anchored)[1h:1m]',
      'abs(metric[5m] smoothed)[1h:1m]',
      '((metric[5m] anchored)[2h:1m])[1h:1m]',
    ];
    for (const source of expressions) {
      expect(() => parsePromQL(source), source).toThrow(
        'Extended range selectors',
      );
    }
    expect(parsePromQL('(metric[1m:10s])[5m:1m]')).toMatchObject({
      kind: 'subquery',
      expression: { kind: 'subquery' },
    });
  });

  test('validates expression syntax and UTF-8 identifiers', () => {
    expect(() => parsePromQL('')).toThrow('expression is empty');
    expect(() => parsePromQL('1'.repeat(16_385))).toThrow('exceeds 16384');
    expect(() => parsePromQL('up trailing')).toThrow('Unexpected token');
    expect(parsePromQL('µ_total')).toMatchObject({ name: 'µ_total' });
    expect(
      parsePromQL('µ_total', { allowUnquotedUTF8Names: true }),
    ).toMatchObject({ name: 'µ_total' });
    expect(() => parsePromQL('up +')).toThrow('Expected an expression');
    expect(() => parsePromQL('up{job="api" instance="a"}')).toThrow(
      'Expected "}"',
    );
    expect(() => parsePromQL('{"one","two"}')).toThrow(
      'only contain one quoted metric name',
    );
    expect(() => parsePromQL('{"quoted.metric" job="api"}')).toThrow(
      'Expected a comma or closing brace',
    );
    expect(() => parsePromQL('up{job}')).toThrow(
      'Expected a label matcher operator',
    );
    expect(() => parsePromQL('abs(up)[true:]')).toThrow(
      'Expected a duration value',
    );
    expect(() => parsePromQL('sum by(1) (up)')).toThrow(
      'Expected a grouping label',
    );
    expect(parsePromQL('{"bad\\nmetric"}')).toMatchObject({
      matchers: [
        expect.objectContaining({ name: '__name__', value: 'bad\nmetric' }),
      ],
    });
    expect(parsePromQL('up{"bad\\nlabel"="x"}')).toMatchObject({
      matchers: expect.arrayContaining([
        expect.objectContaining({ name: 'bad\nlabel', value: 'x' }),
      ]),
    });
  });

  test('covers dynamic duration bounds, omitted subquery steps, and malformed selector tokens', () => {
    expect(parsePromQL('metric[+range()]')).toMatchObject({
      kind: 'selector',
      rangeMs: 0,
      rangeExpression: {
        kind: 'unary',
        expression: { kind: 'function', name: 'range' },
      },
    });
    expect(parsePromQL('metric[9007199254741]')).toMatchObject({
      kind: 'selector',
      rangeMs: 0,
      rangeExpression: { kind: 'literal' },
    });
    expect(() => parsePromQL('sum(up)[0s:]')).toThrow(
      'subquery range must be greater than zero',
    );
    expect(parsePromQL('sum(up)[range():]')).toMatchObject({
      kind: 'subquery',
      rangeMs: 0,
      rangeExpression: { kind: 'function', name: 'range' },
    });
    expect(parsePromQL('sum(up)[range():step()]')).toMatchObject({
      kind: 'subquery',
      rangeMs: 0,
      rangeExpression: { kind: 'function', name: 'range' },
      stepMs: 0,
      stepExpression: { kind: 'function', name: 'step' },
    });
    const subqueryWithoutStep = parsePromQL('sum(up)[5m:]');
    expect(subqueryWithoutStep).toMatchObject({
      kind: 'subquery',
      rangeMs: 300_000,
    });
    expect(subqueryWithoutStep).not.toHaveProperty('stepMs');
    expect(parsePromQL('metric[5m:]')).toMatchObject({
      kind: 'subquery',
      rangeMs: 300_000,
    });
    expect(() => parsePromQL('topk(metric[5m] anchored, up)[1h:1m]')).toThrow(
      'Extended range selectors',
    );
    expect(() => parsePromQL('(up + metric[5m] anchored)[1h:1m]')).toThrow(
      'Extended range selectors',
    );
    expect(() => parsePromQL('info(up, {})')).toThrow(
      'info data label selector must contain at least one label matcher ' +
        'at offset 9',
    );
    expect(parsePromQL('info(up, {env=~".+"})')).toMatchObject({
      kind: 'call',
      name: 'info',
    });
    expect(() => parsePromQL('{}')).toThrow(
      'needs a metric name or at least one label matcher',
    );
    expect(() => parsePromQL('metric[step(1m)]')).toThrow(
      'step expects 0 duration arguments',
    );
    expect(() => parsePromQL('sum(up)[-5m:]')).toThrow(
      'subquery range must be greater than zero',
    );
    expect(parsePromQL('metric[(range())]')).toMatchObject({
      kind: 'selector',
      rangeMs: 0,
    });
    expect(() => parsePromQL('metric[1e309:]')).toThrow(
      'duration number must be finite',
    );
    expect(() => parsePromQL('up @ "now"')).toThrow('Expected a timestamp');
    expect(() => parsePromQL('up @ 9007199254741')).toThrow(
      'safe millisecond integer',
    );
    expect(parsePromQL('up offset +1m')).toMatchObject({ offsetMs: 60_000 });
    expect(parsePromQL('left + fill_right(1) right')).toMatchObject({
      vectorMatching: { fillValues: { right: 1 } },
    });
    expect(
      parsePromQL('left + fill_right(1) fill_left(2) right'),
    ).toMatchObject({ vectorMatching: { fillValues: { left: 2, right: 1 } } });

    expect(parsePromQL('sum by() (up)')).toMatchObject({
      kind: 'aggregate',
      grouping: { labels: [] },
    });
    expect(() => parsePromQL('sum by(job, 1) (up)')).toThrow(
      'Expected a grouping label',
    );
    expect(() => parsePromQL('up{1="api"}')).toThrow('Expected a label name');
    expect(() => parsePromQL('up{job=api}')).toThrow(
      'Expected a quoted label value',
    );
    expect(() => parsePromQL('up{:job="api"}')).toThrow(
      'Invalid unquoted label name',
    );
  });

  test('preserves parser error messages when dependencies throw non-Error values', () => {
    const metricValidation = vi
      .spyOn(modelLabels, 'validateMetricName')
      .mockImplementation(() => {
        throw 'metric validation failed';
      });
    try {
      expect(() => parsePromQL('{"metric"}')).toThrow(
        'metric validation failed',
      );
    } finally {
      metricValidation.mockRestore();
    }

    const labelValidation = vi
      .spyOn(modelLabels, 'validateLabelName')
      .mockImplementation(() => {
        throw 'label validation failed';
      });
    try {
      expect(() => parsePromQL('up{job="api"}')).toThrow(
        'label validation failed',
      );
    } finally {
      labelValidation.mockRestore();
    }

    const regexCompilation = vi
      .spyOn(prometheusRegex, 'compilePrometheusRegex')
      .mockImplementation(() => {
        throw 'regex compilation failed';
      });
    try {
      expect(() => parsePromQL('up{job=~"api"}')).toThrow(
        'regex compilation failed',
      );
    } finally {
      regexCompilation.mockRestore();
    }
  });
});

describe('PromQL validation, formatting and AST translation', () => {
  test('validates function arity, argument types, comparisons and experimental expressions', () => {
    expect(() =>
      validatePromQLExpression(parsePromQL('rate(up[5m])')),
    ).not.toThrow();
    expect(() => validatePromQLExpression(parsePromQL('rate(1)'))).toThrow(
      'must be matrix',
    );
    expect(() => validatePromQLExpression(parsePromQL('abs()'))).toThrow(
      'expects 1 argument',
    );
    expect(() =>
      validatePromQLExpression(parsePromQL('missing_function(up)')),
    ).toThrow('not defined');
    expect(() =>
      validatePromQLExpression(parsePromQL('topk("n", up)')),
    ).toThrow('parameter must be scalar');
    expect(() =>
      validatePromQLExpression(parsePromQL('count_values(3, up)')),
    ).toThrow('parameter must be string');
    expect(() => validatePromQLExpression(parsePromQL('1 > 2'))).toThrow(
      'must use BOOL',
    );
    const invalidBoolExpression: Expression = {
      kind: 'binary',
      operator: '+',
      bool: true,
      left: { kind: 'number', value: 1 },
      right: { kind: 'number', value: 2 },
    };
    expect(() => validatePromQLExpression(invalidBoolExpression)).toThrow(
      'bool modifier',
    );
    expect(() =>
      validatePromQLExpression(parsePromQL('limitk(2, up)')),
    ).toThrow('experimental');
    expect(() =>
      validatePromQLExpression(parsePromQL('up + fill(0) down')),
    ).toThrow('Fill modifiers are experimental');
    expect(() =>
      validatePromQLExpression(parsePromQL('up + fill(0) down'), {
        enableBinopFillModifiers: true,
      }),
    ).not.toThrow();
    expect(() =>
      validatePromQLExpression(parsePromQL('metric[range()]')),
    ).toThrow('experimental');
    expect(() =>
      validatePromQLExpression(parsePromQL('metric[range()]'), {
        enableExperimentalFunctions: true,
      }),
    ).not.toThrow();
    expect(() =>
      validatePromQLExpression(parsePromQL('rate((up)[5m:1m])')),
    ).not.toThrow();
    expect(() => validatePromQLExpression(parsePromQL('(1)[5m:1m]'))).toThrow(
      'A subquery requires an instant vector',
    );
  });

  test('validates variadic arities, sparse arguments, dynamic modifiers and binary operand types', () => {
    expect(() => validatePromQLExpression(parsePromQL('label_join()'))).toThrow(
      'label_join expects at least 3 arguments',
    );
    const tooManyHistogramQuantileArgs: Expression = {
      kind: 'call',
      name: 'histogram_quantiles',
      arguments: Array.from(
        { length: 14 },
        () => ({ kind: 'number', value: 1 }) as const,
      ),
    };
    expect(() =>
      validatePromQLExpression(tooManyHistogramQuantileArgs, {
        enableExperimentalFunctions: true,
      }),
    ).toThrow('histogram_quantiles expects 3 to 12 arguments');

    const sparseArguments: Expression[] = [
      parsePromQL('up'),
      { kind: 'string', value: 'dst' },
    ];
    sparseArguments.length = 3;
    expect(() =>
      validatePromQLExpression({
        kind: 'call',
        name: 'label_join',
        arguments: sparseArguments,
      }),
    ).toThrow('label_join argument 3 is missing');

    expect(() =>
      validatePromQLExpression(
        parsePromQL('metric[range()] offset min_of(1m, 2m)'),
        { enableExperimentalFunctions: true },
      ),
    ).not.toThrow();
    expect(() =>
      validatePromQLExpression(
        parsePromQL('metric[range():step()] offset min_of(1m, 2m)'),
        { enableExperimentalFunctions: true },
      ),
    ).not.toThrow();

    expect(() =>
      validatePromQLExpression(parsePromQL('up and down')),
    ).not.toThrow();
    expect(() => validatePromQLExpression(parsePromQL('1 and up'))).toThrow(
      'does not accept scalar and vector',
    );
    expect(() => validatePromQLExpression(parsePromQL('up and 1'))).toThrow(
      'does not accept vector and scalar',
    );
    expect(() =>
      validatePromQLExpression({
        kind: 'binary',
        operator: '+',
        bool: false,
        left: {
          kind: 'binary',
          operator: '+',
          bool: false,
          left: { kind: 'number', value: 1 },
          right: { kind: 'number', value: 2 },
        },
        right: parsePromQL('up'),
      }),
    ).not.toThrow();
    expect(() =>
      validatePromQLExpression({
        kind: 'binary',
        operator: '+',
        bool: false,
        left: {
          kind: 'binary',
          operator: '+',
          bool: false,
          left: parsePromQL('up'),
          right: { kind: 'number', value: 2 },
        },
        right: parsePromQL('down'),
      }),
    ).not.toThrow();
    expect(() =>
      validatePromQLExpression({
        kind: 'binary',
        operator: '+',
        bool: false,
        left: { kind: 'call', name: 'unknown_nested', arguments: [] },
        right: parsePromQL('up'),
      }),
    ).toThrow('unknown_nested');
  });

  test('formats numbers, durations, selectors, matching and aggregations canonically', () => {
    expect(formatPromQLNumber(-0)).toBe('-0');
    expect(formatPromQLNumber(1e-7)).toBe('0.0000001');
    expect(formatPromQLNumber(1.25e-7)).toBe('0.000000125');
    expect(formatPromQLNumber(-1e21)).toBe('-1000000000000000000000');
    expect(formatPromQLNumber(Infinity)).toBe('+Inf');
    expect(formatPrometheusDuration(-3_661_001)).toBe('-1h1m1s1ms');
    expect(() => formatPrometheusDuration(Infinity)).toThrow('finite');
    expect(formatPromQL('sum by(job) (rate(up[5m]))')).toBe(
      'sum by (job) (rate(up[5m]))',
    );
    expect(formatPromQL('left + on(job) group_left(instance) right')).toContain(
      'group_left (instance)',
    );
    expect(formatPromQL('-2^2')).toBe('-(2 ^ 2)');
    expect(
      formatPromQL('metric{service.name="api"}', {
        allowUnquotedUTF8Names: true,
      }),
    ).toContain('service.name');
    expect(
      formatPromQL('metric{service.name="api"}', {
        allowUnquotedUTF8Names: false,
      }),
    ).toContain('"service.name"');
    expect(formatPromQL('left + fill_left(NaN) right')).toContain(
      'fill_left (NaN)',
    );
    expect(formatPromQL('a + (b - c)')).toBe('a + (b - c)');
    expect(
      formatPromQL('label_replace(up, "dst", "value", "src", ".*")'),
    ).toContain('"dst"');
    expect(formatPromQL('metric offset 2s')).toBe('metric offset 2s');
    expect(formatPromQL('up > bool 0')).toBe('up > bool 0');
    expect(formatPromQL('a + (b ^ c)')).toBe('a + b ^ c');
    expect(formatPromQL('sum(up)')).toBe('sum(up)');
    expect(formatPromQL('topk(3, up)')).toBe('topk(3, up)');
    expect(formatPromQL('sum by () (up)')).toBe('sum(up)');
    expect(formatPromQL('sum without () (up)')).toBe('sum without () (up)');
    expect(formatPromQL('count_values by (job) ("v", up)')).toBe(
      'count_values by (job) ("v", up)',
    );
    expect(formatPromQL('-up')).toBe('-up');
    expect(
      formatPromQL({
        kind: 'unary',
        operator: '-',
        expression: { kind: 'number', value: 1 },
      }),
    ).toBe('-1');
  });

  test('formats selectors and strings so they parse back unchanged', () => {
    const options = { enableExperimentalFunctions: true };
    const roundTrip = (query: string): string => {
      const formatted = formatPromQL(query, options);
      expect(formatPromQL(formatted, options), query).toBe(formatted);
      return formatted;
    };
    // Parenthesized offset expressions keep their parentheses.
    expect(roundTrip('foo offset (-step()*2)')).toBe(
      'foo offset (-step() * 2)',
    );
    expect(roundTrip('foo offset ((step()) + 1s)')).toBe(
      'foo offset ((step()) + 1s)',
    );
    // Instant selectors keep their modifier, printed in Go's order.
    expect(roundTrip('foo smoothed')).toBe('foo smoothed');
    expect(roundTrip('foo offset 5m anchored @ 10')).toBe(
      'foo @ 10.000 anchored offset 5m',
    );
    expect(roundTrip('foo[5m] offset 1m @ 100 anchored')).toBe(
      'foo[5m] anchored @ 100.000 offset 1m',
    );
    // Invalid UTF-8 bytes print as \x escapes like Go's strconv.Quote.
    expect(roundTrip('foo{a="\\xff\\xc5b"}')).toBe('foo{a="\\xff\\xc5b"}');
    expect(roundTrip('foo{a="\\xe2\\x82\\xac"}')).toBe('foo{a="€"}');
    expect(roundTrip('foo{a="\\\\udc80"}')).toBe('foo{a="\\\\udc80"}');
    // Unary operators keep parentheses around lower-precedence operands.
    expect(
      formatPromQL({
        kind: 'selector',
        name: 'foo',
        matchers: [],
        offsetMs: 0,
        rangeMs: 0,
        rangeExpression: {
          kind: 'unary',
          operator: '-',
          expression: {
            kind: 'binary',
            operator: '+',
            left: { kind: 'function', name: 'step', arguments: [] },
            right: { kind: 'literal', seconds: 1, durationLiteral: true },
          },
        },
      }),
    ).toBe('foo[-(step() + 1s)]');
  });

  test('formats dynamic durations, quoted selectors, subqueries, precedence, and all matching modifiers', () => {
    const duration = (
      seconds: number,
      durationLiteral = true,
    ): DurationExpression => ({
      kind: 'literal',
      seconds,
      durationLiteral,
    });
    const dynamicRange: DurationExpression = {
      kind: 'binary',
      operator: '*',
      left: {
        kind: 'binary',
        operator: '+',
        left: duration(3_600),
        right: duration(300),
      },
      right: { kind: 'unary', operator: '-', expression: duration(2, false) },
    };
    const dynamicOffset: DurationExpression = {
      kind: 'function',
      name: 'max_of',
      arguments: [
        duration(60),
        { kind: 'function', name: 'step', arguments: [] },
      ],
    };
    const repeatedPower: DurationExpression = {
      kind: 'binary',
      operator: '^',
      left: {
        kind: 'binary',
        operator: '^',
        left: duration(1, false),
        right: duration(2, false),
      },
      right: {
        kind: 'binary',
        operator: '^',
        left: duration(3, false),
        right: duration(4, false),
      },
    };
    const higherPrecedenceDuration: DurationExpression = {
      kind: 'binary',
      operator: '+',
      left: {
        kind: 'binary',
        operator: '*',
        left: duration(1, false),
        right: duration(2, false),
      },
      right: duration(3, false),
    };
    const rightAssociatedDuration: DurationExpression = {
      kind: 'binary',
      operator: '+',
      left: duration(3, false),
      right: {
        kind: 'binary',
        operator: '+',
        left: duration(1, false),
        right: duration(2, false),
      },
    };
    expect(
      formatPromQL({
        kind: 'selector',
        name: 'metric',
        matchers: [],
        rangeMs: 0,
        offsetMs: 0,
        rangeExpression: repeatedPower,
      }),
    ).toBe('metric[(1 ^ 2) ^ 3 ^ 4]');
    expect(
      formatPromQL({
        kind: 'selector',
        name: 'metric',
        matchers: [],
        rangeMs: 0,
        offsetMs: 0,
        rangeExpression: higherPrecedenceDuration,
      }),
    ).toBe('metric[1 * 2 + 3]');
    expect(
      formatPromQL({
        kind: 'selector',
        name: 'metric',
        matchers: [],
        rangeMs: 0,
        offsetMs: 0,
        rangeExpression: rightAssociatedDuration,
      }),
    ).toBe('metric[3 + (1 + 2)]');
    const quotedSelector: SelectorExpression = {
      kind: 'selector',
      name: 'strange.metric',
      matchers: [
        { name: 'job-name', operator: '!=', value: 'x' },
        { name: '__name__', operator: '=', value: 'stale' },
      ],
      rangeMs: 0,
      rangeExpression: dynamicRange,
      rangeModifier: 'smoothed',
      offsetMs: 0,
      offsetExpression: dynamicOffset,
      at: { kind: 'end' },
    };
    expect(
      formatPromQL(quotedSelector, { allowUnquotedUTF8Names: false }),
    ).toBe(
      '{"job-name"!="x",__name__="stale",__na' +
        'me__="strange.metric"}[(1h + 5m) * -2] ' +
        'smoothed @ end() offset max_of(1m, ' +
        'step())',
    );
    expect(
      formatPromQL(
        {
          ...quotedSelector,
          name: 'métric',
          matchers: [{ name: '__name__', operator: '=', value: 'métric' }],
        },
        {
          allowUnquotedUTF8Names: true,
        },
      ),
    ).toBe('métric[(1h + 5m) * -2] smoothed @ end() offset max_of(1m, step())');

    const subquery: Expression = {
      kind: 'subquery',
      expression: {
        kind: 'binary',
        operator: '+',
        bool: false,
        left: {
          kind: 'selector',
          name: 'up',
          matchers: [{ name: '__name__', operator: '=', value: 'up' }],
          offsetMs: 0,
        },
        right: { kind: 'number', value: 1 },
      },
      rangeMs: 0,
      rangeExpression: { kind: 'function', name: 'range', arguments: [] },
      stepExpression: duration(5),
      offsetMs: -1_000,
      at: { kind: 'timestamp', timestampMs: 1_250 },
    };
    expect(formatPromQL(subquery)).toBe(
      '(up + 1)[range():5s] @ 1.250 offset -1s',
    );

    const matching: Expression = {
      kind: 'binary',
      operator: '+',
      bool: false,
      left: {
        kind: 'selector',
        name: 'up',
        matchers: [{ name: '__name__', operator: '=', value: 'up' }],
        offsetMs: 0,
      },
      right: { kind: 'number', value: 2 },
      vectorMatching: {
        mode: 'on',
        labels: [],
        cardinality: 'one-to-many',
        include: ['instance', 'job.name'],
        fillValues: { left: 0, right: 0 },
      },
    };
    expect(formatPromQL(matching, { allowUnquotedUTF8Names: false })).toBe(
      'up + on () group_right (instance, "job.name") fill (0) 2',
    );
    expect(
      formatPromQL({
        ...matching,
        vectorMatching: {
          mode: 'ignoring',
          labels: ['zone'],
          include: [],
          fillValues: { right: Infinity },
        },
      }),
    ).toBe('up + ignoring (zone) fill_right (+Inf) 2');

    expect(formatPromQL('a ^ b ^ c')).toBe('a ^ b ^ c');
    expect(formatPromQL('(a ^ b) ^ c')).toBe('(a ^ b) ^ c');
    expect(formatPromQL('a * (b + c)')).toBe('a * (b + c)');
    expect(formatPromQL('-Inf')).toBe('-Inf');
    expect(formatPromQL('+Inf')).toBe('+Inf');
    expect(formatPromQL('-NaN')).toBe('NaN');
    expect(formatPromQLNumber(1e21)).toBe('1000000000000000000000');
    expect(formatPrometheusDuration(0)).toBe('0s');
    expect(formatPrometheusDuration(31_536_000_000)).toBe('1y');
    expect(formatPrometheusDuration(604_800_000)).toBe('1w');
  });

  test('formats empty selectors, static subqueries, wrapped durations, and unknown AST operators', () => {
    const selector: SelectorExpression = {
      kind: 'selector',
      name: 'up',
      matchers: [],
      offsetMs: 0,
    };
    expect(formatPromQL({ kind: 'selector', matchers: [], offsetMs: 0 })).toBe(
      '{}',
    );
    expect(
      formatPromQL(
        {
          kind: 'selector',
          name: 'strange.metric',
          matchers: [
            { name: '__name__', operator: '=', value: 'strange.metric' },
          ],
          offsetMs: 0,
        },
        { allowUnquotedUTF8Names: false },
      ),
    ).toBe('{__name__="strange.metric"}');

    expect(
      formatPromQL({
        kind: 'subquery',
        expression: selector,
        rangeMs: 60_000,
        stepMs: 5_000,
        offsetMs: 0,
      }),
    ).toBe('up[1m:5s]');
    expect(
      formatPromQL({
        kind: 'subquery',
        expression: selector,
        rangeMs: 60_000,
        offsetMs: 0,
      }),
    ).toBe('up[1m:]');
    expect(
      formatPromQL({
        kind: 'subquery',
        expression: { kind: 'unary', operator: '-', expression: selector },
        rangeMs: 60_000,
        stepMs: 5_000,
        offsetMs: 0,
      }),
    ).toBe('(-up)[1m:5s]');

    const literal = (seconds: number): DurationExpression => ({
      kind: 'literal',
      seconds,
      durationLiteral: false,
    });
    const wrappedDuration: DurationExpression = {
      kind: 'binary',
      operator: '*',
      left: {
        kind: 'binary',
        operator: '+',
        left: literal(1),
        right: literal(2),
        wrapped: true,
      },
      right: literal(3),
    };
    expect(
      formatPromQL({
        ...selector,
        rangeMs: 0,
        rangeExpression: wrappedDuration,
      }),
    ).toBe('up[(1 + 2) * 3]');
    expect(
      formatPromQL({
        ...selector,
        rangeMs: 0,
        rangeExpression: {
          kind: 'literal',
          seconds: 60,
          durationLiteral: true,
          wrapped: true,
        },
      }),
    ).toBe('up[(1m)]');
    expect(
      formatPromQL({
        ...selector,
        rangeMs: 0,
        rangeExpression: {
          kind: 'unary',
          operator: '+',
          expression: { kind: 'literal', seconds: 300, durationLiteral: true },
        },
      }),
    ).toBe('up[5m]');

    const unknownDuration = {
      kind: 'binary',
      operator: 'unknown',
      left: {
        kind: 'binary',
        operator: 'unknown',
        left: literal(1),
        right: literal(2),
      },
      right: {
        kind: 'binary',
        operator: 'unknown',
        left: literal(3),
        right: literal(4),
      },
    } as unknown as DurationExpression;
    expect(
      formatPromQL({
        ...selector,
        rangeMs: 0,
        rangeExpression: unknownDuration,
      }),
    ).toBe('up[1 unknown 2 unknown (3 unknown 4)]');

    const unknownBinary: Expression = {
      kind: 'binary',
      operator: 'custom',
      bool: false,
      left: {
        kind: 'binary',
        operator: 'inner',
        bool: false,
        left: selector,
        right: selector,
      },
      right: {
        kind: 'binary',
        operator: 'other',
        bool: false,
        left: selector,
        right: selector,
      },
    };
    expect(formatPromQL(unknownBinary)).toBe(
      'up inner up custom (up other up)',
    );
  });

  test('translates selectors, matrices, subqueries, operators, aggregations and calls', () => {
    expect(translatePromQLAst(parsePromQL('up @ 2 offset 1m'))).toMatchObject({
      type: 'vectorSelector',
      name: 'up',
      timestamp: 2_000,
      offset: 60_000,
    });
    expect(translatePromQLAst(parsePromQL('up[5m]'))).toMatchObject({
      type: 'matrixSelector',
      range: 300_000,
    });
    expect(translatePromQLAst(parsePromQL('up[5m:1m]'))).toMatchObject({
      type: 'subquery',
      range: 300_000,
      step: 60_000,
    });
    expect(translatePromQLAst(parsePromQL('up + on(job) down'))).toMatchObject({
      type: 'binaryExpr',
      matching: { card: 'one-to-one', on: true, labels: ['job'] },
    });
    expect(translatePromQLAst(parsePromQL('up and down'))).toMatchObject({
      matching: { card: 'many-to-many' },
    });
    expect(
      translatePromQLAst(parsePromQL('sum without(job) (up)')),
    ).toMatchObject({ type: 'aggregation', without: true });
    expect(translatePromQLAst(parsePromQL('abs(up)'))).toMatchObject({
      type: 'call',
      func: { name: 'abs' },
    });
    expect(translatePromQLAst(parsePromQL('"text"'))).toEqual({
      type: 'stringLiteral',
      val: 'text',
    });
    expect(translatePromQLAst(parsePromQL('1'))).toEqual({
      type: 'numberLiteral',
      val: '1',
    });
  });

  test('translates dynamic durations, scalar matching, grouping parameters, and unary expressions', () => {
    expect(
      translatePromQLAst(
        parsePromQL('metric[range() + 1m] offset min_of(1m, step()) @ end()'),
      ),
    ).toMatchObject({
      type: 'matrixSelector',
      rangeExpr: { type: 'durationExpr', op: '+' },
      offsetExpr: { type: 'durationExpr', op: 'min_of' },
      startOrEnd: 'end',
    });
    expect(
      translatePromQLAst(parsePromQL('metric[5m:step() ^ 2] @ start()')),
    ).toMatchObject({
      type: 'subquery',
      stepExpr: { type: 'durationExpr', op: '^' },
      startOrEnd: 'start',
    });
    expect(translatePromQLAst(parsePromQL('2 + 3'))).toMatchObject({
      type: 'binaryExpr',
      matching: null,
    });
    expect(
      translatePromQLAst(
        parsePromQL('left + on(job) fill_left(0) fill_right(1) right'),
      ),
    ).toMatchObject({
      matching: {
        card: 'one-to-one',
        on: true,
        fillValues: { lhs: 0, rhs: 1 },
      },
    });
    expect(translatePromQLAst(parsePromQL('-up'))).toMatchObject({
      type: 'unaryExpr',
      op: '-',
    });
    expect(translatePromQLAst(parsePromQL('topk(2, up)'))).toMatchObject({
      type: 'aggregation',
      param: { type: 'numberLiteral', val: '2' },
      grouping: [],
      without: false,
    });
    expect(translatePromQLAst(parsePromQL('sum(up)'))).toMatchObject({
      type: 'aggregation',
      param: null,
      grouping: [],
      without: false,
    });
    expect(() =>
      translatePromQLAst({ kind: 'call', name: 'missing', arguments: [] }),
    ).toThrow('is not defined');
    expect(() => validatePromQLExpression(parsePromQL('sum("text")'))).toThrow(
      'requires an instant vector',
    );
    expect(() => validatePromQLExpression(parsePromQL('up + "text"'))).toThrow(
      'does not accept',
    );
    expect(() => validatePromQLExpression(parsePromQL('-(up[5m])'))).toThrow(
      'Unary expressions require',
    );
  });

  test('translates unnamed selectors, timestamped subqueries, defaults, and grouped matching cardinalities', () => {
    expect(
      translatePromQLAst({ kind: 'selector', matchers: [], offsetMs: 0 }),
    ).toMatchObject({ type: 'vectorSelector', name: '' });
    expect(
      translatePromQLAst({
        kind: 'subquery',
        expression: parsePromQL('up'),
        rangeMs: 5_000,
        offsetMs: 0,
        at: { kind: 'timestamp', timestampMs: 1_250 },
      }),
    ).toMatchObject({
      type: 'subquery',
      step: 0,
      timestamp: 1_250,
      startOrEnd: null,
    });
    expect(
      translatePromQLAst(parsePromQL('left + on(job) group_left(team) right')),
    ).toMatchObject({ matching: { card: 'many-to-one' } });
    expect(
      translatePromQLAst(parsePromQL('left + on(job) group_right(team) right')),
    ).toMatchObject({ matching: { card: 'one-to-many' } });
  });

  test('validates experimental duration trees and function, binary and aggregate types', () => {
    const durationTree: DurationExpression = {
      kind: 'unary',
      operator: '-',
      wrapped: true,
      expression: {
        kind: 'binary',
        operator: '+',
        wrapped: false,
        left: { kind: 'literal', seconds: 1, durationLiteral: true },
        right: { kind: 'function', name: 'step', arguments: [] },
      },
    };
    const selector: SelectorExpression = {
      kind: 'selector',
      name: 'up',
      matchers: [],
      offsetMs: 0,
      rangeMs: 1_000,
      rangeExpression: durationTree,
    };

    expect(() => validatePromQLExpression(selector)).toThrow('is experimental');
    expect(() => validatePromQLExpression(parsePromQL('info(up)'))).toThrow(
      'is experimental',
    );
    expect(() => validatePromQLExpression(parsePromQL('abs(1)'))).toThrow(
      'argument 1 must be vector',
    );
    expect(() => validatePromQLExpression(parsePromQL('time(1)'))).toThrow(
      'expects 0 arguments',
    );
    expect(() =>
      validatePromQLExpression({
        kind: 'binary',
        operator: '+',
        bool: true,
        left: { kind: 'number', value: 2 },
        right: { kind: 'number', value: 3 },
      }),
    ).toThrow('bool modifier');
    expect(() =>
      validatePromQLExpression(parsePromQL('count_values(1, up)')),
    ).toThrow('parameter must be string');
    expect(() =>
      validatePromQLExpression(parsePromQL('limitk(1, up)')),
    ).toThrow('is experimental');

    expect(() =>
      validatePromQLExpression(selector, { enableExperimentalFunctions: true }),
    ).not.toThrow();
    const translated = translatePromQLAst(selector) as {
      rangeExpr: { op: string; rhs: { op: string; rhs: { op: string } } };
    };
    expect(translated.rangeExpr).toMatchObject({
      op: '-',
      rhs: { op: '+', rhs: { op: 'step' } },
    });
  });

  test('validates nested expression kinds through operator and subquery type checks', () => {
    for (const expression of [
      'up + (2 + 3)',
      '-1 + 2',
      'sum(up) + 1',
      'time() + 1',
      'topk(1, up)',
      'up[5m:1m] offset 1s',
    ]) {
      expect(
        () => validatePromQLExpression(parsePromQL(expression)),
        expression,
      ).not.toThrow();
    }
    expect(() => validatePromQLExpression(parsePromQL('up[5m] + 1'))).toThrow(
      'does not accept matrix and scalar operands',
    );
  });
});
