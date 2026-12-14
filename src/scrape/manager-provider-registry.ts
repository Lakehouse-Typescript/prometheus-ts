import type { ScrapeConfig } from '../config/index.js';

type ProviderDiscoveryDefinition = Readonly<{
  key: string;
  configsForJob: (job: ScrapeConfig) => readonly unknown[];
}>;

export const providerDiscoveryDefinitions = [
  { key: 'dns', configsForJob: (job) => job.dnsSdConfigs },
  { key: 'http', configsForJob: (job) => job.httpSdConfigs },
  { key: 'consul', configsForJob: (job) => job.consulSdConfigs },
  { key: 'kubernetes', configsForJob: (job) => job.kubernetesSdConfigs },
  { key: 'ec2', configsForJob: (job) => job.ec2SdConfigs },
  { key: 'ecs', configsForJob: (job) => job.ecsSdConfigs },
  { key: 'lightsail', configsForJob: (job) => job.lightsailSdConfigs },
  { key: 'elasticache', configsForJob: (job) => job.elasticacheSdConfigs },
  { key: 'msk', configsForJob: (job) => job.mskSdConfigs },
  { key: 'mq', configsForJob: (job) => job.mqSdConfigs },
  { key: 'rds', configsForJob: (job) => job.rdsSdConfigs },
  { key: 'digitalOcean', configsForJob: (job) => job.digitalOceanSdConfigs },
  { key: 'gce', configsForJob: (job) => job.gceSdConfigs },
  { key: 'azure', configsForJob: (job) => job.azureSdConfigs },
  { key: 'hetzner', configsForJob: (job) => job.hetznerSdConfigs },
  { key: 'ionos', configsForJob: (job) => job.ionosSdConfigs },
  { key: 'vultr', configsForJob: (job) => job.vultrSdConfigs },
  { key: 'linode', configsForJob: (job) => job.linodeSdConfigs },
  { key: 'scaleway', configsForJob: (job) => job.scalewaySdConfigs },
  { key: 'nomad', configsForJob: (job) => job.nomadSdConfigs },
  { key: 'eureka', configsForJob: (job) => job.eurekaSdConfigs },
  { key: 'marathon', configsForJob: (job) => job.marathonSdConfigs },
  { key: 'openstack', configsForJob: (job) => job.openstackSdConfigs },
  { key: 'puppetDb', configsForJob: (job) => job.puppetDbSdConfigs },
  { key: 'uyuni', configsForJob: (job) => job.uyuniSdConfigs },
  { key: 'ovhCloud', configsForJob: (job) => job.ovhCloudSdConfigs },
  { key: 'outscale', configsForJob: (job) => job.outscaleSdConfigs },
  { key: 'triton', configsForJob: (job) => job.tritonSdConfigs },
  { key: 'stackit', configsForJob: (job) => job.stackitSdConfigs },
  { key: 'kuma', configsForJob: (job) => job.kumaSdConfigs },
  { key: 'oci', configsForJob: (job) => job.ociSdConfigs },
  { key: 'nerve', configsForJob: (job) => job.nerveSdConfigs },
  { key: 'serverset', configsForJob: (job) => job.serversetSdConfigs },
  { key: 'docker', configsForJob: (job) => job.dockerSdConfigs },
  { key: 'dockerSwarm', configsForJob: (job) => job.dockerSwarmSdConfigs },
] as const satisfies readonly ProviderDiscoveryDefinition[];

export type ProviderDiscoveryKey =
  (typeof providerDiscoveryDefinitions)[number]['key'];
