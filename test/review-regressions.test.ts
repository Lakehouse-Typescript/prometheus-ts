import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { parseOpenMetrics2 } from '../src/exposition/openmetrics2-parser.js';
import { normalizeLabels, type Label } from '../src/model/labels.js';
import { createSample, type FloatSample, type Sample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { PromQLVector } from '../src/promql/ast.js';
import { applyRelabelConfigs, parseRelabelConfigs } from '../src/relabeling/index.js';
import { RemoteReadSnapshot } from '../src/remote/read-snapshot.js';
import { RemoteWriteManager } from '../src/remote/write-manager.js';
import { RuleManager } from '../src/rules/manager.js';
import { loadRuleGroups, type AlertingRule, type RuleGroup } from '../src/rules/parser.js';
import { mergeLabels } from '../src/scrape/manager-utils.js';
import { resolveFilePatterns } from '../src/util/glob.js';
import { parsePrometheusTextWithMetadata } from '../src/exposition/prometheus-text.js';
import { compilePrometheusRegex } from '../src/util/prometheus-regex.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

function point(
  metric: string,
  timestamp: number,
  value: number,
  labels: Readonly<Record<string, string>> = {},
): FloatSample {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: metric },
      ...Object.entries(labels).map(([name, labelValue]) => ({ name, value: labelValue })),
    ]),
    timestamp,
    value,
  });
}

function vector(samples: readonly FloatSample[] = []): PromQLVector {
  return { kind: 'vector', samples };
}

describe('PromQL compatibility regressions', () => {
  let directory: string;
  let database: TimeSeriesDatabase;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-test-'));
    database = await TimeSeriesDatabase.open({ directory });
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  test('unary minus binds below exponentiation', () => {
    const engine = new PromQLQueryEngine(database);

    expect(engine.evaluate('-2^2', 1_000)).toEqual({ kind: 'scalar', value: -4 });
    expect(engine.evaluate('2^-2', 1_000)).toEqual({ kind: 'scalar', value: 0.25 });
  });

  test('power matches Go math.Pow special cases', () => {
    const engine = new PromQLQueryEngine(database);

    expect(engine.evaluate('1 ^ (1 / 0)', 1_000)).toEqual({ kind: 'scalar', value: 1 });
    expect(engine.evaluate('(-1) ^ (1 / 0)', 1_000)).toEqual({ kind: 'scalar', value: 1 });
    expect(engine.evaluate('1 ^ (0 / 0)', 1_000)).toEqual({ kind: 'scalar', value: 1 });
  });

  test('rejects instant vectors with duplicate final labelsets by default', async () => {
    await database.append([
      point('alpha', 1_000, 2, { instance: 'same' }),
      point('beta', 1_000, 3, { instance: 'same' }),
    ]);
    const engine = new PromQLQueryEngine(database);

    expect(() => engine.evaluate('abs({__name__=~"alpha|beta"})', 1_000))
      .toThrow('vector cannot contain metrics with the same labelset');
  });

  test('keeps one-to-one cardinality validation ahead of comparison filtering', async () => {
    await database.append([
      point('left', 1_000, 1, { id: 'x' }),
      point('right', 1_000, 2, { id: 'x', shard: 'a' }),
      point('right', 1_000, 3, { id: 'x', shard: 'b' }),
    ]);
    const engine = new PromQLQueryEngine(database);

    expect(() => engine.evaluate('left == on (id) right', 1_000))
      .toThrow('found duplicate series for the match group {id="x"}');
  });

  test('accepts 11,001 inclusive range points and rejects the next interval', () => {
    const engine = new PromQLQueryEngine(database);

    expect(engine.evaluateRange('1', 0, 11_000, 1).series[0]?.samples).toHaveLength(11_001);
    expect(() => engine.evaluateRange('1', 0, 11_001, 1)).toThrow('11000 step limit');
  });

  test('excludes a sample exactly at the lookback boundary', async () => {
    await database.append([point('boundary_metric', 1_000, 7)]);

    expect(database.selectInstant([], 301_000, 300_000)).toEqual([]);
  });

  test('drops only an invalid scrape sample and retains the other batch samples', async () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'out_of_order' }]);
    await database.append([createSample({ labels, timestamp: 10_000, value: 1 })]);

    await database.appendWithData([
      createSample({ labels, timestamp: 9_000, value: 2 }),
      point('healthy_metric', 11_000, 3),
      point('up', 11_000, 1, { job: 'test' }),
    ], [], [], 'scrape');

    expect(database.selectInstant([{ name: '__name__', operator: '=', value: 'healthy_metric' }], 11_000, 1_000))
      .toHaveLength(1);
    expect(database.selectInstant([{ name: '__name__', operator: '=', value: 'up' }], 11_000, 1_000))
      .toHaveLength(1);
    expect(database.selectInstant([{ name: '__name__', operator: '=', value: 'out_of_order' }], 11_000, 2_000)[0]?.timestamp)
      .toBe(10_000);
  });

  test('keeps strict batch failure behavior for remote write samples', async () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'remote_metric' }]);
    await database.append([createSample({ labels, timestamp: 10_000, value: 1 })]);

    await expect(database.appendWithData([
      createSample({ labels, timestamp: 9_000, value: 2 }),
    ], [], [], 'remote_write')).rejects.toThrow('Out-of-order sample');
  });
});

