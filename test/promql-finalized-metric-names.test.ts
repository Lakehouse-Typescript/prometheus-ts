import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { PromQLValue } from '../src/promql/ast.js';
import {
  PromQLMetricNameFinalizationService,
} from '../src/promql/engine/engine-finalize-metric-names.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  withDropMetricNameMarker,
} from '../src/promql/engine/engine-query-context.js';

const service = new PromQLMetricNameFinalizationService({
  state: { enableTypeAndUnitLabels: true },
} as never);

function sample(name: string, timestamp: number, job = 'api') {
  const labels = normalizeLabels([
    { name: '__name__', value: name }, { name: 'job', value: job },
    { name: '__type__', value: 'gauge' }, { name: '__unit__', value: 's' },
  ]);
  return createSample({ labels, timestamp, value: timestamp });
}

function context() {
  return { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;
}

test('finalizes marked vectors and merges matrix series in both modes',
  async () => {
    const first = withDropMetricNameMarker(sample('first', 2), true);
    const second = withDropMetricNameMarker(sample('second', 1), true);
    const values: PromQLValue = {
      kind: 'matrix', series: [
        { labels: first.labels, samples: [first] },
        { labels: second.labels, samples: [second] },
      ],
    };
    const expected = service.finalizeMetricNames(values);
    expect(await service.finalizeMetricNamesCooperatively(values, context()))
      .toEqual(expected);
    expect(expected).toMatchObject({ kind: 'matrix', series: [{
      labels: [{ name: 'job', value: 'api' }],
      samples: [{ timestamp: 1 }, { timestamp: 2 }],
    }] });
    const vector: PromQLValue = { kind: 'vector', samples: [first] };
    expect(await service.finalizeMetricNamesCooperatively(vector, context()))
      .toEqual(service.finalizeMetricNames(vector));
    const scalar: PromQLValue = { kind: 'scalar', value: 1 };
    expect(await service.finalizeMetricNamesCooperatively(scalar, context()))
      .toBe(scalar);
  });

test('rejects duplicate labels and timestamps after removing names',
  async () => {
    const first = withDropMetricNameMarker(sample('first', 1), true);
    const second = withDropMetricNameMarker(sample('second', 1), true);
    const values: PromQLValue[] = [
      { kind: 'vector', samples: [first, second] },
      { kind: 'matrix', series: [
        { labels: first.labels, samples: [first] },
        { labels: second.labels, samples: [second] },
      ] },
    ];
    for (const value of values) {
      expect(() => service.finalizeMetricNames(value))
        .toThrow('same labelset');
      await expect(service.finalizeMetricNamesCooperatively(value, context()))
        .rejects.toThrow('same labelset');
    }
  });

test('yields and reserves samples while finalizing large results', async () => {
  const samples = Array.from({ length: 1_025 }, (_, index) =>
    sample('metric', index, String(index)));
  const checks = context();
  const reserve = vi.fn();
  const vector = await service.finalizeMetricNamesCooperatively(
    { kind: 'vector', samples }, checks, reserve,
  );
  expect(vector).toMatchObject({ kind: 'vector', samples });
  expect(reserve).toHaveBeenCalledTimes(samples.length);
  expect(checks.checkTimeout).toHaveBeenCalled();

  const matrix = {
    kind: 'matrix' as const,
    series: samples.map((item) => ({ labels: item.labels, samples: [item] })),
  };
  expect(await service.finalizeMetricNamesCooperatively(matrix, context()))
    .toEqual(service.finalizeMetricNames(matrix));
  const oneSeries = {
    kind: 'matrix' as const,
    series: [{ labels: samples[0]!.labels, samples }],
  };
  expect(await service.finalizeMetricNamesCooperatively(oneSeries, context()))
    .toEqual(service.finalizeMetricNames(oneSeries));
  const cancelled = new Error('cancelled');
  const stopped = {
    checkTimeout: () => {throw cancelled;},
  } as unknown as PromQLQueryContext;
  await expect(service.finalizeMetricNamesCooperatively(matrix, stopped))
    .rejects.toBe(cancelled);
});
