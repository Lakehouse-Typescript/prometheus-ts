import type { TritonSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';

const requestTimeoutMs = 30_000;
const metaPrefix = '__meta_triton_';
type JsonRecord = Record<string, unknown>;

function record(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(context + ' must be an object');
  }
  return value as JsonRecord;
}

function records(value: unknown, context: string): readonly JsonRecord[] {
  if (value === undefined || value === null) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be an array');}
  return Object.freeze(value.map((entry, index) => record(entry, context + '[' + index + ']')));
}

function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined || value === null) {return undefined;}
  if (typeof value !== 'string') {throw new TypeError(context + ' must be a string');}
  return value;
}

function stringArray(value: unknown, context: string): readonly string[] {
  if (value === undefined || value === null) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be an array');}
  return Object.freeze(value.map((entry, index) => {
    if (typeof entry !== 'string') {throw new TypeError(context + '[' + index + '] must be a string');}
    return entry;
  }));
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({
    targets: Object.freeze([address]),
    labels: Object.freeze(labels),
  });
}

function containerTarget(container: JsonRecord, config: TritonSdConfig): FileTargetGroup {
  const context = 'Triton container';
  const vmId = optionalString(container.vm_uuid, context + '.vm_uuid') ?? '';
  const groups = stringArray(container.groups, context + '.groups');
  const labels: Record<string, string> = {
    [metaPrefix + 'machine_id']: vmId,
    [metaPrefix + 'machine_alias']: optionalString(container.vm_alias, context + '.vm_alias') ?? '',
    [metaPrefix + 'machine_brand']: optionalString(container.vm_brand, context + '.vm_brand') ?? '',
    [metaPrefix + 'machine_image']: optionalString(container.vm_image_uuid, context + '.vm_image_uuid') ?? '',
    [metaPrefix + 'server_id']: optionalString(container.server_uuid, context + '.server_uuid') ?? '',
  };
  if (groups.length > 0) {labels[metaPrefix + 'groups'] = ',' + groups.join(',') + ',';}
  return targetGroup(vmId + '.' + config.dnsSuffix + ':' + config.port, labels);
}

function computeNodeTarget(node: JsonRecord, config: TritonSdConfig): FileTargetGroup {
  const context = 'Triton compute node';
  const serverId = optionalString(node.server_uuid, context + '.server_uuid') ?? '';
  return targetGroup(serverId + '.' + config.dnsSuffix + ':' + config.port, {
    [metaPrefix + 'machine_id']: serverId,
    [metaPrefix + 'machine_alias']: optionalString(node.server_hostname, context + '.server_hostname') ?? '',
  });
}

export class TritonDiscovery {
  private readonly client: HttpClient;

  constructor(private readonly config: TritonSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const rolePath = this.config.role === 'cn' ? '/gz/discover' : '/discover';
    const url = new URL('/v' + this.config.version + rolePath,
      'https://' + this.config.endpoint + ':' + this.config.port);
    if (this.config.groups.length > 0) {url.searchParams.set('groups', this.config.groups.join(','));}

    const response = await this.client.request(url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error('Triton discovery API returned HTTP ' + response.status
        + (body ? ': ' + body.slice(0, 512) : ''));
    }

    let payloadValue: unknown;
    try {
      payloadValue = JSON.parse(body) as unknown;
    } catch (error) {
      throw new TypeError('Triton discovery API returned invalid JSON: '
        + (error as Error).message);
    }
    const payload = record(payloadValue, 'Triton discovery response');
    if (this.config.role === 'container') {
      return Object.freeze(records(payload.containers, 'Triton discovery response.containers')
        .map((container) => containerTarget(container, this.config)));
    }
    return Object.freeze(records(payload.cns, 'Triton discovery response.cns')
      .map((node) => computeNodeTarget(node, this.config)));
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export async function validateTritonSdConfig(config: TritonSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new TritonDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
