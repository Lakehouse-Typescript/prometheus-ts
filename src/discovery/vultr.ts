import type { VultrSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';

const apiBase = new URL('https://api.vultr.com/v2/');
const requestTimeoutMs = 30_000;
const pageSize = 100;
const maximumPages = 10_000;
const maximumRetries = 3;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const labelPrefix = '__meta_vultr_instance_';

type JsonRecord = Record<string, unknown>;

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

function scalarLabel(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function separatedList(values: readonly string[]): string | undefined {
  return values.length === 0 ? undefined : `,${values.join(',')},`;
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
}

function instanceTarget(value: unknown, index: number, port: number): FileTargetGroup | undefined {
  const instance = asRecord(value, `Vultr instances[${index}]`);
  const mainIp = scalarLabel(instance.main_ip);
  if (mainIp.length === 0) {return undefined;}
  const labels: Record<string, string> = {
    [`${labelPrefix}id`]: scalarLabel(instance.id),
    [`${labelPrefix}label`]: scalarLabel(instance.label),
    [`${labelPrefix}os`]: scalarLabel(instance.os),
    [`${labelPrefix}os_id`]: scalarLabel(instance.os_id),
    [`${labelPrefix}region`]: scalarLabel(instance.region),
    [`${labelPrefix}plan`]: scalarLabel(instance.plan),
    [`${labelPrefix}main_ip`]: mainIp,
    [`${labelPrefix}main_ipv6`]: scalarLabel(instance.v6_main_ip),
    [`${labelPrefix}internal_ip`]: scalarLabel(instance.internal_ip),
    [`${labelPrefix}hostname`]: scalarLabel(instance.hostname),
    [`${labelPrefix}server_status`]: scalarLabel(instance.server_status),
    [`${labelPrefix}vcpu_count`]: scalarLabel(instance.vcpu_count),
    [`${labelPrefix}ram_mb`]: scalarLabel(instance.ram),
    [`${labelPrefix}allowed_bandwidth_gb`]: scalarLabel(instance.allowed_bandwidth),
    [`${labelPrefix}disk_gb`]: scalarLabel(instance.disk),
  };
  const features = separatedList(stringList(instance.features));
  if (features !== undefined) {labels[`${labelPrefix}features`] = features;}
  const tags = separatedList(stringList(instance.tags));
  if (tags !== undefined) {labels[`${labelPrefix}tags`] = tags;}
  return targetGroup(hostPort(mainIp, port), labels);
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Vultr discovery was aborted'));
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
      reject(signal.reason ?? new Error('Vultr discovery was aborted'));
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

export class VultrDiscovery {
  private readonly client: HttpClient;

  constructor(private readonly config: VultrSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const instances = await this.listInstances(signal);
    return Object.freeze(instances.flatMap((instance, index) => {
      const group = instanceTarget(instance, index, this.config.port);
      return group === undefined ? [] : [group];
    }));
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async listInstances(signal: AbortSignal): Promise<unknown[]> {
    const instances: unknown[] = [];
    const visitedCursors = new Set<string>();
    let cursor: string | undefined;
    let pageCount = 0;
    while (true) {
      if (pageCount >= maximumPages) {throw new RangeError('Vultr instance pagination exceeded the configured page limit');}
      pageCount += 1;
      if (cursor !== undefined) {
        if (visitedCursors.has(cursor)) {throw new Error('Vultr instance pagination returned a repeated cursor');}
        visitedCursors.add(cursor);
      }
      const url = new URL('instances', apiBase);
      url.searchParams.set('per_page', String(pageSize));
      if (cursor !== undefined) {url.searchParams.set('cursor', cursor);}
      const payload = asRecord(await this.requestJson(url, signal), 'Vultr instances response');
      if (!Array.isArray(payload.instances)) {throw new TypeError('Vultr instances response must include an instances array');}
      instances.push(...payload.instances);
      const nextCursor = scalarLabel(recordOrEmpty(recordOrEmpty(payload.meta).links).next);
      if (nextCursor.length === 0) {return instances;}
      cursor = nextCursor;
    }
  }

  private async requestJson(url: URL, signal: AbortSignal): Promise<unknown> {
    for (let attempt = 0; attempt <= maximumRetries; attempt += 1) {
      let response: Response;
      try {
        const apiKey = process.env.VULTR_API_KEY;
        response = await this.client.request(url, {
          headers: {
            accept: 'application/json',
            'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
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
        throw new Error(`Vultr API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      }
      try {
        return await response.json();
      } catch (error) {
        throw new TypeError(`Vultr API returned invalid JSON: ${(error as Error).message}`);
      }
    }
    throw new Error('Vultr API request retry limit was exceeded');
  }
}

export async function validateVultrSdConfig(config: VultrSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new VultrDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
