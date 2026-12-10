import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { PrometheusScrapeFailureLog } from '../src/scrape/failure-log.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('scrape failure log', () => {
  test('validates, deduplicates, queues writes, reconfigures paths, and closes handles', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-failure-log-'));
    directories.push(directory);
    const first = join(directory, 'first.jsonl');
    const second = join(directory, 'second.jsonl');
    const log = new PrometheusScrapeFailureLog();

    await log.validate([first, first]);
    expect(log.getMetrics()).toEqual({ enabled: false, failures: 0 });
    await log.configure([first, first]);
    expect(log.getMetrics()).toEqual({ enabled: true, failures: 0 });
    const entry = {
      time: '2026-12-05T12:00:00.000Z', level: 'ERROR' as const, msg: 'Scrape failed' as const,
      job_name: 'node', target: '127.0.0.1:9100', err: 'connection reset',
    };
    log.log(first, entry);
    log.log(undefined, entry);
    log.log(second, entry);
    await log.configure([second]);
    expect((await readFile(first, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))).toEqual([entry]);
    log.log(second, { ...entry, err: 'timeout' });
    await log.close();
    expect((await readFile(second, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { ...entry, err: 'timeout' },
    ]);
    expect(log.getMetrics()).toEqual({ enabled: false, failures: 0 });
  });

  test('counts serialization, write, and configure failures while preserving working handles', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-failure-log-errors-'));
    directories.push(directory);
    const path = join(directory, 'failures.jsonl');
    const log = new PrometheusScrapeFailureLog();
    await log.configure([path]);
    const base = {
      time: 'now', level: 'ERROR' as const, msg: 'Scrape failed' as const,
      job_name: 'node', target: 'node:9100', err: 'failed',
    };

    log.log(path, { ...base, err: 1n as unknown as string });
    expect(log.getMetrics().failures).toBe(1);

    const handle = (log as any).handles.get(path);
    await handle.close();
    log.log(path, base);
    await log.close();
    expect(log.getMetrics()).toEqual({ enabled: false, failures: 2 });

    await expect(log.configure([directory])).rejects.toThrow();
    const openedBeforeFailure = join(directory, 'opened-before-failure.jsonl');
    await expect(log.configure([openedBeforeFailure, join(directory, 'missing', 'failures.jsonl')])).rejects.toThrow();
    expect(await readFile(openedBeforeFailure, 'utf8')).toBe('');
    expect(log.getMetrics()).toEqual({ enabled: false, failures: 2 });
  });
});
