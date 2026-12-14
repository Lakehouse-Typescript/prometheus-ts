import type {
  AzureSdConfig,
  DigitalOceanSdConfig,
  Ec2SdConfig,
  EcsSdConfig,
  ElasticacheSdConfig,
  GceSdConfig,
  HetznerSdConfig,
  IonosSdConfig,
  LightsailSdConfig,
  LinodeSdConfig,
  MqSdConfig,
  MskSdConfig,
  NomadSdConfig,
  RdsSdConfig,
  ScalewaySdConfig,
  ScrapeConfig,
  VultrSdConfig,
} from '../config/index.js';
import { loadDiscoveryProvider } from '../discovery/lazy.js';
import { ScrapeManagerDiscoveryCore } from './manager-discovery-core.js';

export abstract class ScrapeManagerDiscoveryCloud extends ScrapeManagerDiscoveryCore {
  protected runEc2DiscoveryLoop(
    job: ScrapeConfig,
    config: Ec2SdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'EC2',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('ec2'),
      createDiscovery: () => loadDiscoveryProvider('ec2').then(({ Ec2Discovery }) =>
        Ec2Discovery.create(config, this.baseDirectoryForJob(job), signal)),
    });
  }

  protected runEcsDiscoveryLoop(
    job: ScrapeConfig,
    config: EcsSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'ECS',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('ecs'),
      createDiscovery: () => loadDiscoveryProvider('ecs').then(({ EcsDiscovery }) =>
        EcsDiscovery.create(config, this.baseDirectoryForJob(job), signal)),
    });
  }

  protected runLightsailDiscoveryLoop(
    job: ScrapeConfig,
    config: LightsailSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Lightsail',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('lightsail'),
      createDiscovery: () => loadDiscoveryProvider('lightsail').then(({ LightsailDiscovery }) =>
        LightsailDiscovery.create(config, this.baseDirectoryForJob(job), signal)),
    });
  }

  protected runElasticacheDiscoveryLoop(
    job: ScrapeConfig,
    config: ElasticacheSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'ElastiCache',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('elasticache'),
      createDiscovery: () => loadDiscoveryProvider('elasticache').then(({ ElasticacheDiscovery }) =>
        ElasticacheDiscovery.create(config, this.baseDirectoryForJob(job), signal)),
    });
  }

  protected runMskDiscoveryLoop(
    job: ScrapeConfig,
    config: MskSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'MSK',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('msk'),
      createDiscovery: () => loadDiscoveryProvider('msk').then(({ MskDiscovery }) =>
        MskDiscovery.create(config, this.baseDirectoryForJob(job), signal)),
    });
  }

  protected runMqDiscoveryLoop(
    job: ScrapeConfig,
    config: MqSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'MQ',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('mq'),
      createDiscovery: () => loadDiscoveryProvider('mq').then(({ MqDiscovery }) =>
        MqDiscovery.create(config, this.baseDirectoryForJob(job), signal)),
    });
  }

  protected runRdsDiscoveryLoop(
    job: ScrapeConfig,
    config: RdsSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'RDS',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('rds'),
      createDiscovery: () => loadDiscoveryProvider('rds').then(({ RdsDiscovery }) =>
        RdsDiscovery.create(config, this.baseDirectoryForJob(job), signal)),
    });
  }

  protected runDigitalOceanDiscoveryLoop(
    job: ScrapeConfig,
    config: DigitalOceanSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'DigitalOcean',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('digitalOcean'),
      createDiscovery: () => loadDiscoveryProvider('digitalocean').then(({ DigitalOceanDiscovery }) =>
        new DigitalOceanDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runGceDiscoveryLoop(
    job: ScrapeConfig,
    config: GceSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'GCE',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('gce'),
      createDiscovery: () => loadDiscoveryProvider('gce').then(({ GceDiscovery }) =>
        new GceDiscovery(config)),
    });
  }

  protected runAzureDiscoveryLoop(
    job: ScrapeConfig,
    config: AzureSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Azure',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('azure'),
      createDiscovery: () => loadDiscoveryProvider('azure').then(({ AzureDiscovery }) =>
        new AzureDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runHetznerDiscoveryLoop(
    job: ScrapeConfig,
    config: HetznerSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Hetzner',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('hetzner'),
      createDiscovery: () => loadDiscoveryProvider('hetzner').then(({ HetznerDiscovery }) =>
        new HetznerDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runIonosDiscoveryLoop(
    job: ScrapeConfig,
    config: IonosSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'IONOS',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('ionos'),
      createDiscovery: () => loadDiscoveryProvider('ionos').then(({ IonosDiscovery }) =>
        new IonosDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runVultrDiscoveryLoop(
    job: ScrapeConfig,
    config: VultrSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Vultr',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('vultr'),
      createDiscovery: () => loadDiscoveryProvider('vultr').then(({ VultrDiscovery }) =>
        new VultrDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runLinodeDiscoveryLoop(
    job: ScrapeConfig,
    config: LinodeSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Linode',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('linode'),
      createDiscovery: () => loadDiscoveryProvider('linode').then(({ LinodeDiscovery }) =>
        new LinodeDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runScalewayDiscoveryLoop(
    job: ScrapeConfig,
    config: ScalewaySdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Scaleway',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('scaleway'),
      createDiscovery: () => loadDiscoveryProvider('scaleway').then(({ ScalewayDiscovery }) =>
        new ScalewayDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

  protected runNomadDiscoveryLoop(
    job: ScrapeConfig,
    config: NomadSdConfig,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runProviderDiscoveryLoop({
      provider: 'Nomad',
      job,
      index,
      refreshIntervalMs: config.refreshIntervalMs,
      signal,
      groupsByConfig: this.providerGroupsFor('nomad'),
      createDiscovery: () => loadDiscoveryProvider('nomad').then(({ NomadDiscovery }) =>
        new NomadDiscovery(config, this.baseDirectoryForJob(job))),
    });
  }

}
