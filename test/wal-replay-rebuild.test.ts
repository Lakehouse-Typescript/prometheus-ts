import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { readMemorySnapshot } from '../src/tsdb/memory-snapshot.js';
import { readNativeWal } from '../src/tsdb/prometheus-wal-replay.js';
import { writePrometheusWriteAheadLog } from '../src/tsdb/prometheus-wal.js';
import { WriteAheadLog } from '../src/tsdb/wal-writer.js';

const decoder = vi.hoisted(() => ({ failAt: 0, calls: 0 }));
vi.mock('../src/tsdb/prometheus-wal-record-decode.js', async (loadOriginal) => {
  const original = await loadOriginal<
    typeof import('../src/tsdb/prometheus-wal-record-decode.js')
  >();
  return {
    ...original,
    applyRecord: (...args: Parameters<typeof original.applyRecord>) => {
      if (args[0][0] === 2 && ++decoder.calls === decoder.failAt) {
        throw new Error('sample record could not be decoded');
      }
      original.applyRecord(...args);
    },
  };
});

test('rebuilds the valid prefix after a record fails to decode', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-wal-rebuild-'));
  const snapshotPath = join(directory, 'snapshot.json');
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const samples = [1, 2, 3].map((value) => createSample({
    labels, timestamp: value * 1_000, value,
  }));
  try {
    const { wal } = await WriteAheadLog.open(directory, undefined, {
      memorySnapshotPath: snapshotPath,
    });
    try {
      await wal.append([samples[0]!]);
      await wal.createMemorySnapshot({
        samples: [samples[0]!], exemplars: [], metadata: [],
      });
      await wal.append([samples[1]!]);
      await wal.append([samples[2]!]);
    } finally {
      await wal.close();
    }
    const snapshot = await readMemorySnapshot(snapshotPath);
    expect(snapshot).toBeDefined();
    for (const useSnapshot of [false, true]) {
      for (const stream of [false, true]) {
        const selected = useSnapshot ? snapshot : undefined;
        const replayed: Sample[] = [];
        const callback = stream ? (sample: Sample) => replayed.push(sample)
          : undefined;
        decoder.failAt = useSnapshot ? 2 : 3;
        decoder.calls = 0;
        await expect(readNativeWal(directory, false, undefined, selected,
          selected?.generation, callback)).rejects
          .toThrow('could not be decoded');
        decoder.calls = 0;
        const result = await readNativeWal(directory, true, undefined, selected,
          selected?.generation, callback);
        expect(result.repair).toMatchObject({
          segmentIndex: 0, reason: 'sample record could not be decoded',
        });
        expect(stream ? replayed : result.replay).toEqual(samples.slice(0, 2));
      }
    }
  } finally {
    decoder.failAt = 0;
    await rm(directory, { recursive: true, force: true });
  }
});

test('rebuilds across segments from a later snapshot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-wal-segments-'));
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const samples = [1, 2, 3].map((value) => createSample({
    labels, timestamp: value * 1_000, value,
  }));
  try {
    for (let index = 0; index < samples.length; index += 1) {
      const path = join(directory, `source-${index}`);
      await mkdir(path);
      const snapshotPath = join(directory, 'snapshot.json');
      const { wal } = await WriteAheadLog.open(path, undefined, {
        memorySnapshotPath: snapshotPath,
      });
      try {
        await wal.append([samples[index]!]);
        if (index === 1) {
          await wal.createMemorySnapshot({
            samples: samples.slice(0, 2), exemplars: [], metadata: [],
          });
        }
      } finally {
        await wal.close();
      }
      const target = join(directory, `${index}`.padStart(8, '0'));
      await copyFile(join(path, '00000000'), target);
    }
    const snapshot = await readMemorySnapshot(join(directory, 'snapshot.json'));
    expect(snapshot).toBeDefined();
    const laterSnapshot = { ...snapshot!, segmentIndex: 1 };
    for (const selected of [undefined, laterSnapshot]) {
      for (const stream of [false, true]) {
        const replayed: Sample[] = [];
        const callback = stream ? (sample: Sample) => replayed.push(sample)
          : undefined;
        decoder.failAt = selected ? 1 : 3;
        decoder.calls = 0;
        const result = await readNativeWal(directory, true, undefined, selected,
          selected?.generation, callback);
        expect(result.repair).toMatchObject({ segmentIndex: 2 });
        expect(stream ? replayed : result.replay).toEqual(samples.slice(0, 2));
      }
    }
  } finally {
    decoder.failAt = 0;
    await rm(directory, { recursive: true, force: true });
  }
});

test('rebuilds checkpoint and live records before a failed sample', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-wal-checkpoint-'));
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const samples = [1, 2, 3].map((value) => createSample({
    labels, timestamp: value * 1_000, value,
  }));
  try {
    await writePrometheusWriteAheadLog(
      join(directory, 'checkpoint.000005'), [samples[0]!],
    );
    for (const index of [1, 2]) {
      const source = join(directory, `source-${index}`);
      await writePrometheusWriteAheadLog(source, [samples[index]!]);
      await copyFile(join(source, '00000000'),
        join(directory, `0000000${index + 5}`));
    }
    for (const stream of [false, true]) {
      const replayed: Sample[] = [];
      const callback = stream ? (sample: Sample) => replayed.push(sample)
        : undefined;
      decoder.failAt = 3;
      decoder.calls = 0;
      const result = await readNativeWal(directory, true, undefined,
        undefined, undefined, callback);
      expect(result.repair).toMatchObject({ segmentIndex: 7 });
      expect(stream ? replayed : result.replay).toEqual(samples.slice(0, 2));
    }
  } finally {
    decoder.failAt = 0;
    await rm(directory, { recursive: true, force: true });
  }
});
