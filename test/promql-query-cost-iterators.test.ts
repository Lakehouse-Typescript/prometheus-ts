import { expect, test } from 'vitest';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import {
  createSample, type Sample, type TimeSeries,
} from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

test('tracks streamed query samples without counting stale markers twice',
  async () => {
    const labels = (instance: string) => normalizeLabels([
      { name: '__name__', value: 'metric' },
      { name: 'instance', value: instance },
    ]);
    const first = labels('first');
    const second = labels('stale');
    const samples: Sample[] = Array.from({ length: 1_025 }, (_, index) =>
      createSample({ labels: first, timestamp: index + 1, value: 1 }));
    const stale = createSample({
      labels: second, timestamp: 1_000, value: NaN, stale: true,
    });
    const all: TimeSeries[] = [
      { labels: first, samples }, { labels: second, samples: [stale] },
    ];
    let instantReads = 0;
    let rangeReads = 0;
    const storage: Queryable = {
      instantSeriesAreLabelOrdered: true,
      selectInstant: (matchers) => matchesLabels(first, matchers)
        ? [samples.at(-1)!] : [],
      selectRange: (matchers, range) => all
        .filter(({ labels: set }) => matchesLabels(set, matchers))
        .map(({ labels: set, samples: values }) => ({ labels: set,
          samples: values.filter((sample) => !sample.stale
            && sample.timestamp >= range.start
            && sample.timestamp <= range.end),
        })).filter(({ samples: values }) => values.length > 0),
      async *iterateInstant(matchers, _timestamp, _lookback, context) {
        instantReads += 1;
        if (!matchesLabels(first, matchers)) {return;}
        const sample = samples.at(-1)!;
        context?.onSeriesRead?.(sample.labels);
        context?.onSampleRead?.(sample);
        yield sample;
      },
      async *iterateRawRange(matchers, _range, context) {
        rangeReads += 1;
        for (const series of all) {
          if (!matchesLabels(series.labels, matchers)) {continue;}
          context?.onSeriesRead?.(series.labels);
          for (const sample of series.samples) {
            context?.onSampleRead?.(sample);
          }
          yield series;
        }
      },
      selectSeries: () => [], labelNames: () => [], labelValues: () => [],
    };
    const engine = new PromQLQueryEngine(storage, { enableQueryCost: true });
    for (const query of ['metric', 'sum_over_time(metric[2s])']) {
      const costs: Array<{ seriesTouched: number; samplesRead: number }> = [];
      const actual = await engine.evaluateAsync(query, 2_000, {
        onCost: (cost) => costs.push(cost),
      });
      expect(actual).toEqual(engine.evaluate(query, 2_000));
      expect(costs[0]?.seriesTouched).toBe(1);
      expect(costs[0]?.samplesRead).toBe(query === 'metric' ? 1 : 1_025);
    }
    expect(instantReads).toBeGreaterThan(0);
    expect(rangeReads).toBeGreaterThan(0);
  });
