import { isIP } from 'node:net';
import type { EcsSdConfig } from '../config/index.js';
import { createAwsRuntime, validateAwsSdConfig, type AwsRuntime } from './aws.js';
import type { AwsSdkClient } from './aws-sdk-types.js';
import type { Ec2Tag } from './aws-ec2-types.js';
import type {
  Ec2DescribeInstancesForEcsResponse,
  Ec2DescribeNetworkInterfacesResponse,
  EcsCluster,
  EcsDescribeClustersResponse,
  EcsDescribeContainerInstancesResponse,
  EcsDescribeServicesResponse,
  EcsDescribeTasksResponse,
  EcsEc2Sdk,
  EcsListClustersResponse,
  EcsListServicesResponse,
  EcsListTasksResponse,
  EcsSdk,
  EcsService,
  EcsTask,
} from './aws-ecs-types.js';
import { iterateAwsPages } from './aws-pagination.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;

type Ec2InstanceInfo = Readonly<{
  privateIp: string;
  publicIp: string;
  subnetId: string;
  instanceType: string;
  tags: ReadonlyMap<string, string>;
}>;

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
      const index = nextIndex;
      nextIndex += 1;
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

function batches<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {result.push(values.slice(index, index + size));}
  return result;
}

function tagEntries(tags: readonly Readonly<{ key?: string | undefined; value?: string | undefined }>[]): readonly (readonly [string, string])[] {
  return tags.flatMap((tag) => tag.key === undefined || tag.value === undefined
    ? []
    : [[tag.key, tag.value] as const]);
}

function ec2TagEntries(tags: readonly Ec2Tag[]): readonly (readonly [string, string])[] {
  return tags.flatMap((tag) => tag.Key === undefined || tag.Value === undefined
    ? []
    : [[tag.Key, tag.Value] as const]);
}

function sanitizeLabelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function targetAddress(ip: string, port: number): string {
  return isIP(ip) === 6 ? `[${ip}]:${port}` : `${ip}:${port}`;
}

function ec2InstanceInfo(instance: import('./aws-ec2-types.js').Ec2Instance): Ec2InstanceInfo | undefined {
  if (instance.InstanceId === undefined || instance.PrivateIpAddress === undefined) {return undefined;}
  return Object.freeze({
    privateIp: instance.PrivateIpAddress,
    publicIp: instance.PublicIpAddress ?? '',
    subnetId: instance.SubnetId ?? '',
    instanceType: instance.InstanceType ?? '',
    tags: new Map(ec2TagEntries(instance.Tags ?? [])),
  });
}

function networkInterfaceId(task: EcsTask): string | undefined {
  const attachment = task.attachments?.find((candidate) => candidate.type === 'ElasticNetworkInterface');
  return attachment?.details?.find((detail) => detail.name === 'networkInterfaceId')?.value;
}

type TaskNetworkInfo = Readonly<{
  ipAddress: string;
  subnetId: string;
  publicIp: string;
  networkMode: string;
  ec2InstanceId: string;
  ec2Host: Ec2InstanceInfo | undefined;
}>;

function taskNetworkInfo(
  task: EcsTask,
  containerInstances: ReadonlyMap<string, string>,
  ec2Instances: ReadonlyMap<string, Ec2InstanceInfo>,
  eniPublicIps: ReadonlyMap<string, string>,
): TaskNetworkInfo {
  const attachment = task.attachments?.find((candidate) => candidate.type === 'ElasticNetworkInterface');
  let ipAddress = '';
  let subnetId = '';
  let publicIp = '';
  let networkMode = '';
  let ec2InstanceId = '';
  let ec2Host: Ec2InstanceInfo | undefined;

  if (attachment) {
    networkMode = 'awsvpc';
    for (const detail of attachment.details ?? []) {
      if (detail.name === 'privateIPv4Address' && detail.value) {ipAddress = detail.value;}
      if (detail.name === 'subnetId' && detail.value) {subnetId = detail.value;}
      if (detail.name === 'networkInterfaceId' && detail.value) {publicIp = eniPublicIps.get(detail.value) ?? '';}
    }
  } else if (task.containerInstanceArn) {
    networkMode = 'bridge';
    ec2InstanceId = containerInstances.get(task.containerInstanceArn) ?? '';
    ec2Host = ec2Instances.get(ec2InstanceId);
    if (ec2Host) {
      ipAddress = ec2Host.privateIp;
      publicIp = ec2Host.publicIp;
      subnetId = ec2Host.subnetId;
    }
  }

  if (networkMode === 'awsvpc' && task.containerInstanceArn) {
    ec2InstanceId = containerInstances.get(task.containerInstanceArn) ?? '';
    ec2Host = ec2Instances.get(ec2InstanceId);
  }
  return { ipAddress, subnetId, publicIp, networkMode, ec2InstanceId, ec2Host };
}

