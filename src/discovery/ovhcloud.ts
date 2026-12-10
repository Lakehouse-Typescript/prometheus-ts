import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { OvhCloudSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';

const requestTimeoutMs = 30_000;
const metaPrefix = '__meta_ovhcloud_';
type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function scalar(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function stringArray(value: unknown, context: string): readonly string[] {
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be an array');}
  return Object.freeze(value.map((item, index) => {
    if (typeof item !== 'string') {throw new TypeError(context + '[' + index + '] must be a string');}
    return item;
  }));
}

function formattedStringArray(value: unknown, context: string): string {
  return '[' + stringArray(value, context).join(' ') + ']';
}

function normalizeIp(value: string): string | undefined {
  if (isIP(value) === 4) {return value === '0.0.0.0' ? undefined : value;}
  if (value === '::') {return undefined;}
  const hostname = new URL('http://[' + value + ']').hostname;
  return hostname.slice(1, -1);
}

function parseIpList(value: unknown): Readonly<{ ipv4: string; ipv6: string }> {
  const entries = stringArray(value, 'OVHcloud IP response');
  let ipv4 = '';
  let ipv6 = '';
  for (const entry of entries) {
    let address = entry;
    if (entry.includes('/')) {
      const [candidate, maskText, ...extra] = entry.split('/');
      if (extra.length > 0 || !/^\d+$/u.test(maskText!)) {
        throw new TypeError('OVHcloud returned an invalid IP prefix: ' + entry);
      }
      const candidateAddress = candidate!;
      const mask = Number(maskText);
      const family = isIP(candidateAddress);
      if ((family !== 4 && family !== 6) || mask > (family === 4 ? 32 : 128)) {
        throw new TypeError('OVHcloud returned an invalid IP prefix: ' + entry);
      }
      if (family !== 4 || mask !== 32) {continue;}
      address = candidateAddress;
    }
    if (isIP(address) === 0) {throw new TypeError('OVHcloud returned an invalid IP address: ' + address);}
    const normalized = normalizeIp(address);
    if (normalized === undefined) {continue;}
    if (isIP(normalized) === 4) {ipv4 = normalized;}
    else {ipv6 = normalized;}
  }
  if (ipv4.length === 0 && ipv6.length === 0) {throw new TypeError('OVHcloud returned no usable IP addresses');}
  return Object.freeze({ ipv4, ipv6 });
}

function targetGroup(address: string, instance: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  labels.instance = instance;
  return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
}

function vpsTarget(detailsValue: unknown, ipValue: unknown): FileTargetGroup {
  const details = record(detailsValue);
  const model = record(details.model);
  const ips = parseIpList(ipValue);
  const name = scalar(details.name);
  const address = ips.ipv4 || '[' + ips.ipv6 + ']';
  const labels: Record<string, string> = {
    [metaPrefix + 'vps_offer']: scalar(model.offer),
    [metaPrefix + 'vps_datacenter']: formattedStringArray(model.datacenter ?? [], 'OVHcloud VPS model.datacenter'),
    [metaPrefix + 'vps_model_vcore']: scalar(model.vcore),
    [metaPrefix + 'vps_maximum_additional_ip']: scalar(model.maximumAdditionnalIp),
    [metaPrefix + 'vps_version']: scalar(model.version),
    [metaPrefix + 'vps_model_name']: scalar(model.name),
    [metaPrefix + 'vps_disk']: scalar(model.disk),
    [metaPrefix + 'vps_memory']: scalar(model.memory),
    [metaPrefix + 'vps_zone']: scalar(details.zone),
    [metaPrefix + 'vps_display_name']: scalar(details.displayName),
    [metaPrefix + 'vps_cluster']: scalar(details.cluster),
    [metaPrefix + 'vps_state']: scalar(details.state),
    [metaPrefix + 'vps_name']: name,
    [metaPrefix + 'vps_netboot_mode']: scalar(details.netbootMode),
    [metaPrefix + 'vps_memory_limit']: scalar(details.memoryLimit),
    [metaPrefix + 'vps_offer_type']: scalar(details.offerType),
    [metaPrefix + 'vps_vcore']: scalar(details.vcore),
    [metaPrefix + 'vps_keymap']: scalar(details.keymap),
    [metaPrefix + 'vps_monitoring_ip_blocks']:
      formattedStringArray(details.monitoringIpBlocks ?? [], 'OVHcloud VPS monitoringIpBlocks'),
    [metaPrefix + 'vps_ipv4']: ips.ipv4,
    [metaPrefix + 'vps_ipv6']: ips.ipv6,
  };
  return targetGroup(address, name, labels);
}

function dedicatedServerTarget(detailsValue: unknown, ipValue: unknown): FileTargetGroup {
  const details = record(detailsValue);
  const ips = parseIpList(ipValue);
  const name = scalar(details.name);
  const address = ips.ipv4 || '[' + ips.ipv6 + ']';
  const labels: Record<string, string> = {
    [metaPrefix + 'dedicated_server_state']: scalar(details.state),
    [metaPrefix + 'dedicated_server_commercial_range']: scalar(details.commercialRange),
    [metaPrefix + 'dedicated_server_link_speed']: scalar(details.linkSpeed),
    [metaPrefix + 'dedicated_server_rack']: scalar(details.rack),
    [metaPrefix + 'dedicated_server_no_intervention']: String(details.noIntervention === true),
    [metaPrefix + 'dedicated_server_os']: scalar(details.os),
    [metaPrefix + 'dedicated_server_support_level']: scalar(details.supportLevel),
    [metaPrefix + 'dedicated_server_server_id']: scalar(details.serverId),
    [metaPrefix + 'dedicated_server_reverse']: scalar(details.reverse),
    [metaPrefix + 'dedicated_server_datacenter']: scalar(details.datacenter),
    [metaPrefix + 'dedicated_server_name']: name,
    [metaPrefix + 'dedicated_server_ipv4']: ips.ipv4,
    [metaPrefix + 'dedicated_server_ipv6']: ips.ipv6,
  };
  return targetGroup(address, name, labels);
}

export class OvhCloudDiscovery {
  private readonly client: HttpClient;
  private readonly endpoint: URL;
  private clockOffsetMs: number | undefined;

  constructor(private readonly config: OvhCloudSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
    this.endpoint = new URL(config.endpoint + '/');
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const resourcePath = this.config.service === 'vps' ? 'vps' : 'dedicated/server';
    const names = stringArray(await this.requestJson(resourcePath, signal), 'OVHcloud ' + this.config.service + ' list');
    const groups: FileTargetGroup[] = [];
    for (const name of names) {
      const itemPath = resourcePath + '/' + encodeURIComponent(name);
      const [details, ips] = await Promise.all([
        this.requestJson(itemPath, signal),
        this.requestJson(itemPath + '/ips', signal),
      ]);
      groups.push(this.config.service === 'vps'
        ? vpsTarget(details, ips)
        : dedicatedServerTarget(details, ips));
    }
    return Object.freeze(groups);
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async serverTime(signal: AbortSignal): Promise<number> {
    const response = await this.request(this.url('auth/time'), signal, false);
    const body = await response.text();
    if (!response.ok) {throw this.apiError(response.status, body);}
    const seconds = Number(body.trim());
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      throw new TypeError('OVHcloud API returned an invalid server time');
    }
    const localTime = Date.now();
    this.clockOffsetMs = localTime - seconds * 1_000;
    return seconds;
  }

  private async requestJson(path: string, signal: AbortSignal): Promise<unknown> {
    const response = await this.request(this.url(path), signal, true);
    const body = await response.text();
    if (!response.ok) {throw this.apiError(response.status, body);}
    try {
      return JSON.parse(body) as unknown;
    } catch (error) {
    throw new TypeError('OVHcloud API returned invalid JSON: ' + (error as Error).message);
    }
  }

  private async request(url: URL, signal: AbortSignal, authenticate: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
      'x-ovh-application': this.config.applicationKey,
    };
    if (authenticate) {
      if (this.clockOffsetMs === undefined) {await this.serverTime(signal);}
      const timestamp = Math.floor((Date.now() - this.clockOffsetMs!) / 1_000);
      const signature = createHash('sha1')
        .update(this.config.applicationSecret + '+'
          + this.config.consumerKey + '+GET+'
          + url.toString() + '++' + String(timestamp), 'utf8')
        .digest('hex');
      headers['x-ovh-consumer'] = this.config.consumerKey;
      headers['x-ovh-timestamp'] = String(timestamp);
      headers['x-ovh-signature'] = '$1$' + signature;
    }
    return this.client.request(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    }, {
      followRedirects: false,
      preserveRequestHeaders: [
        'x-ovh-application', 'x-ovh-consumer', 'x-ovh-timestamp', 'x-ovh-signature',
      ],
    });
  }

  private url(path: string): URL {
    return new URL(path, this.endpoint);
  }

  private apiError(status: number, body: string): Error {
    return new Error('OVHcloud API returned HTTP ' + status + (body ? ': ' + body.slice(0, 512) : ''));
  }
}

export async function validateOvhCloudSdConfig(config: OvhCloudSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new OvhCloudDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
