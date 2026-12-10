import { isIP } from 'node:net';
import type { Ec2SdConfig } from '../config/index.js';
import { createAwsRuntime, validateAwsSdConfig, type AwsRuntime } from './aws.js';
import type { AwsSdkClient } from './aws-sdk-types.js';
import type { Ec2DescribeAvailabilityZonesResponse, Ec2DescribeInstancesResponse, Ec2Instance, Ec2Sdk } from './aws-ec2-types.js';
import { iterateAwsPages } from './aws-pagination.js';
import type { FileTargetGroup } from './file.js';
import { log } from '../util/logger.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;

function tagLabelName(key: string): string {
  return key.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function commaDelimited(values: readonly string[]): string {
  return `,${values.join(',')},`;
}

function ipv6Addresses(instance: Ec2Instance): Readonly<{
  defaultAddress?: string;
  all: readonly string[];
  primary: readonly string[];
}> {
  if (!instance.VpcId) {return Object.freeze({ all: Object.freeze([]), primary: Object.freeze([]) });}
  const all: string[] = [];
  const primary: string[] = [];
  for (const networkInterface of instance.NetworkInterfaces ?? []) {
    if (!networkInterface.SubnetId) {continue;}
    for (const address of networkInterface.Ipv6Addresses ?? []) {
      if (!address.Ipv6Address) {continue;}
      all.push(address.Ipv6Address);
      if (!address.IsPrimaryIpv6 || networkInterface.Attachment?.DeviceIndex === undefined
        || networkInterface.Attachment.DeviceIndex < 0) {continue;}
      while (primary.length <= networkInterface.Attachment.DeviceIndex) {primary.push('');}
      primary[networkInterface.Attachment.DeviceIndex] = address.Ipv6Address;
    }
  }
  const defaultAddress = primary.find((value) => value.length > 0) ?? all[0];
  return Object.freeze({
    ...(defaultAddress === undefined ? {} : { defaultAddress }),
    all: Object.freeze(all),
    primary: Object.freeze(primary),
  });
}

function targetGroup(
  instance: Ec2Instance,
  ownerId: string | undefined,
  region: string,
  port: number,
  availabilityZoneIds: ReadonlyMap<string, string> | undefined,
): FileTargetGroup | undefined {
  const ipv6 = ipv6Addresses(instance);
  if (!instance.PrivateIpAddress && !ipv6.defaultAddress) {return undefined;}

  const labels: Record<string, string> = { __meta_ec2_region: region };
  const add = (name: string, value: string | undefined): void => {
    if (value !== undefined) {labels[`__meta_ec2_${name}`] = value;}
  };
  add('instance_id', instance.InstanceId);
  add('owner_id', ownerId);
  add('default_ipv6_address', ipv6.defaultAddress);
  add('private_ip', instance.PrivateIpAddress);

  const address = (instance.PrivateIpAddress ?? ipv6.defaultAddress)!;
  labels.__address__ = isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`;

  add('private_dns_name', instance.PrivateDnsName);
  add('platform', instance.Platform);
  if (instance.PublicIpAddress) {
    add('public_ip', instance.PublicIpAddress);
    add('public_dns_name', instance.PublicDnsName);
  }
  if (ipv6.primary.length > 0) {add('primary_ipv6_addresses', commaDelimited(ipv6.primary));}
  if (ipv6.all.length > 0) {add('ipv6_addresses', commaDelimited(ipv6.all));}
  add('ami', instance.ImageId);

  const availabilityZone = instance.Placement?.AvailabilityZone;
  if (availabilityZone) {
    add('availability_zone', availabilityZone);
    labels.__meta_ec2_availability_zone_id = availabilityZoneIds?.get(availabilityZone) ?? '';
  }
  add('instance_state', instance.State?.Name);
  add('instance_type', instance.InstanceType);
  add('instance_lifecycle', instance.InstanceLifecycle);
  add('architecture', instance.Architecture);

  if (instance.VpcId) {
    add('vpc_id', instance.VpcId);
    add('primary_subnet_id', instance.SubnetId);
    const subnets = [...new Set((instance.NetworkInterfaces ?? [])
      .flatMap((networkInterface) => networkInterface.SubnetId ? [networkInterface.SubnetId] : []))];
    add('subnet_id', commaDelimited(subnets));
  }
  for (const tag of instance.Tags ?? []) {
    if (tag.Key === undefined || tag.Value === undefined) {continue;}
    labels[`__meta_ec2_tag_${tagLabelName(tag.Key)}`] = tag.Value;
  }
  return Object.freeze({ targets: Object.freeze([labels.__address__]), labels: Object.freeze(labels) });
}

export class Ec2Discovery {
  private readonly config: Ec2SdConfig;
  private readonly runtime: AwsRuntime;
  private readonly sdk: Ec2Sdk;
  private readonly client: AwsSdkClient;
  private readonly region: string;
  private availabilityZoneIds: ReadonlyMap<string, string> | undefined;
  private warnedAvailabilityZoneFailure = false;

  private constructor(
    config: Ec2SdConfig,
    runtime: AwsRuntime,
    sdk: Ec2Sdk,
  ) {
    this.config = config;
    this.runtime = runtime;
    this.sdk = sdk;
    this.region = runtime.region;
    this.client = new sdk.EC2Client({
      region: runtime.region,
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
      credentials: runtime.credentials,
      requestHandler: runtime.requestHandler,
    });
  }

  static async create(config: Ec2SdConfig, baseDirectory: string, signal?: AbortSignal): Promise<Ec2Discovery> {
    const sdk = await loadProviderPackage<Ec2Sdk>('@aws-sdk/client-ec2', 'AWS EC2');
    const runtime = await createAwsRuntime(config, baseDirectory, signal);
    try {
      return new Ec2Discovery(config, runtime, sdk);
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    if (this.availabilityZoneIds === undefined) {
      try {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
        const response = await this.client.send<Ec2DescribeAvailabilityZonesResponse>(
          new this.sdk.DescribeAvailabilityZonesCommand({}),
          { abortSignal: requestSignal },
        );
        this.availabilityZoneIds = new Map((response.AvailabilityZones ?? [])
          .flatMap((zone) => zone.ZoneName && zone.ZoneId ? [[zone.ZoneName, zone.ZoneId] as const] : []));
      } catch (error) {
        if (signal.aborted) {throw error;}
        if (!this.warnedAvailabilityZoneFailure) {
          this.warnedAvailabilityZoneFailure = true;
          log('warn', `EC2 SD could not load availability zone IDs: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    const filters = this.configFilters();
    const groups: FileTargetGroup[] = [];
    for await (const response of iterateAwsPages(
      (nextToken) => {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
        return this.client.send<Ec2DescribeInstancesResponse>(new this.sdk.DescribeInstancesCommand({
        Filters: filters,
        ...(nextToken === undefined ? {} : { NextToken: nextToken }),
      }), { abortSignal: requestSignal });
      },
      (response) => response.NextToken,
      {
        continueWhile: (nextToken) => Boolean(nextToken),
        signal,
        repeatedTokenError: () => new Error('EC2 DescribeInstances returned a repeated pagination token'),
      },
    )) {
      for (const reservation of response.Reservations ?? []) {
        for (const instance of reservation.Instances ?? []) {
          const group = targetGroup(instance, reservation.OwnerId, this.region, this.config.port, this.availabilityZoneIds);
          if (group) {groups.push(group);}
        }
      }
    }
    return Object.freeze(groups);
  }

  async close(): Promise<void> {
    this.client.destroy();
    await this.runtime.close();
  }

  private configFilters(): readonly Readonly<{ Name: string; Values: readonly string[] }>[] {
    return this.config.filters.map((filter) => ({ Name: filter.name, Values: [...filter.values] }));
  }
}

export async function validateEc2SdConfig(config: Ec2SdConfig, baseDirectory: string): Promise<void> {
  await validateAwsSdConfig(config, baseDirectory);
}
