import type { AwsSdkClient, AwsSdkClientOptions, AwsSdkCommandConstructor } from './aws-sdk-types.js';

export type Ec2Tag = Readonly<{ Key?: string; Value?: string }>;
export type Ec2Instance = Readonly<{
  VpcId?: string;
  NetworkInterfaces?: readonly Readonly<{
    SubnetId?: string;
    Ipv6Addresses?: readonly Readonly<{ Ipv6Address?: string; IsPrimaryIpv6?: boolean }>[];
    Attachment?: Readonly<{ DeviceIndex?: number }>;
  }>[];
  PrivateIpAddress?: string;
  PublicIpAddress?: string;
  PrivateDnsName?: string;
  PublicDnsName?: string;
  Platform?: string;
  ImageId?: string;
  Placement?: Readonly<{ AvailabilityZone?: string }>;
  State?: Readonly<{ Name?: string }>;
  InstanceId?: string;
  InstanceType?: string;
  InstanceLifecycle?: string;
  Architecture?: string;
  SubnetId?: string;
  Tags?: readonly Ec2Tag[];
}>;

export type Ec2DescribeInstancesResponse = Readonly<{
  NextToken?: string;
  Reservations?: readonly Readonly<{ OwnerId?: string; Instances?: readonly Ec2Instance[] }>[];
}>;

export type Ec2DescribeAvailabilityZonesResponse = Readonly<{
  AvailabilityZones?: readonly Readonly<{ ZoneName?: string; ZoneId?: string }>[];
}>;

export type Ec2NetworkInterfaceResponse = Readonly<{
  NextToken?: string;
  NetworkInterfaces?: readonly Readonly<{
    NetworkInterfaceId?: string;
    Association?: Readonly<{ PublicIp?: string }>;
  }>[];
}>;

export type Ec2Sdk = Readonly<{
  EC2Client: new (options: AwsSdkClientOptions) => AwsSdkClient;
  DescribeAvailabilityZonesCommand: AwsSdkCommandConstructor;
  DescribeInstancesCommand: AwsSdkCommandConstructor;
  DescribeNetworkInterfacesCommand: AwsSdkCommandConstructor;
}>;
