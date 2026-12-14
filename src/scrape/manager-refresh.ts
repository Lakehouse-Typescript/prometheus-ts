import type { ConsulSdConfig, DnsSdConfig, FileSdConfig, HttpSdConfig, ScrapeConfig } from '../config/index.js';
import { readFileTargetGroups, type FileTargetGroup } from '../discovery/file.js';
import { resolveDnsTargetGroups } from '../discovery/dns.js';
import { readConsulTargetGroups } from '../discovery/consul.js';
import { readHttpTargetGroups } from '../discovery/http.js';
import { resolveFilePatterns } from '../util/glob.js';
import type { HttpClient } from '../util/http-client.js';
import { log } from '../util/logger.js';
import { collectDiscoveredGroups } from './manager-utils.js';
import { providerDiscoveryDefinitions } from './manager-provider-registry.js';
import type { DiscoveredGroup } from './targets.js';
import { ScrapeManagerTargetOps } from './manager-target-ops.js';

export abstract class ScrapeManagerRefresh extends ScrapeManagerTargetOps {
  protected async enqueueRefresh(operation: () => Promise<void>): Promise<void> {
    const refresh = this.refreshQueue.then(async () => {
      if (!this.controller?.signal.aborted) {await operation();}
    });
    this.refreshQueue = refresh.catch(() => undefined);
    return refresh;
  }

  protected async refreshAllFileConfigs(): Promise<void> {
    for (const job of this.config.scrapeConfigs) {
      for (let index = 0; index < job.fileSdConfigs.length; index += 1) {
        const fileConfig = job.fileSdConfigs[index];
        if (fileConfig) {await this.refreshFileConfig(job, fileConfig, index);}
      }
    }
  }

  protected async refreshDnsConfig(
    job: ScrapeConfig,
    config: DnsSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    const key = JSON.stringify([job.jobName, index]);
    try {
      const groups = await resolveDnsTargetGroups(config, signal);
      if (!signal.aborted) {
        await this.enqueueRefresh(async () => {
          if (signal.aborted) {return;}
          this.providerGroupsFor('dns').set(key, groups);
          await this.reconcileTargets();
        });
      }
    } catch (error) {
      if (!signal.aborted) {
        log('warn', `DNS SD refresh failed for ${job.jobName}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  protected async refreshHttpConfig(
    job: ScrapeConfig,
    config: HttpSdConfig,
    index: number,
    signal: AbortSignal,
    client?: HttpClient,
  ): Promise<void> {
    const key = JSON.stringify([job.jobName, index]);
    try {
      const groups = await readHttpTargetGroups(config, this.baseDirectoryForJob(job), signal, client);
      if (!signal.aborted) {
        await this.enqueueRefresh(async () => {
          if (signal.aborted) {return;}
          this.providerGroupsFor('http').set(key, groups);
          await this.reconcileTargets();
        });
      }
    } catch (error) {
      if (!signal.aborted) {
        log('warn', `HTTP SD refresh failed for ${job.jobName}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  protected async refreshConsulConfig(
    job: ScrapeConfig,
    config: ConsulSdConfig,
    index: number,
    signal: AbortSignal,
    client?: HttpClient,
  ): Promise<void> {
    const key = JSON.stringify([job.jobName, index]);
    try {
      const groups = await readConsulTargetGroups(config, this.baseDirectoryForJob(job), signal, client);
      if (!signal.aborted) {
        await this.enqueueRefresh(async () => {
          if (signal.aborted) {return;}
          this.providerGroupsFor('consul').set(key, groups);
          await this.reconcileTargets();
        });
      }
    } catch (error) {
      if (!signal.aborted) {
        log('warn', 'Consul SD refresh failed for ' + job.jobName + ': '
          + (error instanceof Error ? error.message : String(error)));
      }
    }
  }

  protected async refreshFileConfig(job: ScrapeConfig, fileConfig: FileSdConfig, index: number): Promise<void> {
    const key = JSON.stringify([job.jobName, index]);
    const files = await resolveFilePatterns(this.baseDirectoryForJob(job), fileConfig.files);
    const fileSet = new Set(files);
    const previous = this.fileGroups.get(key) ?? new Map<string, readonly FileTargetGroup[]>();
    const next = new Map([...previous].filter(([path]) => fileSet.has(path)));
    for (const path of files) {
      try {
        next.set(path, await readFileTargetGroups(path));
      } catch (error) {
        log('warn', `file_sd refresh failed for ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.fileGroups.set(key, next);
  }

  protected discoveredFileGroups(): DiscoveredGroup[] {
    const groups: DiscoveredGroup[] = [];
    for (const job of this.config.scrapeConfigs) {
      for (let index = 0; index < job.fileSdConfigs.length; index += 1) {
        const files = this.fileGroups.get(JSON.stringify([job.jobName, index]));
        if (!files) {continue;}
        for (const [filePath, fileGroups] of files) {
          for (const group of fileGroups) {groups.push({ jobName: job.jobName, filePath, group });}
        }
      }
    }
    return groups;
  }

  protected discoveredProviderGroups(): DiscoveredGroup[] {
    const jobs = this.config.scrapeConfigs;
    return providerDiscoveryDefinitions.flatMap(({ key, configsForJob }) =>
      collectDiscoveredGroups(
        jobs,
        this.providerGroupsFor(key),
        configsForJob,
      ),
    );
  }

}