function addTagLabels(
  labels: Record<string, string>,
  prefix: string,
  tags: readonly (readonly [string, string])[],
): void {
  for (const [key, value] of tags) {labels[`__meta_ecs_tag_${prefix}${sanitizeLabelName(key)}`] = value;}
}

function addServiceLabels(
  task: EcsTask,
  services: ReadonlyMap<string, EcsService>,
  labels: Record<string, string>,
  add: (name: string, value: string | undefined) => void,
): void {
  if (!task.group?.startsWith('service:')) {return;}
  const service = services.get(task.group.slice('service:'.length));
  if (service?.serviceName !== undefined) {add('service', service.serviceName);}
  if (service?.serviceArn !== undefined) {add('service_arn', service.serviceArn);}
  if (service?.status !== undefined) {add('service_status', service.status);}
  addTagLabels(labels, 'service_', tagEntries(service?.tags ?? []));
}

function taskTargetGroup(
  task: EcsTask,
  cluster: EcsCluster,
  services: ReadonlyMap<string, EcsService>,
  containerInstances: ReadonlyMap<string, string>,
  ec2Instances: ReadonlyMap<string, Ec2InstanceInfo>,
  eniPublicIps: ReadonlyMap<string, string>,
  region: string,
  port: number,
): FileTargetGroup | undefined {
  const { ipAddress, subnetId, publicIp, networkMode, ec2InstanceId, ec2Host } = taskNetworkInfo(
    task,
    containerInstances,
    ec2Instances,
    eniPublicIps,
  );
  if (!ipAddress) {return undefined;}

  const labels: Record<string, string> = {
    __address__: targetAddress(ipAddress, port),
    __meta_ecs_ip_address: ipAddress,
    __meta_ecs_region: region,
    __meta_ecs_launch_type: task.launchType ?? '',
    __meta_ecs_health_status: task.healthStatus ?? '',
    __meta_ecs_network_mode: networkMode,
  };
  const add = (name: string, value: string | undefined): void => {
    if (value !== undefined) {labels[`__meta_ecs_${name}`] = value;}
  };
  add('cluster_arn', cluster.clusterArn);
  add('cluster', cluster.clusterName);
  add('task_group', task.group);
  add('task_arn', task.taskArn);
  add('task_definition', task.taskDefinitionArn);
  add('availability_zone', task.availabilityZone);
  add('desired_status', task.desiredStatus);
  add('last_status', task.lastStatus);
  if (subnetId) {add('subnet_id', subnetId);}
  add('container_instance_arn', task.containerInstanceArn);
  if (ec2InstanceId) {add('ec2_instance_id', ec2InstanceId);}
  if (ec2Host?.instanceType) {add('ec2_instance_type', ec2Host.instanceType);}
  if (ec2Host?.privateIp) {add('ec2_instance_private_ip', ec2Host.privateIp);}
  if (ec2Host?.publicIp) {add('ec2_instance_public_ip', ec2Host.publicIp);}
  if (publicIp) {add('public_ip', publicIp);}
  add('platform_family', task.platformFamily);
  add('platform_version', task.platformVersion);

  addTagLabels(labels, 'cluster_', tagEntries(cluster.tags ?? []));
  addServiceLabels(task, services, labels, add);
  addTagLabels(labels, 'task_', tagEntries(task.tags ?? []));
  addTagLabels(labels, 'ec2_', [...(ec2Host?.tags ?? [])]);

  return Object.freeze({ targets: Object.freeze([labels.__address__ as string]), labels: Object.freeze(labels) });
}

