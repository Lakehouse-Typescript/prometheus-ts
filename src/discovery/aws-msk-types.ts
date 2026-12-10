import type { AwsSdkClient, AwsSdkClientOptions, AwsSdkCommandConstructor } from './aws-sdk-types.js';

export type MskCluster = Readonly<{
  ClusterArn?: string;
  ClusterName?: string;
  State?: string;
  ClusterType?: string;
  CurrentVersion?: string;
  Tags?: Readonly<Record<string, string>>;
  Provisioned?: Readonly<{
    CurrentBrokerSoftwareInfo?: Readonly<{
      KafkaVersion?: string;
      ConfigurationArn?: string;
      ConfigurationRevision?: number;
    }>;
    OpenMonitoring?: Readonly<{
      Prometheus?: Readonly<{
        JmxExporter?: Readonly<{ EnabledInBroker?: boolean }>;
        NodeExporter?: Readonly<{ EnabledInBroker?: boolean }>;
      }>;
    }>;
  }>;
}>;

export type MskNodeInfo = Readonly<{
  NodeARN?: string;
  AddedToClusterTime?: string;
  InstanceType?: string;
  BrokerNodeInfo?: Readonly<{
    AttachedENIId?: string;
    BrokerId?: number;
    ClientSubnet?: string;
    ClientVpcIpAddress?: string;
    Endpoints?: readonly string[];
  }>;
  ControllerNodeInfo?: Readonly<{ Endpoints?: readonly string[] }>;
}>;

export type MskDescribeClusterResponse = Readonly<{ ClusterInfo?: MskCluster }>;
export type MskListClustersResponse = Readonly<{ NextToken?: string; ClusterInfoList?: readonly MskCluster[] }>;
export type MskListNodesResponse = Readonly<{ NextToken?: string; NodeInfoList?: readonly MskNodeInfo[] }>;
export type MskSdk = Readonly<{
  KafkaClient: new (options: AwsSdkClientOptions) => AwsSdkClient;
  DescribeClusterV2Command: AwsSdkCommandConstructor;
  ListNodesCommand: AwsSdkCommandConstructor;
  ListClustersV2Command: AwsSdkCommandConstructor;
}>;
