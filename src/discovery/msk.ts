import { isIP } from 'node:net';
import type { MskSdConfig } from '../config/index.js';
import { createAwsRuntime, validateAwsSdConfig, type AwsRuntime } from './aws.js';
import type { AwsSdkClient } from './aws-sdk-types.js';
import type { MskCluster, MskDescribeClusterResponse, MskListClustersResponse, MskListNodesResponse, MskNodeInfo, MskSdk } from './aws-msk-types.js';
import { iterateAwsPages } from './aws-pagination.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;
type ClusterWithArn = MskCluster & Readonly<{ ClusterArn: string }>;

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

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function address(host: string, port: number): string {
  return `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

function targetGroup(addressValue: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = addressValue;
  return Object.freeze({ targets: Object.freeze([addressValue]), labels: Object.freeze(labels) });
}

function clusterLabels(cluster: ClusterWithArn): Record<string, string> {
  const labels: Record<string, string> = {
    __meta_msk_cluster_name: cluster.ClusterName ?? '',
    __meta_msk_cluster_arn: cluster.ClusterArn,
    __meta_msk_cluster_state: cluster.State ?? '',
    __meta_msk_cluster_type: cluster.ClusterType ?? '',
    __meta_msk_cluster_version: cluster.CurrentVersion ?? '',
  };
  const provisioned = cluster.Provisioned;
  const software = provisioned?.CurrentBrokerSoftwareInfo;
  if (software !== undefined) {
    labels.__meta_msk_cluster_kafka_version = software.KafkaVersion ?? '';
    if (software.ConfigurationArn !== undefined) {
      labels.__meta_msk_cluster_configuration_arn = software.ConfigurationArn;
    }
    if (software.ConfigurationRevision !== undefined) {
      labels.__meta_msk_cluster_configuration_revision = String(software.ConfigurationRevision);
    }
  }
  const prometheus = provisioned?.OpenMonitoring?.Prometheus;
  if (prometheus?.JmxExporter !== undefined) {
    labels.__meta_msk_cluster_jmx_exporter_enabled = String(prometheus.JmxExporter.EnabledInBroker ?? false);
  }
  for (const [key, value] of Object.entries(cluster.Tags ?? {})) {
    labels[`__meta_msk_cluster_tag_${labelName(key)}`] = value;
  }
  return labels;
}

function nodeGroups(cluster: ClusterWithArn, nodes: readonly MskNodeInfo[], port: number): FileTargetGroup[] {
  const groups: FileTargetGroup[] = [];
  const baseLabels = clusterLabels(cluster);
  const prometheus = cluster.Provisioned?.OpenMonitoring?.Prometheus;
  for (const node of nodes) {
    const labels: Record<string, string> = {
      ...baseLabels,
      __meta_msk_node_arn: node.NodeARN ?? '',
      __meta_msk_node_added_time: node.AddedToClusterTime ?? '',
      __meta_msk_node_instance_type: node.InstanceType ?? '',
    };
    const broker = node.BrokerNodeInfo;
    if (broker !== undefined) {
      labels.__meta_msk_node_type = 'BROKER';
      labels.__meta_msk_node_attached_eni = broker.AttachedENIId ?? '';
      labels.__meta_msk_broker_id = broker.BrokerId === undefined ? '' : String(broker.BrokerId);
      labels.__meta_msk_broker_client_subnet = broker.ClientSubnet ?? '';
      labels.__meta_msk_broker_client_vpc_ip = broker.ClientVpcIpAddress ?? '';
      if (prometheus?.NodeExporter !== undefined) {
        labels.__meta_msk_broker_node_exporter_enabled = String(prometheus.NodeExporter.EnabledInBroker ?? false);
      }
      for (const [index, endpoint] of (broker.Endpoints ?? []).entries()) {
        groups.push(targetGroup(address(endpoint, port), {
          ...labels,
          __meta_msk_broker_endpoint_index: String(index),
        }));
      }
      continue;
    }
    const controller = node.ControllerNodeInfo;
    if (controller === undefined) {continue;}
    labels.__meta_msk_node_type = 'CONTROLLER';
    for (const [index, endpoint] of (controller.Endpoints ?? []).entries()) {
      groups.push(targetGroup(address(endpoint, port), {
        ...labels,
        __meta_msk_controller_endpoint_index: String(index),
      }));
    }
  }
  return groups;
}

export class MskDiscovery {
  private readonly sdk: MskSdk;
  private readonly client: AwsSdkClient;

  private constructor(
    private readonly config: MskSdConfig,
    private readonly runtime: AwsRuntime,
    sdk: MskSdk,
  ) {
    this.sdk = sdk;
    this.client = new sdk.KafkaClient({
      region: runtime.region,
      credentials: runtime.credentials,
      requestHandler: runtime.requestHandler,
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    });
  }

  static async create(config: MskSdConfig, baseDirectory: string, signal?: AbortSignal): Promise<MskDiscovery> {
    const sdk = await loadProviderPackage<MskSdk>('@aws-sdk/client-kafka', 'AWS MSK');
    const runtime = await createAwsRuntime(config, baseDirectory, signal);
    try {
      return new MskDiscovery(config, runtime, sdk);
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const clusters = this.config.clusters.length > 0
      ? await mapConcurrent(this.config.clusters, this.config.requestConcurrency, async (clusterArn) => {
        const response = await this.client.send<MskDescribeClusterResponse>(new this.sdk.DescribeClusterV2Command({ ClusterArn: clusterArn }), {
          abortSignal: requestSignal(signal),
        });
        const cluster = response.ClusterInfo;
        return cluster?.ClusterType === 'PROVISIONED' ? cluster : undefined;
      }).then((items) => items.filter((cluster): cluster is MskCluster => cluster !== undefined))
      : await this.listClusters(signal);

    const groups = await mapConcurrent(clusters, this.config.requestConcurrency, async (cluster) => {
      const clusterArn = cluster.ClusterArn;
      if (clusterArn === undefined) {return [];}
      const clusterWithArn: ClusterWithArn = { ...cluster, ClusterArn: clusterArn };
      const nodes: MskNodeInfo[] = [];
      for await (const response of iterateAwsPages(
        (nextToken) => this.client.send<MskListNodesResponse>(new this.sdk.ListNodesCommand({
          ClusterArn: clusterWithArn.ClusterArn,
          MaxResults: 100,
          ...(nextToken === undefined ? {} : { NextToken: nextToken }),
        }), { abortSignal: requestSignal(signal) }),
        (response) => response.NextToken,
        {
          continueWhile: (nextToken) => nextToken !== undefined,
          repeatedTokenError: () => new Error('MSK ListNodes returned a repeated pagination token'),
        },
      )) {
        nodes.push(...(response.NodeInfoList ?? []));
      }
      return nodeGroups(clusterWithArn, nodes, this.config.port);
    });
    return Object.freeze(groups.flat());
  }

  private async listClusters(signal: AbortSignal): Promise<MskCluster[]> {
    const clusters: MskCluster[] = [];
    for await (const response of iterateAwsPages(
      (nextToken) => this.client.send<MskListClustersResponse>(new this.sdk.ListClustersV2Command({
        ClusterTypeFilter: 'PROVISIONED',
        MaxResults: 100,
        ...(nextToken === undefined ? {} : { NextToken: nextToken }),
      }), { abortSignal: requestSignal(signal) }),
      (response) => response.NextToken,
      {
        continueWhile: (nextToken) => nextToken !== undefined,
        repeatedTokenError: () => new Error('MSK ListClustersV2 returned a repeated pagination token'),
      },
    )) {
      clusters.push(...(response.ClusterInfoList ?? []));
    }
    return clusters;
  }

  async close(): Promise<void> {
    this.client.destroy();
    await this.runtime.close();
  }
}

export async function validateMskSdConfig(config: MskSdConfig, baseDirectory: string): Promise<void> {
  await validateAwsSdConfig(config, baseDirectory);
}
