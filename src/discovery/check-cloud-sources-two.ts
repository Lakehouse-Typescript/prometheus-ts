import type { PrometheusConfig } from '../config/index.js';
import { loadDiscoveryProvider } from './lazy.js';
import { createDiscoveryReader, registerPollingSources, registerSingleReadSources, type DiscoveryGroupAppender, type DiscoveryTaskRegistrar } from './check-source-helpers.js';

type DiscoveryJob = PrometheusConfig['scrapeConfigs'][number];

export function registerCloudDiscoverySourcesTwo(
  job: DiscoveryJob,
  jobName: string,
  baseDirectory: string,
  signal: AbortSignal,
  append: DiscoveryGroupAppender,
  register: DiscoveryTaskRegistrar,
): void {
  registerPollingSources(job.openstackSdConfigs, 'openstack_sd_configs', 'openstack', jobName, signal, append, register, async (config) => {
    const { OpenStackDiscovery } = await loadDiscoveryProvider('openstack');
    return createDiscoveryReader(new OpenStackDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.puppetDbSdConfigs, 'puppetdb_sd_configs', 'puppetdb', jobName, signal, append, register, async (config) => {
    const { PuppetDbDiscovery } = await loadDiscoveryProvider('puppetdb');
    return createDiscoveryReader(new PuppetDbDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.uyuniSdConfigs, 'uyuni_sd_configs', 'uyuni', jobName, signal, append, register, async (config) => {
    const { UyuniDiscovery } = await loadDiscoveryProvider('uyuni');
    return createDiscoveryReader(new UyuniDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.ovhCloudSdConfigs, 'ovhcloud_sd_configs', 'ovhcloud', jobName, signal, append, register, async (config) => {
    const { OvhCloudDiscovery } = await loadDiscoveryProvider('ovhcloud');
    return createDiscoveryReader(new OvhCloudDiscovery(config, baseDirectory), jobName);
  });
  registerSingleReadSources(job.outscaleSdConfigs, 'outscale_sd_configs', 'outscale', signal, append, register, async (config) => {
    const { OutscaleDiscovery } = await loadDiscoveryProvider('outscale');
    return createDiscoveryReader(new OutscaleDiscovery(config, baseDirectory), jobName);
  });
  registerSingleReadSources(job.tritonSdConfigs, 'triton_sd_configs', 'triton', signal, append, register, async (config) => {
    const { TritonDiscovery } = await loadDiscoveryProvider('triton');
    return createDiscoveryReader(new TritonDiscovery(config, baseDirectory), jobName);
  });
  registerSingleReadSources(job.stackitSdConfigs, 'stackit_sd_configs', 'stackit', signal, append, register, async (config) => {
    const { StackitDiscovery } = await loadDiscoveryProvider('stackit');
    return createDiscoveryReader(new StackitDiscovery(config, baseDirectory), jobName);
  });
  registerSingleReadSources(job.kumaSdConfigs, 'kuma_sd_configs', 'kuma', signal, append, register, async (config) => {
    const { KumaDiscovery } = await loadDiscoveryProvider('kuma');
    return createDiscoveryReader(new KumaDiscovery(config, baseDirectory), jobName);
  });
  registerSingleReadSources(job.ociSdConfigs, 'oci_sd_configs', 'oci', signal, append, register, async (config) => {
    const { OciDiscovery } = await loadDiscoveryProvider('oci');
    return createDiscoveryReader(new OciDiscovery(config, baseDirectory), jobName);
  });
  registerSingleReadSources(job.nerveSdConfigs, 'nerve_sd_configs', 'nerve', signal, append, register, async (config) => {
    const { NerveDiscovery } = await loadDiscoveryProvider('zookeeper');
    return createDiscoveryReader(new NerveDiscovery(config), jobName);
  });
  registerSingleReadSources(job.serversetSdConfigs, 'serverset_sd_configs', 'serverset', signal, append, register, async (config) => {
    const { ServersetDiscovery } = await loadDiscoveryProvider('zookeeper');
    return createDiscoveryReader(new ServersetDiscovery(config), jobName);
  });
  registerPollingSources(job.dockerSdConfigs, 'docker_sd_configs', 'docker', jobName, signal, append, register, async (config) => {
    const { DockerDiscovery } = await loadDiscoveryProvider('moby');
    return createDiscoveryReader(new DockerDiscovery(config, baseDirectory), jobName);
  });
  registerPollingSources(job.dockerSwarmSdConfigs, 'dockerswarm_sd_configs', 'dockerswarm', jobName, signal, append, register, async (config) => {
    const { DockerSwarmDiscovery } = await loadDiscoveryProvider('moby');
    return createDiscoveryReader(new DockerSwarmDiscovery(config, baseDirectory), jobName);
  });
}
