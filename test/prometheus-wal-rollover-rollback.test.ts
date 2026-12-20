import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';

const directories: string[] = [];

afterEach(async () => {
  vi.doUnmock('node:fs/promises');
  vi.doUnmock('../src/tsdb/prometheus-wal-primitives.js');
  vi.resetModules();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

test('restores the previous segment and series references after rollover fails',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-rollover-'));
    directories.push(directory);
    const failure = new Error('New segment sync failed');
    let failNextSync = true;

    vi.doMock('../src/tsdb/prometheus-wal-primitives.js', async (
      importOriginal,
    ) => {
      const original = await importOriginal<
        typeof import('../src/tsdb/prometheus-wal-primitives.js')
      >();
      return { ...original, defaultSegmentSize: original.pageSize };
    });
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const original = await importOriginal<
        typeof import('node:fs/promises')
      >();
      const wrappedOpen: typeof original.open = async (...args) => {
        const handle = await original.open(...args);
        if (String(args[0]) !== join(directory, '00000001')) {return handle;}
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'sync') {
              return async () => {
                if (failNextSync) {
                  failNextSync = false;
                  throw failure;
                }
                await target.sync();
              };
            }
            const value = Reflect.get(target, property, target) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      return { ...original, open: wrappedOpen };
    });

    const { PrometheusWriteAheadLog, readPrometheusWriteAheadLog } =
      await import('../src/tsdb/prometheus-wal.js');
    const makeSample = (metric: string, size: number, timestamp: number) =>
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: metric },
          { name: 'payload', value: 'x'.repeat(size) },
        ]),
        timestamp,
        value: timestamp,
      });
    const first = makeSample('first', 24_000, 1);
    const second = makeSample('second', 12_000, 2);
    const { wal } = await PrometheusWriteAheadLog.open(directory);
    await wal.append([first]);
    const firstPath = join(directory, '00000000');
    const originalSize = (await stat(firstPath)).size;

    await expect(wal.append([second])).rejects.toBe(failure);
    expect((await stat(firstPath)).size).toBe(originalSize);
    expect(await readdir(directory)).not.toContain('00000001');
    await wal.append([second]);
    await wal.close();

    expect((await readPrometheusWriteAheadLog(directory)).replay)
      .toEqual([first, second]);
  });
