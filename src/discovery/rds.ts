import { isIP } from 'node:net';
import type { RdsSdConfig } from '../config/index.js';
import { createAwsRuntime, validateAwsSdConfig, type AwsRuntime } from './aws.js';
import type { AwsSdkClient } from './aws-sdk-types.js';
import type { DBCluster, DBInstance, RdsDescribeClustersResponse, RdsDescribeInstancesResponse, RdsFilter, RdsSdk } from './aws-rds-types.js';
import { iterateAwsPages } from './aws-pagination.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;

const clusterScalarFields = Object.freeze([
  'ActivityStreamKinesisStreamName', 'ActivityStreamKmsKeyId', 'ActivityStreamMode', 'ActivityStreamStatus',
  'AllocatedStorage', 'AutoMinorVersionUpgrade', 'AutomaticRestartTime', 'AwsBackupRecoveryPointArn',
  'BacktrackConsumedChangeRecords', 'BacktrackWindow', 'BackupRetentionPeriod', 'Capacity', 'CharacterSetName',
  'CloneGroupId', 'ClusterCreateTime', 'ClusterScalabilityType', 'CopyTagsToSnapshot', 'CrossAccountClone',
  'DBClusterArn', 'DBClusterIdentifier', 'DBClusterInstanceClass', 'DBClusterParameterGroup', 'DBSubnetGroup',
  'DBSystemId', 'DatabaseInsightsMode', 'DatabaseName', 'DbClusterResourceId', 'DeletionProtection',
  'EarliestBacktrackTime', 'EarliestRestorableTime', 'Endpoint', 'Engine', 'EngineLifecycleSupport', 'EngineMode',
  'EngineVersion', 'GlobalClusterIdentifier', 'GlobalWriteForwardingRequested', 'GlobalWriteForwardingStatus',
  'HostedZoneId', 'HttpEndpointEnabled', 'IAMDatabaseAuthenticationEnabled',
  'IOOptimizedNextAllowedModificationTime', 'Iops', 'KmsKeyId', 'LatestRestorableTime',
  'LocalWriteForwardingStatus', 'MasterUsername', 'MonitoringInterval', 'MonitoringRoleArn', 'MultiAZ',
  'NetworkType', 'PercentProgress', 'PerformanceInsightsEnabled', 'PerformanceInsightsKMSKeyId',
  'PerformanceInsightsRetentionPeriod', 'Port', 'PreferredBackupWindow', 'PreferredMaintenanceWindow',
  'PubliclyAccessible', 'ReaderEndpoint', 'ReplicationSourceIdentifier', 'ServerlessV2PlatformVersion', 'Status',
  'StorageEncrypted', 'StorageEncryptionType', 'StorageThroughput', 'StorageType', 'UpgradeRolloutOrder',
] as const satisfies readonly (keyof DBCluster & string)[]);

const instanceScalarFields = Object.freeze([
  'ActivityStreamEngineNativeAuditFieldsIncluded', 'ActivityStreamKinesisStreamName', 'ActivityStreamKmsKeyId',
  'ActivityStreamMode', 'ActivityStreamPolicyStatus', 'ActivityStreamStatus', 'AllocatedStorage',
  'AutoMinorVersionUpgrade', 'AutomaticRestartTime', 'AutomationMode', 'AvailabilityZone',
  'AwsBackupRecoveryPointArn', 'BackupRetentionPeriod', 'BackupTarget', 'CACertificateIdentifier',
  'CharacterSetName', 'CopyTagsToSnapshot', 'CustomIamInstanceProfile', 'CustomerOwnedIpEnabled',
  'DBClusterIdentifier', 'DBInstanceArn', 'DBInstanceClass', 'DBInstanceIdentifier', 'DBInstanceStatus', 'DBName',
  'DbInstancePort', 'DbiResourceId', 'DedicatedLogVolume', 'DeletionProtection', 'Engine',
  'EngineLifecycleSupport', 'EngineVersion', 'EnhancedMonitoringResourceArn', 'IAMDatabaseAuthenticationEnabled',
  'InstanceCreateTime', 'Iops', 'IsStorageConfigUpgradeAvailable', 'KmsKeyId', 'LatestRestorableTime',
  'LicenseModel', 'MasterUsername', 'MaxAllocatedStorage', 'MonitoringInterval', 'MonitoringRoleArn', 'MultiAZ',
  'MultiTenant', 'NcharCharacterSetName', 'NetworkType', 'PercentProgress', 'PerformanceInsightsEnabled',
  'PerformanceInsightsKMSKeyId', 'PerformanceInsightsRetentionPeriod', 'PreferredBackupWindow',
  'PreferredMaintenanceWindow', 'PromotionTier', 'PubliclyAccessible', 'ReadReplicaSourceDBClusterIdentifier',
  'ReadReplicaSourceDBInstanceIdentifier', 'ReplicaMode', 'ResumeFullAutomationModeTime',
  'SecondaryAvailabilityZone', 'StorageEncrypted', 'StorageEncryptionType', 'StorageThroughput', 'StorageType',
  'StorageVolumeStatus', 'TdeCredentialArn', 'Timezone', 'UpgradeRolloutOrder', 'DBSystemId',
  'DatabaseInsightsMode',
] as const satisfies readonly (keyof DBInstance & string)[]);

