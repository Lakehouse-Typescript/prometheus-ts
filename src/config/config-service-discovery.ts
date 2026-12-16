import { type ServiceDiscoveryConfigs } from './config-runtime-types.js';
import {
  parseHttpSdConfigs,
  parseConsulSdConfigs,
} from './config-consul-kubernetes-parsers.js';
import { parseKubernetesSdConfigs } from './config-kubernetes-parsers.js';
import {
  parseFileSdConfigs,
  parseDnsSdConfigs,
} from './config-static-discovery-parsers.js';
import {
  parseGceSdConfigs,
  parseAzureSdConfigs,
  parseEc2SdConfigs,
  parseEcsSdConfigs,
  parseLightsailSdConfigs,
  parseElasticacheSdConfigs,
  parseMskSdConfigs,
  parseMqSdConfigs,
  parseRdsSdConfigs,
  parseDigitalOceanSdConfigs,
  parseHetznerSdConfigs,
  parseIonosSdConfigs,
  parseVultrSdConfigs,
  parseLinodeSdConfigs,
  parseScalewaySdConfigs,
  parseNomadSdConfigs,
  parseEurekaSdConfigs,
  parseMarathonSdConfigs,
  parseOpenStackSdConfigs,
  parsePuppetDbSdConfigs,
  parseUyuniSdConfigs,
  parseOvhCloudSdConfigs,
  parseOutscaleSdConfigs,
  parseTritonSdConfigs,
  parseStackitSdConfigs,
  parseKumaSdConfigs,
  parseOciSdConfigs,
  parseNerveSdConfigs,
  parseServersetSdConfigs,
  parseDockerSdConfigs,
  parseDockerSwarmSdConfigs,
  parseAwsSdConfigs,
} from './config-provider-list-parsers.js';

export const serviceDiscoveryConfigKeys = Object.freeze([
  'aws_sd_configs',
  'azure_sd_configs',
  'consul_sd_configs',
  'digitalocean_sd_configs',
  'docker_sd_configs',
  'dockerswarm_sd_configs',
  'dns_sd_configs',
  'ec2_sd_configs',
  'ecs_sd_configs',
  'elasticache_sd_configs',
  'eureka_sd_configs',
  'file_sd_configs',
  'gce_sd_configs',
  'hetzner_sd_configs',
  'http_sd_configs',
  'ionos_sd_configs',
  'kubernetes_sd_configs',
  'linode_sd_configs',
  'lightsail_sd_configs',
  'marathon_sd_configs',
  'msk_sd_configs',
  'mq_sd_configs',
  'nomad_sd_configs',
  'oci_sd_configs',
  'openstack_sd_configs',
  'ovhcloud_sd_configs',
  'outscale_sd_configs',
  'puppetdb_sd_configs',
  'rds_sd_configs',
  'scaleway_sd_configs',
  'serverset_sd_configs',
  'stackit_sd_configs',
  'triton_sd_configs',
  'uyuni_sd_configs',
  'vultr_sd_configs',
  'nerve_sd_configs',
  'kuma_sd_configs',
]);

type ServiceDiscoveryContext = Readonly<{
  record: Record<string, unknown>;
  jobName: string;
  contextPrefix: string;
}>;

function parsePrimaryServiceDiscoveryConfigs(
  context: ServiceDiscoveryContext,
): Pick<
  ServiceDiscoveryConfigs,
  | 'fileSdConfigs'
  | 'dnsSdConfigs'
  | 'httpSdConfigs'
  | 'consulSdConfigs'
  | 'kubernetesSdConfigs'
> {
  const { record, jobName, contextPrefix } = context;
  return {
    fileSdConfigs: parseFileSdConfigs(
      record.file_sd_configs,
      jobName,
      contextPrefix,
    ),
    dnsSdConfigs: parseDnsSdConfigs(
      record.dns_sd_configs,
      jobName,
      contextPrefix,
    ),
    httpSdConfigs: parseHttpSdConfigs(
      record.http_sd_configs,
      jobName,
      contextPrefix,
    ),
    consulSdConfigs: parseConsulSdConfigs(
      record.consul_sd_configs,
      jobName,
      contextPrefix,
    ),
    kubernetesSdConfigs: parseKubernetesSdConfigs(
      record.kubernetes_sd_configs,
      jobName,
      contextPrefix,
    ),
  };
}

function parseAwsServiceDiscoveryConfigs(
  context: ServiceDiscoveryContext,
): Pick<
  ServiceDiscoveryConfigs,
  | 'ec2SdConfigs'
  | 'ecsSdConfigs'
  | 'lightsailSdConfigs'
  | 'elasticacheSdConfigs'
  | 'mskSdConfigs'
  | 'mqSdConfigs'
  | 'rdsSdConfigs'
