import type { PrometheusConfig } from '../config/index.js';
import { loadDiscoveryProvider } from './lazy.js';
import { createDiscoveryReader, registerPollingSources, type DiscoveryGroupAppender, type DiscoveryTaskRegistrar } from './check-source-helpers.js';

type DiscoveryJob = PrometheusConfig['scrapeConfigs'][number];

export function registerAwsDiscoverySources(
  job: DiscoveryJob,
  jobName: string,
  baseDirectory: string,
  signal: AbortSignal,
  append: DiscoveryGroupAppender,
  register: DiscoveryTaskRegistrar,
): void {
  registerPollingSources(job.ec2SdConfigs, 'ec2_sd_configs', 'ec2', jobName, signal, append, register, async (config, sourceSignal) => {
    const { Ec2Discovery } = await loadDiscoveryProvider('ec2');
    return createDiscoveryReader(await Ec2Discovery.create(config, baseDirectory, sourceSignal), jobName);
  });
  registerPollingSources(job.ecsSdConfigs, 'ecs_sd_configs', 'ecs', jobName, signal, append, register, async (config, sourceSignal) => {
    const { EcsDiscovery } = await loadDiscoveryProvider('ecs');
    return createDiscoveryReader(await EcsDiscovery.create(config, baseDirectory, sourceSignal), jobName);
  });
  registerPollingSources(job.lightsailSdConfigs, 'lightsail_sd_configs', 'lightsail', jobName, signal, append, register, async (config, sourceSignal) => {
    const { LightsailDiscovery } = await loadDiscoveryProvider('lightsail');
    return createDiscoveryReader(await LightsailDiscovery.create(config, baseDirectory, sourceSignal), jobName);
  });
  registerPollingSources(job.elasticacheSdConfigs, 'elasticache_sd_configs', 'elasticache', jobName, signal, append, register, async (config, sourceSignal) => {
    const { ElasticacheDiscovery } = await loadDiscoveryProvider('elasticache');
    return createDiscoveryReader(await ElasticacheDiscovery.create(config, baseDirectory, sourceSignal), jobName);
  });
  registerPollingSources(job.mskSdConfigs, 'msk_sd_configs', 'msk', jobName, signal, append, register, async (config, sourceSignal) => {
    const { MskDiscovery } = await loadDiscoveryProvider('msk');
    return createDiscoveryReader(await MskDiscovery.create(config, baseDirectory, sourceSignal), jobName);
  });
  registerPollingSources(job.mqSdConfigs, 'mq_sd_configs', 'mq', jobName, signal, append, register, async (config, sourceSignal) => {
    const { MqDiscovery } = await loadDiscoveryProvider('mq');
    return createDiscoveryReader(await MqDiscovery.create(config, baseDirectory, sourceSignal), jobName);
  });
  registerPollingSources(job.rdsSdConfigs, 'rds_sd_configs', 'rds', jobName, signal, append, register, async (config, sourceSignal) => {
    const { RdsDiscovery } = await loadDiscoveryProvider('rds');
    return createDiscoveryReader(await RdsDiscovery.create(config, baseDirectory, sourceSignal), jobName);
  });
}