const clusterLabelOverrides: Readonly<Record<string, string>> = Object.freeze({
  DBClusterArn: 'arn',
  DBClusterIdentifier: 'identifier',
  DBClusterInstanceClass: 'instance_class',
  DBClusterParameterGroup: 'parameter_group',
  DBSubnetGroup: 'subnet_group',
  DbClusterResourceId: 'resource_id',
});

const instanceLabelOverrides: Readonly<Record<string, string>> = Object.freeze({
  DBClusterIdentifier: 'db_cluster_identifier',
  DBInstanceArn: 'arn',
  DBInstanceClass: 'class',
  DBInstanceIdentifier: 'identifier',
  DBInstanceStatus: 'status',
  DbInstancePort: 'port',
  DbiResourceId: 'resource_id',
});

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

function snakeCase(value: string): string {
  return value
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .toLowerCase();
}

function formatValue(value: unknown): string | undefined {
  if (value instanceof Date) {return value.toISOString().replace(/\.\d{3}Z$/u, 'Z');}
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return undefined;
}

function addScalarLabels(
  labels: Record<string, string>,
  prefix: string,
  value: object,
  fields: readonly string[],
  overrides: Readonly<Record<string, string>>,
): void {
  const record = value as Record<string, unknown>;
  for (const field of fields) {
    const formatted = formatValue(record[field]);
    if (formatted === undefined) {continue;}
    labels[`${prefix}${overrides[field] ?? snakeCase(field)}`] = formatted;
  }
}

function addTags(labels: Record<string, string>, prefix: string, tags: DBCluster['TagList'] | DBInstance['TagList']): void {
  for (const tag of tags ?? []) {
    if (tag.Key === undefined || tag.Value === undefined) {continue;}
    labels[`${prefix}${tag.Key.replace(/[^a-zA-Z0-9_]/gu, '_')}`] = tag.Value;
  }
}

