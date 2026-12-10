import type { PrometheusConfig } from '../config/index.js';
import { readFileTargetGroups } from './file.js';
import { resolveDnsTargetGroups } from './dns.js';
import { readHttpTargetGroups } from './http.js';
import { readConsulTargetGroups } from './consul.js';
import { resolveFilePatterns } from '../util/glob.js';
import { loadDiscoveryProvider } from './lazy.js';
import { discoveredGroups } from './check-source-groups-utils.js';
import { registerPollingSources, registerStreamingSources, type DiscoveryGroupAppender, type DiscoveryTaskRegistrar } from './check-source-helpers.js';

type DiscoveryJob = PrometheusConfig['scrapeConfigs'][number];

export function registerStaticDiscoverySources(
  job: DiscoveryJob,
  jobName: string,
  baseDirectory: string,
  signal: AbortSignal,
  append: DiscoveryGroupAppender,
  register: DiscoveryTaskRegistrar,
): void {
  registerPollingSources(job.fileSdConfigs, 'file_sd_configs', 'file', jobName, signal, append, register, (config) => ({
    read: async () => {
      const files = await resolveFilePatterns(baseDirectory, config.files);
      const groups = [];
      for (const file of files) {groups.push(...discoveredGroups(jobName, await readFileTargetGroups(file), file));}
      return groups;
    },
  }));
  registerPollingSources(job.dnsSdConfigs, 'dns_sd_configs', 'dns', jobName, signal, append, register, (config, sourceSignal) => ({
    read: async () => discoveredGroups(jobName, await resolveDnsTargetGroups(config, sourceSignal)),
  }));
  registerPollingSources(job.httpSdConfigs, 'http_sd_configs', 'http', jobName, signal, append, register, (config, sourceSignal) => ({
    read: async () => discoveredGroups(jobName, await readHttpTargetGroups(config, baseDirectory, sourceSignal)),
  }));
  registerPollingSources(job.consulSdConfigs, 'consul_sd_configs', 'consul', jobName, signal, append, register, (config, sourceSignal) => ({
    read: async () => discoveredGroups(jobName, await readConsulTargetGroups(config, baseDirectory, sourceSignal)),
  }));
  registerStreamingSources(job.kubernetesSdConfigs, 'kubernetes_sd_configs', 'kubernetes', jobName, signal, append, register, async (config) => {
    const { KubernetesDiscovery } = await loadDiscoveryProvider('kubernetes');
    return KubernetesDiscovery.create(config, baseDirectory);
  });
}
