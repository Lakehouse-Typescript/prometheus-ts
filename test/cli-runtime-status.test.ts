import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parseCliArguments } from '../src/cli-options.js';
import {
  createCliRuntime,
} from '../src/cli-runtime-setup.js';
import * as logger from '../src/util/logger.js';

test('exposes current runtime status and forwards lifecycle callbacks',
  async () => {
    const directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-cli-status-'),
    );
    try {
      const config = join(directory, 'prometheus.yml');
      await writeFile(config, 'global:\n  scrape_interval: 1m\n');
      const runtime = await createCliRuntime(parseCliArguments([
        `--config.file=${config}`,
        `--storage.tsdb.path=${join(directory, 'storage')}`,
      ]));
      const options = runtime.serverOptions;
      expect(options.isReady?.()).toBe(false);
      expect(options.isDatabaseInitialized?.()).toBe(false);
      runtime.runtimeReady = true;
      runtime.databaseInitialized = true;
      runtime.reloadConfigSuccess = false;
      runtime.lastConfigTime = '2026-01-01T00:00:00.000Z';
      expect(options.isReady?.()).toBe(true);
      expect(options.isDatabaseInitialized?.()).toBe(true);
      expect(options.runtimeStatus?.()).toEqual({
        reloadConfigSuccess: false, lastConfigTime: runtime.lastConfigTime,
      });
      const reload = vi.fn(async () => undefined);
      const shutdown = vi.fn();
      runtime.reloadConfiguration = reload;
      runtime.beginShutdown = shutdown;
      await options.reloadConfig?.();
      options.requestShutdown?.();
      expect(reload).toHaveBeenCalledOnce();
      expect(shutdown).toHaveBeenCalledOnce();
      const log = vi.spyOn(logger, 'log').mockImplementation(() => undefined);
      options.onWebConfigReloadError?.(new Error('invalid configuration'));
      expect(log).toHaveBeenCalledWith(
        'warn', 'Web configuration reload rejected: invalid configuration',
      );
      log.mockRestore();
      runtime.requestShutdown();
      await runtime.shutdownSignal;
      await runtime.tracingManager.shutdown();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
