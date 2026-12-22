import { isIP } from 'node:net';
import type { ElasticacheSdConfig } from '../config/index.js';
import { createAwsRuntime, validateAwsSdConfig, type AwsRuntime } from './aws.js';
import type { AwsSdkClient } from './aws-sdk-types.js';
import type {
  CacheCluster,
  ElastiCacheClustersResponse,
  ElastiCacheSdk,
  ElastiCacheServerlessResponse,
  ElastiCacheTag,
  ElastiCacheTagsResponse,
  ServerlessCache,
} from './aws-elasticache-types.js';
import { iterateAwsPages } from './aws-pagination.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;

function requestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;
  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= values.length) {return;}
      try {
        results[index] = await operation(values[index] as T, index);
      } catch (error) {
        failed = true;
        failure = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(values.length, concurrency) }, () => worker()));
  if (failed) {throw failure;}
  return results;
}

function tagsToLabels(tags: readonly ElastiCacheTag[], prefix: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const tag of tags) {
    if (tag.Key === undefined || tag.Value === undefined) {continue;}
    result[`${prefix}${tag.Key.replace(/[^a-zA-Z0-9_]/gu, '_')}`] = tag.Value;
  }
  return result;
}

function address(host: string, port: number): string {
  return `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

function targetGroup(addressValue: string | undefined, labels: Record<string, string>): FileTargetGroup | undefined {
  if (addressValue === undefined) {return undefined;}
  labels.__address__ = addressValue;
  return Object.freeze({ targets: Object.freeze([addressValue]), labels: Object.freeze(labels) });
}

function addUsageLimitLabels(
  labels: Record<string, string>,
  usage: ServerlessCache['CacheUsageLimits'],
): void {
  if (usage?.DataStorage) {
    if (usage.DataStorage.Maximum !== undefined) {
      addServerlessLabel(labels, 'cache_usage_limit_data_storage_maximum', String(usage.DataStorage.Maximum));
      labels.__meta_elasticache_serverless_cache_cache_usage_limit_data_storagemaximum = String(usage.DataStorage.Maximum);
    }
    if (usage.DataStorage.Minimum !== undefined) {
      addServerlessLabel(labels, 'cache_usage_limit_data_storage_minimum', String(usage.DataStorage.Minimum));
      labels.__meta_elasticache_serverless_cache_cache_usage_limit_data_storageminimum = String(usage.DataStorage.Minimum);
    }
    addServerlessLabel(labels, 'cache_usage_limit_data_storage_unit', usage.DataStorage.Unit);
    if (usage.DataStorage.Unit !== undefined) {
      labels.__meta_elasticache_serverless_cache_cache_usage_limit_data_storageunit = usage.DataStorage.Unit;
    }
  }
  if (usage?.ECPUPerSecond) {
    if (usage.ECPUPerSecond.Maximum !== undefined) {
      addServerlessLabel(labels, 'cache_usage_limit_ecpu_per_second_maximum', String(usage.ECPUPerSecond.Maximum));
      addServerlessLabel(labels, 'cache_usage_limit_ecpu_per_secondmaximum',
        String(usage.ECPUPerSecond.Maximum));
    }
    if (usage.ECPUPerSecond.Minimum !== undefined) {
      addServerlessLabel(labels, 'cache_usage_limit_ecpu_per_second_minimum', String(usage.ECPUPerSecond.Minimum));
      addServerlessLabel(labels, 'cache_usage_limit_ecpu_per_secondminimum',
        String(usage.ECPUPerSecond.Minimum));
    }
  }
}

function addClusterDetails(
  cluster: CacheCluster, add: (name: string, value: string | undefined) => void,
): void {
  const logs = cluster.LogDeliveryConfigurations ?? [];
  for (const [index, entry] of logs.entries()) {
    const prefix = 'log_delivery_configuration_';
    const fields = {
      destination_type: entry.DestinationType,
      log_format: entry.LogFormat,
      log_type: entry.LogType,
      status: entry.Status,
      message: entry.Message,
      log_group: entry.DestinationDetails?.CloudWatchLogsDetails?.LogGroup,
      delivery_stream:
        entry.DestinationDetails?.KinesisFirehoseDetails?.DeliveryStream,
    };
    for (const [name, value] of Object.entries(fields)) {
      add(`${prefix}${name}_${index}`, value);
    }
  }
  const pending = cluster.PendingModifiedValues;
  if (pending) {
    const fields = {
      auth_token_status: pending.AuthTokenStatus,
      cache_node_type: pending.CacheNodeType,
      engine_version: pending.EngineVersion,
      num_cache_nodes: pending.NumCacheNodes?.toString(),
      transit_encryption_enabled: pending.TransitEncryptionEnabled?.toString(),
      transit_encryption_mode: pending.TransitEncryptionMode,
      cache_node_ids_to_remove: pending.CacheNodeIdsToRemove?.join(','),
    };
    for (const [name, value] of Object.entries(fields)) {
      if (value) {add(`pending_modified_values_${name}`, value);}
    }
  }
  for (const [index, group] of (cluster.SecurityGroups ?? []).entries()) {
    add(`security_group_membership_id_${index}`, group.SecurityGroupId);
    add(`security_group_membership_status_${index}`, group.Status);
  }
}

function addServerlessLabel(labels: Record<string, string>, name: string, value: string | undefined): void {
  if (value !== undefined) {labels[`__meta_elasticache_serverless_cache_${name}`] = value;}
}

function serverlessTarget(cache: ServerlessCache, tags: readonly ElastiCacheTag[]): FileTargetGroup | undefined {
  const labels: Record<string, string> = { __meta_elasticache_deployment_option: 'serverless' };
  const add = (name: string, value: string | undefined): void => {
    if (value !== undefined) {labels[`__meta_elasticache_serverless_cache_${name}`] = value;}
  };
  add('arn', cache.ARN);
  add('name', cache.ServerlessCacheName);
  add('status', cache.Status);
  add('engine', cache.Engine);
  add('full_engine_version', cache.FullEngineVersion);
  add('major_engine_version', cache.MajorEngineVersion);
  add('description', cache.Description);
  if (cache.CreateTime) {add('create_time', cache.CreateTime.toISOString());}
  add('kms_key_id', cache.KmsKeyId);
  add('user_group_id', cache.UserGroupId);
  add('daily_snapshot_time', cache.DailySnapshotTime);
  if (cache.SnapshotRetentionLimit !== undefined) {add('snapshot_retention_limit', String(cache.SnapshotRetentionLimit));}
  if (cache.Endpoint?.Address) {add('endpoint_address', cache.Endpoint.Address);}
  if (cache.Endpoint?.Port !== undefined) {add('endpoint_port', String(cache.Endpoint.Port));}
  if (cache.ReaderEndpoint?.Address) {add('reader_endpoint_address', cache.ReaderEndpoint.Address);}
  if (cache.ReaderEndpoint?.Port !== undefined) {add('reader_endpoint_port', String(cache.ReaderEndpoint.Port));}
  if (cache.ReaderEndpoint?.Address) {add('reader_address', cache.ReaderEndpoint.Address);}
  if (cache.ReaderEndpoint?.Port !== undefined) {add('reader_port', String(cache.ReaderEndpoint.Port));}
  for (const [index, groupId] of (cache.SecurityGroupIds ?? []).entries()) {
    add(`security_group_id_${index}`, groupId);
  }
  for (const [index, subnetId] of (cache.SubnetIds ?? []).entries()) {add(`subnet_id_${index}`, subnetId);}
  addUsageLimitLabels(labels, cache.CacheUsageLimits);
  Object.assign(labels, tagsToLabels(tags, '__meta_elasticache_serverless_cache_tag_'));
  const endpoint = cache.Endpoint;
  return targetGroup(endpoint?.Address && endpoint.Port !== undefined ? address(endpoint.Address, endpoint.Port) : undefined, labels);
}

function cacheClusterTargets(cluster: CacheCluster, tags: readonly ElastiCacheTag[]): FileTargetGroup[] {
  const common: Record<string, string> = { __meta_elasticache_deployment_option: 'node' };
  const add = (name: string, value: string | undefined): void => {
    if (value !== undefined) {common[`__meta_elasticache_cache_cluster_${name}`] = value;}
  };
  add('arn', cluster.ARN);
  add('at_rest_encryption_enabled', cluster.AtRestEncryptionEnabled === undefined ? undefined : String(cluster.AtRestEncryptionEnabled));
  add('auth_token_enabled', cluster.AuthTokenEnabled === undefined ? undefined : String(cluster.AuthTokenEnabled));
  if (cluster.AuthTokenLastModifiedDate) {add('auth_token_last_modified', cluster.AuthTokenLastModifiedDate.toISOString());}
  add('auto_minor_version_upgrade', cluster.AutoMinorVersionUpgrade === undefined ? undefined : String(cluster.AutoMinorVersionUpgrade));
  if (cluster.CacheClusterCreateTime) {add('cache_cluster_create_time', cluster.CacheClusterCreateTime.toISOString());}
  add('cache_cluster_id', cluster.CacheClusterId);
  add('cache_cluster_status', cluster.CacheClusterStatus);
  add('cache_node_type', cluster.CacheNodeType);
  add('cache_parameter_group', cluster.CacheParameterGroup?.CacheParameterGroupName);
  add('cache_subnet_group_name', cluster.CacheSubnetGroupName);
  add('client_download_landing_page', cluster.ClientDownloadLandingPage);
  add('configuration_endpoint_address', cluster.ConfigurationEndpoint?.Address);
  if (cluster.ConfigurationEndpoint?.Port !== undefined) {add('configuration_endpoint_port', String(cluster.ConfigurationEndpoint.Port));}
  add('engine', cluster.Engine);
  add('engine_version', cluster.EngineVersion);
  add('ip_discovery', cluster.IpDiscovery);
  add('network_type', cluster.NetworkType);
  add('notification_topic_arn', cluster.NotificationConfiguration?.TopicArn);
  add('notification_topic_status', cluster.NotificationConfiguration?.TopicStatus);
  if (cluster.NumCacheNodes !== undefined) {add('num_cache_nodes', String(cluster.NumCacheNodes));}
  add('preferred_availability_zone', cluster.PreferredAvailabilityZone);
  add('preferred_maintenance_window', cluster.PreferredMaintenanceWindow);
  add('preferred_outpost_arn', cluster.PreferredOutpostArn);
  add('replication_group_id', cluster.ReplicationGroupId);
  add('replication_group_log_delivery_enabled', cluster.ReplicationGroupLogDeliveryEnabled === undefined
    ? undefined
    : String(cluster.ReplicationGroupLogDeliveryEnabled));
  if (cluster.SnapshotRetentionLimit !== undefined) {add('snapshot_retention_limit', String(cluster.SnapshotRetentionLimit));}
  add('snapshot_window', cluster.SnapshotWindow);
  add('transit_encryption_enabled', cluster.TransitEncryptionEnabled === undefined
    ? undefined
    : String(cluster.TransitEncryptionEnabled));
  add('transit_encryption_mode', cluster.TransitEncryptionMode);
  addClusterDetails(cluster, add);
  Object.assign(common, tagsToLabels(tags, '__meta_elasticache_cache_cluster_tag_'));

  return (cluster.CacheNodes ?? []).flatMap((node) => {
    const labels = { ...common };
    const nodeAdd = (name: string, value: string | undefined): void => {
      if (value !== undefined) {labels[`__meta_elasticache_cache_cluster_node_${name}`] = value;}
    };
    nodeAdd('id', node.CacheNodeId);
    nodeAdd('status', node.CacheNodeStatus);
    if (node.CacheNodeCreateTime) {nodeAdd('create_time', node.CacheNodeCreateTime.toISOString());}
    nodeAdd('availability_zone', node.CustomerAvailabilityZone);
    nodeAdd('customer_outpost_arn', node.CustomerOutpostArn);
    nodeAdd('source_cache_node_id', node.SourceCacheNodeId);
    nodeAdd('parameter_group_status', node.ParameterGroupStatus);
    nodeAdd('endpoint_address', node.Endpoint?.Address);
    if (node.Endpoint?.Port !== undefined) {nodeAdd('endpoint_port', String(node.Endpoint.Port));}
    if (!node.Endpoint?.Address || node.Endpoint.Port === undefined) {return [];}
    return [targetGroup(address(node.Endpoint.Address, node.Endpoint.Port), labels)!];
  });
}

function selectedCacheIds(values: readonly string[]): Readonly<{ serverless: readonly string[]; clusters: readonly string[] }> {
  const serverless: string[] = [];
  const clusters: string[] = [];
  for (const value of values) {
    if (!value) {continue;}
    if (!value.startsWith('arn:')) {
      clusters.push(value);
      continue;
    }
    const parts = value.split(':');
    if (parts.length < 7) {continue;}
    if (parts[5] === 'serverlesscache') {serverless.push(parts[6] as string);}
    else if (parts[5] === 'replicationgroup' || parts[5] === 'cachecluster') {clusters.push(parts[6] as string);}
  }
  return { serverless, clusters };
}

export class ElasticacheDiscovery {
  private readonly sdk: ElastiCacheSdk;
  private readonly client: AwsSdkClient;

  private constructor(
    private readonly config: ElasticacheSdConfig,
    private readonly runtime: AwsRuntime,
    sdk: ElastiCacheSdk,
  ) {
    this.sdk = sdk;
    this.client = new sdk.ElastiCacheClient({
      region: runtime.region,
      credentials: runtime.credentials,
      requestHandler: runtime.requestHandler,
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    });
  }

  static async create(config: ElasticacheSdConfig, baseDirectory: string, signal?: AbortSignal): Promise<ElasticacheDiscovery> {
    const sdk = await loadProviderPackage<ElastiCacheSdk>('@aws-sdk/client-elasticache', 'AWS ElastiCache');
    const runtime = await createAwsRuntime(config, baseDirectory, signal);
    try {
      return new ElasticacheDiscovery(config, runtime, sdk);
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const selected = selectedCacheIds(this.config.clusters);
    const [caches, clusters] = await Promise.all([
      this.describeServerlessCaches(selected.serverless, signal),
      this.describeCacheClusters(selected.clusters, signal),
    ]);
    const resources = [
      ...caches.flatMap((cache) => cache.ARN ? [cache.ARN] : []),
      ...clusters.flatMap((cluster) => cluster.ARN ? [cluster.ARN] : []),
    ];
    const tags = await this.listTags(resources, signal);
    return Object.freeze([
      ...caches.flatMap((cache) => {
        const group = serverlessTarget(cache, tags.get(cache.ARN ?? '') ?? []);
        return group === undefined ? [] : [group];
      }),
      ...clusters.flatMap((cluster) => cacheClusterTargets(cluster, tags.get(cluster.ARN ?? '') ?? [])),
    ]);
  }

  async close(): Promise<void> {
    this.client.destroy();
    await this.runtime.close();
  }

  private async describeServerlessCaches(names: readonly string[], signal: AbortSignal): Promise<ServerlessCache[]> {
    if (names.length > 0) {
      const results = await mapConcurrent(names, this.config.requestConcurrency, async (name) => {
        const response = await this.client.send<ElastiCacheServerlessResponse>(new this.sdk.DescribeServerlessCachesCommand({
          ServerlessCacheName: name,
          MaxResults: 50,
        }), { abortSignal: requestSignal(signal) });
        return response.ServerlessCaches ?? [];
      });
      return results.flat();
    }
    const caches: ServerlessCache[] = [];
    for await (const response of iterateAwsPages(
      (nextToken) => this.client.send<ElastiCacheServerlessResponse>(new this.sdk.DescribeServerlessCachesCommand({
        MaxResults: 50,
        ...(nextToken === undefined ? {} : { NextToken: nextToken }),
      }), { abortSignal: requestSignal(signal) }),
      (response) => response.NextToken,
      {
        continueWhile: (nextToken) => Boolean(nextToken),
        signal,
        repeatedTokenError: () => new Error('ElastiCache DescribeServerlessCaches returned a repeated token'),
      },
    )) {
      caches.push(...(response.ServerlessCaches ?? []));
    }
    return caches;
  }

  private async describeCacheClusters(ids: readonly string[], signal: AbortSignal): Promise<CacheCluster[]> {
    if (ids.length > 0) {
      const results = await mapConcurrent(ids, this.config.requestConcurrency, async (id) => {
        const response = await this.client.send<ElastiCacheClustersResponse>(new this.sdk.DescribeCacheClustersCommand({
          CacheClusterId: id,
          MaxRecords: 100,
          ShowCacheNodeInfo: true,
        }), { abortSignal: requestSignal(signal) });
        return response.CacheClusters ?? [];
      });
      return results.flat();
    }
    const clusters: CacheCluster[] = [];
    for await (const response of iterateAwsPages(
      (marker) => this.client.send<ElastiCacheClustersResponse>(new this.sdk.DescribeCacheClustersCommand({
        MaxRecords: 100,
        ShowCacheNodeInfo: true,
        ...(marker === undefined ? {} : { Marker: marker }),
      }), { abortSignal: requestSignal(signal) }),
      (response) => response.Marker,
      {
        continueWhile: (marker) => Boolean(marker),
        signal,
        repeatedTokenError: () => new Error('ElastiCache DescribeCacheClusters returned a repeated marker'),
      },
    )) {
      clusters.push(...(response.CacheClusters ?? []));
    }
    return clusters;
  }

  private async listTags(resources: readonly string[], signal: AbortSignal): Promise<Map<string, readonly ElastiCacheTag[]>> {
    const unique = [...new Set(resources)];
    const results = await mapConcurrent(unique, this.config.requestConcurrency, async (resource) => {
      const response = await this.client.send<ElastiCacheTagsResponse>(new this.sdk.ListTagsForResourceCommand({ ResourceName: resource }), {
        abortSignal: requestSignal(signal),
      });
      return response.TagList ?? [];
    });
    return new Map(unique.map((resource, index) => [resource, results[index]!]));
  }
}

export async function validateElasticacheSdConfig(config: ElasticacheSdConfig, baseDirectory: string): Promise<void> {
  await validateAwsSdConfig(config, baseDirectory);
}
