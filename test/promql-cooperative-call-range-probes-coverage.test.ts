import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { PromQLValue, SelectorExpression } from '../src/promql/ast.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import type { Queryable } from '../src/storage/interfaces.js';
import {
  PromQLCooperativeCallHandlerA,
} from '../src/promql/engine/engine-call-cooperative-handlers-a.js';

const labels = normalizeLabels([{ name: '__name__', value: 'probe_metric' }]);
const selector: SelectorExpression = {
  kind: 'selector',
  matchers: [],
  offsetMs: 0,
};

function sample(timestamp: number, stale = false) {
  return createSample({
    labels,
    timestamp,
    value: stale ? Number.NaN : timestamp,
    ...(stale ? { stale: true as const } : {}),
  });
}

function context(): PromQLQueryContext {
  return { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;
}

function handler(
  evaluateExpressionAsync: (
    expression: unknown,
  ) => Promise<PromQLValue> = async () => ({ kind: 'matrix', series: [] }),
) {
  return new PromQLCooperativeCallHandlerA({
    metricNameFinalization: { evaluateExpressionAsync },
    state: { storage: {} } as never,
  } as never);
}

describe('cooperative absent-over-time storage probes', () => {
  test('checks raw range samples, ignores stale and lower-bound samples, and checkpoints', async () => {
    const checkContext = context();
    const probes = [
      ...Array.from({ length: 1_024 }, (_, index) => sample(90 + index, true)),
      sample(150),
    ];
    const rawStorage = {
      async *iterateRawRange() {
        yield { labels, samples: probes };
      },
    } as unknown as Queryable;
    const service = handler();
    expect(
      await service.hasSamplesFromRawRange(
        rawStorage,
        selector,
        100,
        200,
        checkContext,
      ),
    ).toBe(true);
    expect(checkContext.checkTimeout).toHaveBeenCalled();

    const noRawStorage = {} as Queryable;
    expect(
      await service.hasSamplesFromRawRange(
        noRawStorage,
        selector,
        100,
        200,
        checkContext,
      ),
    ).toBe(false);
    const emptyRawStorage = {
      async *iterateRawRange() {
        yield {
          labels,
          samples: [sample(100), sample(201), sample(150, true)],
        };
      },
    } as unknown as Queryable;
    expect(
      await service.hasSamplesFromRawRange(
        emptyRawStorage,
        selector,
        100,
        200,
        checkContext,
      ),
    ).toBe(false);
  });

  test('checks selected ranges and subquery matrices, including empty results', async () => {
    const checkContext = context();
    const matching = {
      selectRange: vi.fn(() => [
        { labels, samples: [sample(100), sample(201)] },
      ]),
    } as unknown as Queryable;
    const service = handler();
    expect(
      await service.hasSamplesFromSelectedRange(
        matching,
        selector,
        100,
        200,
        checkContext,
      ),
    ).toBe(false);

    const manySelected = {
      selectRange: () => [
        {
          labels,
          samples: [
            ...Array.from({ length: 1_024 }, () => sample(100)),
            sample(200),
          ],
        },
      ],
    } as unknown as Queryable;
    expect(
      await service.hasSamplesFromSelectedRange(
        manySelected,
        selector,
        100,
        200,
        checkContext,
      ),
    ).toBe(true);
    expect(checkContext.checkTimeout).toHaveBeenCalled();

    const expression = {
      kind: 'subquery',
      expression: { kind: 'number', value: 1 },
    } as never;
    const matrixService = handler(async () => ({
      kind: 'matrix',
      series: Array.from({ length: 512 }, (_, index) => ({
        labels,
        samples: index === 511 ? [sample(200)] : [],
      })),
    } as PromQLValue));
    expect(
      await matrixService.hasSamplesInRangeValue(expression, 200, checkContext),
    ).toBe(true);
    const emptyMatrixService = handler(
      async () =>
        ({ kind: 'matrix', series: [{ labels, samples: [] }] }) as PromQLValue,
    );
    expect(
      await emptyMatrixService.hasSamplesInRangeValue(
        expression,
        200,
        checkContext,
      ),
    ).toBe(false);

    const vectorService = handler(
      async () => ({ kind: 'vector', samples: [] }) as PromQLValue,
    );
    await expect(
      vectorService.hasSamplesInRangeValue(expression, 200, checkContext),
    ).rejects.toThrow('requires a range vector');
  });
});
