import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import { HeadSampleIndex } from '../src/tsdb/head-sample-index.js';
import {
  createInlineHeadSampleIndexes, type HeadSeries,
} from '../src/tsdb/database/early.js';
import {
  DatabaseHeadStateService,
} from '../src/tsdb/database/services/head-state.js';
import type { DatabaseHeadStateContext } from '../src/tsdb/database/runtime.js';

function sample(timestamp: number) {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: 'metric' }]),
    timestamp, value: timestamp,
  });
}

function fixture() {
  const store = new HeadSampleStore();
  store.push(sample(1));
  const state = {
    walSamples: store, series: new Map(), labelIndex: new Map(),
    sampleCount: 0, headIndexPackedBackingBytes: 0, agentMode: false,
    blockQueue: Promise.resolve(), compactionCommitRecoveryRequired: false,
  };
  let openGate!: () => void;
  let enteredGate!: () => void;
  const entered = new Promise<void>((resolve) => {enteredGate = resolve;});
  const preceding = new Promise<void>((resolve) => {openGate = resolve;});
  const release = vi.fn();
  const runtime = {
    state,
    headInsert: {
      insert: (item: Sample, target: { walSamples: HeadSampleStore }) =>
        target.walSamples.push(item),
    },
    stats: { invalidateTsdbStatus: vi.fn() },
    storageState: { holdAppendQueue: () => {
      enteredGate();
      return { preceding, release };
    } },
  };
  const service = new DatabaseHeadStateService(
    runtime as unknown as DatabaseHeadStateContext,
  );
  return { service, state, store, entered, openGate, release, runtime };
}

test('retains samples appended while a head rebuild waits for the gate', async () => {
  const { service, state, store, entered, openGate, release } = fixture();
  const rebuild = service.rebuildFrom([], store);
  await entered;
  store.push(sample(2));
  openGate();
  await rebuild;
  expect(state.walSamples).not.toBe(store);
  expect(await service.snapshotWalSamples()).toEqual([sample(1), sample(2)]);
  expect(release).toHaveBeenCalledOnce();
});

test('rebuilds from the replacement store if the head changed', async () => {
  const { service, state, store, entered, openGate, release } = fixture();
  const rebuild = service.rebuildFrom([], store);
  await entered;
  const replacement = new HeadSampleStore();
  replacement.push(sample(3));
  state.walSamples = replacement;
  openGate();
  await rebuild;
  expect(await service.snapshotWalSamples()).toEqual([sample(3)]);
  expect(release).toHaveBeenCalledOnce();
});

test('handles large snapshots, iterables, and recovery gates', async () => {
  const { service, state, openGate, release, runtime } = fixture();
  const samples = Array.from({ length: 1_100 }, (_, index) => sample(index));
  const head = await service.buildHeadState([], samples.values());
  expect(head.walSamples.length).toBe(1_100);
  expect((await service.buildHeadState([], head.walSamples, 1_050))
    .walSamples.length).toBe(1_050);
  expect(await service.snapshotWalSamples(head.walSamples, 1_100,
    (item) => item.timestamp % 2 === 0)).toHaveLength(550);
  state.agentMode = true;
  await expect(service.buildHeadState([], [])).rejects.toThrow('Agent head');
  state.agentMode = false;
  state.compactionCommitRecoveryRequired = true;
  openGate();
  await expect(service.enqueueBlockOperationWithAppendGate(() => 1))
    .rejects.toThrow('recovery is required');
  expect(release).toHaveBeenCalledOnce();
  state.compactionCommitRecoveryRequired = false;
  expect(await service.enqueueBlockOperationWithAppendGate(() => 2)).toBe(2);
  expect(runtime.stats.invalidateTsdbStatus).not.toHaveBeenCalled();
});

test('catches up appends made while a large head is rebuilt', async () => {
  const { service } = fixture();
  const source = new HeadSampleStore();
  for (let timestamp = 0; timestamp < 2_050; timestamp += 1) {
    source.append(sample(timestamp));
  }
  const rebuilt = await service.buildHeadState([], []);
  let appended = false;
  setImmediate(() => {
    source.append(sample(2_050));
    appended = true;
  });
  await service.appendNewHeadSamples(source, 1, rebuilt);
  expect(appended).toBe(true);
  expect(rebuilt.walSamples.length).toBe(2_050);
  expect(rebuilt.walSamples.sampleAt(0)).toEqual(sample(1));
  expect(rebuilt.walSamples.sampleAt(2_049)).toEqual(sample(2_050));
});

test('reads and searches each head index representation consistently', () => {
  const { service, state } = fixture();
  const store = new HeadSampleStore();
  for (const timestamp of [10, 20, 30, 40, 50, 60, 70, 80, 90]) {
    store.append(sample(timestamp));
  }
  const labels = sample(0).labels;
  const indexes = Array.from({ length: store.length }, (_, index) => index);
  for (const representation of [
    undefined, 0, createInlineHeadSampleIndexes(indexes.slice(0, 8)),
    indexes.slice(), new HeadSampleIndex(store, indexes),
  ]) {
    const series: HeadSeries = { labels, store, sampleIndexes: representation };
    const count = service.headSeriesSampleCount(series);
    expect(service.headSeriesSampleAt(series, count)).toBeUndefined();
    for (let index = 0; index < count; index += 1) {
      expect(service.headSeriesSampleAt(series, index, false))
        .toEqual(sample((index + 1) * 10));
    }
    expect(service.lowerBoundHeadSeries(series, 0)).toBe(0);
    expect(service.lowerBoundHeadSeries(series, 100)).toBe(count);
    expect(service.lowerBoundHeadSeries(series, 25)).toBe(Math.min(count, 2));
  }
  state.agentMode = true;
  const agent: HeadSeries = {
    labels, store, sampleIndexes: undefined, agentLatestSample: sample(40),
  };
  expect(service.headSeriesSampleCount(agent)).toBe(1);
  expect(service.headSeriesSampleAt(agent, 0)).toEqual(sample(40));
  expect(service.headSeriesSampleAt(agent, 1)).toBeUndefined();
  expect(service.lowerBoundHeadSeries(agent, 40)).toBe(0);
  expect(service.lowerBoundHeadSeries(agent, 41)).toBe(1);
  delete agent.agentLatestSample;
  expect(service.lowerBoundHeadSeries(agent, 0)).toBe(0);
});
