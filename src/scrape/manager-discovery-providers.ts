import type {
  EurekaSdConfig,
  KumaSdConfig,
  MarathonSdConfig,
  NerveSdConfig,
  OciSdConfig,
  OvhCloudSdConfig,
  OutscaleSdConfig,
  OpenStackSdConfig,
  PuppetDbSdConfig,
  ScrapeConfig,
  ServersetSdConfig,
  StackitSdConfig,
  TritonSdConfig,
  UyuniSdConfig,
} from '../config/index.js';
import { loadDiscoveryProvider } from '../discovery/lazy.js';
import type { NerveDiscovery as NerveDiscoveryType, ServersetDiscovery as ServersetDiscoveryType } from '../discovery/zookeeper.js';
import type { FileTargetGroup } from '../discovery/file.js';
import { log } from '../util/logger.js';
import { delay } from './manager-utils.js';
import { ScrapeManagerDiscoveryCloud } from './manager-discovery-cloud.js';

export abstract class ScrapeManagerDiscoveryProviders extends ScrapeManagerDiscoveryCloud {
  protected runEurekaDiscoveryLoop(
    job: ScrapeConfig,
    config: EurekaSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Eureka',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('eureka'),
      createDiscovery: () => loadDiscoveryProvider('eureka').then(({ EurekaDiscovery }) =>
        new EurekaDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runMarathonDiscoveryLoop(
    job: ScrapeConfig,
    config: MarathonSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Marathon',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('marathon'),
      createDiscovery: () => loadDiscoveryProvider('marathon').then(({ MarathonDiscovery }) =>
        new MarathonDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runOpenStackDiscoveryLoop(
    job: ScrapeConfig,
    config: OpenStackSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'OpenStack',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('openstack'),
      createDiscovery: () => loadDiscoveryProvider('openstack').then(({ OpenStackDiscovery }) =>
        new OpenStackDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runPuppetDbDiscoveryLoop(
    job: ScrapeConfig,
    config: PuppetDbSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'PuppetDB',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('puppetDb'),
      createDiscovery: () => loadDiscoveryProvider('puppetdb').then(({ PuppetDbDiscovery }) =>
        new PuppetDbDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runUyuniDiscoveryLoop(
    job: ScrapeConfig,
    config: UyuniSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Uyuni',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('uyuni'),
      createDiscovery: () => loadDiscoveryProvider('uyuni').then(({ UyuniDiscovery }) =>
        new UyuniDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runOvhCloudDiscoveryLoop(
    job: ScrapeConfig,
    config: OvhCloudSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'OVHcloud',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('ovhCloud'),
      createDiscovery: () => loadDiscoveryProvider('ovhcloud').then(({ OvhCloudDiscovery }) =>
        new OvhCloudDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runOutscaleDiscoveryLoop(
    job: ScrapeConfig,
    config: OutscaleSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Outscale',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('outscale'),
      createDiscovery: () => loadDiscoveryProvider('outscale').then(({ OutscaleDiscovery }) =>
        new OutscaleDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runTritonDiscoveryLoop(
    job: ScrapeConfig,
    config: TritonSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Triton',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('triton'),
      createDiscovery: () => loadDiscoveryProvider('triton').then(({ TritonDiscovery }) =>
        new TritonDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runStackitDiscoveryLoop(
    job: ScrapeConfig,
    config: StackitSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'STACKIT',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('stackit'),
      createDiscovery: () => loadDiscoveryProvider('stackit').then(({ StackitDiscovery }) =>
        new StackitDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runKumaDiscoveryLoop(
    job: ScrapeConfig,
    config: KumaSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Kuma',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('kuma'),
      createDiscovery: () => loadDiscoveryProvider('kuma').then(({ KumaDiscovery }) =>
        new KumaDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runOciDiscoveryLoop(
    job: ScrapeConfig,
    config: OciSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'OCI',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('oci'),
      createDiscovery: () => loadDiscoveryProvider('oci').then(({ OciDiscovery }) =>
        new OciDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runNerveDiscoveryLoop(
    job: ScrapeConfig,
    config: NerveSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runZooKeeperDiscoveryLoop('Nerve', job, index, signal, this.providerGroupsFor('nerve'), () =>
      loadDiscoveryProvider('zookeeper').then(({ NerveDiscovery }) => new NerveDiscovery(config)));
  }

  protected runServersetDiscoveryLoop(
    job: ScrapeConfig,
    config: ServersetSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runZooKeeperDiscoveryLoop('Serverset', job, index, signal, this.providerGroupsFor('serverset'), () =>
      loadDiscoveryProvider('zookeeper').then(({ ServersetDiscovery }) => new ServersetDiscovery(config)));
  }

  protected runZooKeeperDiscoveryLoop(
    provider: 'Nerve' | 'Serverset',
    job: ScrapeConfig,
    index: number,
    signal: AbortSignal,
    groupsByConfig: Map<string, readonly FileTargetGroup[]>,
    createDiscovery: () => Promise<NerveDiscoveryType | ServersetDiscoveryType>,
  ): Promise<void> {
    return (async () => {
      const key = JSON.stringify([job.jobName, index]);
      let retryDelayMs = 1_000;
      let previousFailure: string | undefined;
      while (!signal.aborted) {
        let discovery: NerveDiscoveryType | ServersetDiscoveryType | undefined;
        try {
          discovery = await createDiscovery();
          await discovery.watch(signal, async (groups) => {
            retryDelayMs = 1_000;
            previousFailure = undefined;
            if (signal.aborted) {return;}
            await this.enqueueRefresh(async () => {
              if (signal.aborted) {return;}
              groupsByConfig.set(key, groups);
              await this.reconcileTargets();
            });
          });
        } catch (error) {
          if (signal.aborted) {return;}
          previousFailure = this.logZooKeeperFailure(provider, 'watch', job, error, previousFailure);
        } finally {
          if (discovery !== undefined) {
            previousFailure = await this.closeZooKeeperDiscovery(discovery, provider, job, signal, previousFailure);
          }
        }
        if (signal.aborted) {return;}
        await delay(retryDelayMs, signal);
        retryDelayMs = Math.min(retryDelayMs * 2, 60_000);
      }
    })();
  }

  private logZooKeeperFailure(
    provider: 'Nerve' | 'Serverset',
    action: 'watch' | 'close',
    job: ScrapeConfig,
    error: unknown,
    previousFailure: string | undefined,
  ): string {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== previousFailure) {log('warn', provider + ' SD ' + action + ' failed for ' + job.jobName + ': ' + message);}
    return message;
  }

  private async closeZooKeeperDiscovery(
    discovery: NerveDiscoveryType | ServersetDiscoveryType,
    provider: 'Nerve' | 'Serverset',
    job: ScrapeConfig,
    signal: AbortSignal,
    previousFailure: string | undefined,
  ): Promise<string | undefined> {
    try {
      await discovery.close();
    } catch (error) {
      if (!signal.aborted) {return this.logZooKeeperFailure(provider, 'close', job, error, previousFailure);}
    }
    return previousFailure;
  }

}
