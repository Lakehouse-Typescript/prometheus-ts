import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { DatabaseStorageStateContext } from '../runtime.js';
import {
  BlockSeriesFingerprintIndex,
} from '../../block-series-fingerprint-index.js';
import {
  iteratePrometheusBlockIndexSeries,
  type PrometheusBlock,
  type PrometheusBlockIndex,
} from '../../prometheus-block.js';
import { emptyBlockSeries, type PreparedBlockState } from '../early.js';

export async function prepareStorageBlockState(
  runtime: DatabaseStorageStateContext,
  blocks: readonly PrometheusBlock[],
  options: Readonly<{ rebuildBlockSeriesFingerprints?: boolean }> = {},
): Promise<PreparedBlockState> {
  const nextBlocks: PrometheusBlock[] = [];
  const nextBlockIndexes = new Map<string, PrometheusBlockIndex>();
  const rebuildFingerprints = options.rebuildBlockSeriesFingerprints ?? false;
  const nextBlockSeriesFingerprints = rebuildFingerprints
    ? new BlockSeriesFingerprintIndex()
    : runtime.state.blockSeriesFingerprints.clone();
  const nextBlockSizeBytesByUlid = new Map<string, bigint>();
  let minimumValidTimestamp = Number.MIN_SAFE_INTEGER;
  let processedWorkUnits = 0;
  const currentBlockUlids = new Set(
    runtime.state.blocks.map((block) => block.meta.ulid),
  );
  const nextBlockUlids = new Set(blocks.map((block) => block.meta.ulid));
  for (const block of runtime.state.blocks) {
    if (rebuildFingerprints) {
      break;
    }
    if (nextBlockUlids.has(block.meta.ulid)) {
      continue;
    }
    const index = runtime.state.blockIndexes.get(block.meta.ulid);
    if (!index) {
      throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);
    }
    for await (const series of iteratePrometheusBlockIndexSeries(index)) {
      nextBlockSeriesFingerprints.remove(series.labels);
      processedWorkUnits += 1;
      if (processedWorkUnits % 4_096 === 0) {
        await yieldToEventLoop();
      }
    }
  }
  for (const block of blocks) {
    const index = runtime.state.blockIndexes.get(block.meta.ulid);
    if (!index) {
      throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);
    }
    const blockView = Object.freeze({
      directory: block.directory,
      meta: block.meta,
      series: emptyBlockSeries,
    });
    nextBlocks.push(blockView);
    nextBlockIndexes.set(block.meta.ulid, index);
    const blockSize = runtime.state.blockSizeBytesByUlid.get(block.meta.ulid);
    if (blockSize !== undefined) {
      nextBlockSizeBytesByUlid.set(block.meta.ulid, blockSize);
    }
    minimumValidTimestamp = Math.max(minimumValidTimestamp, block.meta.maxTime);
    if (!rebuildFingerprints && currentBlockUlids.has(block.meta.ulid)) {
      continue;
    }
    for await (const series of iteratePrometheusBlockIndexSeries(index)) {
      nextBlockSeriesFingerprints.add(series.labels);
      processedWorkUnits += 1;
      if (processedWorkUnits % 4_096 === 0) {
        await yieldToEventLoop();
      }
    }
  }
  return {
    blocks: nextBlocks,
    blockIndexes: nextBlockIndexes,
    blockSeriesFingerprints: nextBlockSeriesFingerprints,
    blockSizeBytesByUlid: nextBlockSizeBytesByUlid,
    minimumValidTimestamp,
  };
}
