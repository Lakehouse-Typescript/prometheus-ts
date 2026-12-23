import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type { PromQLVector } from '../src/promql/ast.js';
import type { PromQLQueryEngine } from '../src/promql/engine.js';
import { RuleManager } from '../src/rules/manager.js';
import type { Rule, RuleGroup } from '../src/rules/parser.js';

function sample(
  metric: string,
  timestamp: number,
  value: number,
  labels: Record<string, string> = {},
) {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: metric },
      ...Object.entries(labels).map(([name, labelValue]) => ({
        name,
        value: labelValue,
      })),
    ]),
    timestamp,
    value,
  });
}

function group(
  rules: readonly Rule[],
  overrides: Partial<RuleGroup> = {},
): RuleGroup {
  return {
    name: 'rules',
    file: 'rules.yml',
    intervalMs: 1_000,
    queryOffsetMs: 250,
    limit: 0,
    labels: { team: 'core' },
    rules,
    ...overrides,
  };
}

function engine(
  evaluate: (expression: string, timestamp: number) => Promise<PromQLVector>,
): PromQLQueryEngine {
  return {
    evaluateAsync: vi.fn((expression: string, timestamp: number) =>
      evaluate(expression, timestamp),
    ),
  } as unknown as PromQLQueryEngine;
}

const alertRule: Rule = {
  kind: 'alerting',
  alert: 'ServiceDown',
  expression: 'up',
  forMs: 10_000,
  keepFiringForMs: 10_000,
  labels: { severity: '{{humanize .Value}}' },
  annotations: {
    summary:
      '{{.Labels.instance}} at {{externalURL}} {{.ExternalLabels.region}}',
  },
};

