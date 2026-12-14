import { watch as watchDirectory } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { DockerSdConfig, DockerSwarmSdConfig, FileSdConfig, ScrapeConfig } from '../config/index.js';
import { loadDiscoveryProvider } from '../discovery/lazy.js';
import { log } from '../util/logger.js';
import { delay } from './manager-utils.js';
import { ScrapeManagerDiscoveryProviders } from './manager-discovery-providers.js';

export abstract class ScrapeManagerDiscoveryFile extends ScrapeManagerDiscoveryProviders {
  protected runDockerDiscoveryLoop(job: ScrapeConfig, config: DockerSdConfig, index: number, signal: AbortSignal): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Docker',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('docker'),
      createDiscovery: () => loadDiscoveryProvider('moby').then(({ DockerDiscovery }) =>
        new DockerDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runDockerSwarmDiscoveryLoop(
    job: ScrapeConfig,
    config: DockerSwarmSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Docker Swarm',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('dockerSwarm'),
      createDiscovery: () => loadDiscoveryProvider('moby').then(({ DockerSwarmDiscovery }) =>
        new DockerSwarmDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runDiscoveryLoop(job: ScrapeConfig, fileConfig: FileSdConfig, index: number, signal: AbortSignal): Promise<void> {
    return (async () => {
      while (!signal.aborted) {
        await delay(fileConfig.refreshIntervalMs, signal);
        if (signal.aborted) {return;}
        try {
          await this.enqueueRefresh(async () => {
            await this.refreshFileConfig(job, fileConfig, index);
            await this.reconcileTargets();
            this.installFileWatchers();
          });
        } catch (error) {
        log('warn', `file_sd refresh failed for ${job.jobName}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    })();
  }

  protected installFileWatchers(): void {
    const directories = new Set<string>();
    for (const job of this.config.scrapeConfigs) {
      for (const fileConfig of job.fileSdConfigs) {
        for (const pattern of fileConfig.files) {
          const absolute = isAbsolute(pattern) ? pattern : resolve(this.baseDirectoryForJob(job), pattern);
          directories.add(dirname(absolute));
        }
      }
    }
    for (const directory of directories) {
      if (this.fileWatchers.has(directory)) {continue;}
      try {
        const watcher = watchDirectory(directory, { persistent: false }, () => this.scheduleFileRefresh());
        watcher.on('error', () => {
          watcher.close();
          if (this.fileWatchers.get(directory) === watcher) {this.fileWatchers.delete(directory);}
        });
        watcher.unref();
        this.fileWatchers.set(directory, watcher);
      } catch {
        // Periodic refresh remains active if a directory cannot be watched.
      }
    }
  }

  protected scheduleFileRefresh(): void {
    if (this.watchRefreshTimer) {clearTimeout(this.watchRefreshTimer);}
    this.watchRefreshTimer = setTimeout(() => {
      this.watchRefreshTimer = undefined;
      void this.enqueueRefresh(async () => {
        await this.refreshAllFileConfigs();
        await this.reconcileTargets();
        this.installFileWatchers();
      }).catch((error: unknown) => {
        log('warn', `file_sd refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 100);
    this.watchRefreshTimer.unref();
  }

  protected scheduleKubernetesRefresh(): void {
    if (this.kubernetesRefreshTimer) {return;}
    this.kubernetesRefreshTimer = setTimeout(() => {
      this.kubernetesRefreshTimer = undefined;
      void this.enqueueRefresh(async () => {
        await this.reconcileTargets();
      }).catch((error: unknown) => {
        log('warn', `Kubernetes target refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 100);
    this.kubernetesRefreshTimer.unref();
  }

}