describe('rule evaluation regressions', () => {
  function group(rules: RuleGroup['rules']): RuleGroup {
    return {
      name: 'test_group',
      file: 'rules.yml',
      intervalMs: 30_000,
      queryOffsetMs: 0,
      limit: 0,
      labels: {},
      rules,
    };
  }

  function ruleEngine(evaluate: (expression: string) => Promise<PromQLVector>): PromQLQueryEngine {
    return { evaluateAsync: vi.fn((expression: string) => evaluate(expression)) } as unknown as PromQLQueryEngine;
  }

  test('continues through later rules after an earlier rule fails', async () => {
    const writes: Sample[][] = [];
    const storage = { append: async (samples: readonly Sample[]) => { writes.push([...samples]); } };
    const rules = group([
      { kind: 'recording', record: 'broken_record', expression: 'broken', labels: {}, preservesSchema: false },
      { kind: 'recording', record: 'healthy_record', expression: 'healthy', labels: {}, preservesSchema: false },
    ]);
    const manager = new RuleManager([rules], ruleEngine(async (expression) => {
      if (expression === 'broken') {throw new Error('first rule failed');}
      return vector([point('input_metric', 1_000, 4)]);
    }), storage);

    const internal = manager as unknown as {
      groupStates: Map<string, { ruleHealth: Map<string, string> }>;
    };
    internal.groupStates.get('rules.yml\u0000test_group')!.ruleHealth.delete('broken_record');
    expect(manager.getGroups()[0]?.rules.map(({ health }) => health)).toEqual(['unknown', 'unknown']);
    await expect(manager.evaluateAt(1_000)).rejects.toThrow('first rule failed');

    expect(writes.flat().some((sample) => sample.labels.some(({ name, value }) =>
      name === '__name__' && value === 'healthy_record'))).toBe(true);
    expect(manager.getGroups()[0]?.rules).toMatchObject([
      { name: 'broken_record', type: 'recording', health: 'err', query: 'broken', labels: {}, alerts: [], lastEvaluation: 1_000 },
      { name: 'healthy_record', type: 'recording', health: 'ok', query: 'healthy', labels: {}, alerts: [], lastEvaluation: 1_000 },
    ]);
  });

  test('writes stale markers when a recording rule output disappears', async () => {
    const writes: Sample[][] = [];
    const storage = { append: async (samples: readonly Sample[]) => { writes.push([...samples]); } };
    let evaluations = 0;
    const rules = group([
      { kind: 'recording', record: 'recorded_metric', expression: 'source', labels: {}, preservesSchema: false },
    ]);
    const manager = new RuleManager([rules], ruleEngine(async () =>
      evaluations++ === 0 ? vector([point('source', 1_000, 4, { instance: 'one' })]) : vector()), storage);

    await manager.evaluateAt(1_000);
    await manager.evaluateAt(2_000);

    const stale = writes.flat().find((sample) => sample.stale);
    expect(stale).toMatchObject({ timestamp: 2_000, stale: true });
    expect(Number.isNaN(stale?.value)).toBe(true);
    expect(stale?.labels).toContainEqual({ name: '__name__', value: 'recorded_metric' });
  });

  test('writes stale markers for recording rules removed during reload', async () => {
    const writes: Sample[][] = [];
    const storage = { append: async (samples: readonly Sample[]) => { writes.push([...samples]); } };
    const rules = group([
      { kind: 'recording', record: 'removed_metric', expression: 'source', labels: {}, preservesSchema: false },
    ]);
    const engine = ruleEngine(async () => vector([point('source', 1_000, 4)]));
    const manager = new RuleManager([rules], engine, storage);

    await manager.evaluateAt(1_000);
    await manager.reload([], engine, {});

    const stale = writes.flat().find((sample) => sample.stale);
    expect(stale).toMatchObject({ stale: true });
    expect(stale?.labels).toContainEqual({ name: '__name__', value: 'removed_metric' });
  });

  test('starts keep_firing_for when the alert first goes absent', async () => {
    const storage = { append: async (_samples: readonly Sample[]) => undefined };
    let evaluations = 0;
    const rules = group([
      {
        kind: 'alerting',
        alert: 'TestAlert',
        expression: 'alert',
        forMs: 0,
        keepFiringForMs: 60_000,
        labels: {},
        annotations: {},
      },
    ]);
    const manager = new RuleManager([rules], ruleEngine(async () =>
      evaluations++ === 0 ? vector([point('source', 0, 1)]) : vector()), storage);

    await manager.evaluateAt(0);
    await manager.evaluateAt(30_000);
    await manager.evaluateAt(60_000);
    expect(manager.getAlerts()[0]?.state).toBe('firing');

    await manager.evaluateAt(90_000);
    expect(manager.getAlerts()).toEqual([]);
  });
});

