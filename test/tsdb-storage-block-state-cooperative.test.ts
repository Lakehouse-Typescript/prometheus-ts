import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import {
  BlockSeriesFingerprintIndex,
} from '../src/tsdb/block-series-fingerprint-index.js';
import type { DatabaseStorageStateContext } from
  '../src/tsdb/database/runtime.js';
import {
  prepareStorageBlockState,
} from '../src/tsdb/database/services/storage-block-state.js';
import type {
  PrometheusBlock, PrometheusBlockIndex, PrometheusBlockIndexSeries,
} from '../src/tsdb/prometheus-block.js';
import {
  rememberMaterializedIndexSeries,
} from '../src/tsdb/prometheus-block/index-cache.js';

function block(name: string, start: number) {
  const series: PrometheusBlockIndexSeries[] = Array.from(
    { length: 4_096 }, (_, index) => ({
      seriesRef: index, minTime: 0, maxTime: 999, chunks: [],
      labels: normalizeLabels([
        { name: 'instance', value: String(start + index) },
      ]),
    }),
  );
  const meta = { ulid: name, minTime: 0, maxTime: 1_000 };
  const index = { directory: name, meta, series } as unknown as
    PrometheusBlockIndex;
  rememberMaterializedIndexSeries(index, series, 4_096);
  const value = { directory: name, meta, series: [] } as unknown as
    PrometheusBlock;
  return { value, index, series };
}

test('updates and rebuilds large block fingerprint indexes cooperatively',
  async () => {
    const old = block('old', 0);
    const next = block('next', 2_048);
    const fingerprints = new BlockSeriesFingerprintIndex();
    for (const { labels } of old.series) {fingerprints.add(labels);}
    const state = {
      blocks: [old.value],
      blockIndexes: new Map([['old', old.index], ['next', next.index]]),
      blockSeriesFingerprints: fingerprints,
      blockSizeBytesByUlid: new Map([['next', 100n]]),
    };
    const runtime = { state } as unknown as DatabaseStorageStateContext;
    for (const rebuildBlockSeriesFingerprints of [false, true]) {
      let yielded = false;
      setImmediate(() => {yielded = true;});
      const prepared = await prepareStorageBlockState(runtime, [next.value], {
        rebuildBlockSeriesFingerprints,
      });
      expect(yielded).toBe(true);
      expect(prepared.blockSeriesFingerprints.size).toBe(4_096);
      expect(prepared.blockSeriesFingerprints.has(old.series[0]!.labels))
        .toBe(false);
      expect(prepared.blockSeriesFingerprints.has(next.series[0]!.labels))
        .toBe(true);
      expect(prepared.blockSizeBytesByUlid.get('next')).toBe(100n);
      expect(fingerprints.size).toBe(4_096);
    }
  });