function address(host: string, port: number): string {
  return `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

function instanceTarget(
  cluster: DBCluster,
  instance: DBInstance,
  writerMap: ReadonlyMap<string, boolean>,
  port: number,
): FileTargetGroup | undefined {
  const endpoint = instance.Endpoint;
  if (endpoint?.Address === undefined || endpoint.Port === undefined) {return undefined;}
  const labels: Record<string, string> = {};
  addScalarLabels(labels, '__meta_rds_cluster_', cluster, clusterScalarFields, clusterLabelOverrides);
  addTags(labels, '__meta_rds_cluster_tag_', cluster.TagList);
  addScalarLabels(labels, '__meta_rds_instance_', instance, instanceScalarFields, instanceLabelOverrides);
  if (instance.DBInstanceIdentifier !== undefined) {
    const isWriter = writerMap.get(instance.DBInstanceIdentifier);
    if (isWriter !== undefined) {labels.__meta_rds_instance_is_cluster_writer = String(isWriter);}
  }
  labels.__meta_rds_instance_endpoint_address = endpoint.Address;
  if (endpoint.HostedZoneId !== undefined) {labels.__meta_rds_instance_endpoint_hosted_zone_id = endpoint.HostedZoneId;}
  labels.__meta_rds_instance_endpoint_port = String(endpoint.Port);
  const listener = instance.ListenerEndpoint;
  if (listener?.Address !== undefined) {labels.__meta_rds_instance_listener_endpoint_address = listener.Address;}
  if (listener?.HostedZoneId !== undefined) {labels.__meta_rds_instance_listener_endpoint_hosted_zone_id = listener.HostedZoneId;}
  if (listener?.Port !== undefined) {labels.__meta_rds_instance_listener_endpoint_port = String(listener.Port);}
  const subnetGroup = instance.DBSubnetGroup?.DBSubnetGroupName;
  if (subnetGroup !== undefined) {labels.__meta_rds_instance_subnet_group = subnetGroup;}
  addTags(labels, '__meta_rds_instance_tag_', instance.TagList);
  const targetAddress = address(endpoint.Address, port);
  labels.__address__ = targetAddress;
  return Object.freeze({ targets: Object.freeze([targetAddress]), labels: Object.freeze(labels) });
}

export class RdsDiscovery {
  private readonly sdk: RdsSdk;
  private readonly client: AwsSdkClient;

  private constructor(
    private readonly config: RdsSdConfig,
    private readonly runtime: AwsRuntime,
    sdk: RdsSdk,
  ) {
    this.sdk = sdk;
    this.client = new sdk.RDSClient({
      region: runtime.region,
      credentials: runtime.credentials,
      requestHandler: runtime.requestHandler,
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    });
  }

  static async create(config: RdsSdConfig, baseDirectory: string, signal?: AbortSignal): Promise<RdsDiscovery> {
    const sdk = await loadProviderPackage<RdsSdk>('@aws-sdk/client-rds', 'AWS RDS');
    const runtime = await createAwsRuntime(config, baseDirectory, signal);
    try {
      return new RdsDiscovery(config, runtime, sdk);
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const clusters = this.config.clusters.length === 0
      ? await this.listClusters(signal)
      : (await mapConcurrent(this.config.clusters, this.config.requestConcurrency, async (clusterIdentifier) => {
        const clustersForIdentifier: DBCluster[] = [];
        for await (const response of iterateAwsPages(
          (marker) => this.client.send<RdsDescribeClustersResponse>(new this.sdk.DescribeDBClustersCommand({
            DBClusterIdentifier: clusterIdentifier,
            MaxRecords: 100,
            ...(marker === undefined ? {} : { Marker: marker }),
          }), { abortSignal: requestSignal(signal) }),
          (response) => response.Marker,
          {
            continueWhile: (marker) => marker !== undefined,
            repeatedTokenError: () => new Error(`RDS DescribeDBClusters returned a repeated marker for ${clusterIdentifier}`),
          },
        )) {
          clustersForIdentifier.push(...(response.DBClusters ?? []));
        }
        if (clustersForIdentifier.length === 0) {
          throw new Error(`No RDS DB cluster found for ${clusterIdentifier}`);
        }
        return clustersForIdentifier;
      })).flat();

    const groups = await mapConcurrent(clusters, this.config.requestConcurrency, async (cluster) => {
      const clusterArn = cluster.DBClusterArn;
      if (clusterArn === undefined) {return [];}
      const filters: RdsFilter[] = [
        { Name: 'db-cluster-id', Values: [clusterArn] },
        ...this.config.filters.map(({ name, values }) => ({ Name: name, Values: [...values] })),
      ];
      const instances: DBInstance[] = [];
      for await (const response of iterateAwsPages(
        (marker) => this.client.send<RdsDescribeInstancesResponse>(new this.sdk.DescribeDBInstancesCommand({
          Filters: filters,
          MaxRecords: 100,
          ...(marker === undefined ? {} : { Marker: marker }),
        }), { abortSignal: requestSignal(signal) }),
        (response) => response.Marker,
        {
          continueWhile: (marker) => marker !== undefined,
          repeatedTokenError: () => new Error(`RDS DescribeDBInstances returned a repeated marker for ${cluster.DBClusterIdentifier ?? 'cluster'}`),
        },
      )) {
        instances.push(...(response.DBInstances ?? []));
      }

      const writerMap = new Map<string, boolean>();
      for (const member of cluster.DBClusterMembers ?? []) {
        if (member.DBInstanceIdentifier !== undefined && member.IsClusterWriter !== undefined) {
          writerMap.set(member.DBInstanceIdentifier, member.IsClusterWriter);
        }
      }
      return instances.flatMap((instance) => {
        const group = instanceTarget(cluster, instance, writerMap, this.config.port);
        return group === undefined ? [] : [group];
      });
    });
    return Object.freeze(groups.flat());
  }

  private async listClusters(signal: AbortSignal): Promise<DBCluster[]> {
    const clusters: DBCluster[] = [];
    for await (const response of iterateAwsPages(
      (marker) => this.client.send<RdsDescribeClustersResponse>(new this.sdk.DescribeDBClustersCommand({
        MaxRecords: 100,
        ...(marker === undefined ? {} : { Marker: marker }),
      }), { abortSignal: requestSignal(signal) }),
      (response) => response.Marker,
      {
        continueWhile: (marker) => marker !== undefined,
        repeatedTokenError: () => new Error('RDS DescribeDBClusters returned a repeated marker'),
      },
    )) {
      clusters.push(...(response.DBClusters ?? []));
    }
    return clusters;
  }

  async close(): Promise<void> {
    this.client.destroy();
    await this.runtime.close();
  }
}

export async function validateRdsSdConfig(config: RdsSdConfig, baseDirectory: string): Promise<void> {
  await validateAwsSdConfig(config, baseDirectory);
}