> {
  const { record, jobName, contextPrefix } = context;
  const awsSdConfigs = parseAwsSdConfigs(
    record.aws_sd_configs,
    jobName,
    contextPrefix,
  );
  return {
    ec2SdConfigs: Object.freeze([
      ...parseEc2SdConfigs(record.ec2_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.ec2,
    ]),
    ecsSdConfigs: Object.freeze([
      ...parseEcsSdConfigs(record.ecs_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.ecs,
    ]),
    lightsailSdConfigs: Object.freeze([
      ...parseLightsailSdConfigs(
        record.lightsail_sd_configs,
        jobName,
        contextPrefix,
      ),
      ...awsSdConfigs.lightsail,
    ]),
    elasticacheSdConfigs: Object.freeze([
      ...parseElasticacheSdConfigs(
        record.elasticache_sd_configs,
        jobName,
        contextPrefix,
      ),
      ...awsSdConfigs.elasticache,
    ]),
    mskSdConfigs: Object.freeze([
      ...parseMskSdConfigs(record.msk_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.msk,
    ]),
    mqSdConfigs: Object.freeze([
      ...parseMqSdConfigs(record.mq_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.mq,
    ]),
    rdsSdConfigs: Object.freeze([
      ...parseRdsSdConfigs(record.rds_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.rds,
    ]),
  };
}

function parseProviderServiceDiscoveryConfigs(
  context: ServiceDiscoveryContext,
): Omit<
  ServiceDiscoveryConfigs,
  | 'fileSdConfigs'
  | 'dnsSdConfigs'
  | 'httpSdConfigs'
  | 'consulSdConfigs'
  | 'kubernetesSdConfigs'
  | 'ec2SdConfigs'
  | 'ecsSdConfigs'
  | 'lightsailSdConfigs'
  | 'elasticacheSdConfigs'
  | 'mskSdConfigs'
  | 'mqSdConfigs'
  | 'rdsSdConfigs'
> {
  const { record, jobName, contextPrefix } = context;
  return {
    digitalOceanSdConfigs: parseDigitalOceanSdConfigs(
      record.digitalocean_sd_configs,
      jobName,
      contextPrefix,
    ),
    gceSdConfigs: parseGceSdConfigs(
      record.gce_sd_configs,
      jobName,
      contextPrefix,
    ),
    azureSdConfigs: parseAzureSdConfigs(
      record.azure_sd_configs,
      jobName,
      contextPrefix,
    ),
    hetznerSdConfigs: parseHetznerSdConfigs(
      record.hetzner_sd_configs,
      jobName,
      contextPrefix,
    ),
    ionosSdConfigs: parseIonosSdConfigs(
      record.ionos_sd_configs,
      jobName,
      contextPrefix,
    ),
    vultrSdConfigs: parseVultrSdConfigs(
      record.vultr_sd_configs,
      jobName,
      contextPrefix,
    ),
    linodeSdConfigs: parseLinodeSdConfigs(
      record.linode_sd_configs,
      jobName,
      contextPrefix,
    ),
    scalewaySdConfigs: parseScalewaySdConfigs(
      record.scaleway_sd_configs,
      jobName,
      contextPrefix,
    ),
    nomadSdConfigs: parseNomadSdConfigs(
      record.nomad_sd_configs,
      jobName,
      contextPrefix,
    ),
    eurekaSdConfigs: parseEurekaSdConfigs(
      record.eureka_sd_configs,
      jobName,
      contextPrefix,
    ),
    marathonSdConfigs: parseMarathonSdConfigs(
      record.marathon_sd_configs,
      jobName,
      contextPrefix,
    ),
    openstackSdConfigs: parseOpenStackSdConfigs(
      record.openstack_sd_configs,
      jobName,
      contextPrefix,
    ),
    puppetDbSdConfigs: parsePuppetDbSdConfigs(
      record.puppetdb_sd_configs,
      jobName,
      contextPrefix,
    ),
    uyuniSdConfigs: parseUyuniSdConfigs(
      record.uyuni_sd_configs,
      jobName,
      contextPrefix,
    ),
    ovhCloudSdConfigs: parseOvhCloudSdConfigs(
      record.ovhcloud_sd_configs,
      jobName,
      contextPrefix,
    ),
    outscaleSdConfigs: parseOutscaleSdConfigs(
      record.outscale_sd_configs,
      jobName,
      contextPrefix,
    ),
    tritonSdConfigs: parseTritonSdConfigs(
      record.triton_sd_configs,
      jobName,
      contextPrefix,
    ),
    stackitSdConfigs: parseStackitSdConfigs(
      record.stackit_sd_configs,
      jobName,
      contextPrefix,
    ),
    kumaSdConfigs: parseKumaSdConfigs(
      record.kuma_sd_configs,
      jobName,
      contextPrefix,
    ),
    ociSdConfigs: parseOciSdConfigs(
      record.oci_sd_configs,
      jobName,
      contextPrefix,
    ),
    nerveSdConfigs: parseNerveSdConfigs(
      record.nerve_sd_configs,
      jobName,
      contextPrefix,
    ),
    serversetSdConfigs: parseServersetSdConfigs(
      record.serverset_sd_configs,
      jobName,
      contextPrefix,
    ),
    dockerSdConfigs: parseDockerSdConfigs(
      record.docker_sd_configs,
      jobName,
      contextPrefix,
    ),
    dockerSwarmSdConfigs: parseDockerSwarmSdConfigs(
      record.dockerswarm_sd_configs,
      jobName,
      contextPrefix,
    ),
  };
}

export function parseServiceDiscoveryConfigs(
  record: Record<string, unknown>,
  jobName: string,
  contextPrefix = 'scrape_configs',
): ServiceDiscoveryConfigs {
  const context = { record, jobName, contextPrefix };
  return Object.freeze({
    ...parsePrimaryServiceDiscoveryConfigs(context),
    ...parseAwsServiceDiscoveryConfigs(context),
    ...parseProviderServiceDiscoveryConfigs(context),
  });
}
