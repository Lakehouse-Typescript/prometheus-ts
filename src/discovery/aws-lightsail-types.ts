import type { AwsSdkClient, AwsSdkClientOptions, AwsSdkCommandConstructor } from './aws-sdk-types.js';

export type LightsailInstance = Readonly<{
  privateIpAddress?: string;
  location?: Readonly<{ availabilityZone?: string }>;
  blueprintId?: string;
  bundleId?: string;
  name?: string;
  state?: Readonly<{ name?: string }>;
  supportCode?: string;
  ipv6Addresses?: readonly string[];
  tags?: readonly Readonly<{ key?: string; value?: string }>[];
}>;

export type LightsailGetInstancesResponse = Readonly<{ instances?: readonly LightsailInstance[] }>;
export type LightsailSdk = Readonly<{
  LightsailClient: new (options: AwsSdkClientOptions) => AwsSdkClient;
  GetInstancesCommand: AwsSdkCommandConstructor;
}>;
