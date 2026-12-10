import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { MarathonSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';

const requestTimeoutMs = 30_000;
const metaPrefix = '__meta_marathon_';
const appListPath = '/v2/apps/';
const appListQuery = 'apps.tasks';

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function number(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) {return undefined;}
  return value;
}

function sanitizeLabel(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/g, '_');
}

function labelsFromMap(value: unknown, prefix: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [name, labelValue] of Object.entries(record(value))) {
    labels[prefix + sanitizeLabel(name)] = text(labelValue);
  }
  return labels;
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return formattedHost + ':' + port;
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({
    targets: Object.freeze([address]),
    labels: Object.freeze(labels),
  });
}

function appMetaLabels(app: JsonRecord): Record<string, string> {
  const container = record(app.container);
  const docker = record(container.docker);
  return {
    [metaPrefix + 'app']: text(app.id),
    [metaPrefix + 'image']: text(docker.image),
    ...labelsFromMap(app.labels, metaPrefix + 'app_label_'),
  };
}

type PortChoice = Readonly<{
  port: number;
  labels: unknown;
  labelPrefix: string;
}>;

function portChoices(app: JsonRecord): readonly PortChoice[] {
  const container = record(app.container);
  const docker = record(container.docker);
  const modernMappings = array(container.portMappings);
  const legacyMappings = array(docker.portMappings);
  const mappings = modernMappings.length > 0 ? modernMappings : legacyMappings;
  if (mappings.length > 0) {
    return mappings.map((value) => {
      const mapping = record(value);
      const containerPort = number(mapping.containerPort) ?? 0;
      const hostPortValue = number(mapping.hostPort) ?? 0;
      return Object.freeze({
        port: isContainerNetwork(app) ? containerPort : hostPortValue,
        labels: mapping.labels,
        labelPrefix: metaPrefix + 'port_mapping_label_',
      });
    });
  }

  const definitions = array(app.portDefinitions);
  if (definitions.length > 0) {
    const requirePorts = app.requirePorts === true;
    return definitions.map((value) => {
      const definition = record(value);
      return Object.freeze({
        port: requirePorts ? number(definition.port) ?? 0 : 0,
        labels: definition.labels,
        labelPrefix: metaPrefix + 'port_definition_label_',
      });
    });
  }
  return Object.freeze([]);
}

function isContainerNetwork(app: JsonRecord): boolean {
  const networks = array(app.networks);
  return networks.length > 0 && text(record(networks[0]).mode) === 'container';
}

function taskPortValues(task: JsonRecord): number[] {
  return array(task.ports).map((value) => number(value) ?? 0);
}

function taskHost(task: JsonRecord, containerNetwork: boolean): string {
  if (containerNetwork) {
    const addresses = array(task.ipAddresses);
    const address = text(record(addresses[0]).ipAddress);
    if (address.length > 0) {return address;}
  }
  return text(task.host);
}

function appTargetGroups(app: JsonRecord): FileTargetGroup[] {
  const commonLabels = appMetaLabels(app);
  const containerNetwork = isContainerNetwork(app);
  const configuredPorts = portChoices(app);
  const groups: FileTargetGroup[] = [];

  for (const taskValue of array(app.tasks)) {
    const task = record(taskValue);
    const host = taskHost(task, containerNetwork);
    if (host.length === 0) {continue;}
    const taskPorts = taskPortValues(task);
    const choices: readonly PortChoice[] = configuredPorts.length > 0
      ? configuredPorts
      : taskPorts.map((port) => Object.freeze({ port, labels: {}, labelPrefix: '' }));

    for (let index = 0; index < choices.length; index += 1) {
      const choice = choices[index]!;
      const port = choice.port === 0 && taskPorts.length === choices.length
        ? taskPorts[index]!
        : choice.port;
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {continue;}
      const labels = {
        ...commonLabels,
        [metaPrefix + 'task']: text(task.id),
        [metaPrefix + 'port_index']: String(index),
        ...(choice.labelPrefix.length === 0 ? {} : labelsFromMap(choice.labels, choice.labelPrefix)),
      };
      groups.push(targetGroup(hostPort(host, port), labels));
    }
  }
  return groups;
}

function targetGroups(payload: unknown): readonly FileTargetGroup[] {
  const envelope = record(payload);
  if (!Array.isArray(envelope.apps)) {throw new TypeError('Marathon API response must contain an apps array');}
  const groups: FileTargetGroup[] = [];
  for (const value of envelope.apps) {groups.push(...appTargetGroups(record(value)));}
  return Object.freeze(groups);
}

function appsUrl(server: string): URL {
  const url = new URL(server);
  url.pathname = url.pathname.replace(/\/+$/u, '') + appListPath;
  url.searchParams.set('embed', appListQuery);
  return url;
}

export class MarathonDiscovery {
  private readonly client: HttpClient;
  private nextServerIndex = 0;

  constructor(private readonly config: MarathonSdConfig, private readonly baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const authorization = await this.authorizationHeader();
    const errors: Error[] = [];

    for (let offset = 0; offset < this.config.servers.length; offset += 1) {
      const serverIndex = (this.nextServerIndex + offset) % this.config.servers.length;
      const server = this.config.servers[serverIndex];
      if (server === undefined) {continue;}
      if (signal.aborted) {throw signal.reason ?? new Error('Marathon discovery was aborted');}
      const url = appsUrl(server);
      try {
        const response = await this.client.request(url, {
          headers: {
            accept: 'application/json',
            'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
            ...(authorization === undefined ? {} : { authorization }),
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        }, authorization === undefined ? {} : { skipConfiguredAuthorization: true });

        if (!response.ok) {
          const detail = (await response.text().catch(() => '')).slice(0, 512);
          const error = new Error(
            'Marathon server ' + url.host + ' returned HTTP ' + response.status + (detail ? ': ' + detail : ''),
          );
          errors.push(error);
          continue;
        }

        const body = await response.text();
        let payload: unknown;
        try {
          payload = JSON.parse(body) as unknown;
        } catch (error) {
          throw new TypeError('Marathon API returned invalid JSON: ' + (error as Error).message);
        }
        const groups = targetGroups(payload);
        this.nextServerIndex = (serverIndex + 1) % this.config.servers.length;
        return groups;
      } catch (error) {
        if (signal.aborted) {throw signal.reason ?? error;}
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }

    throw new AggregateError(errors, 'Unable to read Marathon applications from any configured server');
  }

  async validate(): Promise<void> {
    await this.client.validate();
    if (this.config.authTokenFile !== undefined) {
      await readFile(resolve(this.baseDirectory, this.config.authTokenFile), 'utf8');
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async authorizationHeader(): Promise<string | undefined> {
    const configured = this.config.authTokenFile === undefined
      ? this.config.authToken
      : (await readFile(resolve(this.baseDirectory, this.config.authTokenFile), 'utf8')).trim();
    if (configured === undefined || configured.length === 0) {return undefined;}
    if (/[\r\n]/u.test(configured)) {throw new TypeError('marathon_sd_configs.auth_token must not contain a line break');}
    return 'token=' + configured;
  }
}

export async function validateMarathonSdConfig(config: MarathonSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new MarathonDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