describe('text exposition and regex cache regressions', () => {
  test('accepts Prometheus text parser metadata updates and unknown HELP escapes', () => {
    const parsed = parsePrometheusTextWithMetadata(
      '# HELP example help\\q\n# TYPE example gauge\n# TYPE example counter\nexample 1',
      { timestamp: 1_000 },
    );

    expect(parsed.metadata[0]).toMatchObject({ help: 'help\\q', type: 'counter' });
    expect(parsed.samples).toHaveLength(1);
  });

  test('keeps recently reused regex patterns hot in the bounded cache', () => {
    const hotPattern = '^cache_test_hot_20261205$';
    const hotRegex = compilePrometheusRegex(hotPattern);
    for (let index = 0; index < 255; index += 1) {
      compilePrometheusRegex('^cache_test_' + index + '_20261205$');
    }
    compilePrometheusRegex(hotPattern);
    compilePrometheusRegex('^cache_test_overflow_20261205$');

    expect(compilePrometheusRegex(hotPattern)).toBe(hotRegex);
  });
});

describe('code review fixes', () => {
  const directories: string[] = [];

  async function temporaryDirectory(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-review-'));
    directories.push(directory);
    return directory;
  }

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });

  function labels(record: Readonly<Record<string, string>>): Label[] {
    return Object.entries(record).map(([name, value]) => ({ name, value }));
  }

  function asRecord(input: readonly Label[] | undefined): Record<string, string> {
    return Object.fromEntries((input ?? []).map(({ name, value }) => [name, value]));
  }

  function ruleEngine(evaluate: (expression: string) => PromQLVector): PromQLQueryEngine {
    return { evaluateAsync: vi.fn(async (expression: string) => evaluate(expression)) } as unknown as PromQLQueryEngine;
  }

  function alertingRule(alert: string, expression: string, forMs = 0): AlertingRule {
    return { kind: 'alerting', alert, expression, forMs, keepFiringForMs: 0, labels: {}, annotations: {} };
  }

  function alertGroup(rules: RuleGroup['rules'], overrides: Partial<RuleGroup> = {}): RuleGroup {
    return { name: 'alerts', file: 'rules.yml', intervalMs: 60_000, queryOffsetMs: 0, limit: 0, labels: {}, rules, ...overrides };
  }

  test('clamps an unset scrape_timeout to a shorter scrape_interval', () => {
    const config = parsePrometheusConfig({
      global: { scrape_interval: '5s' },
      scrape_configs: [
        { job_name: 'inherits', static_configs: [{ targets: ['a:1'] }] },
        { job_name: 'faster', scrape_interval: '2s', static_configs: [{ targets: ['a:1'] }] },
        { job_name: 'explicit', scrape_interval: '30s', scrape_timeout: '20s', static_configs: [{ targets: ['a:1'] }] },
      ],
    });
    expect(config.scrapeTimeoutMs).toBe(5_000);
    expect(config.scrapeConfigs.map(({ jobName, scrapeIntervalMs, scrapeTimeoutMs }) => [jobName, scrapeIntervalMs, scrapeTimeoutMs]))
      .toEqual([['inherits', 5_000, 5_000], ['faster', 2_000, 2_000], ['explicit', 30_000, 20_000]]);
    expect(parsePrometheusConfig({}).scrapeTimeoutMs).toBe(10_000);
    expect(() => parsePrometheusConfig({ global: { scrape_interval: '5s', scrape_timeout: '6s' } })).toThrow();
  });

  test('glob patterns match symlinked files and Go character classes', async () => {
    const directory = await temporaryDirectory();
    // The layout Kubernetes uses for ConfigMap volumes.
    await mkdir(join(directory, '..2024_01_01'));
    await writeFile(join(directory, '..2024_01_01', 'alerts.yml'), 'groups: []');
    await writeFile(join(directory, '..2024_01_01', 'b-2.yml'), 'groups: []');
    await symlink('..2024_01_01', join(directory, '..data'));
    await symlink(join('..data', 'alerts.yml'), join(directory, 'alerts.yml'));
    await symlink(join('..data', 'b-2.yml'), join(directory, 'b-2.yml'));
    await symlink('missing.yml', join(directory, 'dangling.yml'));

    const relative = async (patterns: readonly string[]): Promise<string[]> =>
      (await resolveFilePatterns(directory, patterns)).map((file) => file.slice(directory.length + 1));
    expect(await relative(['*.yml'])).toEqual(['alerts.yml', 'b-2.yml']);
    expect(await relative(['..d*/*.yml'])).toEqual([join('..data', 'alerts.yml'), join('..data', 'b-2.yml')]);
    expect(await relative(['[a-c]lerts.yml', '[^a]-[0-9].yml'])).toEqual(['alerts.yml', 'b-2.yml']);
    expect(await relative(['b\\-2.yml', '[!]x.yml', '[unclosed.yml'])).toEqual(['b-2.yml']);
  });

  test('allows the same rule group name in different files and keeps their alerts apart', async () => {
    const directory = await temporaryDirectory();
    const first = join(directory, 'a.yml');
    const second = join(directory, 'b.yml');
    await writeFile(first, 'groups:\n  - name: alerts\n    rules:\n      - alert: Same\n        expr: a\n');
    await writeFile(second, 'groups:\n  - name: alerts\n    rules:\n      - alert: Same\n        expr: b\n');
    const groups = await loadRuleGroups([first, second], 60_000);
    expect(groups.map(({ file, name }) => [file, name])).toEqual([[first, 'alerts'], [second, 'alerts']]);

    const duplicate = join(directory, 'duplicate.yml');
    await writeFile(duplicate, 'groups:\n  - name: alerts\n    rules: []\n  - name: alerts\n    rules: []\n');
    await expect(loadRuleGroups([duplicate], 60_000)).rejects.toThrow('Duplicate rule group name "alerts"');

    // Only the first file's rule fires. With groups keyed by name alone, the second
    // group would resolve the first group's alert as missing.
    const manager = new RuleManager(groups, ruleEngine((expression) =>
      expression === 'a' ? vector([point('up', 0, 1, { instance: 'a' })]) : vector()), { append: async () => undefined });
    await manager.evaluateAt(60_000);
    expect(manager.getAlerts().map(({ labels: alertLabels }) => alertLabels.instance)).toEqual(['a']);
    expect(manager.getGroups().map(({ file, rules }) => [file, rules[0]?.state])).toEqual([[first, 'firing'], [second, 'inactive']]);
  });

  test('applies the alert limit to each alerting rule separately', async () => {
    const writes: Sample[][] = [];
    const storage = { append: async (samples: readonly Sample[]) => { writes.push([...samples]); } };
    const outputs: Record<string, PromQLVector> = {
      two_a: vector([point('up', 0, 1, { instance: 'a' }), point('up', 0, 1, { instance: 'b' })]),
      two_b: vector([point('up', 0, 1, { instance: 'c' }), point('up', 0, 1, { instance: 'd' })]),
      three: vector([point('up', 0, 1, { instance: 'e' }), point('up', 0, 1, { instance: 'f' }), point('up', 0, 1, { instance: 'g' })]),
    };
    let tooMany = false;
    const manager = new RuleManager(
      [alertGroup([alertingRule('FirstTwo', 'two_a'), alertingRule('SecondTwo', 'two_b'), alertingRule('Three', 'three')], { limit: 2 })],
      ruleEngine((expression) => expression === 'three' && !tooMany ? vector([point('up', 0, 1, { instance: 'e' })]) : outputs[expression]!),
      storage,
    );

    await manager.evaluateAt(60_000);
    expect(manager.getGroups()[0]?.rules.map(({ health }) => health)).toEqual(['ok', 'ok', 'ok']);
    expect(manager.getAlerts()).toHaveLength(5);

    tooMany = true;
    writes.length = 0;
    await expect(manager.evaluateAt(120_000)).rejects.toThrow('Alerting rule Three exceeded limit of 2 with 3 alerts');
    expect(manager.getGroups()[0]?.rules.map(({ health }) => health)).toEqual(['ok', 'ok', 'err']);
    expect(manager.getAlerts().map(({ name }) => name)).toEqual(['FirstTwo', 'FirstTwo', 'SecondTwo', 'SecondTwo']);
    const threeSamples = writes.flat().filter((sample) => sample.labels.some(({ name, value }) => name === 'alertname' && value === 'Three'));
    // The rule's earlier ALERTS series are ended; none of the over-limit alerts are written.
    expect(threeSamples.length).toBe(2);
    expect(threeSamples.every((sample) => 'stale' in sample && sample.stale)).toBe(true);
  });

  test('restores the for state of pending alerts after a restart', async () => {
    const directory = await temporaryDirectory();
    const database = await TimeSeriesDatabase.open({ directory });
    try {
      const minute = 60_000;
      const start = 1_700_000_000_000;
      const rules = [alertingRule('SlowBurn', 'slow', 30 * minute), alertingRule('NearlyDue', 'near', 15 * minute)];
      const engine = ruleEngine(() => vector([point('up', 0, 1, { instance: 'a' })]));

      const before = new RuleManager([alertGroup(rules)], engine, database);
      for (let minutes = 0; minutes <= 10; minutes += 1) {await before.evaluateAt(start + minutes * minute);}
      const downAt = start + 10 * minute;

      const restartAt = downAt + 5 * minute;
      const after = new RuleManager([alertGroup(rules)], engine, database, {}, undefined, '', { restoreForState: true });
      await after.evaluateAt(restartAt);
      const activeAt = Object.fromEntries(after.getAlerts().map(({ name, activeAt: value }) => [name, value]));
      // 20 of 30 minutes were left, so the 5-minute outage is added to activeAt.
      expect(activeAt.SlowBurn).toBe(start + 5 * minute);
      // Only 5 of 15 minutes were left, under the 10-minute grace period, so it fires 10 minutes after restart.
      expect(activeAt.NearlyDue).toBe(restartAt + 10 * minute - 15 * minute);

      await after.evaluateAt(restartAt + 10 * minute);
      expect(after.getAlerts().map(({ name, state }) => [name, state])).toEqual([['NearlyDue', 'firing'], ['SlowBurn', 'pending']]);

      const withoutRestore = new RuleManager([alertGroup(rules)], engine, database);
      await withoutRestore.evaluateAt(restartAt);
      expect(withoutRestore.getAlerts().every(({ activeAt: value }) => value === restartAt)).toBe(true);
    } finally {
      await database.close();
    }
  });

  test('drops empty-valued labels in scrape merges, relabeling and TSDB appends', async () => {
    const merged = mergeLabels(labels({ __name__: 'up', job: '', zone: '' }), labels({ job: 'prom', instance: 'a:1' }), false);
    expect(asRecord(merged)).toEqual({ __name__: 'up', job: 'prom', instance: 'a:1' });
    const conflict = mergeLabels(labels({ __name__: 'up', job: 'exposed', exported_job: '' }), labels({ job: 'prom' }), false);
    expect(asRecord(conflict)).toEqual({ __name__: 'up', job: 'prom', exported_job: 'exposed' });
    // With honor_labels, an empty exposed value still wins and removes the target label.
    const honored = mergeLabels(labels({ __name__: 'up', job: '' }), labels({ job: 'prom', instance: 'a:1' }), true);
    expect(asRecord(honored)).toEqual({ __name__: 'up', instance: 'a:1' });

    const relabeled = applyRelabelConfigs(labels({ __name__: 'up', keep: 'x', blank: '' }), parseRelabelConfigs([
      { action: 'lowercase', source_labels: ['missing'], target_label: 'lower' },
      { action: 'labelmap', regex: 'keep', replacement: 'copied' },
    ], 'relabel'));
    expect(asRecord(relabeled)).toEqual({ __name__: 'up', keep: 'x', copied: 'x' });

    const directory = await temporaryDirectory();
    const database = await TimeSeriesDatabase.open({ directory });
    try {
      await database.append([point('stored', 1_000, 1, { bar: '', instance: 'a' })]);
      expect(database.selectSeries([{ name: '__name__', operator: '=', value: 'stored' }]).map((series) => asRecord(series.labels)))
        .toEqual([{ __name__: 'stored', instance: 'a' }]);
    } finally {
      await database.close();
    }
  });

  test('normalizes le and quantile label values in text and OpenMetrics 2 scrapes', () => {
    const text = parsePrometheusTextWithMetadata([
      '# TYPE h histogram',
      'h_bucket{le="1"} 1',
      'h_bucket{le="2.50"} 2',
      'h_bucket{le="1e6"} 3',
      'h_bucket{le="+inf"} 4',
      '# TYPE s summary',
      's{quantile="0.50"} 1',
      '# TYPE g gauge',
      'g{le="1"} 1',
      '',
    ].join('\n'), { timestamp: 1_000 });
    expect(text.samples.map(({ labels: sampleLabels }) => asRecord(sampleLabels))).toEqual([
      { __name__: 'h_bucket', le: '1.0' },
      { __name__: 'h_bucket', le: '2.5' },
      { __name__: 'h_bucket', le: '1e+06' },
      { __name__: 'h_bucket', le: '+Inf' },
      { __name__: 's', quantile: '0.5' },
      { __name__: 'g', le: '1' },
    ]);

    const openMetrics2 = parseOpenMetrics2([
      '# TYPE h histogram',
      'h {count:2,sum:7,bucket:[1:1,+Inf:2]}',
      '# TYPE s summary',
      's {count:2,sum:3.5,quantile:[1:1]}',
      '# EOF',
      '',
    ].join('\n'), { timestamp: 1_000 });
    const floatLabels = openMetrics2.samples.flatMap(({ labels: sampleLabels }) =>
      sampleLabels.filter(({ name }) => name === 'le' || name === 'quantile').map(({ name, value }) => `${name}=${value}`));
    expect(floatLabels).toEqual(['le=1.0', 'le=+Inf', 'quantile=1.0']);
  });

  test('validates remote write settings without opening the queue directory', async () => {
    const directory = join(await temporaryDirectory(), 'remote-write');
    await mkdir(directory);
    await writeFile(join(directory, 'queue.jsonl.tmp-in-progress'), 'compaction');
    const config = parsePrometheusConfig({ remote_write: [{ url: 'http://127.0.0.1:9/api/v1/write' }] });
    const manager = new RemoteWriteManager(config.remoteWriteConfigs, {}, directory);

    await manager.validate();
    expect(await readdir(directory)).toEqual(['queue.jsonl.tmp-in-progress']);

    const badTls = parsePrometheusConfig({ remote_write: [{
      url: 'https://127.0.0.1:9/api/v1/write',
      tls_config: { ca_file: join(directory, 'missing-ca.pem') },
    }] });
    await expect(new RemoteWriteManager(badTls.remoteWriteConfigs, {}, directory).validate()).rejects.toThrow();
  });

  test('sorts remote-read label names and values by UTF-8 bytes like local storage', () => {
    const local = {
      labelNames: () => ['a'],
      labelValues: () => ['\u{FF61}'],
    } as unknown as ConstructorParameters<typeof RemoteReadSnapshot>[0];
    const remote = [{
      labels: normalizeLabels(labels({ __name__: 'm', a: '\u{1F600}', '\u{FF61}': 'x' })),
      samples: [point('m', 1_000, 1)],
    }];
    const snapshot = new RemoteReadSnapshot(local, remote);
    // U+FF61 sorts after U+1F600 as UTF-16 code units, but before it as UTF-8 bytes.
    expect(snapshot.labelValues('a')).toEqual(['\u{FF61}', '\u{1F600}']);
    expect(snapshot.labelNames()).toEqual(['__name__', 'a', '\u{FF61}']);
  });
});
