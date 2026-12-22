import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { createSample } from '../src/model/sample.js';
import { planRuleEvaluationBatches } from '../src/rules/dependencies.js';
import {
  loadRuleGroups,
  resolveRuleFiles,
  ruleFilesBaseDirectory,
  type Rule,
} from '../src/rules/parser.js';
import {
  createPrometheusTemplateFunctions,
  expandAlertTemplate,
  missingTemplateQueryFrom,
  prometheusVectorSamples,
  zeroValueStringMap,
} from '../src/rules/templates.js';
import type { PromQLQueryEngine } from '../src/promql/engine.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function ruleFile(contents: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-rules-'));
  temporaryDirectories.push(directory);
  const path = join(directory, 'rules.yml');
  await writeFile(path, contents);
  return path;
}

describe('rule loading and dependency planning', () => {
  test('loads Prometheus scalar labels and zero durations', async () => {
    const file = await ruleFile([
      'groups:',
      '  - name: alerts',
      '    labels: {team: 2}',
      '    rules:',
      '      - alert: High',
      '        expr: up',
      '        for: 0',
      '        keep_firing_for: 0',
      '        labels: {priority: 1}',
      '        annotations: {details: true}',
    ].join('\n'));
    const [group] = await loadRuleGroups([file], 10_000);
    expect(group).toMatchObject({
      labels: { team: '2' },
      rules: [{ forMs: 0, keepFiringForMs: 0,
        labels: { priority: '1' }, annotations: { details: 'true' } }],
    });
  });
  test('loads recording and alerting rules with intervals, metadata and schema properties', async () => {
    const file = await ruleFile([
      'groups:',
      '  - name: service',
      '    interval: 30s',
      '    query_offset: 2s',
      '    limit: 10',
      '    labels: {team: core}',
      '    rules:',
      '      - record: requests:rate5m',
      '        expr: rate(requests_total[5m])',
      '        metadata: {help: Request rate, type: gauge, unit: requests}',
      '      - alert: ServiceDown',
      '        expr: up == 0',
      '        for: 1m',
      '        keep_firing_for: 2m',
      '        labels: {severity: page}',
      '        annotations: {summary: API is down}',
    ].join('\n'));
    const groups = await loadRuleGroups([file], 15_000, { defaultQueryOffsetMs: 500 });
    expect(groups).toMatchObject([{
      name: 'service', file, intervalMs: 30_000, queryOffsetMs: 2_000, limit: 10, labels: { team: 'core' },
      rules: [
        { kind: 'recording', record: 'requests:rate5m', preservesSchema: false, metadata: { type: 'gauge' } },
        { kind: 'alerting', alert: 'ServiceDown', forMs: 60_000, keepFiringForMs: 120_000 },
      ],
    }]);
    expect(ruleFilesBaseDirectory(file)).toBe(join(file, '..'));
    expect(await resolveRuleFiles(join(file, '..'), ['rules.yml'])).toEqual([file]);
  });

  test('tracks schema preserving transformations and supports unknown-field compatibility', async () => {
    const file = await ruleFile([
      'groups:',
      '  - name: schema',
      '    extra_group_field: ignored',
      '    rules:',
      '      - record: copied',
      '        expr: sort(up == 1)',
      '        extra_rule_field: ignored',
      '      - record: joined',
      '        expr: label_replace(up, "zone", "$1", "instance", "(.*)")',
      '      - record: kept_and',
      '        expr: up and up',
      '      - record: kept_or',
      '        expr: up or up',
      '      - record: kept_scalar_left',
      '        expr: 1 == up',
      '      - record: dropped_vector_comparison',
      '        expr: up == up',
      '      - record: grouped',
      '        expr: sum by (job) (up)',
      '        metadata: {type: unknown, help: "", unit: ""}',
    ].join('\n'));
    const groups = await loadRuleGroups([file], 10_000, { ignoreUnknownFields: true });
    expect(groups[0]?.rules.map((rule) => rule.kind === 'recording' && rule.preservesSchema))
      .toEqual([true, true, true, true, true, false, false]);
    expect(groups[0]?.rules[6]).not.toHaveProperty('metadata');

    const rules: Rule[] = [
      { kind: 'recording', record: 'first', expression: 'up', labels: {}, preservesSchema: true },
      { kind: 'recording', record: 'second', expression: 'first', labels: {}, preservesSchema: true },
      { kind: 'recording', record: 'third', expression: 'first + up', labels: {}, preservesSchema: false },
      { kind: 'alerting', alert: 'Down', expression: 'ALERTS{alertname="Down"}', forMs: 0, keepFiringForMs: 0, labels: {}, annotations: {} },
    ];
    expect(planRuleEvaluationBatches(rules)).toEqual([[0], [1], [2], [3]]);
    expect(planRuleEvaluationBatches(rules.slice(0, 1))).toEqual([[0]]);
  });

  test('handles literal and scalar expressions, boolean comparisons, and default alert timing', async () => {
    const file = await ruleFile([
      'groups:',
      '  - name: edge-expressions',
      '    rules:',
      '      - record: scalar_literal',
      '        expr: "1"',
      '      - record: string_literal',
      '        expr: \'"literal"\'',
      '      - record: unary_expression',
      '        expr: -up',
      '      - record: scalar_call_left',
      '        expr: scalar(vector(1)) == up',
      '      - record: boolean_comparison',
      '        expr: up == bool 1',
      '      - record: topk_selector',
      '        expr: topk(1, up)',
      '        metadata: {help: selector metadata}',
      '      - alert: ImmediateAlert',
      '        expr: up == 0',
    ].join('\n'));

    const groups = await loadRuleGroups([file], 10_000);

    expect(groups[0]?.rules.map((rule) => rule.kind === 'recording'
      ? rule.preservesSchema
      : [rule.forMs, rule.keepFiringForMs])).toEqual([
      false, false, false, true, false, true, [0, 0],
    ]);
  });

  test('rejects unknown fields, invalid durations, invalid rule shapes and duplicate groups', async () => {
    const badGroup = await ruleFile('groups: [{name: x, rules: [], surprise: true}]');
    await expect(loadRuleGroups([badGroup], 10_000)).rejects.toThrow('not a supported field');
    await expect(loadRuleGroups([badGroup], 10_000, { ignoreUnknownFields: true })).resolves.toHaveLength(1);
    await expect(loadRuleGroups([badGroup], -1, { ignoreUnknownFields: true })).rejects.toThrow('interval must be positive');
    await expect(loadRuleGroups([badGroup], 10_000, { defaultQueryOffsetMs: -1 })).rejects.toThrow('non-negative safe duration');

    for (const source of [
      'groups: {}',
      'groups: [null]',
      'groups: [{name: 0, rules: []}]',
      'groups: [{name: "", rules: []}]',
      'groups: [{name: x, rules: []}, {name: x, rules: []}]',
      'groups: [{name: x, rules: 1}]',
      'groups: [{name: x, labels: {team: [1]}, rules: []}]',
      'groups: [{name: x, interval: 0s, rules: []}]',
      'groups: [{name: x, query_offset: -1s, rules: []}]',
      'groups: [{name: x, limit: -1, rules: []}]',
      'groups: [{name: x, rules: [{expr: up}]}]',
      'groups: [{name: x, rules: [{record: out, alert: A, expr: up}]}]',
      'groups: [{name: x, rules: [{record: out, expr: up, metadata: {type: invalid}}]}]',
      'groups: [{name: x, rules: [{alert: A, expr: up, metadata: {help: bad}}]}]',
      'groups: [{name: x, rules: [{record: out, expr: up, ' +
        'labels: {team: [1]}}]}]',
      'groups: [{name: x, rules: [{record: out, expr: up, metadata: {help: 1}}]}]',
    ]) {
      const invalid = await ruleFile(source);
      await expect(loadRuleGroups([invalid], 10_000)).rejects.toThrow();
    }
  });
});

