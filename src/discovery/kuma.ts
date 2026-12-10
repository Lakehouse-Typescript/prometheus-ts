import { hostname } from 'node:os';
import { Headers } from 'undici';
import type { KumaSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';

const requestTimeoutBufferMs = 15_000;
const monitoringAssignmentTypeUrl = 'type.googleapis.com/kuma.observability.v1.MonitoringAssignment';
const monitoringAssignmentResourceType = 'monitoringassignments';
const metaPrefix = '__meta_kuma_';
type JsonRecord = Record<string, unknown>;

function record(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(context + ' must be an object');
  }
  return value as JsonRecord;
}

function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined || value === null) {return undefined;}
  if (typeof value !== 'string') {throw new TypeError(context + ' must be a string');}
  return value;
}

function stringLabels(value: unknown, context: string): Readonly<Record<string, string>> {
  if (value === undefined || value === null) {return Object.freeze({});}
  const labels = record(value, context);
  const result: Record<string, string> = {};
  for (const [name, labelValue] of Object.entries(labels)) {
    if (typeof labelValue !== 'string') {throw new TypeError(context + '.' + name + ' must be a string');}
    result[name] = labelValue;
  }
  return Object.freeze(result);
}

function resourceLabels(values: Readonly<Record<string, string>>): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    labels[metaPrefix + 'label_' + name.replace(/[^a-zA-Z0-9_]/gu, '_')] = value;
  }
  return labels;
}

function targetGroup(assignmentValue: unknown): readonly FileTargetGroup[] {
  const assignment = record(assignmentValue, 'Kuma MonitoringAssignment');
  const mesh = optionalString(assignment.mesh, 'Kuma MonitoringAssignment.mesh') ?? '';
  const service = optionalString(assignment.service, 'Kuma MonitoringAssignment.service') ?? '';
  const commonLabels = resourceLabels(stringLabels(assignment.labels, 'Kuma MonitoringAssignment.labels'));
  const targets = assignment.targets;
  if (targets === undefined || targets === null) {return Object.freeze([]);}
  if (!Array.isArray(targets)) {throw new TypeError('Kuma MonitoringAssignment.targets must be an array');}

  const groups: FileTargetGroup[] = [];
  for (const [index, targetValue] of targets.entries()) {
    const target = record(targetValue, 'Kuma MonitoringAssignment.targets[' + index + ']');
    const name = optionalString(target.name, 'Kuma MonitoringAssignment.targets[' + index + '].name') ?? '';
    const address = optionalString(target.address, 'Kuma MonitoringAssignment.targets[' + index + '].address') ?? '';
    if (address.length === 0) {continue;}
    const labels: Record<string, string> = {
      ...resourceLabels(stringLabels(target.labels, 'Kuma MonitoringAssignment.targets[' + index + '].labels')),
      ...commonLabels,
      [metaPrefix + 'mesh']: mesh,
      [metaPrefix + 'service']: service,
      [metaPrefix + 'dataplane']: name,
      __address__: address,
      __scheme__: optionalString(target.scheme, 'Kuma MonitoringAssignment.targets[' + index + '].scheme') ?? '',
      __metrics_path__: optionalString(target.metricsPath, 'Kuma MonitoringAssignment.targets[' + index + '].metricsPath') ?? '',
      instance: name,
    };
    groups.push(Object.freeze({
      targets: Object.freeze([address]),
      labels: Object.freeze(labels),
    }));
  }
  return Object.freeze(groups);
}

function durationQueryValue(milliseconds: number): string {
  if (milliseconds % 1_000 === 0) {return String(milliseconds / 1_000) + 's';}
  return String(milliseconds) + 'ms';
}

export class KumaDiscovery {
  private readonly client: HttpClient;
  private readonly clientId: string;
  private versionInfo = '';
  private responseNonce = '';
  private latestGroups: readonly FileTargetGroup[] = Object.freeze([]);

  constructor(private readonly config: KumaSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
    this.clientId = config.clientId || hostname() || 'prometheus';
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const endpoint = new URL(this.config.server);
    const basePath = endpoint.pathname.replace(/\/+$/u, '');
    endpoint.pathname = basePath + '/v3/discovery:' + monitoringAssignmentResourceType;
    endpoint.searchParams.set('fetch-timeout', durationQueryValue(this.config.fetchTimeoutMs));

    const request = {
      versionInfo: this.versionInfo,
      responseNonce: this.responseNonce,
      typeUrl: monitoringAssignmentTypeUrl,
      resourceNames: [],
      node: { id: this.clientId },
    };
    const response = await this.client.request(endpoint, {
      method: 'POST',
      headers: new Headers({
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
      }),
      body: JSON.stringify(request),
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(this.config.fetchTimeoutMs + requestTimeoutBufferMs),
      ]),
    });
    if (response.status === 304) {return this.latestGroups;}
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error('Kuma MADS API returned HTTP ' + response.status
        + (body ? ': ' + body.slice(0, 512) : ''));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch (error) {
      throw new TypeError('Kuma MADS API returned invalid JSON: '
        + (error instanceof Error ? error.message : String(error)));
    }
    const discoveryResponse = record(parsed, 'Kuma xDS DiscoveryResponse');
    this.versionInfo = optionalString(discoveryResponse.versionInfo, 'Kuma xDS DiscoveryResponse.versionInfo') ?? '';
    this.responseNonce = optionalString(discoveryResponse.nonce, 'Kuma xDS DiscoveryResponse.nonce') ?? '';
    const typeUrl = optionalString(discoveryResponse.typeUrl, 'Kuma xDS DiscoveryResponse.typeUrl') ?? '';
    if (typeUrl !== monitoringAssignmentTypeUrl) {
      throw new TypeError('Kuma MADS API returned unexpected resource type URL ' + JSON.stringify(typeUrl));
    }

    const resourceValues = discoveryResponse.resources;
    if (resourceValues !== undefined && resourceValues !== null && !Array.isArray(resourceValues)) {
      throw new TypeError('Kuma xDS DiscoveryResponse.resources must be an array');
    }
    const groups: FileTargetGroup[] = [];
    for (const [index, resourceValue] of ((resourceValues ?? []) as unknown[]).entries()) {
      const resource = record(resourceValue, 'Kuma xDS DiscoveryResponse.resources[' + index + ']');
      const resourceType = optionalString(resource['@type'], 'Kuma xDS Any.@type') ?? '';
      if (resourceType !== monitoringAssignmentTypeUrl) {
        throw new TypeError('Kuma xDS resource ' + index + ' has unexpected type URL ' + JSON.stringify(resourceType));
      }
      groups.push(...targetGroup(resource));
    }
    this.latestGroups = Object.freeze(groups);
    return this.latestGroups;
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export async function validateKumaSdConfig(config: KumaSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new KumaDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
