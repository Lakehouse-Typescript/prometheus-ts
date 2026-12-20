import { expect, test } from 'vitest';
import {
  convertClassicHistogramsToNHCB, convertClassicHistogramsToNHCBAsync,
} from '../src/exposition/classic-histograms-to-nhcb.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';

function histogram(size: number) {
  const labels = (name: string, bound?: string) => normalizeLabels([
    { name: '__name__', value: name }, { name: 'job', value: 'api' },
    ...(bound === undefined ? [] : [{ name: 'le', value: bound }]),
  ]);
  const samples = Array.from({ length: size }, (_, index) => createSample({
    labels: labels('latency_bucket', String(index + 1)),
    timestamp: 100, value: index + 1,
  }));
  samples.push(createSample({
    labels: labels('latency_bucket', '+Inf'), timestamp: 100, value: size + 1,
  }), createSample({
    labels: labels('latency_count'), timestamp: 100, value: size + 1,
  }), createSample({
    labels: labels('latency_sum'), timestamp: 100, value: size * 2,
  }));
  return { samples, exemplars: [], metadata: [createMetricMetadata({
    metricFamilyName: 'latency', type: 'histogram', help: '', unit: '',
  })] };
}

test('converts a large classic histogram cooperatively', async () => {
  const input = histogram(1_100);
  const options = { keepClassicHistograms: false };
  const expected = convertClassicHistogramsToNHCB(input, options);
  expect(expected.samples).toHaveLength(1);
  expect(await convertClassicHistogramsToNHCBAsync(input, options))
    .toEqual(expected);
});

test('cancels conversion while processing a large histogram', async () => {
  const controller = new AbortController();
  const error = new Error('cancelled');
  const conversion = convertClassicHistogramsToNHCBAsync(
    histogram(1_100), { keepClassicHistograms: false }, controller.signal,
  );
  setImmediate(() => controller.abort(error));
  await expect(conversion).rejects.toBe(error);
});

test('rejects non-cumulative buckets and invalid limits', async () => {
  const input = histogram(2);
  input.samples[1] = createSample({ ...input.samples[1]!, value: 0 });
  await expect(convertClassicHistogramsToNHCBAsync(input, {
    keepClassicHistograms: false,
  })).rejects.toThrow('non-cumulative');
  for (const options of [
    { keepClassicHistograms: false, bucketLimit: -1 },
    { keepClassicHistograms: false, minBucketFactor: NaN },
  ]) {
    await expect(convertClassicHistogramsToNHCBAsync(histogram(2), options))
      .rejects.toThrow(RangeError);
  }
});

test('handles fractional counts and enforces custom bucket limits', async () => {
  const input = histogram(3);
  input.samples = input.samples.map((sample) => createSample({
    ...sample, value: sample.value / 2,
  }));
  const options = { keepClassicHistograms: false, minBucketFactor: 1.1 };
  expect(await convertClassicHistogramsToNHCBAsync(input, options))
    .toEqual(convertClassicHistogramsToNHCB(input, options));
  await expect(convertClassicHistogramsToNHCBAsync(input, {
    ...options, bucketLimit: 2,
  })).rejects.toThrow();
  expect(await convertClassicHistogramsToNHCBAsync(input, {
    ...options, bucketLimit: 4,
  })).toEqual(convertClassicHistogramsToNHCB(input, {
    ...options, bucketLimit: 4,
  }));
});

test('derives counts from available components in both conversion modes', async () => {
  const options = { keepClassicHistograms: false };
  for (const indexes of [[0, 1, 4], [2, 4], [3, 4], [0, 1, 3, 4]]) {
    const input = histogram(2);
    input.samples = indexes.map((index) => input.samples[index]!);
    const expected = convertClassicHistogramsToNHCB(input, options);
    expect(expected.samples).toHaveLength(1);
    expect(await convertClassicHistogramsToNHCBAsync(input, options))
      .toEqual(expected);
  }
  const missingCount = histogram(2);
  missingCount.samples = [missingCount.samples[4]!];
  await expect(convertClassicHistogramsToNHCBAsync(missingCount, options))
    .rejects.toThrow('no count or bucket data');

  const shortCount = histogram(2);
  shortCount.samples = [
    shortCount.samples[0]!, shortCount.samples[1]!,
    createSample({ ...shortCount.samples[3]!, value: 1 }),
  ];
  await expect(convertClassicHistogramsToNHCBAsync(shortCount, options))
    .rejects.toThrow('bucket count larger than its overflow bucket');
});
