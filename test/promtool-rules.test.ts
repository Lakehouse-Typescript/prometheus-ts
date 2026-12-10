import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { runRuleTestFile, runRuleTestFiles } from '../src/promtool/rule-tests.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { createNativeHistogram, createNativeHistogramSample } from '../src/model/index.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function testDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-rule-tests-'));
  directories.push(path);
  return path;
}

async function writeCase(directory: string, name: string, source: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, source);
  return path;
}

describe('promtool rule tests', () => {
  test('evaluates alert and PromQL expectations with input samples and external labels', async () => {
    const directory = await testDirectory();
    await writeCase(directory, 'rules.yml', [
      'groups:',
      '  - name: api',
      '    interval: 1m',
      '    rules:',
      '      - record: job:http_requests:sum',
      '        expr: sum by (job) (http_requests_total)',
      '        metadata:',
      '          help: Requests per job',
      '          type: gauge',
      '          unit: requests',
      '      - alert: HighRequests',
      '        expr: http_requests_total > 0',
      '        labels:',
      '          severity: warning',
      '        annotations:',
      '          summary: "{{ $labels.job }} traffic"',
    ].join('\n'));
    const path = await writeCase(directory, 'tests.yml', [
      'rule_files:',
      '  - rules.yml',
      'evaluation_interval: 1m',
      'fuzzy_compare: true',
      'group_eval_order: [api]',
      'tests:',
      '  - name: api traffic',
      '    interval: 1m',
      '    start_timestamp: 1700000000',
      '    external_labels:',
      '      cluster: west',
      '    external_url: https://prometheus.example/',
      '    input_series:',
      '      - series: http_requests_total{job="api"}',
      '        values: 1+1x2 _ stale 4',
      '      - series: repeated_values',
      '        values: 2x2 _x2',
      '      - series: histogram_delta',
      '        values: "{{count:4 sum:4 schema:0 n_buckets:[1] buckets:[2]}}+{{count:1 sum:1 schema:0 n_buckets:[1] buckets:[0]}}x1"',
      '    alert_rule_test:',
      '      - eval_time: 0m',
      '        alertname: HighRequests',
      '        exp_alerts:',
      '          - exp_labels:',
      '              job: api',
      '              severity: warning',
      '            exp_annotations:',
      '              summary: api traffic',
      '    promql_expr_test:',
      '      - expr: http_requests_total',
      '        eval_time: 1m',
      '        exp_samples:',
      '          - labels: http_requests_total{job="api"}',
      '            value: 2',
      '      - expr: sum(http_requests_total)',
      '        eval_time: 1m',
      '        exp_samples:',
      '          - labels: "{}"',
      '            value: 2',
    ].join('\n'));

    const result = await runRuleTestFile(path, { debug: true });
    expect(result.testsRun).toBe(1);
    expect(result.failures).toEqual([]);
    expect(await runRuleTestFiles([path], { run: [/does-not-match/] })).toMatchObject([{ testsRun: 0, failures: [] }]);
  });

  test('parses native histogram inputs and compares expected histogram results', async () => {
    const directory = await testDirectory();
    const path = await writeCase(directory, 'histograms.yml', [
      'tests:',
      '  - name: native histogram',
      '    interval: 1m',
      '    input_series:',
      '      - series: request_duration',
      '        values: "{{count:2 sum:3 schema:0 buckets:[2]}}"',
      '    promql_expr_test:',
      '      - expr: request_duration',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: request_duration',
      '            histogram: "{{count:2 sum:3 schema:0 buckets:[2]}}"',
    ].join('\n'));
    const result = await runRuleTestFile(path);
    expect(result.testsRun).toBe(1);
    expect(result.failures).toEqual([]);
  });

  test('fuzzy-compares float and custom histograms and formats histogram mismatches', async () => {
    const directory = await testDirectory();
    const path = await writeCase(directory, 'float-histograms.yml', [
      'fuzzy_compare: true',
      'tests:',
      '  - name: float histogram comparisons',
      '    input_series:',
      '      - series: float_metric{job="api"}',
      '        values: "{{count:3 sum:2 schema:0 z_bucket:1 n_buckets:[0.5] buckets:[1.5]}}"',
      '      - series: custom_metric{job="api"}',
      '        values: "{{count:2 sum:3 schema:-53 buckets:[1 1] custom_values:[1 2]}}"',
      '    promql_expr_test:',
      '      - expr: float_metric',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: float_metric{job="api"}',
      '            histogram: "{{count:3.0000000000000004 sum:2 schema:0 z_bucket:1 n_buckets:[0.5000000000000001] buckets:[1.5000000000000002]}}"',
      '      - expr: custom_metric',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: custom_metric{job="api"}',
      '            histogram: "{{count:2 sum:3 schema:-53 buckets:[1 1] custom_values:[1.0000000000000002 2]}}"',
      '      - expr: float_metric',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: float_metric{job="api"}',
      '            histogram: "{{count:99 sum:2 schema:0 z_bucket:1 n_buckets:[0.5] buckets:[1.5]}}"',
    ].join('\n'));

    const result = await runRuleTestFile(path);

    expect(result.testsRun).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('"negativeCounts":[0.5]');
    expect(result.failures[0]).toContain('"positiveCounts":[1.5]');
  });

  test('expands signed native histogram deltas and compares adjacent float values fuzzily', async () => {
    const directory = await testDirectory();
    const path = await writeCase(directory, 'expanded-values.yml', [
      'fuzzy_compare: true',
      'evaluation_interval: 1m',
      'tests:',
      '  - name: expanded histogram samples',
      '    start_timestamp: 2023-11-14T22:13:20.000Z',
      '    input_series:',
      '      - series: precision_metric',
      '        values: 0.1+0.1x2',
      '      - series: zero_adjacent',
      '        values: "5e-324"',
      '      - series: increasing_histogram',
      '        values: "{{count:2 sum:3 schema:0 buckets:[2]}}+{{count:1 sum:1 schema:0 buckets:[1]}}x2"',
      '      - series: decreasing_histogram',
      '        values: "{{count:5 sum:8 schema:0 buckets:[5]}}-{{count:1 sum:2 schema:0 buckets:[1]}}x2"',
      '    promql_expr_test:',
      '      - expr: precision_metric',
      '        eval_time: 2m',
      '        exp_samples:',
      '          - labels: precision_metric',
      '            value: 0.3',
      '      - expr: zero_adjacent',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: zero_adjacent',
      '            value: 0',
      '      - expr: increasing_histogram',
      '        eval_time: 2m',
      '        exp_samples:',
      '          - labels: increasing_histogram',
      '            histogram: "{{count:4 sum:5 schema:0 buckets:[4]}}"',
      '      - expr: decreasing_histogram',
      '        eval_time: 2m',
      '        exp_samples:',
      '          - labels: decreasing_histogram',
      '            histogram: "{{count:3 sum:4 schema:0 buckets:[3]}}"',
    ].join('\n'));

    await expect(runRuleTestFile(path)).resolves.toMatchObject({ testsRun: 1, failures: [] });
  });

  test('supports missing and stale values, run filters, unknown fields, and reports expectation mismatches', async () => {
    const directory = await testDirectory();
    const path = await writeCase(directory, 'filtered.yml', [
      'future_root_field: accepted when configured',
      'tests:',
      '  - name: included',
      '    future_group_field: accepted when configured',
      '    input_series:',
      '      - series: metric{job="api"}',
      '        future_series_field: accepted when configured',
      '        values: _ stale 2',
      '    promql_expr_test:',
      '      - expr: sum(metric)',
      '        eval_time: 2m',
      '        exp_samples:',
      '          - labels: "{}"',
      '            value: 3',
      '  - name: skipped',
      '    promql_expr_test:',
      '      - expr: vector(1)',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: "{}"',
      '            value: 1',
    ].join('\n'));
    await expect(runRuleTestFile(path)).rejects.toThrow('.future_root_field is not a supported field');
    const ignored = await runRuleTestFile(path, { ignoreUnknownFields: true, run: [/included/] });
    expect(ignored.testsRun).toBe(1);
    expect(ignored.failures[0]).toContain('expected {} = 3; got [{} = 2]');
    expect(await runRuleTestFile(path, { ignoreUnknownFields: true, run: [/skipped/] })).toMatchObject({ testsRun: 1, failures: [] });
  });

  test('validates malformed suite and group configuration', async () => {
    const directory = await testDirectory();
    const badCases = [
      ['scalar.yml', 'null', 'must be a mapping'],
      ['unknown.yml', 'unexpected: true\ntests: []', 'unexpected is not a supported field'],
      ['interval.yml', 'evaluation_interval: 0s\ntests: []', 'evaluation_interval must be positive'],
      ['fuzzy.yml', 'fuzzy_compare: yes\ntests: []', 'fuzzy_compare must be a boolean'],
      ['files.yml', 'rule_files: [missing-*.yml]\ntests: []', 'did not match any files'],
      ['tests.yml', 'tests: nope', 'tests must be a sequence'],
      ['group-interval.yml', 'tests:\n  - interval: 0s', 'interval must be positive'],
      ['series.yml', 'tests:\n  - input_series: nope', 'input_series must be a sequence'],
      ['expression.yml', 'tests:\n  - promql_expr_test:\n      - expr: "sum("', 'Expected an expression'],
      ['order.yml', 'group_eval_order: [x, x]\ntests:\n  - name: smoke', 'cannot repeat a rule group name'],
    ] as const;
    for (const [name, source, message] of badCases) {
      const path = await writeCase(directory, name, source);
      await expect(runRuleTestFile(path)).rejects.toThrow(message);
    }
  });

  test('reports rule-file ordering errors and allows a valid unknown-field override', async () => {
    const directory = await testDirectory();
    const rules = await writeCase(directory, 'rules.yml', [
      'groups:',
      '  - name: one',
      '    rules: []',
      '  - name: one',
      '    rules: []',
    ].join('\n'));
    const duplicate = await writeCase(directory, 'duplicate.yml', 'rule_files: [rules.yml]\ntests:\n  - name: smoke');
    await expect(runRuleTestFile(duplicate)).rejects.toThrow('Duplicate rule group name');
    await writeCase(directory, 'single-rules.yml', 'groups:\n  - name: one\n    rules: []');
    const unknownOrder = await writeCase(directory, 'unknown-order.yml', 'rule_files: [single-rules.yml]\ngroup_eval_order: [missing]\ntests:\n  - name: smoke');
    await expect(runRuleTestFile(unknownOrder)).rejects.toThrow('references unknown rule group');
    await writeCase(directory, 'valid-rules.yml', [
      'groups:',
      '  - name: one',
      '    future: true',
      '    rules: []',
    ].join('\n'));
    const valid = await writeCase(directory, 'valid.yml', 'rule_files: [valid-rules.yml]\ntests: []');
    expect(await runRuleTestFile(valid, { ignoreUnknownFields: true })).toMatchObject({ testsRun: 0, failures: [] });
    expect(rules).toContain('rules.yml');
  });

  test('covers rule input bounds, histogram deltas, selector validation, and mismatch reporting', async () => {
    const directory = await testDirectory();
    const invalidInputs = [
      ['bad-time.yml', 'tests:\n  - start_timestamp: 1.0e308\n    name: range'],
      ['bad-histogram-integer-range.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{schema:999999999999999999999999}}"'],
      ['bad-histogram-start.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{,count:1}}"'],
      ['bad-histogram-field-syntax.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{count:1,}}"'],
      ['bad-histogram-delta-tail.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{count:1}}+{{count:1"'],
      ['bad-date.yml', 'tests:\n  - start_timestamp: not-a-date\n    name: date'],
      ['bad-hint.yml', 'tests:\n  - name: hint\n    input_series:\n      - series: metric\n        values: "{{count:1 counter_reset_hint:invalid}}"'],
      ['bad-layout.yml', 'tests:\n  - name: layout\n    input_series:\n      - series: metric\n        values: "{{count:1 schema:0 buckets:[1]}}+{{count:1 schema:1 buckets:[1]}}x1"'],
      ['bad-expansion.yml', 'tests:\n  - name: syntax\n    input_series:\n      - series: metric\n        values: "{{count:1}}xabc"'],
      ['bad-histogram-suffix.yml', 'tests:\n  - name: syntax\n    input_series:\n      - series: metric\n        values: "{{count:1}}+{{count:1}}z"'],
      ['custom-layout-delta.yml', 'tests:\n  - name: layout\n    input_series:\n      - series: metric\n        values: "{{count:2 schema:-53 buckets:[1 1] custom_values:[1 2]}}+{{count:2 schema:-53 buckets:[1 1] custom_values:[1 3]}}x1"'],
      ['large-histogram.yml', 'tests:\n  - name: limit\n    input_series:\n      - series: metric\n        values: "{{count:1}}x1000000"'],
      ['large-floats.yml', 'tests:\n  - name: limit\n    input_series:\n      - series: metric\n        values: 1x1000000'],
      ['aggregate-floats.yml', 'tests:\n  - name: limit\n    input_series:\n      - series: metric\n        values: "1x999999 2"'],
      ['range-selector.yml', 'tests:\n  - name: selector\n    input_series:\n      - series: metric[1m]\n        values: "1"'],
      ['regex-selector.yml', 'tests:\n  - name: selector\n    input_series:\n      - series: metric{job=~"api"}\n        values: "1"'],
      ['too-many-steps.yml', 'tests:\n  - name: steps\n    promql_expr_test:\n      - expr: vector(1)\n        eval_time: 1000000m\n        exp_samples: []'],
    ] as const;
    for (const [name, source] of invalidInputs) {
      await expect(runRuleTestFile(await writeCase(directory, name, source)), name).rejects.toThrow();
    }

    const mismatch = await writeCase(directory, 'mismatch.yml', [
      'tests:',
      '  - name: mismatch reporting',
      '    alert_rule_test:',
      '      - eval_time: 0m',
      '        alertname: MissingAlert',
      '        exp_alerts:',
      '          - exp_labels: { severity: warning }',
      '    promql_expr_test:',
      '      - expr: "1 + 2"',
      '        eval_time: 0m',
      '        exp_samples: []',
      '      - expr: "vector(1)"',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: "{}"',
      '            histogram: "{{count:1 sum:1}}"',
      '      - expr: "metric[1m]"',
      '        eval_time: 0m',
      '        exp_samples: []',
    ].join('\n'));
    const result = await runRuleTestFile(mismatch);
    expect(result.failures).toEqual(expect.arrayContaining([
      expect.stringContaining('alert "MissingAlert" at 0ms: expected'),
      expect.stringContaining('expected 0 sample(s), got 1'),
      expect.stringContaining('expected {} = native histogram'),
      expect.stringContaining('must return a vector or scalar'),
    ]));
  });

  test('accepts tagged dates and covers numeric sample token forms', async () => {
    const directory = await testDirectory();
    const path = await writeCase(directory, 'sample-token-forms.yml', [
      'tests:',
      '  - name: token forms',
      '    start_timestamp: !!timestamp 2023-11-14T22:13:20.000Z',
      '    input_series:',
      '      - series: signed_values',
      '        values: "1e-3+2x1 -2-3x1 _x2 Inf -Inf NaN"',
      '      - series: reset_hints',
      '        values: "{{count:2 sum:1 schema:0 counter_reset_hint:not_reset}} {{count:1 sum:1 schema:0 counter_reset_hint:gauge}}"',
      '  - name: numeric timestamp and omitted expectations',
      '    start_timestamp: "1700000000"',
      '    alert_rule_test:',
      '      - alertname: NoAlert',
      '        eval_time: 0m',
      '    promql_expr_test:',
      '      - expr: vector(1)',
      '        eval_time: 0m',
    ].join('\n'));

    await expect(runRuleTestFile(path)).resolves.toMatchObject({
      testsRun: 2,
      failures: [expect.stringContaining('expected 0 sample(s), got 1')],
    });

    const invalidDatePath = await writeCase(directory, 'invalid-tagged-date.yml', [
      'tests:',
      '  - start_timestamp: !!timestamp 2023-11-14T22:13:20.000Z',
    ].join('\n'));
    const getTime = vi.spyOn(Date.prototype, 'getTime').mockReturnValue(Number.NaN);
    try {
      await expect(runRuleTestFile(invalidDatePath)).rejects.toThrow('outside the safe timestamp range');
    } finally {
      getTime.mockRestore();
    }
  });

  test('rejects malformed suite fields, value syntax, and expected sample selectors', async () => {
    const directory = await testDirectory();
    const cases = [
      ['numeric-interval.yml', 'evaluation_interval: 1\ntests: []'],
      ['bad-rule-files.yml', 'rule_files: rules.yml\ntests: []'],
      ['bad-order.yml', 'group_eval_order: one\ntests: []'],
      ['negative-interval.yml', 'tests:\n  - interval: -1m'],
      ['empty-negative-interval.yml', 'tests:\n  - interval: "-"'],
      ['bad-name.yml', 'tests:\n  - name: ""'],
      ['bad-external-labels.yml', 'tests:\n  - external_labels: { cluster: 1 }'],
      ['bad-external-url.yml', 'tests:\n  - external_url: 1'],
      ['bad-start-time-kind.yml', 'tests:\n  - start_timestamp: true'],
      ['bad-alert-tests.yml', 'tests:\n  - alert_rule_test: nope'],
      ['bad-alert-expectations.yml', 'tests:\n  - alert_rule_test:\n      - alertname: A\n        exp_alerts: nope'],
      ['bad-alert-labels.yml', 'tests:\n  - alert_rule_test:\n      - alertname: A\n        exp_alerts:\n          - exp_labels: { severity: 1 }'],
      ['bad-promql-tests.yml', 'tests:\n  - promql_expr_test: nope'],
      ['bad-promql-expectations.yml', 'tests:\n  - promql_expr_test:\n      - expr: vector(1)\n        exp_samples: nope'],
      ['bad-expected-sample.yml', 'tests:\n  - promql_expr_test:\n      - expr: vector(1)\n        exp_samples:\n          - labels: "{}"'],
      ['bad-expected-labels.yml', 'tests:\n  - promql_expr_test:\n      - expr: vector(1)\n        exp_samples:\n          - labels: metric{job=~"api"}\n            value: 1'],
      ['bad-expected-histogram.yml', 'tests:\n  - promql_expr_test:\n      - expr: vector(1)\n        exp_samples:\n          - labels: metric\n            histogram: 1'],
      ['bad-histogram-tail.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{count:1}}+{{count:1}}z"'],
      ['bad-histogram-delta.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{count:1}}+oopsx1"'],
      ['unclosed-histogram.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{count:1"'],
      ['duplicate-histogram-field.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{count:1 count:2}}"'],
      ['unknown-histogram-field.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{count:1 unknown:2}}"'],
      ['bad-histogram-integer.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{schema:1.5}}"'],
      ['bad-histogram-counter-hint.yml', 'tests:\n  - input_series:\n      - series: metric\n        values: "{{count:1 counter_reset_hint:invalid}}"'],
      ['negative-selector.yml', 'tests:\n  - input_series:\n      - series: metric offset 1m\n        values: "1"'],
      ['at-selector.yml', 'tests:\n  - input_series:\n      - series: metric @ 1\n        values: "1"'],
      ['not-equal-selector.yml', 'tests:\n  - input_series:\n      - series: metric{job!="api"}\n        values: "1"'],
      ['quoted-unsafe-time.yml', 'tests:\n  - start_timestamp: "999999999999999999999999999999999999"'],
    ] as const;

    for (const [name, source] of cases) {
      await expect(runRuleTestFile(await writeCase(directory, name, source)), name).rejects.toThrow();
    }

    const histogramTail = await writeCase(directory, 'histogram-tail-detail.yml', [
      'tests:',
      '  - input_series:',
      '      - series: metric',
      '        values: "{{count:1}}+{{count:1}}z"',
    ].join('\n'));
    await expect(runRuleTestFile(histogramTail)).rejects.toThrow('invalid number "z"');

    const offset = await writeCase(directory, 'offset-selector-detail.yml', [
      'tests:',
      '  - input_series:',
      '      - series: metric offset 1m',
      '        values: "1"',
    ].join('\n'));
    await expect(runRuleTestFile(offset)).rejects.toThrow('must be a plain metric selector');
  });

  test('covers token whitespace, parser defaults, string expectations, and negative alert steps', async () => {
    const directory = await testDirectory();
    const path = await writeCase(directory, 'parser-boundaries.yml', [
      'tests:',
      '  - name: parser boundaries',
      '    input_series:',
      '      - series: padded_metric',
      '        values: "  1  "',
      '      - series: whitespace_metric',
      '        values: "   "',
      '      - series: default_count',
      '        values: "{{sum:1}}"',
      '      - series: repeated_histogram',
      '        values: "{{count:1}}x2"',
      '      - series: histogram_metric',
      '        values: "{{count:1}}"',
      '    alert_rule_test:',
      '      - eval_time: -1m',
      '        alertname: SkippedBeforeStart',
      '    promql_expr_test:',
      '      - expr: padded_metric',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: padded_metric',
      '            value: "1"',
      '      - expr: histogram_metric',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: histogram_metric',
      '            histogram: "count:1"',
    ].join('\n'));

    await expect(runRuleTestFile(path)).resolves.toMatchObject({ testsRun: 1, failures: [] });

    const noTests = await writeCase(directory, 'no-tests.yml', 'evaluation_interval: 1m');
    await expect(runRuleTestFile(noTests)).resolves.toMatchObject({ testsRun: 0, failures: [] });
  });

  test('reports histogram label mismatches and truncates long actual results', async () => {
    const directory = await testDirectory();
    const lines = [
      'tests:',
      '  - name: long mismatch',
      '    input_series:',
      ...Array.from({ length: 11 }, (_unused, index) => [
        `      - series: histogram_metric{series="${index}"}`,
        '        values: "{{count:1}}"',
      ]).flat(),
      '    promql_expr_test:',
      '      - expr: histogram_metric',
      '        eval_time: 0m',
      '        exp_samples:',
      ...Array.from({ length: 11 }, (_unused, index) => [
        `          - labels: wrong_metric{series="${index}"}`,
        '            histogram: "{{count:1}}"',
      ]).flat(),
    ];
    const path = await writeCase(directory, 'long-mismatch.yml', lines.join('\n'));
    const result = await runRuleTestFile(path);

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('… 1 more');
    expect(result.failures[0]).toContain('native histogram');
    expect(result.failures[0]).toContain('counterResetHint');

    const integerHistogram = createNativeHistogram({
      representation: 'integer',
      schema: 0,
      count: 1n,
      sum: 1,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [],
      negativeDeltas: [],
      positiveDeltas: [],
      customValues: [],
      counterResetHint: 'unknown',
    });
    const integerSample = createNativeHistogramSample({ labels: [], timestamp: 0, histogram: integerHistogram });
    const integerPath = await writeCase(directory, 'integer-histogram-mismatch.yml', [
      'tests:',
      '  - promql_expr_test:',
      '      - expr: vector(1)',
      '        eval_time: 0m',
      '        exp_samples:',
      '          - labels: "{}"',
      '            histogram: "{{count:1}}"',
    ].join('\n'));
    const evaluateAsync = vi.spyOn(PromQLQueryEngine.prototype, 'evaluateAsync')
      .mockResolvedValue({ kind: 'vector', samples: [integerSample] });
    try {
      const integerResult = await runRuleTestFile(integerPath);
      expect(integerResult.failures[0]).toContain('"count":"1"');
    } finally {
      evaluateAsync.mockRestore();
    }
  });

  test('rejects unsafe generated timestamps and reports non-Error query failures', async () => {
    const directory = await testDirectory();
    const inputTimestamp = await writeCase(directory, 'input-timestamp.yml', [
      'tests:',
      '  - start_timestamp: "9007199254740.991"',
      '    input_series:',
      '      - series: metric',
      '        values: "1 2"',
    ].join('\n'));
    await expect(runRuleTestFile(inputTimestamp)).rejects.toThrow('sample timestamp exceeds the safe integer range');

    const evaluationTimestamp = await writeCase(directory, 'evaluation-timestamp.yml', [
      'tests:',
      '  - start_timestamp: "9007199254740.991"',
      '    promql_expr_test:',
      '      - expr: vector(1)',
      '        eval_time: 1m',
      '        exp_samples: []',
    ].join('\n'));
    await expect(runRuleTestFile(evaluationTimestamp)).rejects.toThrow('exceeds the safe timestamp range');

    const queryTimestamp = await writeCase(directory, 'query-timestamp.yml', [
      'evaluation_interval: 1h',
      'tests:',
      '  - start_timestamp: "9007199254740.991"',
      '    promql_expr_test:',
      '      - expr: vector(1)',
      '        eval_time: 1m',
      '        exp_samples: []',
    ].join('\n'));
    await expect(runRuleTestFile(queryTimestamp)).rejects.toThrow('exceeds the safe timestamp range');

    const queryFailure = await writeCase(directory, 'non-error-query-failure.yml', [
      'tests:',
      '  - promql_expr_test:',
      '      - expr: vector(1)',
      '        eval_time: 0m',
      '        exp_samples: []',
    ].join('\n'));
    const evaluateAsync = vi.spyOn(PromQLQueryEngine.prototype, 'evaluateAsync').mockRejectedValue('query failed');
    try {
      const result = await runRuleTestFile(queryFailure);
      expect(result.failures[0]).toContain('query failed');
    } finally {
      evaluateAsync.mockRestore();
    }
  });
});
