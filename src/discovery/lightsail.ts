import { isIP } from 'node:net';
import type { LightsailSdConfig } from '../config/index.js';
import { createAwsRuntime, validateAwsSdConfig, type AwsRuntime } from './aws.js';
import type { AwsSdkClient } from './aws-sdk-types.js';
import type { LightsailGetInstancesResponse, LightsailSdk } from './aws-lightsail-types.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;

function address(ip: string, port: number): string {
  return isIP(ip) === 6 ? `[${ip}]:${port}` : `${ip}:${port}`;
}

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

export class LightsailDiscovery {
  private readonly sdk: LightsailSdk;
  private readonly client: AwsSdkClient;

  private constructor(
    private readonly config: LightsailSdConfig,
    private readonly runtime: AwsRuntime,
    sdk: LightsailSdk,
  ) {
    this.sdk = sdk;
    this.client = new sdk.LightsailClient({
      region: runtime.region,
      credentials: runtime.credentials,
      requestHandler: runtime.requestHandler,
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    });
  }

  static async create(
    config: LightsailSdConfig,
    baseDirectory: string,
    signal?: AbortSignal,
  ): Promise<LightsailDiscovery> {
    const sdk = await loadProviderPackage<LightsailSdk>('@aws-sdk/client-lightsail', 'AWS Lightsail');
    const runtime = await createAwsRuntime(config, baseDirectory, signal);
    try {
      return new LightsailDiscovery(config, runtime, sdk);
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const response = await this.client.send<LightsailGetInstancesResponse>(new this.sdk.GetInstancesCommand({}), {
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    const groups: FileTargetGroup[] = [];
    for (const instance of response.instances ?? []) {
      const ip = instance.privateIpAddress;
      if (!ip) {continue;}
      const labels: Record<string, string> = {
        __address__: address(ip, this.config.port),
        __meta_lightsail_private_ip: ip,
        __meta_lightsail_region: this.runtime.region,
      };
      const add = (name: string, value: string | undefined): void => {
        if (value !== undefined) {labels[`__meta_lightsail_${name}`] = value;}
      };
      add('availability_zone', instance.location?.availabilityZone);
      add('blueprint_id', instance.blueprintId);
      add('bundle_id', instance.bundleId);
      add('instance_name', instance.name);
      add('instance_state', instance.state?.name);
      add('instance_support_code', instance.supportCode);
      if ((instance.ipv6Addresses?.length ?? 0) > 0) {
        labels.__meta_lightsail_ipv6_addresses = `,${instance.ipv6Addresses!.join(',')},`;
      }
      for (const tag of instance.tags ?? []) {
        if (tag.key === undefined || tag.value === undefined) {continue;}
        labels[`__meta_lightsail_tag_${labelName(tag.key)}`] = tag.value;
      }
      groups.push(Object.freeze({
        targets: Object.freeze([labels.__address__ as string]),
        labels: Object.freeze(labels),
      }));
    }
    return Object.freeze(groups);
  }

  async close(): Promise<void> {
    this.client.destroy();
    await this.runtime.close();
  }
}

export async function validateLightsailSdConfig(
  config: LightsailSdConfig,
  baseDirectory: string,
): Promise<void> {
  await validateAwsSdConfig(config, baseDirectory);
}
