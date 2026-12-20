import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  readPrometheusBlockIndex,
  writePrometheusBlock,
} from '../src/tsdb/prometheus-block.js';
import {
  forgetDecodedSeries,
  sourceByIndex,
} from '../src/tsdb/prometheus-block/index-cache.js';
import {
  iteratePrometheusBlockSeriesInRange,
  readPrometheusBlockRanges,
  readPrometheusBlockRangesSync,
  readPrometheusBlockSelections,
} from '../src/tsdb/prometheus-block/selections.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

test('matches asynchronous selection for unordered and overlapping ranges', async () => {
  const { directory, index, series } = await fixture();
  const ranges = [
    { minTime: 40, maxTime: 50 },
    { minTime: 20, maxTime: 30 },
    { minTime: 10, maxTime: 20 },
  ];
  const expected = series;
  expect(readPrometheusBlockRangesSync(directory, index, ranges))
    .toEqual(expected);
  expect(await readPrometheusBlockRanges(directory, index, ranges))
    .toEqual(expected);
  expect(ranges[0]).toEqual({ minTime: 40, maxTime: 50 });
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'block-selection-'));
  directories.push(directory);
  const series = ['a', 'b', 'c'].map((instance) => {
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests_total' },
      { name: 'instance', value: instance },
    ]);
    const samples = [10, 20, 30].map((timestamp) =>
      createSample({ labels, timestamp, value: timestamp }));
    return { labels, samples };
  });
  const block = await writePrometheusBlock(directory, series);
  const eager = await readPrometheusBlockIndex(block.directory);
  const refs = eager.series.map(({ seriesRef }) => seriesRef);
  const index = await readPrometheusBlockIndex(block.directory, {
    lazySeries: true,
  });
  forgetDecodedSeries(sourceByIndex.get(index)!.cacheId);
  return { directory: block.directory, index, refs, series };
}

test('streams inclusive ranges and closes the stream on early exit', async () => {
  const { directory, index, series } = await fixture();
  const streamed = [];
  for await (const item of iteratePrometheusBlockSeriesInRange(
    directory, index, { minTime: 20, maxTime: 30 },
  )) {
    streamed.push(item);
  }
  expect(streamed).toEqual(series.map(({ labels, samples }) => ({
    labels, samples: samples.slice(1),
  })));
  const stream = iteratePrometheusBlockSeriesInRange(
    directory, index, { minTime: 10, maxTime: 10 },
  );
  expect((await stream.next()).value?.samples).toHaveLength(1);
  await stream.return(undefined);
  expect(await readPrometheusBlockRanges(directory, index, [
    { minTime: 40, maxTime: 50 },
  ])).toEqual([]);
});

test('orders file-backed selections and merges repeated ranges', async () => {
  const { directory, index, refs, series } = await fixture();
  const checkTimeout = vi.fn();
  const ranges = Array.from({ length: 4_100 }, () => ({
    minTime: 20, maxTime: 30,
  }));
  const selectors = [
    ...Array.from({ length: 4_100 }, () => ({ matchers: [], ranges: [] })),
    ...refs.toReversed().map((seriesRef) => ({
      seriesRef, matchers: [], ranges,
    })),
    { seriesRef: refs[0]! + 1, matchers: [], ranges: [ranges[0]!] },
  ];
  const selected = await readPrometheusBlockSelections(
    directory, index, selectors, checkTimeout,
  );
  expect(selected).toEqual(series.map(({ labels, samples }) => ({
    labels, samples: samples.slice(1),
  })));
  expect(checkTimeout).toHaveBeenCalled();
});

test('honors cancellation while preparing a large selection', async () => {
  const { directory, index, refs } = await fixture();
  const cancelled = new Error('query cancelled');
  const checkTimeout = vi.fn(() => {throw cancelled;});
  await expect(readPrometheusBlockSelections(directory, index, [{
    seriesRef: refs[0]!,
    matchers: [],
    ranges: Array.from({ length: 4_100 }, () => ({
      minTime: 10, maxTime: 10,
    })),
  }], checkTimeout)).rejects.toBe(cancelled);
  expect(checkTimeout).toHaveBeenCalled();
});

test('orders samples when indexed chunks are presented out of order', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'block-selection-order-'));
  directories.push(directory);
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const samples = Array.from({ length: 250 }, (_, index) =>
    createSample({ labels, timestamp: index + 1, value: index }));
  const block = await writePrometheusBlock(directory, [{ labels, samples }]);
  const index = await readPrometheusBlockIndex(block.directory);
  expect(index.series[0]!.chunks.length).toBeGreaterThan(1);
  const reordered = {
    ...index,
    series: index.series.map((series) => ({
      ...series, chunks: [...series.chunks].reverse(),
    })),
  };
  const range = { minTime: 1, maxTime: 250 };
  const expected = [{ labels, samples }];
  expect(await readPrometheusBlockRanges(block.directory, reordered, [range]))
    .toEqual(expected);
  expect(await readPrometheusBlockRanges(block.directory, reordered, [range]))
    .toEqual(expected);
  expect(readPrometheusBlockRangesSync(block.directory, reordered, [range]))
    .toEqual(expected);
  const streamed = [];
  for await (const series of iteratePrometheusBlockSeriesInRange(
    block.directory, reordered, range,
  )) {
    streamed.push(series);
  }
  expect(streamed).toEqual(expected);
});

test('accounts for and yields while reading a large cached block range',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'block-selection-large-'));
    directories.push(directory);
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests_total' },
    ]);
    const samples = Array.from({ length: 16_384 }, (_, index) =>
      createSample({ labels, timestamp: index + 1, value: index }));
    const block = await writePrometheusBlock(directory, [{ labels, samples }]);
    const index = await readPrometheusBlockIndex(block.directory);
    const selectors = [{
      matchers: [], ranges: [{ minTime: 1, maxTime: 16_384 }],
    }];
    await readPrometheusBlockSelections(block.directory, index, selectors);
    const checks = vi.fn();
    const units: number[] = [];
    const cached = await readPrometheusBlockSelections(
      block.directory, index, selectors, checks, undefined,
      (count) => units.push(count),
    );
    expect(cached).toEqual([{ labels, samples }]);
    expect(units.reduce((total, count) => total + count, 0)).toBe(16_384);
    expect(checks.mock.calls.length).toBeGreaterThan(64);

    let reported = 0;
    const observed = await readPrometheusBlockSelections(
      block.directory, index, selectors, checks, () => {reported += 1;},
    );
    expect(observed).toEqual(cached);
    expect(reported).toBe(16_384);

    const streamed = [];
    for await (const series of iteratePrometheusBlockSeriesInRange(
      block.directory, index, selectors[0]!.ranges[0]!, checks,
    )) {
      streamed.push(series);
    }
    expect(streamed).toEqual(cached);
  });
