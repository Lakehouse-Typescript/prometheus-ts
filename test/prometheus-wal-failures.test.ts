import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createMetricMetadata,
  createStoredMetricMetadata,
} from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';

const directories: string[] = [];

afterEach(async () => {
  vi.doUnmock('node:fs/promises');
  vi.resetModules();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-native-wal-failure-'),
  );
  directories.push(directory);
  return directory;
}

function sample(metric: string) {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: metric }]),
    timestamp: 1,
    value: 1,
  });
}

test('propagates filesystem errors while listing checkpoint directories', async () => {
  const directory = await temporaryDirectory();
  const denied = Object.assign(new Error('WAL discovery denied'), {
    code: 'EACCES',
  });

  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      readdir: async (...args: Parameters<typeof original.readdir>) => {
        if (String(args[0]) === directory) {
          throw denied;
        }
        return original.readdir(...args);
      },
    };
  });
  const { readPrometheusWriteAheadLog } =
    await import('../src/tsdb/prometheus-wal.js');
  await expect(readPrometheusWriteAheadLog(directory)).rejects.toBe(denied);
});

test('propagates filesystem errors while listing WAL segments', async () => {
  const directory = await temporaryDirectory();
  const denied = Object.assign(new Error('WAL segment listing denied'), {
    code: 'EACCES',
  });
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    let reads = 0;
    return {
      ...original,
      readdir: async (...args: Parameters<typeof original.readdir>) => {
        if (String(args[0]) === directory && ++reads === 2) {
          throw denied;
        }
        return original.readdir(...args);
      },
    };
  });
  const { readPrometheusWriteAheadLog } =
    await import('../src/tsdb/prometheus-wal.js');
  await expect(readPrometheusWriteAheadLog(directory)).rejects.toBe(denied);
});

test('propagates non-missing errors while reading the WAL generation', async () => {
  const directory = await temporaryDirectory();
  const denied = Object.assign(new Error('WAL generation denied'), {
    code: 'EACCES',
  });
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      readFile: async (...args: Parameters<typeof original.readFile>) => {
        if (String(args[0]).endsWith('.prometheus-ts-generation')) {
          throw denied;
        }
        return original.readFile(...args);
      },
    };
  });
  const { PrometheusWriteAheadLog } =
    await import('../src/tsdb/prometheus-wal.js');
  await expect(PrometheusWriteAheadLog.open(directory)).rejects.toBe(denied);
});

test('propagates non-missing errors while opening the active WAL segment', async () => {
  const directory = await temporaryDirectory();
  const denied = Object.assign(new Error('active WAL segment denied'), {
    code: 'EACCES',
  });
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      open: async (...args: Parameters<typeof original.open>) => {
        if (
          String(args[0]) === join(directory, '00000000') &&
          args[1] === 'r+'
        ) {
          throw denied;
        }
        return original.open(...args);
      },
    };
  });
  const { PrometheusWriteAheadLog } =
    await import('../src/tsdb/prometheus-wal.js');
  await expect(PrometheusWriteAheadLog.open(directory)).rejects.toBe(denied);
});

test('closes the active WAL file after a short restore read', async () => {
  const directory = await temporaryDirectory();
  const originalModule = await import('../src/tsdb/prometheus-wal.js');
  await originalModule.writePrometheusWriteAheadLog(directory, [
    sample('short_restore_read'),
  ]);
  vi.resetModules();

  let closed = 0;
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    const wrappedOpen: typeof original.open = async (...args) => {
      const handle = await original.open(...args);
      if (String(args[0]) !== join(directory, '00000000') || args[1] !== 'r+') {
        return handle;
      }
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'read') {
            return async (...readArgs: unknown[]) => {
              const result = await target.read(
                ...(readArgs as Parameters<typeof target.read>),
              );
              return { ...result, bytesRead: 0 };
            };
          }
          if (property === 'close') {
            return async () => {
              closed += 1;
              await target.close();
              throw new Error('Injected close failure');
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    return { ...original, open: wrappedOpen };
  });
  const { PrometheusWriteAheadLog } =
    await import('../src/tsdb/prometheus-wal.js');
  await expect(PrometheusWriteAheadLog.open(directory)).rejects.toThrow(
    'Could not restore the active Prometheus WAL page',
  );
  expect(closed).toBe(1);
});

test('rejects short writes when persisting or filling a WAL segment', async () => {
  const persistDirectory = await temporaryDirectory();
  let firstSegmentWrite = true;
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    const wrappedOpen: typeof original.open = async (...args) => {
      const handle = await original.open(...args);
      if (
        String(args[0]) !== join(persistDirectory, '00000000') ||
        args[1] !== 'wx+'
      ) {
        return handle;
      }
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'write') {
            return async (...writeArgs: unknown[]) => {
              const result = await target.write(
                ...(writeArgs as Parameters<typeof target.write>),
              );
              if (!firstSegmentWrite) {
                return result;
              }
              firstSegmentWrite = false;
              return { ...result, bytesWritten: 0 };
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    return { ...original, open: wrappedOpen };
  });
  const persistModule = await import('../src/tsdb/prometheus-wal.js');
  await expect(
    persistModule.writePrometheusWriteAheadLog(persistDirectory, [
      sample('short_persist_write'),
    ]),
  ).rejects.toThrow('Short write while persisting Prometheus WAL page');
  const replay =
    await persistModule.readPrometheusWriteAheadLog(persistDirectory);
  expect(replay.replay).toEqual([]);
  vi.doUnmock('node:fs/promises');
  vi.resetModules();

  const fillDirectory = await temporaryDirectory();
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    const wrappedOpen: typeof original.open = async (...args) => {
      const handle = await original.open(...args);
      if (
        String(args[0]) !== join(fillDirectory, '00000000') ||
        args[1] !== 'wx+'
      ) {
        return handle;
      }
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'write') {
            return async (...writeArgs: unknown[]) => {
              const result = await target.write(
                ...(writeArgs as Parameters<typeof target.write>),
              );
              return { ...result, bytesWritten: 0 };
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    return { ...original, open: wrappedOpen };
  });
  const fillModule = await import('../src/tsdb/prometheus-wal.js');
  const { wal } = await fillModule.PrometheusWriteAheadLog.open(fillDirectory);
  const internals = wal as unknown as {
    pageBaseOffset: number;
    pageUsed: number;
    persistedPageUsed: number;
  };
  internals.pageBaseOffset = 128 * 1024 * 1024 - 1;
  internals.pageUsed = 0;
  internals.persistedPageUsed = 0;
  await expect(wal.append([sample('short_fill_write')])).rejects.toThrow(
    'Short write while filling Prometheus WAL segment',
  );
  await wal.close();
});

