import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { loadPrometheusConfig } from '../src/config/index.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type { PromQLQueryEngine } from '../src/promql/engine.js';
import { RuleManager } from '../src/rules/manager.js';
import { loadRuleGroups, type Rule } from '../src/rules/parser.js';

test('loads scalar labels, empty targets and relabel values from YAML',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-yaml-'));
    try {
      const configPath = join(directory, 'prometheus.yml');
      const rulesPath = join(directory, 'rules.yml');
      await writeFile(configPath, [
        'global:', '  external_labels:', '    region: 1.0',
        'scrape_configs:', '  - job_name: api', '    static_configs:',
        '      - targets:', '        labels: {enabled: true}',
        '    relabel_configs:', '      - source_labels: [enabled]',
        '        target_label: enabled', '        regex: true',
        '        replacement: 12',
      ].join('\n'));
      await writeFile(rulesPath, [
        'groups:', '  - name: api', '    rules:', '      - alert: Down',
        '        expr: up', '        for: 0',
        '        labels: {priority: 1.0, enabled: true, unset: null}',
      ].join('\n'));
      const config = await loadPrometheusConfig(configPath);
      expect(config.externalLabels).toEqual({ region: '1.0' });
      expect(config.scrapeConfigs[0]?.staticConfigs).toEqual([
        { targets: [], labels: { enabled: 'true' } },
      ]);
      const groups = await loadRuleGroups([rulesPath], 60_000);
      expect(groups[0]?.rules[0]).toMatchObject({
        forMs: 0, labels: { priority: '1.0', enabled: 'true', unset: '' },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('keeps same-name rules separate and writes at the query offset',
  async () => {
    const rules: Rule[] = [
      ...['api', 'worker'].map((team): Rule => ({
        kind: 'recording', record: 'requests:rate', expression: team,
        labels: { team }, preservesSchema: false,
      })),
      ...['warning', 'critical'].map((severity): Rule => ({
        kind: 'alerting', alert: 'Down', expression: severity,
        forMs: 0, keepFiringForMs: 0, labels: { severity }, annotations: {},
      })),
    ];
    const engine = {
      evaluateAsync: async (expression: string, timestamp: number) => ({
        kind: 'vector', samples: [createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'source' },
            { name: 'instance', value: expression },
          ]), timestamp, value: 1,
        })],
      }),
    } as unknown as PromQLQueryEngine;
    const writes: Sample[] = [];
    const manager = new RuleManager([{
      name: 'api', file: 'rules.yml', intervalMs: 1_000,
      queryOffsetMs: 250, limit: 0, labels: {}, rules,
    }], engine, { append: async (samples) => {writes.push(...samples);} });
    await manager.evaluateAt(1_000);
    expect(writes.every(({ timestamp }) => timestamp === 750)).toBe(true);
    const status = manager.getGroups()[0]?.rules;
    expect(status?.map(({ health }) => health)).toEqual(Array(4).fill('ok'));
    expect(status?.[2]?.alerts[0]?.labels).toMatchObject({
      severity: 'warning', instance: 'warning',
    });
    expect(status?.[3]?.alerts[0]?.labels).toMatchObject({
      severity: 'critical', instance: 'critical',
    });
  },
);