describe('alert templates', () => {
  const sample = {
    Labels: { __name__: 'up', instance: 'api.example:9090', zone: 'west', __value__: '3' },
    Value: 3,
  };

  test('formats scalar values, links, labels, vectors, times, durations and replacements', () => {
    const funcs = createPrometheusTemplateFunctions(new Map([['up', [sample]]]), 12_345, 'https://prom.example/prometheus/');
    const invoke = (name: string, ...args: unknown[]): unknown => {
      const fn = funcs[name];
      if (!fn) {throw new Error(`missing template function ${name}`);}
      return (fn.fn as (...values: unknown[]) => unknown)(...args);
    };
    expect(invoke('now')).toBe(12.345);
    expect(invoke('pathPrefix')).toBe('/prometheus/');
    expect(invoke('externalURL')).toBe('https://prom.example/prometheus/');
    expect(invoke('first', [1, 2])).toBe(1);
    expect(invoke('label', 'missing', sample)).toBe('');
    expect(invoke('strvalue', sample)).toBe('3');
    expect(invoke('value', sample)).toBe(3);
    expect(invoke('args', 'a', 2)).toEqual({ arg0: 'a', arg1: 2 });
    expect(invoke('match', 'api-.*', 'api-1')).toBe(true);
    expect(invoke('reReplaceAll', '(api)\\.example', '$1.internal', 'api.example')).toBe('api.internal');
    expect(invoke('reReplaceAll', '(api)', '${1}-internal', 'api')).toBe('api-internal');
    expect(invoke('reReplaceAll', 'x', '$$', 'x')).toBe('$');
    expect(invoke('title', 'hello world')).toBe('Hello World');
    expect(invoke('toUpper', 'hello')).toBe('HELLO');
    expect(invoke('toLower', 'HELLO')).toBe('hello');
    expect(invoke('toUpper', 12)).toBe('12');
    expect(invoke('toLower', 12)).toBe('12');
    expect(invoke('title', 'éclair’s API')).toBe('Éclair’S API');
    expect(invoke('humanize', 1_500)).toBe('1.5k');
    expect(invoke('humanize', 0.000001)).toBe('1u');
    expect(invoke('humanize', 1e36)).toBe('1e+12Y');
    expect(invoke('humanize1024', 1_024)).toBe('1ki');
    expect(invoke('humanize1024', 1e-8)).toBe('1e-08');
    expect(invoke('humanize', 'Inf')).toBe('+Inf');
    expect(invoke('humanize', '-Inf')).toBe('-Inf');
    expect(invoke('humanize', 'NaN')).toBe('NaN');
    expect(invoke('humanize', '4.5')).toBe('4.5');
    expect(invoke('humanizePercentage', 10)).toBe('1000%');
    expect(invoke('humanizePercentage', 'Inf')).toBe('+Inf%');
    expect(invoke('humanizeDuration', 1.5)).toBe('1.5s');
    expect(invoke('humanizeDuration', -0.002)).toBe('-2ms');
    expect(invoke('humanizeDuration', 0.0000005)).toBe('500ns');
    expect(invoke('humanizeDuration', 31_626_061.25)).toBe('1y 1d 1h 1m 1.25s');
    expect(invoke('humanizePercentage', 0.25)).toBe('25%');
    expect(invoke('humanizeTimestamp', 0)).toContain('1970');
    expect(invoke('stripPort', '[2001:db8::1]:9090')).toBe('2001:db8::1');
    expect(invoke('stripPort', '2001:db8::1')).toBe('2001:db8::1');
    expect(invoke('stripPort', 'api.example.com:9090')).toBe('api.example.com');
    expect(invoke('stripDomain', 'api.example.com:9090')).toBe('api:9090');
    expect(invoke('stripDomain', '127.0.0.1:9090')).toBe('127.0.0.1:9090');
    expect(invoke('stripDomain', '[2001:db8::1]:9090')).toBe('[2001:db8::1]:9090');
    expect(invoke('graphLink', 'up == 1')).toBe('/graph?g0.expr=up+%3D%3D+1&g0.tab=0');
    expect(invoke('tableLink', 'up')).toContain('g0.tab=1');
    expect(invoke('urlQueryEscape', 'a b!*')).toBe('a+b%21%2A');
    expect(invoke('safeHtml', '<b>x</b>')).toBe('<b>x</b>');
    expect(invoke('parseDuration', '-1m')).toBe(-60);
    expect(invoke('parseDuration', '+1m')).toBe(60);
    const duration = invoke('toDuration', 61.5) as { String: string; Nanoseconds(): bigint; Seconds(): number };
    expect(duration.String).toBe('1m1.5s');
    expect(duration.Nanoseconds()).toBe(61_500_000_000n);
    expect(duration.Seconds()).toBe(61.5);
    expect(duration.toString()).toBe('1m1.5s');
    expect((invoke('toDuration', 1.5) as { String: string }).String).toBe('1.5s');
    expect((invoke('toDuration', 3_661) as { String: string }).String).toBe('1h1m1s');
    expect((invoke('toDuration', 0.000000001) as { String: string }).String).toBe('1ns');
    expect((invoke('toDuration', 0.000001) as { String: string }).String).toBe('1µs');
    expect((invoke('toDuration', 0.001) as { String: string }).String).toBe('1ms');
    const time = invoke('toTime', 0) as { Format(layout: string): string; Add(delta: unknown): { Unix(): number; UnixMilli(): number }; Unix(): number; UnixMilli(): number };
    expect(time.Unix()).toBe(0);
    expect(time.UnixMilli()).toBe(0);
    expect(time.Format('2006-01-02')).toBe('1970-01-01');
    expect(time.toString()).toContain('UTC');
    expect(time.Add(duration).Unix()).toBe(61);
    expect(time.Add(duration).UnixMilli()).toBe(61_500);
    const sortable = [sample, null, false, { other: true }, { Labels: { other: 'value' } }, { ...sample, Labels: { ...sample.Labels, zone: 'east' } }];
    expect(invoke('sortByLabel', 'zone', sortable))
      .toEqual([sortable[1], sortable[2], sortable[3], sortable[4], sortable[5], sample]);
    const zeroValue = zeroValueStringMap({ known: 'yes' });
    expect(zeroValue.missing).toBe('');
    expect('missing' in zeroValue).toBe(true);
    expect(Symbol.toStringTag in zeroValue).toBe(false);
    expect(zeroValue[Symbol.toStringTag]).toBeUndefined();
  });

  test('reports template type errors, missing query results and invalid vectors', async () => {
    const funcs = createPrometheusTemplateFunctions(new Map(), 0, 'bad-url');
    const invoke = (name: string, ...args: unknown[]): unknown => {
      const fn = funcs[name];
      if (!fn) {throw new Error(`missing template function ${name}`);}
      return (fn.fn as (...values: unknown[]) => unknown)(...args);
    };
    expect(() => invoke('query', 'up')).toThrow('not available yet');
    expect(() => invoke('first', [])).toThrow('no elements');
    expect(() => invoke('label', 'x', null)).toThrow('template sample');
    expect(() => invoke('label', 'x', { Labels: [] })).toThrow('label map');
    expect(() => invoke('value', null)).toThrow('template sample');
    expect(() => invoke('strvalue', null)).toThrow('template sample');
    expect(invoke('strvalue', { Labels: {} })).toBe('');
    expect(() => invoke('match', '[', 'x')).toThrow();
    expect(() => invoke('humanize', ' 1')).toThrow('number or numeric string');
    expect(() => invoke('humanize', 'wat')).toThrow('number or numeric string');
    expect(() => invoke('parseDuration', 'bad')).toThrow();
    expect(() => invoke('parseDuration', 1)).toThrow('expects a string');
    expect(invoke('pathPrefix')).toBe('');
    expect(() => invoke('toDuration', Infinity)).toThrow('finite');
    expect(() => invoke('toTime', 'NaN')).toThrow('supported date range');
    expect(() => invoke('humanizeTimestamp', 'NaN')).toThrow('supported date range');
    expect(invoke('match', 'api', 'service api is up')).toBe(true);
    expect(invoke('match', 'api', 'down')).toBe(false);
    expect(invoke('reReplaceAll', 'x', '$', 'no match')).toBe('no match');
    expect(invoke('reReplaceAll', 'x', '$', 'x')).toBe('$');
    expect(invoke('reReplaceAll', 'x', '${broken', 'x')).toBe('${broken');
    expect(() => prometheusVectorSamples({ kind: 'scalar', value: 1 })).toThrow('instant vector');
    const wrapped = new Error('outer', { cause: new Error('inner') });
    expect(missingTemplateQueryFrom(wrapped)?.query).toBeUndefined();

    const vectorResult = {
      kind: 'vector',
      samples: [createSample({ labels: normalizeLabels([{ name: '__name__', value: 'up' }]), timestamp: 0, value: 1 })],
    } as const;
    expect(prometheusVectorSamples(vectorResult)).toEqual([{ Labels: { __name__: 'up' }, Value: 1 }]);
    const histogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency' }]),
      timestamp: 0,
      histogram: {
        representation: 'integer', schema: 0, count: 1n, sum: 1, zeroCount: 0n, zeroThreshold: 0,
        negativeSpans: [], negativeDeltas: [], positiveSpans: [{ offset: 0, length: 1 }],
        positiveDeltas: [1n], customValues: [], counterResetHint: 'unknown',
      },
    });
    expect(prometheusVectorSamples({ kind: 'vector', samples: [histogram] })).toEqual([
      { Labels: { __name__: 'latency' }, Value: histogram.histogram },
    ]);
    const queryEngine = {
      evaluateAsync: async () => vectorResult,
    } as unknown as PromQLQueryEngine;
    const expanded = await expandAlertTemplate(
      '{{with query "up"}}{{(first .).Labels.__name__}}={{value (first .)}}{{end}} {{humanize .Value}}',
      { Labels: {}, ExternalLabels: {}, ExternalURL: 'https://prom.example', Value: 1_500 },
      0,
      queryEngine,
    );
    expect(expanded).toBe('up=1 1.5k');
    await expect(expandAlertTemplate('{{unknown .Value}}', {
      Labels: {}, ExternalLabels: {}, ExternalURL: '', Value: 0,
    }, 0, queryEngine)).rejects.toThrow();
  });

  test('covers template formatting boundaries and replacement forms', () => {
    const funcs = createPrometheusTemplateFunctions(new Map([['cached', []]]), 0, 'https://prom.example/');
    const invoke = (name: string, ...args: unknown[]): unknown => {
      const fn = funcs[name];
      if (!fn) {throw new Error(`missing template function ${name}`);}
      return (fn.fn as (...values: unknown[]) => unknown)(...args);
    };

    expect(invoke('query', 'cached')).toEqual([]);
    expect(() => invoke('query', 1)).toThrow('PromQL string');
    expect(invoke('humanize', 0)).toBe('0');
    expect(invoke('humanize', -Infinity)).toBe('-Inf');
    expect(invoke('humanize', Infinity)).toBe('+Inf');
    expect(invoke('humanize', 1e-12)).toBe('1p');
    expect(invoke('humanize', -1_500)).toBe('-1.5k');
    expect(invoke('humanize1024', -0.5)).toBe('-0.5');
    expect(invoke('humanizeDuration', 0)).toBe('0s');
    expect(invoke('humanizeDuration', Infinity)).toBe('+Inf');
    expect(invoke('humanizeDuration', 0.001)).toBe('1ms');
    expect(invoke('humanizeDuration', 0.000001)).toBe('1us');
    expect(invoke('humanizeDuration', 1)).toBe('1s');
    expect(invoke('humanizeDuration', -60)).toBe('-1m 0s');
    expect(invoke('humanizeDuration', -3600)).toBe('-1h 0s');

    const decemberEvening = invoke('toTime', Date.parse('2024-12-31T23:04:05.123Z') / 1_000) as {
      Format(layout: string): string;
    };
    const format = decemberEvening.Format.bind(decemberEvening);
    expect(format('January Jan Monday Mon 2006 06 01 02 _2 2 15 03 04 05 .000000000 .000000 .000 .999999999 .999999 .999 MST Z07:00 -07:00 Z0700 -0700 Z07 -07 PM pm 3 4 5 literal'))
      .toContain('December Dec Tuesday Tue 2024 24 12 31 31 31 23 11 04 05');
    expect(format('PM pm')).toBe('PM pm');
    const decemberMorning = invoke('toTime', Date.parse('2024-12-31T00:04:05Z') / 1_000) as {
      Format(layout: string): string;
    };
    expect(decemberMorning.Format('PM pm')).toBe('AM am');

    expect((invoke('toDuration', 0) as { String: string }).String).toBe('0s');
    expect((invoke('toDuration', -0.000000001) as { String: string }).String).toBe('-1ns');
    expect((invoke('toDuration', 0.000001) as { String: string }).String).toBe('1µs');
    expect((invoke('toDuration', 0.001) as { String: string }).String).toBe('1ms');
    expect((invoke('toDuration', -1) as { String: string }).String).toBe('-1s');

    expect(invoke('reReplaceAll', '(?<letter>a)(b)?', '$1-$2-${letter}-$$', 'a ab'))
      .toBe('a--a-$ a-b-a-$');
    expect(invoke('reReplaceAll', '$', 'end', 'abc')).toBe('abcend');
    expect(invoke('reReplaceAll', '^', 'start', 'abc')).toBe('startabc');
    expect(() => invoke('reReplaceAll', 1, 'x', 'y')).toThrow('three strings');
    expect(() => invoke('match', 1, 'x')).toThrow('two strings');
    expect(() => invoke('title', 1)).toThrow('title expects');
    expect(() => invoke('sortByLabel', 1, [])).toThrow('sortByLabel');
    expect(invoke('sortByLabel', 'zone', [{ other: true }, { Labels: { zone: 'same' } }, { Labels: { zone: 'same' } }]))
      .toEqual([{ other: true }, { Labels: { zone: 'same' } }, { Labels: { zone: 'same' } }]);
    expect(invoke('stripPort', 42)).toBe('42');
    expect(invoke('stripDomain', 42)).toBe('42');
    expect(invoke('stripPort', 'host')).toBe('host');
    expect(invoke('stripPort', 'host:abc')).toBe('host');
    expect(invoke('stripPort', '[host]')).toBe('[host]');
    expect(invoke('stripDomain', 'host')).toBe('host');
    expect(invoke('stripDomain', 'host.example:abc')).toBe('host:abc');
    expect(invoke('stripDomain', 'host.example')).toBe('host');
    expect(invoke('stripDomain', '127.0.0.1')).toBe('127.0.0.1');
  });
});
