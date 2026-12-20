import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { UpstreamStorage } from '../benchmarks/promql/upstream-storage.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { compareLabelSets, normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

const queries = [
  'requests_total', 'requests_total offset 2s',
  'sum by (job) (rate(requests_total[5s]))',
  'increase(requests_total[5s])', 'irate(requests_total[5s])',
  'resets(requests_total[5s])', 'changes(queue_depth[5s])',
  'avg_over_time(queue_depth[4s])', 'max_over_time(queue_depth[4s])',
  'last_over_time(requests_total[4s])',
  'sum_over_time(requests_total[4s])',
  'requests_total / on(job) group_left() capacity',
  'sum by (job) (requests_total) > 5',
  'histogram_count(rate(native_latency[5s]))',
  'histogram_sum(sum by (job) (native_latency))',
  'histogram_quantile(0.5, native_latency)',
  'histogram_quantile(0.5, sum by (le) (latency_bucket))',
  'max_over_time((sum by (job) (requests_total))[4s:1s])',
  'increase(requests_total[3s] anchored)',
  'rate(requests_total[3s] smoothed)',
];

function orderedRange(result: ReturnType<PromQLQueryEngine['evaluateRange']>) {
  return {
    ...result,
    series: [...result.series].sort((left, right) =>
      compareLabelSets(left.labels, right.labels)),
  };
}

function orderedInstant(result: ReturnType<PromQLQueryEngine['evaluate']>) {
  if (result.kind !== 'vector') {return result;}
  return {
    ...result,
    samples: [...result.samples].sort((left, right) =>
      compareLabelSets(left.labels, right.labels)),
  };
}

function fixture(): Sample[] {
  const samples: Sample[] = [];
  const labels = (name: string, job: string, instance?: string, le?: string) =>
    normalizeLabels([
      { name: '__name__', value: name }, { name: 'job', value: job },
      ...(instance === undefined ? [] : [
        { name: 'instance', value: instance },
      ]),
      ...(le === undefined ? [] : [{ name: 'le', value: le }]),
    ]);
  for (const job of ['api', 'worker']) {
    for (let step = 0; step <= 12; step += 1) {
      const timestamp = step * 1_000;
      samples.push(createSample({ labels: labels('capacity', job),
        timestamp, value: job === 'api' ? 10 : 20 }));
      for (const instance of ['one', 'two']) {
        const counter = step < 6 ? step * 3 + 1 : (step - 6) * 3 + 2;
        samples.push(createSample({
          labels: labels('requests_total', job, instance), timestamp,
          value: counter,
        }));
        samples.push(createSample({
          labels: labels('queue_depth', job, instance), timestamp,
          value: (step + (instance === 'one' ? 2 : 0)) % 5,
        }));
        samples.push(createNativeHistogramSample({
          labels: labels('native_latency', job, instance), timestamp,
          histogram: {
            representation: 'integer', schema: 0,
            count: BigInt(counter), sum: counter * 0.75,
            zeroCount: 0n, zeroThreshold: 0,
            negativeSpans: [], negativeDeltas: [],
            positiveSpans: [{ offset: 0, length: 1 }],
            positiveDeltas: [BigInt(counter)], customValues: [],
          },
        }));
      }
      const buckets = [['1', 1], ['2', 2], ['+Inf', 3]] as const;
      for (const [le, multiplier] of buckets) {
        samples.push(createSample({ labels: labels('latency_bucket', job,
          undefined, le), timestamp, value: (step + 1) * multiplier }));
      }
    }
  }
  return samples;
}

test('matches in-memory queries across head, blocks, deletion and restart',
  async () => {
    const directory = await mkdtemp(
      join(tmpdir(), 'prometheus-query-storage-'),
    );
    const options = { directory, blockDurationMs: 4_000 };
    let database = await TimeSeriesDatabase.open(options);
    const samples = fixture();
    let retained = samples;
    try {
      await database.append(samples);
      for (const phase of ['head', 'blocks', 'deleted', 'reopened']) {
        if (phase === 'blocks') {await database.compact();}
        if (phase === 'deleted') {
          await database.deleteSeries({
            matchers: [[
              { name: '__name__', operator: '=', value: 'requests_total' },
              { name: 'instance', operator: '=', value: 'one' },
            ]], start: 4_000, end: 7_000,
          });
          retained = samples.filter((sample) => !(
            sample.timestamp >= 4_000 && sample.timestamp <= 7_000 &&
            sample.labels.some(({ name, value }) =>
              name === '__name__' && value === 'requests_total') &&
            sample.labels.some(({ name, value }) =>
              name === 'instance' && value === 'one')
          ));
        }
        if (phase === 'reopened') {
          await database.close();
          database = await TimeSeriesDatabase.open(options);
        }
        const storage = new UpstreamStorage();
        for (const sample of retained) {storage.add(sample);}
        storage.finishLoad();
        const reference = new PromQLQueryEngine(storage);
        const actual = new PromQLQueryEngine(database);
        for (const query of queries) {
          const expected = orderedRange(reference.evaluateRange(
            query, 3_000, 12_000, 2_000,
          ));
          const synchronous = actual.evaluateRange(
            query, 3_000, 12_000, 2_000,
          );
          expect(orderedRange(synchronous), `${phase}: ${query}`)
            .toEqual(expected);
          expect(orderedRange(await actual.evaluateRangeAsync(
            query, 3_000, 12_000, 2_000,
          )), `${phase}: ${query}`).toEqual(expected);
          expect(orderedInstant(await actual.evaluateAsync(query, 9_000)),
            `${phase}: ${query}`).toEqual(orderedInstant(
            reference.evaluate(query, 9_000),
          ));
        }
      }
    } finally {
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);
