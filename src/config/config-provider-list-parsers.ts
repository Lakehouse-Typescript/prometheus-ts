import { parseDuration } from "../util/duration.js";
import { type Ec2SdConfig, type EcsSdConfig, type LightsailSdConfig, type ElasticacheSdConfig, type MskSdConfig, type MqSdConfig, type RdsSdConfig, type DigitalOceanSdConfig, type GceSdConfig, type AzureSdConfig, type HetznerSdConfig, type IonosSdConfig, type VultrSdConfig, type LinodeSdConfig, type ScalewaySdConfig, type NomadSdConfig, type EurekaSdConfig, type MarathonSdConfig, type OpenStackSdConfig, type PuppetDbSdConfig, type UyuniSdConfig, type OvhCloudSdConfig, type OutscaleSdConfig, type TritonSdConfig, type StackitSdConfig, type KumaSdConfig, type OciSdConfig, type NerveSdConfig, type ServersetSdConfig, type DockerSdConfig, type DockerSwarmSdConfig } from './config-discovery-types.js';
import { asRecord, asString, rejectUnsupportedKeys, optionalString } from './config-basic-parsers.js';
import { parseHttpClientConfigFromRecord } from './config-http-parsers.js';
import { inlineHttpConfigKeys, parseAwsRefreshInterval, parseAwsPort, parseEc2SdConfig, parseEcsSdConfig, parseLightsailSdConfig, parseElasticacheSdConfig, parseMskSdConfig, parseMqSdConfig, parseRdsSdConfig } from './config-aws-parsers.js';
import { parseDigitalOceanSdConfig, parseHetznerSdConfig, parseIonosSdConfig, parseVultrSdConfig, parseLinodeSdConfig, parseScalewaySdConfig, parseNomadSdConfig, parseEurekaSdConfig, parseMarathonSdConfig } from './config-cloud-parsers-one.js';
import { parseOpenStackSdConfig, parsePuppetDbSdConfig, parseUyuniSdConfig, parseOvhCloudSdConfig } from './config-cloud-parsers-two.js';
import { parseOutscaleSdConfig, parseTritonSdConfig, parseStackitSdConfig, parseKumaSdConfig, parseOciSdConfig } from './config-cloud-parsers-three.js';
import { parseZooKeeperSdConfig, parseDockerSdConfig, parseDockerSwarmSdConfig } from './config-moby-parsers.js';

export function parseGceSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly GceSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.gce_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index): GceSdConfig => {
    const itemContext = `${context}[${index}]`;
    const record = asRecord(input, itemContext);
    rejectUnsupportedKeys(record, ['project', 'zone', 'filter', 'refresh_interval', 'port', 'tag_separator'], itemContext);
    const project = asString(record.project, `${itemContext}.project`);
    const zone = asString(record.zone, `${itemContext}.zone`);
    if (!project.trim()) {throw new TypeError(`${itemContext}.project must not be empty`);}
    if (!zone.trim()) {throw new TypeError(`${itemContext}.zone must not be empty`);}
    const filter = record.filter === undefined ? undefined : asString(record.filter, `${itemContext}.filter`);
    const tagSeparator = record.tag_separator === undefined
      ? ','
      : asString(record.tag_separator, `${itemContext}.tag_separator`);
    return Object.freeze({
      project,
      zone,
      ...(filter === undefined ? {} : { filter }),
      refreshIntervalMs: parseAwsRefreshInterval(record, itemContext),
      port: parseAwsPort(record, itemContext),
      tagSeparator,
    });
  }));
}

function validateAzureEnvironment(environment: string, context: string): void {
  const supportedEnvironments = new Set([
    'azurechinacloud', 'azurecloud', 'azuregermancloud', 'azurepubliccloud',
    'azureusgovernment', 'azureusgovernmentcloud',
  ]);
  if (!supportedEnvironments.has(environment.toLowerCase())) {
    throw new TypeError(`${context}.environment must be AzurePublicCloud, AzureChinaCloud, AzureGermanCloud, AzureCloud, AzureUSGovernment, or AzureUSGovernmentCloud`);
  }
}

function validateAzureAuthentication(
  method: string,
  tenantId: string | undefined,
  clientId: string | undefined,
  clientSecret: string | undefined,
  context: string,
): void {
  if (method !== 'OAuth') {return;}
  if (tenantId === undefined) {throw new TypeError(`${context}.tenant_id is required when authentication_method is OAuth`);}
  if (clientId === undefined) {throw new TypeError(`${context}.client_id is required when authentication_method is OAuth`);}
  if (clientSecret === undefined) {throw new TypeError(`${context}.client_secret is required when authentication_method is OAuth`);}
}

