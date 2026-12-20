import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { loadPrometheusConfig, parsePrometheusConfig } from
  '../src/config/index.js';
import type { FileTargetGroup } from '../src/discovery/file.js';
import { ScrapeManager } from '../src/scrape/manager.js';
import type { ProviderDiscoveryLoopOptions } from
  '../src/scrape/manager-types.js';
import * as logger from '../src/util/logger.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

const storage = { append: async () => undefined };
const group: FileTargetGroup = { targets: ['localhost:9090'], labels: {} };

class InspectableManager extends ScrapeManager {
  seedGroups(): void {
    this.fileGroups.set('["api",0]', new Map([['targets.json', [group]]]));
    this.providerGroupsFor('http').set('["api",0]', [group]);
  }

  groupCounts(): [number, number] {
    return [this.fileGroups.size, this.providerGroupsFor('http').size];
  }

  runDiscovery(options: ProviderDiscoveryLoopOptions): Promise<void> {
    return this.runProviderDiscoveryLoop(options);
  }
}

function config(source = 'one') {
  return parsePrometheusConfig({ scrape_configs: [{
    job_name: 'api', scrape_interval: source === 'one' ? '1m' : '2m',
    file_sd_configs: [{ files: [`${source}.json`] }],
    http_sd_configs: [{ url: `http://${source}.example/targets` }],
  }] });
}

test('retains discovery only when its source remains unchanged', async () => {
  const original = config();
  const manager = new InspectableManager(original, storage, process.cwd(), {
    discoveryOnly: true,
  });
  manager.seedGroups();
  await manager.reload(parsePrometheusConfig({
    global: { evaluation_interval: '2m' },
    scrape_configs: [{
      job_name: 'api', scrape_interval: '1m',
      file_sd_configs: [{ files: ['one.json'] }],
      http_sd_configs: [{ url: 'http://one.example/targets' }],
    }],
  }));
  expect(manager.groupCounts()).toEqual([1, 1]);
  await manager.reload(config('two'));
  expect(manager.groupCounts()).toEqual([0, 0]);
  await manager.stop();
});

test('restores discovery groups when a reload fails', async () => {
  let fail = false;
  const manager = new InspectableManager(config(), storage, process.cwd(), {
    discoveryOnly: true,
    onDiscoveredGroups: () => {
      if (fail) {fail = false; throw new Error('discovery rejected');}
    },
  });
  manager.seedGroups();
  fail = true;
  await expect(manager.reload(config('two')))
    .rejects.toThrow('discovery rejected');
  expect(manager.groupCounts()).toEqual([1, 1]);
  expect(manager.getScrapeConfig('api')?.scrapeIntervalMs).toBe(60_000);
  await manager.stop();
});

test('discards groups when a job moves to a different config directory',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-reload-'));
    directories.push(directory);
    const paths = await Promise.all(['first', 'second'].map(async (name) => {
      const path = join(directory, name);
      await mkdir(path);
      const file = join(path, 'config.yml');
      await writeFile(file, JSON.stringify({ scrape_configs: [{
        job_name: 'api', file_sd_configs: [{ files: ['targets.json'] }],
        http_sd_configs: [{ url: 'http://example.test/targets' }],
      }] }));
      return file;
    }));
    const first = await loadPrometheusConfig(paths[0]!);
    const second = await loadPrometheusConfig(paths[1]!);
    const manager = new InspectableManager(first, storage, directory, {
      discoveryOnly: true,
    });
    manager.seedGroups();
    await manager.reload(second);
    expect(manager.groupCounts()).toEqual([0, 0]);
    await manager.stop();
  });

test('updates existing target status and respects cancellation when listing',
  async () => {
    const make = (interval: string) => parsePrometheusConfig({
      scrape_configs: [{ job_name: 'static', scrape_interval: interval,
        static_configs: [{ targets: ['b.example:9090', 'a.example:9090'] }] }],
    });
    const manager = new ScrapeManager(make('1m'), storage);
    await manager.reload(make('2m'));
    expect((await manager.getTargetsAsync()).map(({ instance }) => instance))
      .toEqual(['a.example:9090', 'b.example:9090']);
    expect(manager.getTargets().every(({ scrapeIntervalMs }) =>
      scrapeIntervalMs === 120_000)).toBe(true);
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(manager.getTargetsAsync(controller.signal))
      .rejects.toThrow('cancelled');
    await manager.stop();
  });

test('retries discovery failures and closes quietly after cancellation', async () => {
  const parsed = config();
  const manager = new InspectableManager(parsed, storage, process.cwd(), {
    discoveryOnly: true,
  });
  const controller = new AbortController();
  const groups = new Map<string, readonly FileTargetGroup[]>();
  const messages: string[] = [];
  const log = vi.spyOn(logger, 'log').mockImplementation((_level, message) => {
    messages.push(message);
  });
  let starts = 0;
  let reads = 0;
  const close = vi.fn(async () => {throw 'close unavailable';});
  try {
    await manager.runDiscovery({
      provider: 'example', job: parsed.scrapeConfigs[0]!, index: 0,
      refreshIntervalMs: 1, signal: controller.signal, groupsByConfig: groups,
      createDiscovery: async () => {
        if (starts++ === 0) {throw new Error('initialization unavailable');}
        return {
          read: async () => {
            if (reads++ === 0) {throw 'refresh unavailable';}
            setImmediate(() => controller.abort());
            return [group];
          },
          close,
        };
      },
    });
    expect(groups.get('["api",0]')).toEqual([group]);
    expect(close).toHaveBeenCalledOnce();
    expect(messages).toEqual([
      'example SD initialization failed for api: initialization unavailable',
      'example SD refresh failed for api: refresh unavailable',
    ]);
  } finally {
    log.mockRestore();
    await manager.stop();
  }
});

test('closes discovery when initialization is cancelled', async () => {
  const parsed = config();
  const manager = new InspectableManager(parsed, storage, process.cwd(), {
    discoveryOnly: true,
  });
  const controller = new AbortController();
  const read = vi.fn(async () => [group]);
  const close = vi.fn(async () => {throw new Error('cancelled close');});
  try {
    await manager.runDiscovery({
      provider: 'example', job: parsed.scrapeConfigs[0]!, index: 0,
      refreshIntervalMs: 1, signal: controller.signal,
      groupsByConfig: new Map(),
      createDiscovery: async () => {
        controller.abort();
        return { read, close };
      },
    });
    expect(read).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await manager.stop();
  }
});
