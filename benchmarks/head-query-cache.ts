import { performance } from 'node:perf_hooks';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, isNativeHistogramSample } from '../src/model/sample.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';

const count = Number(process.argv[2] ?? 240_000);
if (!Number.isSafeInteger(count) || count <= 0) {
  throw new RangeError('Sample count must be a positive safe integer');
}
const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const store = new HeadSampleStore();
for (let index = 0; index < count; index += 1) {
  store.append(createSample({ labels, timestamp: index + 1, value: index }));
}
for (let pass = 1; pass <= 3; pass += 1) {
  let sum = 0;
  const started = performance.now();
  for (let index = 0; index < count; index += 1) {
    const sample = store.sampleAtForQuery(index);
    if (!sample || isNativeHistogramSample(sample)) {
      throw new Error('Missing float sample');
    }
    sum += sample.value;
  }
  console.log(JSON.stringify({
    pass, samples: count, milliseconds: performance.now() - started, sum,
  }));
}
