import type { PrometheusConfig } from '../config/index.js';
import { loadDiscoveryProvider } from './lazy.js';
import { createDiscoveryReader, registerPollingSources, type DiscoveryGroupAppender, type DiscoveryTaskRegistrar } from './check-source-helpers.js';

type DiscoveryJob = PrometheusConfig['scrapeConfigs'][number];

export function registerCloudDiscoverySourcesOne(
  job: DiscoveryJob,
  jobName: string,
  baseDirectory: string,
  signal: AbortSignal,
  append: DiscoveryGroupAppender,
  register: DiscoveryTaskRegistrar,
): void {
  registerPollingSources(job.digitalOceanSdConfigs, 'digitalocean_sd_configs', 'digitalocean', jobName, signal, append, register, async (config) => {
    const { DigitalOceanDiscovery } = await loadDiscoveryProvider('digitalocean');
    return createDiscoveryReader(new DigitalOceanDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.gceSdConfigs, 'gce_sd_configs', 'gce', jobName, signal, append, register, async (config) => {
    const { GceDiscovery } = await loadDiscoveryProvider('gce');
    return createDiscoveryReader(new GceDiscovery(config), jobName);
  });
  registerPollingSources(job.azureSdConfigs, 'azure_sd_configs', 'azure', jobName, signal, append, register, async (config) => {
    const { AzureDiscovery } = await loadDiscoveryProvider('azure');
    return createDiscoveryReader(new AzureDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.hetznerSdConfigs, 'hetzner_sd_configs', 'hetzner', jobName, signal, append, register, async (config) => {
    const { HetznerDiscovery } = await loadDiscoveryProvider('hetzner');
    return createDiscoveryReader(new HetznerDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.ionosSdConfigs, 'ionos_sd_configs', 'ionos', jobName, signal, append, register, async (config) => {
    const { IonosDiscovery } = await loadDiscoveryProvider('ionos');
    return createDiscoveryReader(new IonosDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.vultrSdConfigs, 'vultr_sd_configs', 'vultr', jobName, signal, append, register, async (config) => {
    const { VultrDiscovery } = await loadDiscoveryProvider('vultr');
    return createDiscoveryReader(new VultrDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.linodeSdConfigs, 'linode_sd_configs', 'linode', jobName, signal, append, register, async (config) => {
    const { LinodeDiscovery } = await loadDiscoveryProvider('linode');
    return createDiscoveryReader(new LinodeDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.scalewaySdConfigs, 'scaleway_sd_configs', 'scaleway', jobName, signal, append, register, async (config) => {
    const { ScalewayDiscovery } = await loadDiscoveryProvider('scaleway');
    return createDiscoveryReader(new ScalewayDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.nomadSdConfigs, 'nomad_sd_configs', 'nomad', jobName, signal, append, register, async (config) => {
    const { NomadDiscovery } = await loadDiscoveryProvider('nomad');
    return createDiscoveryReader(new NomadDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.eurekaSdConfigs, 'eureka_sd_configs', 'eureka', jobName, signal, append, register, async (config) => {
    const { EurekaDiscovery } = await loadDiscoveryProvider('eureka');
    return createDiscoveryReader(new EurekaDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.marathonSdConfigs, 'marathon_sd_configs', 'marathon', jobName, signal, append, register, async (config) => {
    const { MarathonDiscovery } = await loadDiscoveryProvider('marathon');
    return createDiscoveryReader(new MarathonDiscovery(config, baseDirectory), jobName);
  });
}
