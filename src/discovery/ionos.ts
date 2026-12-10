import type { IonosSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';

const apiBase = new URL('https://api.ionos.com/cloudapi/v6/');
const requestTimeoutMs = 30_000;
const pageSize = 1_000;
const maximumPages = 10_000;
const maximumRetries = 3;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const labelPrefix = '__meta_ionos_server_';
const labelSeparator = ',';
const defaultNicName = 'unnamed';

type JsonRecord = Record<string, unknown>;
type ServerCollection = Readonly<{ id?: string; items: readonly JsonRecord[] }>;

function asRecord(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be an object`);
  }
  return value as JsonRecord;
}

function recordOrEmpty(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function joinedList(values: readonly string[]): string {
  return `${labelSeparator}${values.join(labelSeparator)}${labelSeparator}`;
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
}

function setOptionalLabel(labels: Record<string, string>, name: string, value: unknown): void {
  if (typeof value === 'string') {labels[name] = value;}
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(finish, milliseconds);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve();
    }
    function abort(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function retryDelay(response: Response, retryIndex: number): number {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {return Math.min(seconds * 1_000, 30_000);}
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) {return Math.max(0, Math.min(date - Date.now(), 30_000));}
  }
  return Math.min(250 * (2 ** retryIndex), 4_000);
}

function serverTarget(server: JsonRecord, collectionId: string | undefined, port: number): FileTargetGroup | undefined {
  const entities = recordOrEmpty(server.entities);
  const nics = recordOrEmpty(entities.nics);
  const rawNics = Array.isArray(nics.items) ? nics.items : [];
  const ips: string[] = [];
  const ipsByNicName = new Map<string, string[]>();
  for (const rawNic of rawNics) {
    if (typeof rawNic !== 'object' || rawNic === null || Array.isArray(rawNic)) {continue;}
    const properties = (rawNic as JsonRecord).properties;
    if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {continue;}
    const nicProperties = properties as JsonRecord;
    const nicName = stringValue(nicProperties.name) ?? defaultNicName;
    const nicIPs = Array.isArray(nicProperties.ips)
      ? nicProperties.ips.filter((ip): ip is string => typeof ip === 'string' && ip.length > 0)
      : [];
    ips.push(...nicIPs);
    ipsByNicName.set(nicName, [...nicIPs, ...(ipsByNicName.get(nicName) ?? [])]);
  }
  if (ips.length === 0) {return undefined;}

  const labels: Record<string, string> = {
    [`${labelPrefix}ip`]: joinedList(ips),
  };
  const properties = recordOrEmpty(server.properties);
  const metadata = recordOrEmpty(server.metadata);
  setOptionalLabel(labels, `${labelPrefix}availability_zone`, properties.availabilityZone);
  setOptionalLabel(labels, `${labelPrefix}boot_cdrom_id`, recordOrEmpty(properties.bootCdrom).id);
  setOptionalLabel(labels, `${labelPrefix}cpu_family`, properties.cpuFamily);
  if (collectionId !== undefined) {labels[`${labelPrefix}servers_id`] = collectionId;}
  setOptionalLabel(labels, `${labelPrefix}id`, server.id);
  setOptionalLabel(labels, `${labelPrefix}lifecycle`, metadata.state);
  setOptionalLabel(labels, `${labelPrefix}name`, properties.name);
  setOptionalLabel(labels, `${labelPrefix}state`, properties.vmState);
  setOptionalLabel(labels, `${labelPrefix}type`, properties.type);
  setOptionalLabel(labels, `${labelPrefix}boot_volume_id`, recordOrEmpty(properties.bootVolume).id);

  for (const [nicName, nicIPs] of ipsByNicName) {
    labels[`${labelPrefix}nic_ip_${labelName(nicName)}`] = joinedList(nicIPs);
  }

  const volumes = recordOrEmpty(entities.volumes);
  const volumeItems = Array.isArray(volumes.items) ? volumes.items : [];
  if (volumeItems.length > 0) {
    const firstVolume = recordOrEmpty(volumeItems[0]);
    setOptionalLabel(labels, `${labelPrefix}boot_image_id`, recordOrEmpty(firstVolume.properties).image);
  }

  return targetGroup(hostPort(ips[0]!, port), labels);
}

export class IonosDiscovery {
  private readonly client: HttpClient;

  constructor(private readonly config: IonosSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const collection = await this.listServers(signal);
    return Object.freeze(collection.items.flatMap((server) => {
      const group = serverTarget(server, collection.id, this.config.port);
      return group === undefined ? [] : [group];
    }));
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async listServers(signal: AbortSignal): Promise<ServerCollection> {
    const path = `datacenters/${encodeURIComponent(this.config.datacenterId)}/servers`;
    const items: JsonRecord[] = [];
    let offset = 0;
    let collectionId: string | undefined;
    let pageCount = 0;
    while (true) {
      if (pageCount >= maximumPages) {throw new RangeError('IONOS server pagination exceeded the configured page limit');}
      pageCount += 1;
      const url = new URL(path, apiBase);
      url.searchParams.set('depth', '3');
      url.searchParams.set('limit', String(pageSize));
      url.searchParams.set('offset', String(offset));
      url.searchParams.set('pretty', 'false');
      const payload = asRecord(await this.requestJson(url, signal), 'IONOS server collection response');
      collectionId ??= stringValue(payload.id);
      if (payload.items === undefined || payload.items === null) {return Object.freeze({
        ...(collectionId === undefined ? {} : { id: collectionId }),
        items: Object.freeze(items),
      });}
      if (!Array.isArray(payload.items)) {throw new TypeError('IONOS server collection items must be an array');}
      const pageItems = payload.items.map((item, index) => asRecord(item, `IONOS servers[${offset + index}]`));
      items.push(...pageItems);
      if (pageItems.length < pageSize) {return Object.freeze({
        ...(collectionId === undefined ? {} : { id: collectionId }),
        items: Object.freeze(items),
      });}
      offset += pageItems.length;
    }
  }

  private async requestJson(url: URL, signal: AbortSignal): Promise<unknown> {
    for (let attempt = 0; attempt <= maximumRetries; attempt += 1) {
      let response: Response;
      try {
        response = await this.client.request(url, {
          headers: {
            accept: 'application/json',
            'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        });
      } catch (error) {
        if (signal.aborted || attempt === maximumRetries) {throw error;}
        await abortableDelay(Math.min(250 * (2 ** attempt), 4_000), signal);
        continue;
      }
      if (!response.ok) {
        if (retryableStatuses.has(response.status) && attempt < maximumRetries) {
          const delayMs = retryDelay(response, attempt);
          await response.body?.cancel().catch(() => undefined);
          await abortableDelay(delayMs, signal);
          continue;
        }
        const detail = (await response.text().catch(() => '')).slice(0, 512);
        throw new Error(`IONOS Cloud API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      }
      try {
        return await response.json();
      } catch (error) {
        throw new TypeError(`IONOS Cloud API returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error('IONOS Cloud API request retry limit was exceeded');
  }
}

export async function validateIonosSdConfig(config: IonosSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new IonosDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