export function parseAzureSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly AzureSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.azure_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index): AzureSdConfig => {
    const itemContext = `${context}[${index}]`;
    const record = asRecord(input, itemContext);
    rejectUnsupportedKeys(record, [
      'environment', 'port', 'subscription_id', 'tenant_id', 'client_id', 'client_secret',
      'refresh_interval', 'authentication_method', 'resource_group', 'http_config', ...inlineHttpConfigKeys,
    ], itemContext);
    const subscriptionId = asString(record.subscription_id, `${itemContext}.subscription_id`);
    if (!subscriptionId.trim()) {throw new TypeError(`${itemContext}.subscription_id must not be empty`);}
    const environment = record.environment === undefined
      ? 'AzurePublicCloud'
      : asString(record.environment, `${itemContext}.environment`);
    validateAzureEnvironment(environment, itemContext);
    const authenticationMethod = record.authentication_method === undefined
      ? 'OAuth'
      : asString(record.authentication_method, `${itemContext}.authentication_method`);
    if (authenticationMethod !== 'OAuth' && authenticationMethod !== 'ManagedIdentity'
      && authenticationMethod !== 'SDK' && authenticationMethod !== 'WorkloadIdentity') {
      throw new TypeError(`${itemContext}.authentication_method must be OAuth, ManagedIdentity, SDK, or WorkloadIdentity`);
    }
    const tenantId = optionalString(record.tenant_id, `${itemContext}.tenant_id`) || undefined;
    const clientId = optionalString(record.client_id, `${itemContext}.client_id`) || undefined;
    const clientSecret = optionalString(record.client_secret, `${itemContext}.client_secret`) || undefined;
    validateAzureAuthentication(authenticationMethod, tenantId, clientId, clientSecret, itemContext);
    const resourceGroup = optionalString(record.resource_group, `${itemContext}.resource_group`) || undefined;
    const refreshIntervalMs = record.refresh_interval === undefined
      ? 300_000
      : parseDuration(asString(record.refresh_interval, `${itemContext}.refresh_interval`));
    if (refreshIntervalMs <= 0) {throw new RangeError(`${itemContext}.refresh_interval must be positive`);}
    const directHttpConfig = Object.fromEntries(inlineHttpConfigKeys
      .filter((key) => record[key] !== undefined)
      .map((key) => [key, record[key]]));
    if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
      throw new TypeError(`${itemContext}.http_config cannot be combined with inline HTTP client settings`);
    }
    const httpConfig = parseHttpClientConfigFromRecord(
      record,
      directHttpConfig,
      `${itemContext}.http_config`,
      itemContext,
    );
    return Object.freeze({
      environment,
      port: parseAwsPort(record, itemContext),
      subscriptionId,
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(clientId === undefined ? {} : { clientId }),
      ...(clientSecret === undefined ? {} : { clientSecret }),
      refreshIntervalMs,
      authenticationMethod,
      ...(resourceGroup === undefined ? {} : { resourceGroup }),
      ...(httpConfig === undefined ? {} : { httpConfig }),
    });
  }));
}

export function parseEc2SdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly Ec2SdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.ec2_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseEc2SdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`, 'ec2_sd_configs')));
}

export function parseEcsSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly EcsSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.ecs_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseEcsSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`, 'ecs_sd_configs')));
}

export function parseLightsailSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly LightsailSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.lightsail_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseLightsailSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`, 'lightsail_sd_configs')));
}

export function parseElasticacheSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly ElasticacheSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.elasticache_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseElasticacheSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`, 'elasticache_sd_configs')));
}

export function parseMskSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly MskSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.msk_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseMskSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`, 'msk_sd_configs')));
}

export function parseMqSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly MqSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.mq_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseMqSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`, 'mq_sd_configs')));
}

export function parseRdsSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly RdsSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.rds_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseRdsSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`, 'rds_sd_configs')));
}

export function parseDigitalOceanSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly DigitalOceanSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.digitalocean_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseDigitalOceanSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`)));
}

export function parseHetznerSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly HetznerSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.hetzner_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseHetznerSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`)));
}

export function parseIonosSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly IonosSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.ionos_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseIonosSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`)));
}

