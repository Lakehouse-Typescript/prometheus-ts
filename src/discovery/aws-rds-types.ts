import type { AwsSdkClient, AwsSdkClientOptions, AwsSdkCommandConstructor } from './aws-sdk-types.js';

export type RdsTag = Readonly<{ Key?: string; Value?: string }>;
export type RdsEndpoint = Readonly<{ Address?: string; Port?: number; HostedZoneId?: string }>;
export type RdsFilter = Readonly<{ Name: string; Values: readonly string[] }>;

export type DBCluster = Readonly<Record<string, unknown> & {
  DBClusterArn?: string;
  DBClusterIdentifier?: string;
  Endpoint?: RdsEndpoint;
  TagList?: readonly RdsTag[];
  DBClusterMembers?: readonly Readonly<{ DBInstanceIdentifier?: string; IsClusterWriter?: boolean }>[];
}>;

export type DBInstance = Readonly<Record<string, unknown> & {
  DBInstanceIdentifier?: string;
  Endpoint?: RdsEndpoint;
  ListenerEndpoint?: RdsEndpoint;
  DBSubnetGroup?: Readonly<{ DBSubnetGroupName?: string }>;
  TagList?: readonly RdsTag[];
}>;

export type RdsDescribeClustersResponse = Readonly<{ Marker?: string; DBClusters?: readonly DBCluster[] }>;
export type RdsDescribeInstancesResponse = Readonly<{ Marker?: string; DBInstances?: readonly DBInstance[] }>;
export type RdsSdk = Readonly<{
  RDSClient: new (options: AwsSdkClientOptions) => AwsSdkClient;
  DescribeDBClustersCommand: AwsSdkCommandConstructor;
  DescribeDBInstancesCommand: AwsSdkCommandConstructor;
}>;
