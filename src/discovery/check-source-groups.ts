import type { PrometheusConfig } from '../config/index.js';
import type { DiscoveredGroup } from '../scrape/targets.js';

type DiscoveryJob = PrometheusConfig['scrapeConfigs'][number];

export class DiscoveryGroupCollector {
  private readonly groups = new Map<string, readonly DiscoveredGroup[]>();
  private readonly groupKeys = new Map<string, Set<string>>();

  append(key: string, incoming: readonly DiscoveredGroup[]): void {
    const values = [...(this.groups.get(key) ?? [])];
    const keys = this.groupKeys.get(key) ?? new Set<string>();
    for (const entry of incoming) {
      const groupKey = JSON.stringify([entry.filePath, entry.group]);
      if (keys.has(groupKey)) {continue;}
      keys.add(groupKey);
      values.push(entry);
    }
    this.groupKeys.set(key, keys);
    this.groups.set(key, Object.freeze(values));
  }

  get(key: string): readonly DiscoveredGroup[] {
    return this.groups.get(key) ?? [];
  }
}

function collectStaticGroups(job: DiscoveryJob, collector: DiscoveryGroupCollector): DiscoveredGroup[] {
  const groups: DiscoveredGroup[] = [];
  for (const [index] of job.fileSdConfigs.entries()) {groups.push(...collector.get(`file:${index}`));}
  for (const [index] of job.dnsSdConfigs.entries()) {groups.push(...collector.get(`dns:${index}`));}
  for (const [index] of job.httpSdConfigs.entries()) {groups.push(...collector.get(`http:${index}`));}
  for (const [index] of job.kubernetesSdConfigs.entries()) {groups.push(...collector.get(`kubernetes:${index}`));}
  for (const [index] of job.consulSdConfigs.entries()) {groups.push(...collector.get('consul:' + index));}
  return groups;
}

function collectAwsGroups(job: DiscoveryJob, collector: DiscoveryGroupCollector): DiscoveredGroup[] {
  const groups: DiscoveredGroup[] = [];
  for (const [index] of job.ec2SdConfigs.entries()) {groups.push(...collector.get(`ec2:${index}`));}
  for (const [index] of job.ecsSdConfigs.entries()) {groups.push(...collector.get(`ecs:${index}`));}
  for (const [index] of job.lightsailSdConfigs.entries()) {groups.push(...collector.get(`lightsail:${index}`));}
  for (const [index] of job.elasticacheSdConfigs.entries()) {groups.push(...collector.get(`elasticache:${index}`));}
  for (const [index] of job.mskSdConfigs.entries()) {groups.push(...collector.get(`msk:${index}`));}
  for (const [index] of job.mqSdConfigs.entries()) {groups.push(...collector.get(`mq:${index}`));}
  for (const [index] of job.rdsSdConfigs.entries()) {groups.push(...collector.get(`rds:${index}`));}
  return groups;
}

function collectCloudGroups(job: DiscoveryJob, collector: DiscoveryGroupCollector): DiscoveredGroup[] {
  const groups: DiscoveredGroup[] = [];
  for (const [index] of job.digitalOceanSdConfigs.entries()) {groups.push(...collector.get(`digitalocean:${index}`));}
  for (const [index] of job.gceSdConfigs.entries()) {groups.push(...collector.get(`gce:${index}`));}
  for (const [index] of job.azureSdConfigs.entries()) {groups.push(...collector.get(`azure:${index}`));}
  for (const [index] of job.hetznerSdConfigs.entries()) {groups.push(...collector.get(`hetzner:${index}`));}
  for (const [index] of job.ionosSdConfigs.entries()) {groups.push(...collector.get(`ionos:${index}`));}
  for (const [index] of job.vultrSdConfigs.entries()) {groups.push(...collector.get(`vultr:${index}`));}
  for (const [index] of job.linodeSdConfigs.entries()) {groups.push(...collector.get('linode:' + index));}
  for (const [index] of job.scalewaySdConfigs.entries()) {groups.push(...collector.get('scaleway:' + index));}
  for (const [index] of job.nomadSdConfigs.entries()) {groups.push(...collector.get('nomad:' + index));}
  for (const [index] of job.eurekaSdConfigs.entries()) {groups.push(...collector.get('eureka:' + index));}
  return groups;
}

export function orderedDiscoveredGroups(job: DiscoveryJob, collector: DiscoveryGroupCollector): readonly DiscoveredGroup[] {
  return [
    ...collectStaticGroups(job, collector),
    ...collectAwsGroups(job, collector),
    ...collectCloudGroups(job, collector),
  ];
}