export function parseVultrSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly VultrSdConfig[] {
  if (value === undefined) {return [];}
  const context = `${contextPrefix}.${jobName}.vultr_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((input, index) =>
    parseVultrSdConfig(asRecord(input, `${context}[${index}]`), `${context}[${index}]`)));
}

export function parseLinodeSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly LinodeSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.linode_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseLinodeSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseScalewaySdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly ScalewaySdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.scaleway_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseScalewaySdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseNomadSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly NomadSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.nomad_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseNomadSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseEurekaSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly EurekaSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.eureka_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseEurekaSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseMarathonSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly MarathonSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.marathon_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseMarathonSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseOpenStackSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly OpenStackSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.openstack_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseOpenStackSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parsePuppetDbSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly PuppetDbSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.puppetdb_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parsePuppetDbSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseUyuniSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly UyuniSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.uyuni_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseUyuniSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseOvhCloudSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly OvhCloudSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.ovhcloud_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseOvhCloudSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseOutscaleSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly OutscaleSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.outscale_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseOutscaleSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseTritonSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly TritonSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.triton_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseTritonSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseStackitSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly StackitSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.stackit_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseStackitSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseKumaSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly KumaSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.kuma_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseKumaSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseOciSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly OciSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.oci_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseOciSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseNerveSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly NerveSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.nerve_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) => parseZooKeeperSdConfig(
    asRecord(input, context + '[' + index + ']'), context + '[' + index + ']', 'nerve',
  )));
}

export function parseServersetSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly ServersetSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.serverset_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) => parseZooKeeperSdConfig(
    asRecord(input, context + '[' + index + ']'), context + '[' + index + ']', 'serverset',
  )));
}

export function parseDockerSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly DockerSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.docker_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseDockerSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseDockerSwarmSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly DockerSwarmSdConfig[] {
  if (value === undefined) {return [];}
  const context = contextPrefix + '.' + jobName + '.dockerswarm_sd_configs';
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be a sequence');}
  return Object.freeze(value.map((input, index) =>
    parseDockerSwarmSdConfig(asRecord(input, context + '[' + index + ']'), context + '[' + index + ']')));
}

export function parseAwsSdConfigs(
  value: unknown,
  jobName: string,
  contextPrefix = 'scrape_configs',
): Readonly<{
  ec2: readonly Ec2SdConfig[];
  ecs: readonly EcsSdConfig[];
  lightsail: readonly LightsailSdConfig[];
  elasticache: readonly ElasticacheSdConfig[];
  msk: readonly MskSdConfig[];
  mq: readonly MqSdConfig[];
  rds: readonly RdsSdConfig[];
}> {
  if (value === undefined) {
    return Object.freeze({
      ec2: Object.freeze([]),
      ecs: Object.freeze([]),
      lightsail: Object.freeze([]),
      elasticache: Object.freeze([]),
      msk: Object.freeze([]),
      mq: Object.freeze([]),
      rds: Object.freeze([]),
    });
  }
  const context = `${contextPrefix}.${jobName}.aws_sd_configs`;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  const ec2: Ec2SdConfig[] = [];
  const ecs: EcsSdConfig[] = [];
  const lightsail: LightsailSdConfig[] = [];
  const elasticache: ElasticacheSdConfig[] = [];
  const msk: MskSdConfig[] = [];
  const mq: MqSdConfig[] = [];
  const rds: RdsSdConfig[] = [];
  value.forEach((input, index) => {
    const entryContext = `${context}[${index}]`;
    const record = asRecord(input, entryContext);
    const role = asString(record.role, `${entryContext}.role`);
    if (role === 'ec2') {
      ec2.push(parseEc2SdConfig(record, entryContext, 'aws_sd_configs'));
    } else if (role === 'ecs') {
      ecs.push(parseEcsSdConfig(record, entryContext, 'aws_sd_configs'));
    } else if (role === 'lightsail') {
      lightsail.push(parseLightsailSdConfig(record, entryContext, 'aws_sd_configs'));
    } else if (role === 'elasticache') {
      elasticache.push(parseElasticacheSdConfig(record, entryContext, 'aws_sd_configs'));
    } else if (role === 'msk') {
      msk.push(parseMskSdConfig(record, entryContext, 'aws_sd_configs'));
    } else if (role === 'mq') {
      mq.push(parseMqSdConfig(record, entryContext, 'aws_sd_configs'));
    } else if (role === 'rds') {
      rds.push(parseRdsSdConfig(record, entryContext, 'aws_sd_configs'));
    } else {
      throw new TypeError(`${entryContext}.role must be ec2, ecs, lightsail, elasticache, msk, mq, or rds; ${JSON.stringify(role)} is not supported yet`);
    }
  });
  return Object.freeze({
    ec2: Object.freeze(ec2),
    ecs: Object.freeze(ecs),
    lightsail: Object.freeze(lightsail),
    elasticache: Object.freeze(elasticache),
    msk: Object.freeze(msk),
    mq: Object.freeze(mq),
    rds: Object.freeze(rds),
  });
}
