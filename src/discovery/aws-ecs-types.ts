import type { AwsSdkClient, AwsSdkClientOptions, AwsSdkCommandConstructor } from './aws-sdk-types.js';
import type { Ec2Instance, Ec2Tag } from './aws-ec2-types.js';

export type EcsTag = Readonly<{ key?: string; value?: string }>;
export type EcsCluster = Readonly<{ clusterArn?: string; clusterName?: string; tags?: readonly EcsTag[] }>;
export type EcsService = Readonly<{ serviceName?: string; serviceArn?: string; status?: string; tags?: readonly EcsTag[] }>;
export type EcsTask = Readonly<{
  attachments?: readonly Readonly<{
    type?: string;
    details?: readonly Readonly<{ name?: string; value?: string }>[];
  }>[];
  group?: string;
  launchType?: string;
  healthStatus?: string;
  containerInstanceArn?: string;
  taskArn?: string;
  taskDefinitionArn?: string;
  availabilityZone?: string;
  desiredStatus?: string;
  lastStatus?: string;
  platformFamily?: string;
  platformVersion?: string;
  tags?: readonly EcsTag[];
}>;

type PageToken = Readonly<{ nextToken?: string }>;
export type EcsListClustersResponse = PageToken & Readonly<{ clusterArns?: readonly string[] }>;
export type EcsDescribeClustersResponse = Readonly<{ clusters?: readonly EcsCluster[] }>;
export type EcsListServicesResponse = PageToken & Readonly<{ serviceArns?: readonly string[] }>;
export type EcsListTasksResponse = PageToken & Readonly<{ taskArns?: readonly string[] }>;
export type EcsDescribeServicesResponse = Readonly<{ services?: readonly EcsService[] }>;
export type EcsDescribeTasksResponse = Readonly<{ tasks?: readonly EcsTask[] }>;
export type EcsDescribeContainerInstancesResponse = Readonly<{
  containerInstances?: readonly Readonly<{ containerInstanceArn?: string; ec2InstanceId?: string }>[];
}>;
export type Ec2DescribeNetworkInterfacesResponse = Readonly<{
  NextToken?: string;
  NetworkInterfaces?: readonly Readonly<{
    NetworkInterfaceId?: string;
    Association?: Readonly<{ PublicIp?: string }>;
  }>[];
}>;
export type Ec2DescribeInstancesForEcsResponse = Readonly<{
  NextToken?: string;
  Reservations?: readonly Readonly<{ Instances?: readonly (Ec2Instance & { Tags?: readonly Ec2Tag[] })[] }>[];
}>;

type EcsCommands =
  | 'ListClustersCommand'
  | 'DescribeClustersCommand'
  | 'ListServicesCommand'
  | 'ListTasksCommand'
  | 'DescribeServicesCommand'
  | 'DescribeTasksCommand'
  | 'DescribeContainerInstancesCommand';
export type EcsSdk = Readonly<{
  ECSClient: new (options: AwsSdkClientOptions) => AwsSdkClient;
}> & Readonly<Record<EcsCommands, AwsSdkCommandConstructor>>;

type Ec2Commands = 'DescribeNetworkInterfacesCommand' | 'DescribeInstancesCommand';
export type EcsEc2Sdk = Readonly<{
  EC2Client: new (options: AwsSdkClientOptions) => AwsSdkClient;
}> & Readonly<Record<Ec2Commands, AwsSdkCommandConstructor>>;
