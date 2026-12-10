import { mkdtemp, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const closeState = vi.hoisted(() => ({
  replacementPath: '',
  closeReplacement: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    open: async (path: string, flags: string) => {
      const handle = await original.open(path, flags);
      if (path === closeState.replacementPath) {
        const actualClose = handle.close.bind(handle);
        let rejectClose = true;
        handle.close = async () => {
          if (rejectClose) {
            rejectClose = false;
            throw new Error('replacement close failed');
          }
          return actualClose();
        };
        closeState.closeReplacement = actualClose;
      }
      return handle;
    },
  };
});

import { PrometheusQueryLog } from '../src/server/query-log.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  closeState.replacementPath = '';
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('query log close recovery', () => {
  test('swallows failure while closing the replacement handle after a failed reload', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-query-log-close-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'queries.jsonl');
    const replacementPath = join(directory, 'replacement.jsonl');
    const logger = new PrometheusQueryLog();
    await logger.configure(path);

    const previousHandle = (logger as unknown as { fileHandle: FileHandle }).fileHandle;
    const actualPreviousClose = previousHandle.close.bind(previousHandle);
    previousHandle.close = async () => {
      throw new Error('active close failed');
    };
    closeState.replacementPath = replacementPath;

    await expect(logger.configure(replacementPath)).rejects.toThrow('active close failed');
    expect(logger.getMetrics().enabled).toBe(true);

    previousHandle.close = actualPreviousClose;
    await logger.close();
    await closeState.closeReplacement?.();
  });
});