test('keeps replacement rollback safe when the original rename fails', async () => {
  const parent = await temporaryDirectory();
  const directory = join(parent, 'wal');
  const denied = Object.assign(new Error('WAL rename denied'), {
    code: 'EACCES',
  });
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      rename: async (...args: Parameters<typeof original.rename>) => {
        if (String(args[0]) === directory) {
          throw denied;
        }
        return original.rename(...args);
      },
    };
  });
  const { replacePrometheusWalDirectory } =
    await import('../src/tsdb/prometheus-wal.js');
  await expect(
    replacePrometheusWalDirectory(directory, join(parent, 'stage')),
  ).rejects.toBe(denied);
  vi.doUnmock('node:fs/promises');
  vi.resetModules();

  const missingTarget = join(parent, 'missing-wal');
  await expect(
    replacePrometheusWalDirectory(missingTarget, join(parent, 'missing-stage')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

test('does not replace a failed install with a backup after a non-missing stat error', async () => {
  const parent = await temporaryDirectory();
  const directory = join(parent, 'wal');
  await mkdir(directory);
  const denied = Object.assign(new Error('WAL target stat denied'), {
    code: 'EACCES',
  });
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      stat: async (...args: Parameters<typeof original.stat>) => {
        if (String(args[0]) === directory) {
          throw denied;
        }
        return original.stat(...args);
      },
    };
  });
  const { replacePrometheusWalDirectory } =
    await import('../src/tsdb/prometheus-wal.js');
  await expect(
    replacePrometheusWalDirectory(directory, join(parent, 'missing-stage')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

test('propagates filesystem errors while recovering WAL directories', async () => {
  const parent = await temporaryDirectory();
  const directory = join(parent, 'wal');
  const denied = Object.assign(new Error('WAL recovery denied'), {
    code: 'EACCES',
  });

  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      readdir: async (...args: Parameters<typeof original.readdir>) => {
        if (String(args[0]) === parent) {
          throw denied;
        }
        return original.readdir(...args);
      },
    };
  });
  const readdirModule = await import('../src/tsdb/prometheus-wal.js');
  await expect(
    readdirModule.recoverPrometheusWalDirectory(directory),
  ).rejects.toBe(denied);
  vi.doUnmock('node:fs/promises');
  vi.resetModules();

  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      stat: async (...args: Parameters<typeof original.stat>) => {
        if (String(args[0]) === directory) {
          throw denied;
        }
        return original.stat(...args);
      },
    };
  });
  const statModule = await import('../src/tsdb/prometheus-wal.js');
  await expect(
    statModule.recoverPrometheusWalDirectory(directory),
  ).rejects.toBe(denied);
});

test('cleans up temporary WAL metadata files after atomic-write failures', async () => {
  const generationDirectory = await temporaryDirectory();
  const generationFailure = new Error('generation write denied');
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    const wrappedOpen: typeof original.open = async (...args) => {
      const handle = await original.open(...args);
      if (!String(args[0]).includes('.prometheus-ts-generation.tmp-')) {
        return handle;
      }
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'writeFile') {
            return async () => {
              throw generationFailure;
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    return { ...original, open: wrappedOpen };
  });
  const generationModule = await import('../src/tsdb/prometheus-wal.js');
  await expect(
    generationModule.PrometheusWriteAheadLog.open(generationDirectory),
  ).rejects.toBe(generationFailure);
  expect(await readdir(generationDirectory)).toEqual([]);
  vi.doUnmock('node:fs/promises');
  vi.resetModules();

  const metadataDirectory = await temporaryDirectory();
  const metadataFailure = new Error('metadata sidecar write denied');
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    const wrappedOpen: typeof original.open = async (...args) => {
      const handle = await original.open(...args);
      if (!String(args[0]).includes('.metadata-sources.json.tmp-')) {
        return handle;
      }
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'writeFile') {
            return async () => {
              throw metadataFailure;
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    return { ...original, open: wrappedOpen };
  });
  const metadataModule = await import('../src/tsdb/prometheus-wal.js');
  const opened =
    await metadataModule.PrometheusWriteAheadLog.open(metadataDirectory);
  const metadata = createStoredMetricMetadata({
    source: 'scrape',
    metadata: createMetricMetadata({
      metricFamilyName: 'wal_sidecar_failure',
      type: 'gauge',
      help: 'failure',
      unit: '',
    }),
  });
  await opened.wal.append([], [], [metadata]);
  await opened.wal.close();
  expect(
    (await readdir(metadataDirectory)).some((name) =>
      name.startsWith('.metadata-sources.json.tmp-'),
    ),
  ).toBe(false);
});
