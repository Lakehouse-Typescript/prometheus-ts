import type { ConsulSdConfig, DnsSdConfig, HttpSdConfig, KubernetesSdConfig, ScrapeConfig } from '../config/index.js';
import { loadDiscoveryProvider } from '../discovery/lazy.js';
import { HttpClient } from '../util/http-client.js';
import { log } from '../util/logger.js';
import { delay } from './manager-utils.js';
import type { ProviderDiscovery, ProviderDiscoveryLoopOptions } from './manager-types.js';
import { ScrapeManagerRefresh } from './manager-refresh.js';

export abstract class ScrapeManagerDiscoveryCore extends ScrapeManagerRefresh {
  protected runDnsDiscoveryLoop(job: ScrapeConfig, config: DnsSdConfig, index: number, signal: AbortSignal): Promise<void> {
    return (async () => {
      while (!signal.aborted) {
        await this.refreshDnsConfig(job, config, index, signal);
        if (signal.aborted) {return;}
        await delay(config.refreshIntervalMs, signal);
      }
    })();
  }

  protected runHttpDiscoveryLoop(job: ScrapeConfig, config: HttpSdConfig, index: number, signal: AbortSignal): Promise<void> {
    return (async () => {
      const key = JSON.stringify([job.jobName, index]);
      const client = new HttpClient(config.httpConfig, this.baseDirectoryForJob(job));
      this.httpDiscoveryClients.set(key, client);
      try {
        while (!signal.aborted) {
          await this.refreshHttpConfig(job, config, index, signal, client);
          if (signal.aborted) {return;}
          await delay(config.refreshIntervalMs, signal);
        }
      } finally {
        if (this.httpDiscoveryClients.get(key) === client) {this.httpDiscoveryClients.delete(key);}
        await client.close();
      }
    })();
  }

  protected runConsulDiscoveryLoop(job: ScrapeConfig, config: ConsulSdConfig, index: number, signal: AbortSignal): Promise<void> {
    return (async () => {
      const key = JSON.stringify([job.jobName, index]);
      const client = new HttpClient(config.httpConfig, this.baseDirectoryForJob(job));
      this.consulDiscoveryClients.set(key, client);
      try {
        while (!signal.aborted) {
          await this.refreshConsulConfig(job, config, index, signal, client);
          if (signal.aborted) {return;}
          await delay(config.refreshIntervalMs, signal);
        }
      } finally {
        if (this.consulDiscoveryClients.get(key) === client) {this.consulDiscoveryClients.delete(key);}
        await client.close();
      }
    })();
  }

  protected async runKubernetesDiscovery(
    job: ScrapeConfig,
    config: KubernetesSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const { KubernetesDiscovery } = await loadDiscoveryProvider('kubernetes');
      const discovery = await KubernetesDiscovery.create(config, this.baseDirectoryForJob(job));
      try {
        if (signal.aborted) {return;}
        const key = JSON.stringify([job.jobName, index]);
        await discovery.run(signal, (groups) => {
          if (signal.aborted) {return;}
          this.providerGroupsFor('kubernetes').set(key, groups);
          this.scheduleKubernetesRefresh();
        });
      } finally {
        await discovery.close();
      }
    } catch (error) {
      if (!signal.aborted) {
        log('warn', `Kubernetes SD ${job.jobName}/${config.role} stopped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  protected runProviderDiscoveryLoop(options: ProviderDiscoveryLoopOptions): Promise<void> {
    const {
      provider,
      job,
      index,
      refreshIntervalMs,
      signal,
      groupsByConfig,
      createDiscovery,
    } = options;
    return (async () => {
      const key = JSON.stringify([job.jobName, index]);
      let discovery: ProviderDiscovery | undefined;
      try {
        while (!signal.aborted) {
          try {
            discovery ??= await createDiscovery();
            if (signal.aborted) {return;}
            const groups = await discovery.read(signal);
            if (signal.aborted) {return;}
            await this.enqueueRefresh(async () => {
              if (signal.aborted) {return;}
              groupsByConfig.set(key, groups);
              await this.reconcileTargets();
            });
          } catch (error) {
            if (signal.aborted) {return;}
            const action = discovery === undefined
              ? 'initialization'
              : 'refresh';
            const message = error instanceof Error
              ? error.message
              : String(error);
            const context = `${provider} SD ${action} failed `
              + `for ${job.jobName}`;
            log('warn', `${context}: ${message}`);
          }
          if (signal.aborted) {return;}
          await delay(refreshIntervalMs, signal);
        }
      } finally {
        try {
          await discovery?.close?.();
        } catch (error) {
          if (!signal.aborted) {
            const message = error instanceof Error
              ? error.message
              : String(error);
            const context = `${provider} SD close failed for ${job.jobName}`;
            log('warn', `${context}: ${message}`);
          }
        }
      }
    })();
  }

}
