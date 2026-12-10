import type { DigitalOceanSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';

const apiBase = new URL('https://api.digitalocean.com');
const requestTimeoutMs = 30_000;
const labelPrefix = '__meta_digitalocean_';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be an object`);
  }
  return value as JsonRecord;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function separatedList(values: readonly string[]): string | undefined {
  return values.length === 0 ? undefined : `,${values.join(',')},`;
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
}

function networkAddress(value: unknown, family: 'v4' | 'v6', type: 'public' | 'private'): string {
  const networks = asRecord(value, 'DigitalOcean droplet networks');
  const items = networks[family];
  if (!Array.isArray(items)) {return '';}
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {continue;}
    const network = item as JsonRecord;
    if (network.type !== type) {continue;}
    const addressValue = stringValue(network.ip_address);
    if (addressValue !== undefined) {return addressValue;}
  }
  return '';
}

function dropletTarget(value: JsonRecord, port: number): FileTargetGroup | undefined {
  const networks = typeof value.networks === 'object' && value.networks !== null && !Array.isArray(value.networks)
    ? value.networks as JsonRecord
    : undefined;
  const v4Networks = networks?.v4;
  if (!Array.isArray(v4Networks)) {return undefined;}
  if (v4Networks.length === 0) {return undefined;}
  const image = typeof value.image === 'object' && value.image !== null && !Array.isArray(value.image)
    ? value.image as JsonRecord
    : {};
  const region = typeof value.region === 'object' && value.region !== null && !Array.isArray(value.region)
    ? value.region as JsonRecord
    : {};
  const privateIPv4 = networkAddress(networks, 'v4', 'private');
  const publicIPv4 = networkAddress(networks, 'v4', 'public');
  const publicIPv6 = networkAddress(networks, 'v6', 'public');
  const labels: Record<string, string> = {
    [`${labelPrefix}droplet_id`]: value.id === undefined ? '' : String(value.id),
    [`${labelPrefix}droplet_name`]: stringValue(value.name) ?? '',
    [`${labelPrefix}image`]: stringValue(image.slug) ?? '',
    [`${labelPrefix}image_name`]: stringValue(image.name) ?? '',
    [`${labelPrefix}private_ipv4`]: privateIPv4,
    [`${labelPrefix}public_ipv4`]: publicIPv4,
    [`${labelPrefix}public_ipv6`]: publicIPv6,
    [`${labelPrefix}region`]: stringValue(region.slug) ?? '',
    [`${labelPrefix}size`]: stringValue(value.size_slug) ?? '',
    [`${labelPrefix}status`]: stringValue(value.status) ?? '',
    [`${labelPrefix}vpc`]: stringValue(value.vpc_uuid) ?? '',
  };
  const features = separatedList(stringList(value.features));
  if (features !== undefined) {labels[`${labelPrefix}features`] = features;}
  const tags = separatedList(stringList(value.tags));
  if (tags !== undefined) {labels[`${labelPrefix}tags`] = tags;}
  return targetGroup(hostPort(publicIPv4, port), labels);
}

function databaseTarget(value: JsonRecord, port: number): FileTargetGroup | undefined {
  const privateConnection = typeof value.private_connection === 'object'
    && value.private_connection !== null && !Array.isArray(value.private_connection)
    ? value.private_connection as JsonRecord
    : undefined;
  const connection = typeof value.connection === 'object'
    && value.connection !== null && !Array.isArray(value.connection)
    ? value.connection as JsonRecord
    : undefined;
  const privateHost = stringValue(privateConnection?.host);
  const publicHost = stringValue(connection?.host);
  const host = privateHost || publicHost;
  if (!host) {return undefined;}
  const labels: Record<string, string> = {
    [`${labelPrefix}db_id`]: stringValue(value.id) ?? '',
    [`${labelPrefix}db_name`]: stringValue(value.name) ?? '',
    [`${labelPrefix}db_engine`]: stringValue(value.engine) ?? '',
    [`${labelPrefix}db_version`]: stringValue(value.version) ?? '',
    [`${labelPrefix}db_status`]: stringValue(value.status) ?? '',
    [`${labelPrefix}db_region`]: stringValue(value.region) ?? '',
    [`${labelPrefix}db_size`]: stringValue(value.size) ?? '',
    [`${labelPrefix}db_num_nodes`]: value.num_nodes === undefined ? '' : String(value.num_nodes),
  };
  if (publicHost !== undefined) {labels[`${labelPrefix}db_host`] = publicHost;}
  if (privateHost !== undefined) {labels[`${labelPrefix}db_private_host`] = privateHost;}
  for (const tag of stringList(value.tags)) {labels[`${labelPrefix}db_tag_${labelName(tag)}`] = 'true';}
  return targetGroup(hostPort(host, port), labels);
}

export class DigitalOceanDiscovery {
  private readonly client: HttpClient;

  constructor(
    private readonly config: DigitalOceanSdConfig,
    baseDirectory: string,
  ) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const resource = this.config.role === 'droplets' ? 'droplets' : 'databases';
    const responseField = resource;
    const items = await this.list(resource, responseField, signal);
    const groups = items.flatMap((item) => {
      const group = this.config.role === 'droplets'
        ? dropletTarget(item, this.config.port)
        : databaseTarget(item, this.config.port);
      return group === undefined ? [] : [group];
    });
    return Object.freeze(groups);
  }

  private async list(resource: 'droplets' | 'databases', responseField: string, signal: AbortSignal): Promise<JsonRecord[]> {
    let url = new URL(`/v2/${resource}?per_page=100&page=1`, apiBase);
    const visited = new Set<string>();
    const items: JsonRecord[] = [];
    while (true) {
      const pageUrl = url.toString();
      if (visited.has(pageUrl)) {throw new Error(`DigitalOcean ${resource} pagination returned a repeated URL`);}
      visited.add(pageUrl);
      const response = await this.client.request(url, {
        headers: {
          accept: 'application/json',
          'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
      });
      if (response.status !== 200) {
        const detail = await response.text().catch(() => '');
        throw new Error(`DigitalOcean ${resource} API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      }
      let payload: JsonRecord;
      try {
        payload = asRecord(await response.json(), `DigitalOcean ${resource} response`);
      } catch (error) {
        throw new TypeError(`DigitalOcean ${resource} API returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      const pageItems = payload[responseField];
      if (!Array.isArray(pageItems)) {throw new TypeError(`DigitalOcean ${resource} response must include a ${responseField} sequence`);}
      items.push(...pageItems.map((item, index) => asRecord(item, `DigitalOcean ${resource}[${index}]`)));
      const links = typeof payload.links === 'object' && payload.links !== null && !Array.isArray(payload.links)
        ? payload.links as JsonRecord
        : undefined;
      const pages = typeof links?.pages === 'object' && links.pages !== null && !Array.isArray(links.pages)
        ? links.pages as JsonRecord
        : undefined;
      const next = stringValue(pages?.next);
      if (next === undefined || next.length === 0) {return items;}
      const nextUrl = new URL(next, url);
      if (nextUrl.origin !== apiBase.origin || !nextUrl.pathname.startsWith('/v2/')) {
        throw new TypeError(`DigitalOcean ${resource} pagination returned a URL outside the API`);
      }
      url = nextUrl;
    }
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export async function validateDigitalOceanSdConfig(config: DigitalOceanSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new DigitalOceanDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
