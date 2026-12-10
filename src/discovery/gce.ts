import type { GceSdConfig } from '../config/index.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { GoogleAuth, GoogleAuthSdk } from './google-auth-types.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const computeScope = 'https://www.googleapis.com/auth/compute.readonly';
const computeBase = 'https://compute.googleapis.com/compute/v1';
const requestTimeoutMs = 30_000;
const labelPrefix = '__meta_gce_';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be an object`);
  }
  return value as JsonRecord;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === 'string') {return value;}
  if (typeof value === 'number' && Number.isFinite(value)) {return String(value);}
  return undefined;
}

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function formatHostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function objectItems(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) {return [];}
  return value.flatMap((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {return [];}
    return [item as JsonRecord];
  });
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
}

function addAdditionalInstanceLabels(
  instance: JsonRecord,
  interfaces: readonly JsonRecord[],
  labels: Record<string, string>,
  tagSeparator: string,
): void {
  const tagItems = typeof instance.tags === 'object' && instance.tags !== null && !Array.isArray(instance.tags)
    ? (instance.tags as JsonRecord).items
    : undefined;
  if (Array.isArray(tagItems) && tagItems.length > 0) {
    const values = tagItems.filter((tag): tag is string => typeof tag === 'string');
    if (values.length > 0) {labels[`${labelPrefix}tags`] = `${tagSeparator}${values.join(tagSeparator)}${tagSeparator}`;}
  }
  for (const networkInterface of interfaces) {
    const name = stringValue(networkInterface.name);
    if (name === undefined) {continue;}
    labels[`${labelPrefix}interface_ipv4_${labelName(name)}`] = stringValue(networkInterface.networkIP) ?? '';
  }

  const metadata = typeof instance.metadata === 'object' && instance.metadata !== null && !Array.isArray(instance.metadata)
    ? (instance.metadata as JsonRecord).items
    : undefined;
  for (const item of objectItems(metadata)) {
    const key = stringValue(item.key);
    const value = stringValue(item.value);
    if (key !== undefined && value !== undefined) {labels[`${labelPrefix}metadata_${labelName(key)}`] = value;}
  }

  if (typeof instance.labels === 'object' && instance.labels !== null && !Array.isArray(instance.labels)) {
    for (const [key, value] of Object.entries(instance.labels as JsonRecord)) {
      const labelValue = stringValue(value);
      if (labelValue !== undefined) {labels[`${labelPrefix}label_${labelName(key)}`] = labelValue;}
    }
  }

  const accessConfigs = objectItems(interfaces[0]?.accessConfigs);
  const natAddress = accessConfigs.find((entry) => entry.type === 'ONE_TO_ONE_NAT');
  const publicIp = stringValue(natAddress?.natIP);
  if (publicIp !== undefined) {labels[`${labelPrefix}public_ip`] = publicIp;}
}

function instanceTarget(instance: JsonRecord, config: GceSdConfig): FileTargetGroup | undefined {
  const interfaces = objectItems(instance.networkInterfaces);
  const primaryInterface = interfaces[0];
  if (primaryInterface === undefined) {return undefined;}

  const labels: Record<string, string> = {
    [`${labelPrefix}project`]: config.project,
    [`${labelPrefix}zone`]: stringValue(instance.zone) ?? '',
    [`${labelPrefix}instance_id`]: stringValue(instance.id) ?? '',
    [`${labelPrefix}instance_name`]: stringValue(instance.name) ?? '',
    [`${labelPrefix}instance_status`]: stringValue(instance.status) ?? '',
    [`${labelPrefix}machine_type`]: stringValue(instance.machineType) ?? '',
    [`${labelPrefix}network`]: stringValue(primaryInterface.network) ?? '',
    [`${labelPrefix}subnetwork`]: stringValue(primaryInterface.subnetwork) ?? '',
    [`${labelPrefix}private_ip`]: stringValue(primaryInterface.networkIP) ?? '',
  };
  const privateIp = labels[`${labelPrefix}private_ip`]!;
  addAdditionalInstanceLabels(instance, interfaces, labels, config.tagSeparator);

  return targetGroup(formatHostPort(privateIp, config.port), labels);
}

export class GceDiscovery {
  private authPromise: Promise<GoogleAuth> | undefined;
  private clientPromise: ReturnType<GoogleAuth['getClient']> | undefined;

  constructor(private readonly config: GceSdConfig) {}

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const auth = await this.getAuth();
    const client = await (this.clientPromise ??= auth.getClient());
    const url = new URL(
      `${computeBase}/projects/${encodeURIComponent(this.config.project)}/zones/${encodeURIComponent(this.config.zone)}/instances`,
    );
    if (this.config.filter !== undefined) {url.searchParams.set('filter', this.config.filter);}

    const visitedPageTokens = new Set<string>();
    const groups: FileTargetGroup[] = [];
    while (true) {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      const response = await client.request<unknown>({
        url: url.toString(),
        method: 'GET',
        timeout: requestTimeoutMs,
        signal: requestSignal,
        headers: {
          accept: 'application/json',
          'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
        },
      });
      if (response.status !== 200) {
        throw new Error(`GCE instances API returned HTTP ${response.status} for ${url.pathname}`);
      }
      const payload = asRecord(response.data, 'GCE instances response');
      for (const item of objectItems(payload.items)) {
        const group = instanceTarget(item, this.config);
        if (group !== undefined) {groups.push(group);}
      }

      const nextPageToken = stringValue(payload.nextPageToken);
      if (nextPageToken === undefined || nextPageToken.length === 0) {return Object.freeze(groups);}
      if (visitedPageTokens.has(nextPageToken)) {
        throw new Error('GCE instances API pagination returned a repeated page token');
      }
      visitedPageTokens.add(nextPageToken);
      url.searchParams.set('pageToken', nextPageToken);
    }
  }

  async validate(): Promise<void> {
    await (await this.getAuth()).getClient();
  }

  private getAuth(): Promise<GoogleAuth> {
    return this.authPromise ??= loadProviderPackage<GoogleAuthSdk>('google-auth-library', 'Google Compute Engine').then(({ GoogleAuth: GoogleAuthConstructor }) =>
      new GoogleAuthConstructor({ scopes: [computeScope] }));
  }
}

export async function validateGceSdConfig(config: GceSdConfig): Promise<void> {
  const discovery = new GceDiscovery(config);
  await discovery.validate();
}