describe('rule manager alert state and templates', () => {
  test('tracks same-name recording rules separately by labels', async () => {
    const rules: Rule[] = ['api', 'worker'].map((team) => ({
      kind: 'recording',
      record: 'requests:rate',
      expression: 'source',
      labels: { team },
      preservesSchema: false,
    }));
    const writes: Sample[] = [];
    const queryEngine = engine(async (_expression, timestamp) => ({
      kind: 'vector',
      samples: [sample('source', timestamp, 1)],
    }));
    const manager = new RuleManager([group(rules)], queryEngine, {
      append: async (samples) => {
        writes.push(...samples);
      },
    });
    await manager.evaluateAt(1_000);
    await manager.evaluateAt(2_000);
    expect(writes.filter((item) => item.stale)).toEqual([]);
    expect(writes).toHaveLength(4);
  });

  test('provides asynchronous status snapshots with optional alert details and cancellation', async () => {
    const rules: Rule[] = [
      {
        kind: 'alerting',
        alert: 'ApiDown',
        expression: 'api',
        forMs: 0,
        keepFiringForMs: 0,
        labels: {},
        annotations: {},
      },
      {
        kind: 'alerting',
        alert: 'WorkerDown',
        expression: 'worker',
        forMs: 0,
        keepFiringForMs: 0,
        labels: {},
        annotations: {},
      },
    ];
    const manager = new RuleManager(
      [group(rules)],
      engine(async (expression, timestamp) => ({
        kind: 'vector',
        samples: [sample(expression, timestamp, 1, { instance: expression })],
      })),
      { append: async (_samples: readonly Sample[]) => undefined },
    );
    await manager.evaluateAt(1_000);

    expect(await manager.getAlertsAsync()).toEqual(manager.getAlerts());
    expect(await manager.getGroupsAsync()).toEqual(manager.getGroups());
    const withoutAlertDetails = [];
    for await (const status of manager.iterateGroupsAsync(undefined, {
      includeAlerts: false,
    })) {
      withoutAlertDetails.push(status);
    }
    expect(
      withoutAlertDetails[0]?.rules.map(({ state, alerts }) => [state, alerts]),
    ).toEqual([
      ['firing', []],
      ['firing', []],
    ]);

    const aborted = new AbortController();
    aborted.abort(new Error('status request cancelled'));
    await expect(manager.getAlertsAsync(aborted.signal)).rejects.toThrow(
      'status request cancelled',
    );
    await expect(
      (async () => {
        for await (const status of manager.iterateGroupsAsync(aborted.signal)) {
          void status;
        }
      })(),
    ).rejects.toThrow('status request cancelled');
  });

  test('moves pending alerts to firing, honors keep_firing_for and resets it on reappearance', async () => {
    const writes: Sample[][] = [];
    const storage = {
      append: async (samples: readonly Sample[]) => {
        writes.push([...samples]);
      },
    };
    let active = true;
    const queryEngine = engine(async (_expression, timestamp) => ({
      kind: 'vector',
      samples: active
        ? [sample('up', timestamp, 1, { instance: 'api-1' })]
        : [],
    }));
    const changed: Array<{ alerts: unknown; timestamp: number }> = [];
    const manager = new RuleManager(
      [group([alertRule])],
      queryEngine,
      storage,
      { region: 'eu' },
      (alerts, timestamp) => changed.push({ alerts, timestamp }),
      'https://prom.example/prometheus/',
    );

    await manager.evaluateAt(1_000);
    expect(manager.getAlerts()[0]).toMatchObject({
      name: 'ServiceDown',
      state: 'pending',
      activeAt: 1_000,
    });
    await manager.evaluateAt(11_000);
    expect(manager.getAlerts()[0]).toMatchObject({
      state: 'firing',
      activeAt: 1_000,
      firedAt: 11_000,
    });
    expect(manager.getAlerts()[0]?.labels).toMatchObject({
      team: 'core',
      instance: 'api-1',
      severity: '1',
    });
    expect(manager.getAlerts()[0]?.annotations.summary).toBe(
      'api-1 at https://prom.example/prometheus/ eu',
    );

    active = false;
    await manager.evaluateAt(12_000);
    expect(manager.getAlerts()).toHaveLength(1);
    await manager.evaluateAt(21_000);
    expect(manager.getAlerts()).toHaveLength(1);

    active = true;
    await manager.evaluateAt(22_000);
    expect(manager.getAlerts()).toHaveLength(1);
    active = false;
    await manager.evaluateAt(23_000);
    await manager.evaluateAt(33_000);
    expect(manager.getAlerts()).toEqual([]);
    expect(changed.map(({ timestamp }) => timestamp)).toEqual([
      1_000, 11_000, 12_000, 21_000, 22_000, 23_000, 33_000,
    ]);
    expect(
      writes
        .flat()
        .some(
          (entry) =>
            entry.stale &&
            entry.labels.some(
              ({ name, value }) => name === 'alertstate' && value === 'pending',
            ),
        ),
    ).toBe(true);
    expect(manager.getTemplateMetrics().expansions).toBeGreaterThan(0);
    expect(manager.getGroups()[0]).toMatchObject({
      lastEvaluation: 33_000,
      rules: [{ health: 'ok' }],
    });
  });

  test('builds alert labels like Prometheus, without schema labels', async () => {
    const writes: Sample[] = [];
    const rule: Rule = {
      kind: 'alerting',
      alert: 'Typed',
      expression: 'requests',
      forMs: 0,
      keepFiringForMs: 0,
      labels: {
        __type__: 'gauge',
        alertname: 'Other',
        dropped: '{{ if false }}x{{ end }}',
        source: '{{ $labels.__name__ }}',
      },
      annotations: { team: '{{ $labels.team }}' },
    };
    const manager = new RuleManager(
      [group([rule], { labels: { team: '{{ $labels.job }}-team' } })],
      engine(async (_expression, timestamp) => ({
        kind: 'vector',
        samples: [
          sample('requests', timestamp, 1, {
            __type__: 'counter',
            __unit__: 'seconds',
            job: 'api',
          }),
        ],
      })),
      {
        append: async (samples) => {
          writes.push(...samples);
        },
      },
    );
    await manager.evaluateAt(1_000);

    const [alert] = manager.getAlerts();
    expect(alert?.labels).toEqual({
      alertname: 'Typed',
      job: 'api',
      source: 'requests',
      team: 'api-team',
    });
    // Group labels are expanded but do not feed the template's $labels.
    expect(alert?.annotations.team).toBe('');
    for (const name of ['ALERTS', 'ALERTS_FOR_STATE']) {
      const series = writes.find(({ labels }) =>
        labels.some((label) => label.name === '__name__' &&
          label.value === name));
      expect(series?.labels.map(({ name: label }) => label)).not.toContain(
        '__type__',
      );
      expect(series?.labels).toContainEqual({
        name: 'alertname',
        value: 'Typed',
      });
    }
  });

  test('stales alerts on reload, validates manual evaluations and records query failures', async () => {
    const writes: Sample[][] = [];
    const storage = {
      append: async (samples: readonly Sample[]) => {
        writes.push([...samples]);
      },
    };
    const successful = engine(async (_expression, timestamp) => ({
      kind: 'vector',
      samples: [sample('up', timestamp, 1)],
    }));
    const manager = new RuleManager(
      [group([{ ...alertRule, forMs: 0 }])],
      successful,
      storage,
    );
    await expect(manager.evaluateAt(1.5)).rejects.toThrow('safe integer');
    await manager.evaluateAt(1_000);
    expect(manager.getAlerts()).toHaveLength(1);
    await manager.reload([], successful, {});
    expect(manager.getAlerts()).toEqual([]);
    expect(writes.flat().filter((entry) => entry.stale)).toHaveLength(2);

    const scalarRule: Rule = {
      kind: 'recording',
      record: 'scalar_rule',
      expression: '1',
      labels: {},
      preservesSchema: false,
    };
    const scalarEngine = {
      evaluateAsync: async () => ({ kind: 'scalar', value: 1 }),
    } as unknown as PromQLQueryEngine;
    const scalarManager = new RuleManager(
      [group([scalarRule])],
      scalarEngine,
      storage,
    );
    await scalarManager.evaluateAt(2_000);
    expect(writes.flat().at(-1)).toMatchObject({ timestamp: 1_750, value: 1 });
    expect(scalarManager.getGroups()[0]?.rules[0]?.health).toBe('ok');
    const invalidEngine = {
      evaluateAsync: async () => ({ kind: 'matrix', series: [] }),
    } as unknown as PromQLQueryEngine;
    const failingRule: Rule = {
      ...scalarRule,
      record: 'broken',
      expression: 'not-vector',
    };
    const failingManager = new RuleManager(
      [group([failingRule])],
      invalidEngine,
      storage,
    );
    await expect(failingManager.evaluateAt(2_000)).rejects.toThrow(
      'instant vector',
    );
    expect(failingManager.getGroups()[0]?.rules[0]?.health).toBe('err');
    expect(failingManager.getGroups()[0]?.lastError).toContain(
      'instant vector',
    );
  });

  test('limits concurrent rule evaluation, applies group limits and rejects conflicting lifecycle calls', async () => {
    let active = 0;
    let peak = 0;
    const input = sample('source', 0, 1);
    const queryEngine = engine(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return { kind: 'vector', samples: [input] };
    });
    const recordingRules: Rule[] = ['first', 'second', 'third'].map(
      (record) => ({
        kind: 'recording',
        record,
        expression: 'source',
        labels: { owner: 'rule-manager' },
        preservesSchema: false,
      }),
    );
    const writes: Sample[][] = [];
    const storage = {
      append: async (samples: readonly Sample[]) => {
        writes.push([...samples]);
      },
    };
    const manager = new RuleManager(
      [group(recordingRules, { intervalMs: 1 })],
      queryEngine,
      storage,
      {},
      undefined,
      '',
      { enableConcurrentRuleEval: true, maxConcurrentEvals: 1 },
    );
    await manager.evaluateAt(2_000);
    expect(peak).toBe(1);
    expect(
      writes
        .flat()
        .some(({ labels }) =>
          labels.some(
            ({ name, value }) => name === 'owner' && value === 'rule-manager',
          ),
        ),
    ).toBe(true);
    expect(
      manager.getGroups()[0]?.rules.every(({ health }) => health === 'ok'),
    ).toBe(true);
    manager.start();
    manager.start();
    await expect(manager.evaluateAt(3_000)).rejects.toThrow(
      'while the rule manager is running',
    );
    await manager.stop();
    await manager.stop();
    expect(
      () =>
        new RuleManager([], queryEngine, storage, {}, undefined, '', {
          maxConcurrentEvals: 0,
        }),
    ).toThrow('positive safe integer');

    const limited = new RuleManager(
      [
        group(
          [
            {
              kind: 'recording',
              record: 'limited',
              expression: 'source',
              labels: {},
              preservesSchema: false,
            },
          ],
          { limit: 1 },
        ),
      ],
      engine(async () => ({ kind: 'vector', samples: [input, input] })),
      storage,
    );
    await expect(limited.evaluateAt(4_000)).rejects.toThrow(
      'above the group limit',
    );
    expect(limited.getGroups()[0]?.rules[0]?.health).toBe('err');
  });

  test('infers recording metadata from preserved schemas and native histogram hints', async () => {
    const labels = (metric: string, extra: Record<string, string> = {}) =>
      normalizeLabels([
        { name: '__name__', value: metric },
        ...Object.entries(extra).map(([name, value]) => ({ name, value })),
      ]);
    const native = createNativeHistogramSample({
      labels: labels('native_latency'),
      timestamp: 1_000,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 1n,
        sum: 1,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        negativeDeltas: [],
        positiveDeltas: [1n],
        customValues: [],
        counterResetHint: 'gauge',
      },
    });
    const sourceSamples = [
      sample('requests_total', 0, 4, {
        __type__: 'counter',
        __unit__: 'requests',
      }),
      sample('latency_bucket', 0, 2),
      sample('build_info', 0, 1),
      sample('temperature', 0, 21),
      native,
    ];
    const writes: Array<{
      samples: readonly Sample[];
      metadata: readonly {
        metricFamilyName: string;
        type: string;
        help: string;
        unit: string;
      }[];
    }> = [];
    const storage = {
      append: async (_samples: readonly Sample[]) => undefined,
      appendWithData: async (
        samples: readonly Sample[],
        _exemplars: readonly unknown[],
        metadata: readonly {
          metricFamilyName: string;
          type: string;
          help: string;
          unit: string;
        }[],
      ) => {
        writes.push({ samples, metadata });
      },
    };
    const rules: Rule[] = sourceSamples.map((_value, index) => ({
      kind: 'recording',
      record: `copy_${index}`,
      expression: `source_${index}`,
      labels: {},
      preservesSchema: true,
      ...(index === 1
        ? { metadata: { type: 'unknown' as const, help: 'bucket help' } }
        : {}),
    }));
    const queryEngine = engine(async (expression) => {
      const index = Number(expression.slice('source_'.length));
      const value = sourceSamples[index];
      return { kind: 'vector', samples: value ? [value] : [] };
    });
    const manager = new RuleManager(
      [group(rules)],
      queryEngine,
      storage,
      {},
      undefined,
      '',
      {
        autoRecordingMetadata: true,
        enableTypeAndUnitLabels: true,
      },
    );

    await manager.evaluateAt(1_000);

    expect(writes.map(({ metadata }) => metadata[0])).toEqual([
      {
        metricFamilyName: 'copy_0',
        type: 'counter',
        help: '',
        unit: 'requests',
      },
      {
        metricFamilyName: 'copy_1',
        type: 'histogram',
        help: 'bucket help',
        unit: '',
      },
      { metricFamilyName: 'copy_2', type: 'info', help: '', unit: '' },
      { metricFamilyName: 'copy_3', type: 'gauge', help: '', unit: '' },
      {
        metricFamilyName: 'copy_4',
        type: 'gaugehistogram',
        help: '',
        unit: '',
      },
    ]);
    expect(writes[0]?.samples[0]?.labels).toContainEqual({
      name: '__type__',
      value: 'counter',
    });
    expect(writes[0]?.samples[0]?.labels).toContainEqual({
      name: '__unit__',
      value: 'requests',
    });
    expect(
      manager.getGroups()[0]?.rules.every(({ health }) => health === 'ok'),
    ).toBe(true);
  });

  test('uses recording metadata defaults and checks configured native histogram types', async () => {
    const native = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'source' }]),
      timestamp: 0,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 1n,
        sum: 1,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        negativeDeltas: [],
        positiveDeltas: [1n],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const writes: Array<
      readonly {
        metricFamilyName: string;
        type: string;
        help: string;
        unit: string;
      }[]
    > = [];
    const storage = {
      append: async (_samples: readonly Sample[]) => undefined,
      appendWithData: async (
        _samples: readonly Sample[],
        _exemplars: readonly unknown[],
        metadata: readonly {
          metricFamilyName: string;
          type: string;
          help: string;
          unit: string;
        }[],
      ) => {
        writes.push(metadata);
      },
    };
    const metadataDefaults: Rule = {
      kind: 'recording',
      record: 'metadata_defaults',
      expression: 'source',
      labels: {},
      preservesSchema: false,
      metadata: {},
    };
    const configuredNativeTypes: Rule[] = [
      {
        kind: 'recording',
        record: 'compatible_native',
        expression: 'native',
        labels: {},
        preservesSchema: false,
        metadata: { type: 'histogram' },
      },
      {
        kind: 'recording',
        record: 'incompatible_native',
        expression: 'native',
        labels: {},
        preservesSchema: false,
        metadata: { type: 'counter' },
      },
    ];
    const queryEngine = engine(async (expression, timestamp) => ({
      kind: 'vector',
      samples: [
        expression === 'native' ? native : sample('source', timestamp, 1),
      ],
    }));

    const defaultsManager = new RuleManager(
      [group([metadataDefaults])],
      queryEngine,
      storage,
    );
    await defaultsManager.evaluateAt(1_000);
    const inferredManager = new RuleManager(
      [group(configuredNativeTypes)],
      queryEngine,
      storage,
      {},
      undefined,
      '',
      {
        autoRecordingMetadata: true,
        enableTypeAndUnitLabels: true,
      },
    );
    await inferredManager.evaluateAt(2_000);

    expect(writes).toEqual([
      [
        {
          metricFamilyName: 'metadata_defaults',
          type: 'unknown',
          help: '',
          unit: '',
        },
      ],
      [
        {
          metricFamilyName: 'compatible_native',
          type: 'histogram',
          help: '',
          unit: '',
        },
      ],
      [
        {
          metricFamilyName: 'incompatible_native',
          type: 'histogram',
          help: '',
          unit: '',
        },
      ],
    ]);
  });

  test('records template expansion failures in alert output and metrics', async () => {
    const failingTemplateRule: Rule = {
      kind: 'alerting',
      alert: 'TemplateFailure',
      expression: 'up',
      forMs: 0,
      keepFiringForMs: 0,
      labels: {},
      annotations: { summary: '{{query "unavailable"}}' },
    };
    const queryEngine = engine(async (expression, timestamp) => {
      if (expression === 'unavailable') {
        throw new Error('query backend unavailable');
      }
      return { kind: 'vector', samples: [sample('up', timestamp, 1)] };
    });
    const manager = new RuleManager(
      [group([failingTemplateRule])],
      queryEngine,
      {
        append: async (_samples: readonly Sample[]) => undefined,
      },
    );

    await manager.evaluateAt(1_000);

    expect(manager.getAlerts()[0]?.annotations.summary).toContain(
      '<error expanding template: query backend unavailable>',
    );
    // The group label and the annotation are both expanded.
    expect(manager.getTemplateMetrics()).toEqual({
      expansions: 2,
      failures: 1,
    });
    expect(manager.getGroups()[0]?.rules[0]?.health).toBe('ok');
  });

  test('keeps an alert active after its rule errors and isolates notification callbacks', async () => {
    let failEvaluation = false;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const queryEngine = engine(async (_expression, timestamp) => {
      if (failEvaluation) {
        throw new Error('temporary evaluation failure');
      }
      return { kind: 'vector', samples: [sample('up', timestamp, 1)] };
    });
    const manager = new RuleManager(
      [group([{ ...alertRule, forMs: 0 }])],
      queryEngine,
      { append: async (_samples: readonly Sample[]) => undefined },
      {},
      () => {
        throw new Error('notification listener failed');
      },
    );
    try {
      await manager.evaluateAt(1_000);
      expect(manager.getAlerts()).toHaveLength(1);
      failEvaluation = true;
      await expect(manager.evaluateAt(2_000)).rejects.toThrow(
        'temporary evaluation failure',
      );
      expect(manager.getAlerts()).toHaveLength(1);
      expect(manager.getGroups()[0]?.rules[0]?.health).toBe('err');
      expect(stderr).toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  test('preserves unrelated alerts when another alert rule fails', async () => {
    let failFirstRule = false;
    const rules: Rule[] = [
      {
        kind: 'alerting',
        alert: 'First',
        expression: 'first',
        forMs: 0,
        keepFiringForMs: 0,
        labels: {},
        annotations: {},
      },
      {
        kind: 'alerting',
        alert: 'Second',
        expression: 'second',
        forMs: 0,
        keepFiringForMs: 0,
        labels: {},
        annotations: {},
      },
    ];
    const queryEngine = engine(async (expression, timestamp) => {
      if (expression === 'first' && failFirstRule) {
        throw new Error('first rule failed');
      }
      return {
        kind: 'vector',
        samples: [sample('up', timestamp, 1, { source: expression })],
      };
    });
    const manager = new RuleManager([group(rules)], queryEngine, {
      append: async (_samples: readonly Sample[]) => undefined,
    });

    await manager.evaluateAt(1_000);
    failFirstRule = true;
    await expect(manager.evaluateAt(2_000)).rejects.toThrow(
      'first rule failed',
    );

    expect(manager.getAlerts().map(({ name }) => name)).toEqual([
      'First',
      'Second',
    ]);
    expect(manager.getGroups()[0]?.rules.map(({ health }) => health)).toEqual([
      'err',
      'ok',
    ]);
  });

  test('records non-Error rule and storage failures without replacing the first rule error', async () => {
    const rules: Rule[] = [
      {
        kind: 'recording',
        record: 'string_rule',
        expression: 'string',
        labels: {},
        preservesSchema: false,
      },
      {
        kind: 'recording',
        record: 'error_rule',
        expression: 'error',
        labels: {},
        preservesSchema: false,
      },
    ];
    const queryEngine = engine(async (expression) => {
      if (expression === 'error') {
        throw new Error('second failure');
      }
      if (expression === 'string') {
        throw 'first failure';
      }
      return { kind: 'vector', samples: [] };
    });
    const manager = new RuleManager([group(rules)], queryEngine, {
      append: async (_samples: readonly Sample[]) => undefined,
    });

    await expect(manager.evaluateAt(1_000)).rejects.toThrow('first failure');
    expect(manager.getGroups()[0]?.lastError).toBe('first failure');
    expect(manager.getGroups()[0]?.rules.map(({ health }) => health)).toEqual([
      'err',
      'err',
    ]);

    const storageFailureManager = new RuleManager([group([])], queryEngine, {
      append: async () => {
        throw 'storage failed';
      },
    });
    await expect(storageFailureManager.evaluateAt(2_000)).rejects.toThrow(
      'storage failed',
    );
    expect(storageFailureManager.getGroups()[0]?.lastError).toBe(
      'storage failed',
    );
  });

  test('formats non-Error template and alert notification failures', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const rule: Rule = {
      kind: 'alerting',
      alert: 'StringFailure',
      expression: 'up',
      forMs: 0,
      keepFiringForMs: 0,
      labels: {},
      annotations: { summary: '{{query "unavailable"}}' },
    };
    const queryEngine = engine(async (expression, timestamp) => {
      if (expression === 'unavailable') {
        throw 'template failed';
      }
      return { kind: 'vector', samples: [sample('up', timestamp, 1)] };
    });
    const manager = new RuleManager(
      [group([rule])],
      queryEngine,
      { append: async (_samples: readonly Sample[]) => undefined },
      {},
      () => {
        throw 'notification failed';
      },
    );

    try {
      await manager.evaluateAt(1_000);
      expect(manager.getAlerts()[0]?.annotations.summary).toContain(
        '<error expanding template: template failed>',
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('template failed'),
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('notification failed'),
      );
      expect(manager.getTemplateMetrics()).toEqual({
        expansions: 2,
        failures: 1,
      });
    } finally {
      stderr.mockRestore();
    }
  });

  test('rethrows a non-Error stale-series reload failure while stopped', async () => {
    let rejectStaleWrites = false;
    const storage = {
      append: async (samples: readonly Sample[]) => {
        if (rejectStaleWrites && samples.some(({ stale }) => stale)) {
          throw 'stale write failed';
        }
      },
    };
    const queryEngine = engine(async (_expression, timestamp) => ({
      kind: 'vector',
      samples: [sample('up', timestamp, 1)],
    }));
    const manager = new RuleManager(
      [group([{ ...alertRule, forMs: 0 }])],
      queryEngine,
      storage,
    );
    await manager.evaluateAt(1_000);
    rejectStaleWrites = true;

    await expect(manager.reload([], queryEngine, {})).rejects.toBe(
      'stale write failed',
    );
    expect(manager.getAlerts()).toHaveLength(1);
  });

  test('restarts evaluation after a successful reload and formats non-Error reload notifications', async () => {
    const queryEngine = engine(async () => ({ kind: 'vector', samples: [] }));
    const manager = new RuleManager([], queryEngine, {
      append: async (_samples: readonly Sample[]) => undefined,
    });
    manager.start();

    await manager.reload([group([])], queryEngine, {});
    expect(manager.getGroups()).toHaveLength(1);
    await manager.stop();

    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const failingListener = new RuleManager(
      [],
      queryEngine,
      {
        append: async (_samples: readonly Sample[]) => undefined,
      },
      {},
      () => {
        throw 'reload notification failed';
      },
    );
    try {
      await failingListener.reload([], queryEngine, {});
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('reload notification failed'),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  test('stales replaced recording series and recordings removed during reload', async () => {
    let instance = 'old';
    const writes: Sample[][] = [];
    const storage = {
      append: async (samples: readonly Sample[]) => {
        writes.push([...samples]);
      },
    };
    const queryEngine = engine(async (expression, timestamp) => ({
      kind: 'vector',
      samples: [sample(expression, timestamp, 1, { instance })],
    }));
    const removedRule: Rule = {
      kind: 'recording',
      record: 'removed_recording',
      expression: 'source',
      labels: {},
      preservesSchema: false,
    };
    const retainedRule: Rule = {
      kind: 'recording',
      record: 'retained_recording',
      expression: 'other',
      labels: {},
      preservesSchema: false,
    };
    const manager = new RuleManager(
      [group([removedRule, retainedRule])],
      queryEngine,
      storage,
    );

    await manager.evaluateAt(1_000);
    instance = 'new';
    await manager.evaluateAt(2_000);
    expect(writes.flat().filter(({ stale }) => stale)).toHaveLength(2);

    await manager.reload([group([retainedRule])], queryEngine, {});

    const stale = writes.flat().filter(({ stale }) => stale);
    expect(stale).toHaveLength(3);
    expect(
      stale.map(
        ({ labels }) => labels.find(({ name }) => name === '__name__')?.value,
      ),
    ).toContain('removed_recording');
  });

  test('skips native histogram alert samples and resolves alerts without a firing grace period', async () => {
    const native = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'up' }]),
      timestamp: 0,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 1n,
        sum: 1,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        negativeDeltas: [],
        positiveDeltas: [1n],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    let includeNative = true;
    let active = true;
    const writes: Sample[][] = [];
    const rule: Rule = { ...alertRule, forMs: 0, keepFiringForMs: 0 };
    const queryEngine = engine(async (_expression, timestamp) => ({
      kind: 'vector',
      samples: [
        ...(includeNative ? [native] : []),
        ...(active ? [sample('up', timestamp, 1)] : []),
      ],
    }));
    const manager = new RuleManager([group([rule])], queryEngine, {
      append: async (samples: readonly Sample[]) => {
        writes.push([...samples]);
      },
    });

    await manager.evaluateAt(1_000);
    expect(manager.getAlerts()).toHaveLength(1);
    includeNative = false;
    active = false;
    await manager.evaluateAt(2_000);

    expect(manager.getAlerts()).toEqual([]);
    expect(writes.flat().filter(({ stale }) => stale)).toHaveLength(2);
  });

  test('records a group-level storage failure in the evaluation status', async () => {
    const manager = new RuleManager(
      [group([])],
      engine(async () => ({ kind: 'vector', samples: [] })),
      {
        append: async () => {
          throw new Error('storage unavailable');
        },
      },
    );

    await expect(manager.evaluateAt(1_000)).rejects.toThrow(
      'storage unavailable',
    );

    expect(manager.getGroups()[0]?.lastError).toBe('storage unavailable');
  });

  test('uses appendWithMetadata when a recording store has no combined append method', async () => {
    const calls: unknown[][] = [];
    const storage = {
      append: async (_samples: readonly Sample[]) => undefined,
      appendWithMetadata: async (...args: unknown[]) => {
        calls.push(args);
      },
    };
    const rule: Rule = {
      kind: 'recording',
      record: 'requests:rate',
      expression: 'source',
      labels: {},
      preservesSchema: false,
      metadata: { type: 'gauge', help: 'Request rate', unit: 'requests' },
    };
    const manager = new RuleManager(
      [group([rule])],
      engine(async (_expression, timestamp) => ({
        kind: 'vector',
        samples: [sample('source', timestamp, 2)],
      })),
      storage,
    );

    await manager.evaluateAt(1_000);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toHaveLength(1);
    expect(calls[0]?.[1]).toMatchObject([
      {
        metricFamilyName: 'requests:rate',
        type: 'gauge',
        help: 'Request rate',
        unit: 'requests',
      },
    ]);
    expect(calls[0]?.[2]).toBe('rule');
  });

  test('restarts a running manager when stale-series persistence makes reload fail', async () => {
    let failStaleWrite = false;
    const storage = {
      append: async (samples: readonly Sample[]) => {
        if (failStaleWrite && samples.some(({ stale }) => stale)) {
          throw new Error('disk unavailable');
        }
      },
    };
    const queryEngine = engine(async (_expression, timestamp) => ({
      kind: 'vector',
      samples: [sample('up', timestamp, 1)],
    }));
    const manager = new RuleManager(
      [group([{ ...alertRule, forMs: 0 }])],
      queryEngine,
      storage,
    );
    await manager.evaluateAt(1_000);
    manager.start();
    failStaleWrite = true;

    await expect(manager.reload([], queryEngine, {})).rejects.toThrow(
      'disk unavailable',
    );
    await expect(manager.evaluateAt(2_000)).rejects.toThrow(
      'while the rule manager is running',
    );
    await manager.stop();
  });

  test('orders alert instances, persists concurrent alerts, and isolates reload notifications', async () => {
    const writes: Sample[][] = [];
    let failNotifications = false;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const samples = [
      sample('up', 0, 1, { instance: 'b' }),
      sample('up', 0, 1, { instance: 'a' }),
    ];
    const queryEngine = engine(async () => ({ kind: 'vector', samples }));
    const manager = new RuleManager(
      [group([{ ...alertRule, forMs: 0, keepFiringForMs: 0 }])],
      queryEngine,
      {
        append: async (entries: readonly Sample[]) => {
          writes.push([...entries]);
        },
      },
      {},
      () => {
        if (failNotifications) {
          throw new Error('reload listener failed');
        }
      },
      '',
      { enableConcurrentRuleEval: true },
    );
    try {
      await manager.evaluateAt(1_000);
      expect(manager.getAlerts().map(({ labels }) => labels.instance)).toEqual([
        'a',
        'b',
      ]);
      expect(
        writes
          .flat()
          .filter(({ labels }) =>
            labels.some(
              ({ name, value }) =>
                name === 'alertname' && value === 'ServiceDown',
            ),
          ),
      ).toHaveLength(4);

      failNotifications = true;
      await manager.reload(
        [group([{ ...alertRule, forMs: 0, keepFiringForMs: 0 }])],
        queryEngine,
        {},
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('Alert notification update failed'),
      );
      expect(manager.getGroups()[0]?.rules[0]?.health).toBe('unknown');
    } finally {
      stderr.mockRestore();
    }
  });

  test('records an alert group limit error when one rule produces too many alerts', async () => {
    const queryEngine = engine(async () => ({
      kind: 'vector',
      samples: [
        sample('up', 0, 1, { instance: 'a' }),
        sample('up', 0, 1, { instance: 'b' }),
      ],
    }));
    const manager = new RuleManager(
      [group([{ ...alertRule, forMs: 0, keepFiringForMs: 0 }], { limit: 1 })],
      queryEngine,
      { append: async (_samples: readonly Sample[]) => undefined },
    );

    await expect(manager.evaluateAt(1_000)).rejects.toThrow(
      'exceeded limit of 1 with 2 alerts',
    );
    expect(manager.getGroups()[0]?.lastError).toContain(
      'exceeded limit of 1 with 2 alerts',
    );
  });
});