export class EcsDiscovery {
  private readonly ecsSdk: EcsSdk;
  private readonly ec2Sdk: EcsEc2Sdk;
  private readonly ecsClient: AwsSdkClient;
  private readonly ec2Client: AwsSdkClient;

  private constructor(
    private readonly config: EcsSdConfig,
    private readonly runtime: AwsRuntime,
    ecsSdk: EcsSdk,
    ec2Sdk: EcsEc2Sdk,
  ) {
    this.ecsSdk = ecsSdk;
    this.ec2Sdk = ec2Sdk;
    const common = {
      region: runtime.region,
      credentials: runtime.credentials,
      requestHandler: runtime.requestHandler,
    };
    this.ecsClient = new ecsSdk.ECSClient({
      ...common,
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    });
    this.ec2Client = new ec2Sdk.EC2Client(common);
  }

  static async create(config: EcsSdConfig, baseDirectory: string, signal?: AbortSignal): Promise<EcsDiscovery> {
    const [ecsSdk, ec2Sdk] = await Promise.all([
      loadProviderPackage<EcsSdk>('@aws-sdk/client-ecs', 'AWS ECS'),
      loadProviderPackage<EcsEc2Sdk>('@aws-sdk/client-ec2', 'AWS ECS'),
    ]);
    const runtime = await createAwsRuntime(config, baseDirectory, signal);
    try {
      return new EcsDiscovery(config, runtime, ecsSdk, ec2Sdk);
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const clusters = this.config.clusters.length > 0
      ? [...this.config.clusters]
      : await this.listClusters(signal);
    if (clusters.length === 0) {return Object.freeze([]);}

    const [clusterMap, serviceArnsByCluster, taskArnsByCluster] = await Promise.all([
      this.describeClusters(clusters, signal),
      this.listServices(clusters, signal),
      this.listTasks(clusters, signal),
    ]);
    const clusterEntries = [...taskArnsByCluster.entries()];
    const targetGroups = await mapConcurrent(
      clusterEntries,
      this.config.requestConcurrency,
      async ([clusterArn, taskArns]) => {
        if (taskArns.length === 0) {return [] as FileTargetGroup[];}
        const cluster = clusterMap.get(clusterArn) ?? { clusterArn };
        const [services, tasks] = await Promise.all([
          this.describeServices(clusterArn, serviceArnsByCluster.get(clusterArn)!, signal),
          this.describeTasks(clusterArn, taskArns, signal),
        ]);
        const [containerInstances, eniPublicIps] = await Promise.all([
          this.describeContainerInstances(clusterArn, tasks, signal),
          this.describeNetworkInterfaces(tasks, signal),
        ]);
        const instanceIds = [...new Set(containerInstances.values())];
        const ec2Instances = await this.describeEc2Instances(instanceIds, signal);
        return tasks.flatMap((task) => {
          const group = taskTargetGroup(
            task,
            cluster,
            services,
            containerInstances,
            ec2Instances,
            eniPublicIps,
            this.runtime.region,
            this.config.port,
          );
          return group === undefined ? [] : [group];
        });
      },
    );
    return Object.freeze(targetGroups.flat());
  }

  async close(): Promise<void> {
    this.ecsClient.destroy();
    this.ec2Client.destroy();
    await this.runtime.close();
  }

  private async listClusters(signal: AbortSignal): Promise<string[]> {
    const clusters: string[] = [];
    for await (const response of iterateAwsPages(
      (nextToken) => this.ecsClient.send<EcsListClustersResponse>(new this.ecsSdk.ListClustersCommand({
        ...(nextToken === undefined ? {} : { nextToken }),
        maxResults: 100,
      }), { abortSignal: requestSignal(signal) }),
      (response) => response.nextToken,
      {
        continueWhile: (nextToken) => Boolean(nextToken),
        signal,
        repeatedTokenError: () => new Error('ECS ListClusters returned a repeated pagination token'),
      },
    )) {
      clusters.push(...(response.clusterArns ?? []));
    }
    return clusters;
  }

  private async describeClusters(clusters: readonly string[], signal: AbortSignal): Promise<Map<string, EcsCluster>> {
    const result = new Map<string, EcsCluster>();
    await mapConcurrent(batches(clusters, 100), this.config.requestConcurrency, async (batch) => {
      const response = await this.ecsClient.send<EcsDescribeClustersResponse>(new this.ecsSdk.DescribeClustersCommand({
        clusters: [...batch],
        include: ['TAGS'],
      }), { abortSignal: requestSignal(signal) });
      for (const cluster of response.clusters ?? []) {
        if (cluster.clusterArn) {result.set(cluster.clusterArn, cluster);}
        if (cluster.clusterName) {result.set(cluster.clusterName, cluster);}
      }
    });
    return result;
  }

  private async listServices(clusters: readonly string[], signal: AbortSignal): Promise<Map<string, readonly string[]>> {
    const results = await mapConcurrent(clusters, this.config.requestConcurrency, async (cluster) => {
      const arns: string[] = [];
      for await (const response of iterateAwsPages(
        (nextToken) => this.ecsClient.send<EcsListServicesResponse>(new this.ecsSdk.ListServicesCommand({
          cluster,
          ...(nextToken === undefined ? {} : { nextToken }),
          maxResults: 100,
        }), { abortSignal: requestSignal(signal) }),
        (response) => response.nextToken,
        {
          continueWhile: (nextToken) => Boolean(nextToken),
          signal,
          repeatedTokenError: () => new Error(`ECS ListServices returned a repeated token for ${cluster}`),
        },
      )) {
        arns.push(...(response.serviceArns ?? []));
      }
      return arns;
    });
    return new Map(clusters.map((cluster, index) => [cluster, results[index]!]));
  }

  private async listTasks(clusters: readonly string[], signal: AbortSignal): Promise<Map<string, readonly string[]>> {
    const results = await mapConcurrent(clusters, this.config.requestConcurrency, async (cluster) => {
      const arns: string[] = [];
      for await (const response of iterateAwsPages(
        (nextToken) => this.ecsClient.send<EcsListTasksResponse>(new this.ecsSdk.ListTasksCommand({
          cluster,
          ...(nextToken === undefined ? {} : { nextToken }),
          maxResults: 100,
        }), { abortSignal: requestSignal(signal) }),
        (response) => response.nextToken,
        {
          continueWhile: (nextToken) => Boolean(nextToken),
          signal,
          repeatedTokenError: () => new Error(`ECS ListTasks returned a repeated token for ${cluster}`),
        },
      )) {
        arns.push(...(response.taskArns ?? []));
      }
      return arns;
    });
    return new Map(clusters.map((cluster, index) => [cluster, results[index]!]));
  }

  private async describeServices(
    cluster: string,
    serviceArns: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, EcsService>> {
    const result = new Map<string, EcsService>();
    await mapConcurrent(batches(serviceArns, 10), this.config.requestConcurrency, async (batch) => {
      const response = await this.ecsClient.send<EcsDescribeServicesResponse>(new this.ecsSdk.DescribeServicesCommand({
        cluster,
        services: [...batch],
        include: ['TAGS'],
      }), { abortSignal: requestSignal(signal) });
      for (const service of response.services ?? []) {
        if (service.serviceName) {result.set(service.serviceName, service);}
      }
    });
    return result;
  }

  private async describeTasks(cluster: string, taskArns: readonly string[], signal: AbortSignal): Promise<EcsTask[]> {
    const results = await mapConcurrent(batches(taskArns, 100), this.config.requestConcurrency, async (batch) => {
      const response = await this.ecsClient.send<EcsDescribeTasksResponse>(new this.ecsSdk.DescribeTasksCommand({
        cluster,
        tasks: [...batch],
        include: ['TAGS'],
      }), { abortSignal: requestSignal(signal) });
      return response.tasks ?? [];
    });
    return results.flat();
  }

  private async describeContainerInstances(
    cluster: string,
    tasks: readonly EcsTask[],
    signal: AbortSignal,
  ): Promise<Map<string, string>> {
    const arns = [...new Set(tasks.flatMap((task) => task.containerInstanceArn ? [task.containerInstanceArn] : []))];
    const results = await mapConcurrent(batches(arns, 100), this.config.requestConcurrency, async (batch) => {
      const response = await this.ecsClient.send<EcsDescribeContainerInstancesResponse>(new this.ecsSdk.DescribeContainerInstancesCommand({
        cluster,
        containerInstances: [...batch],
      }), { abortSignal: requestSignal(signal) });
      return response.containerInstances ?? [];
    });
    const containerInstances = new Map<string, string>();
    for (const instance of results.flat()) {
      if (instance.containerInstanceArn && instance.ec2InstanceId) {
        containerInstances.set(instance.containerInstanceArn, instance.ec2InstanceId);
      }
    }
    return containerInstances;
  }

  private async describeNetworkInterfaces(tasks: readonly EcsTask[], signal: AbortSignal): Promise<Map<string, string>> {
    const ids = [...new Set(tasks.flatMap((task) => {
      const id = networkInterfaceId(task);
      return id ? [id] : [];
    }))];
    const results = await mapConcurrent(batches(ids, 1_000), this.config.requestConcurrency, async (batch) => {
      const interfaces: Map<string, string> = new Map();
      for await (const response of iterateAwsPages(
        (nextToken) => this.ec2Client.send<Ec2DescribeNetworkInterfacesResponse>(new this.ec2Sdk.DescribeNetworkInterfacesCommand({
          NetworkInterfaceIds: [...batch],
          ...(nextToken === undefined ? {} : { NextToken: nextToken }),
        }), { abortSignal: requestSignal(signal) }),
        (response) => response.NextToken,
        {
          continueWhile: (nextToken) => Boolean(nextToken),
          signal,
          repeatedTokenError: () => new Error('EC2 DescribeNetworkInterfaces returned a repeated pagination token'),
        },
      )) {
        for (const networkInterface of response.NetworkInterfaces ?? []) {
          if (networkInterface.NetworkInterfaceId && networkInterface.Association?.PublicIp) {
            interfaces.set(networkInterface.NetworkInterfaceId, networkInterface.Association.PublicIp);
          }
        }
      }
      return interfaces;
    });
    return new Map(results.flatMap((result) => [...result.entries()]));
  }

  private async describeEc2Instances(instanceIds: readonly string[], signal: AbortSignal): Promise<Map<string, Ec2InstanceInfo>> {
    const results = await mapConcurrent(batches(instanceIds, 1_000), this.config.requestConcurrency, async (batch) => {
      const instances = new Map<string, Ec2InstanceInfo>();
      for await (const response of iterateAwsPages(
        (nextToken) => this.ec2Client.send<Ec2DescribeInstancesForEcsResponse>(new this.ec2Sdk.DescribeInstancesCommand({
          InstanceIds: [...batch],
          ...(nextToken === undefined ? {} : { NextToken: nextToken }),
        }), { abortSignal: requestSignal(signal) }),
        (response) => response.NextToken,
        {
          continueWhile: (nextToken) => Boolean(nextToken),
          signal,
          repeatedTokenError: () => new Error('EC2 DescribeInstances returned a repeated pagination token'),
        },
      )) {
        for (const reservation of response.Reservations ?? []) {
          for (const instance of reservation.Instances ?? []) {
            const info = ec2InstanceInfo(instance);
            if (instance.InstanceId && info) {instances.set(instance.InstanceId, info);}
          }
        }
      }
      return instances;
    });
    return new Map(results.flatMap((result) => [...result.entries()]));
  }
}

export async function validateEcsSdConfig(config: EcsSdConfig, baseDirectory: string): Promise<void> {
  await validateAwsSdConfig(config, baseDirectory);
}
