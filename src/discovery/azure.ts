import { Headers, type Response } from 'undici';
import type { AzureSdConfig } from '../config/index.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import { HttpClient } from '../util/http-client.js';
import type { AzureIdentitySdk, TokenCredential } from './azure-identity-types.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const computeApiVersion = '2026-03-01';
const networkApiVersion = '2026-03-01';
const requestTimeoutMs = 30_000;
const maximumRetryAttempts = 3;
const maximumNetworkInterfaceCacheSize = 5_000;
const retryableStatuses = new Set([408, 429, 500, 502, 503, 504, 508]);
const labelPrefix = '__meta_azure_';

type JsonRecord = Record<string, unknown>;
type ArmEnvironment = Readonly<{ endpoint: string; authorityHost: string; scope: string }>;
type AzureRuntime = Readonly<{ sdk: AzureIdentitySdk; environment: ArmEnvironment; credential: TokenCredential }>;

function asRecord(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be an object`);
  }
  return value as JsonRecord;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function recordValue(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function objectItems(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) {return [];}
  return value.flatMap((item) => {
    const record = recordValue(item);
    return record === undefined ? [] : [record];
  });
}

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function formatHostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function environmentFor(name: string, sdk: AzureIdentitySdk): ArmEnvironment {
  const environments: Readonly<Record<string, ArmEnvironment>> = {
    AZURECHINACLOUD: Object.freeze({
      endpoint: 'https://management.chinacloudapi.cn',
      authorityHost: sdk.AzureAuthorityHosts.AzureChina,
      scope: 'https://management.chinacloudapi.cn/.default',
    }),
    AZURECLOUD: Object.freeze({
      endpoint: 'https://management.azure.com',
      authorityHost: sdk.AzureAuthorityHosts.AzurePublicCloud,
      scope: 'https://management.azure.com/.default',
    }),
    AZUREGERMANCLOUD: Object.freeze({
      endpoint: 'https://management.azure.com',
      authorityHost: sdk.AzureAuthorityHosts.AzurePublicCloud,
      scope: 'https://management.azure.com/.default',
    }),
    AZUREPUBLICCLOUD: Object.freeze({
      endpoint: 'https://management.azure.com',
      authorityHost: sdk.AzureAuthorityHosts.AzurePublicCloud,
      scope: 'https://management.azure.com/.default',
    }),
    AZUREUSGOVERNMENT: Object.freeze({
      endpoint: 'https://management.usgovcloudapi.net',
      authorityHost: sdk.AzureAuthorityHosts.AzureGovernment,
      scope: 'https://management.usgovcloudapi.net/.default',
    }),
    AZUREUSGOVERNMENTCLOUD: Object.freeze({
      endpoint: 'https://management.usgovcloudapi.net',
      authorityHost: sdk.AzureAuthorityHosts.AzureGovernment,
      scope: 'https://management.usgovcloudapi.net/.default',
    }),
  };
  const environment = environments[name.toUpperCase()];
  if (environment === undefined) {throw new TypeError(`Azure SD environment ${JSON.stringify(name)} is not supported`);}
  return environment;
}

function createCredential(config: AzureSdConfig, environment: ArmEnvironment, sdk: AzureIdentitySdk): TokenCredential {
  switch (config.authenticationMethod) {
    case 'OAuth':
      return new sdk.ClientSecretCredential(config.tenantId ?? '', config.clientId ?? '', config.clientSecret ?? '', {
        authorityHost: environment.authorityHost,
      });
    case 'ManagedIdentity':
      return config.clientId === undefined
        ? new sdk.ManagedIdentityCredential()
        : new sdk.ManagedIdentityCredential({ clientId: config.clientId });
    case 'SDK':
      return new sdk.DefaultAzureCredential({
        authorityHost: environment.authorityHost,
        ...(config.tenantId === undefined ? {} : { tenantId: config.tenantId }),
      });
    case 'WorkloadIdentity':
      return new sdk.WorkloadIdentityCredential({
        authorityHost: environment.authorityHost,
      });
  }
}

function groupForTarget(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
}

function resourceGroupFromId(resourceId: string): string {
  const segments = resourceId.split('/');
  const index = segments.findIndex((segment) => segment.toLowerCase() === 'resourcegroups');
  return index < 0 ? '' : decodeURIComponent(segments[index + 1] ?? '');
}

function powerState(value: unknown): string {
  for (const status of objectItems(value)) {
    const code = stringValue(status.code);
    if (code?.startsWith('PowerState/')) {return code.slice('PowerState/'.length);}
  }
  return '';
}

function networkInterfaceIds(value: unknown): string[] {
  const profile = recordValue(value);
  return objectItems(profile?.networkInterfaces)
    .map((item) => stringValue(item.id))
    .filter((id): id is string => id !== undefined && id.length > 0);
}

type AzureMachine = Readonly<{
  id: string;
  name: string;
  computerName: string;
  osType: string;
  location: string;
  scaleSet: string;
  instanceId: string;
  tags: Readonly<Record<string, unknown>>;
  networkInterfaces: readonly string[];
  size: string;
  powerState: string;
}>;

function machineFromVm(value: JsonRecord, scaleSetName = ''): AzureMachine | undefined {
  const id = stringValue(value.id);
  const name = stringValue(value.name);
  if (id === undefined || name === undefined) {return undefined;}
  const properties = recordValue(value.properties) ?? {};
  const storage = recordValue(properties.storageProfile) ?? {};
  const osDisk = recordValue(storage.osDisk) ?? {};
  const osProfile = recordValue(properties.osProfile) ?? {};
  const hardwareProfile = recordValue(properties.hardwareProfile) ?? {};
  const instanceView = recordValue(properties.instanceView) ?? {};
  return Object.freeze({
    id,
    name,
    computerName: stringValue(osProfile.computerName) ?? '',
    osType: stringValue(osDisk.osType) ?? '',
    location: stringValue(value.location) ?? '',
    scaleSet: scaleSetName,
    instanceId: stringValue(value.instanceId) ?? '',
    tags: Object.freeze(recordValue(value.tags) ?? {}),
    networkInterfaces: Object.freeze(networkInterfaceIds(properties.networkProfile)),
    size: stringValue(hardwareProfile.vmSize) ?? '',
    powerState: powerState(instanceView.statuses),
  });
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workers = Math.min(values.length, concurrency);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) {return;}
      const value = values[index];
      if (value === undefined) {continue;}
      results[index] = await operation(value, index);
    }
  }));
  return results;
}

class AzureNotFoundError extends Error {}

function retryDelayMs(response: Response, attempt: number): number {
  const retryAfterMs = response.headers.get('x-ms-retry-after-ms');
  if (retryAfterMs !== null) {
    const milliseconds = Number(retryAfterMs);
    if (Number.isFinite(milliseconds) && milliseconds >= 0) {return Math.min(30_000, milliseconds);}
  }
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {return Math.min(30_000, seconds * 1_000);}
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) {return Math.min(30_000, Math.max(0, date - Date.now()));}
  }
  return Math.min(30_000, 500 * (2 ** attempt));
}

async function waitForRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {throw signal.reason ?? new Error('Azure request was aborted');}
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(finish, milliseconds);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve();
    }
    function abort(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason ?? new Error('Azure request was aborted'));
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export class AzureDiscovery {
  private runtimePromise: Promise<AzureRuntime> | undefined;
  private readonly httpClient: HttpClient;
  private readonly networkInterfaceCache = new Map<string, Promise<JsonRecord>>();
  private readonly networkInterfaceExpiry = new WeakMap<Promise<JsonRecord>,
    number>();
  private lastPowerStates = new Map<string, string>();

  constructor(private readonly config: AzureSdConfig, baseDirectory = process.cwd()) {
    this.httpClient = new HttpClient(config.httpConfig, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const powerStatesPromise = this.readPowerStates(signal);
    const [vms, scaleSets] = await Promise.all([
      this.listVmMachines(signal),
      this.listScaleSets(signal),
    ]);
    const scaleSetMachines = (await mapConcurrent(scaleSets, 10, async (scaleSet) =>
      this.listScaleSetMachines(scaleSet, signal))).flat();
    const powerStates = await powerStatesPromise;
    const machines = [...vms, ...scaleSetMachines].map((machine) => machine.powerState
      ? machine
      : Object.freeze({ ...machine, powerState: powerStates.get(machine.id.toLowerCase()) ?? '' }));
    const targets = await mapConcurrent(machines, 16, (machine) => this.machineTarget(machine, signal));
    return Object.freeze(targets.flatMap((target) => target === undefined ? [] : [target]));
  }

  async validate(): Promise<void> {
    await this.runtime();
    await this.httpClient.validate();
  }

  async close(): Promise<void> {
    await this.httpClient.close();
  }

  private runtime(): Promise<AzureRuntime> {
    if (this.runtimePromise === undefined) {
      this.runtimePromise = loadProviderPackage<AzureIdentitySdk>('@azure/identity', 'Azure').then((sdk) => {
        const environment = environmentFor(this.config.environment, sdk);
        return Object.freeze({
          sdk,
          environment,
          credential: createCredential(this.config, environment, sdk),
        });
      });
    }
    return this.runtimePromise;
  }

  private async subscriptionPath(): Promise<string> {
    const { environment } = await this.runtime();
    return `${environment.endpoint}/subscriptions/${encodeURIComponent(this.config.subscriptionId)}`;
  }

  private async listResources(url: URL, signal: AbortSignal): Promise<JsonRecord[]> {
    const { environment } = await this.runtime();
    const resources: JsonRecord[] = [];
    const visited = new Set<string>();
    let pageUrl = url;
    while (true) {
      const pageKey = pageUrl.toString();
      if (visited.has(pageKey)) {throw new Error('Azure API pagination returned a repeated URL');}
      visited.add(pageKey);
      const payload = await this.requestJson(pageUrl, signal);
      if (!Array.isArray(payload.value)) {throw new TypeError('Azure API response value must be a sequence');}
      resources.push(...objectItems(payload.value));
      const nextLink = stringValue(payload.nextLink);
      if (nextLink === undefined || nextLink.length === 0) {return resources;}
      const nextUrl = new URL(nextLink, pageUrl);
      if (nextUrl.origin !== new URL(environment.endpoint).origin || nextUrl.username || nextUrl.password || nextUrl.hash) {
        throw new TypeError('Azure API pagination returned a URL outside the configured cloud endpoint');
      }
      pageUrl = nextUrl;
    }
  }

  private async requestJson(url: URL, signal: AbortSignal): Promise<JsonRecord> {
    const { environment, credential } = await this.runtime();
    const token = await credential.getToken(environment.scope, { abortSignal: signal });
    if (!token?.token) {throw new Error('Azure identity did not return an access token');}
    const headers = new Headers({
      accept: 'application/json',
      authorization: `Bearer ${token.token}`,
      'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
    });
    let response: Response;
    for (let attempt = 0; ; attempt += 1) {
      response = await this.httpClient.request(url, {
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
      }, {
        preserveRequestHeaders: ['authorization'],
        skipConfiguredAuthorization: true,
      });
      if (!retryableStatuses.has(response.status) || attempt >= maximumRetryAttempts) {break;}
      const backoffMs = retryDelayMs(response, attempt);
      await response.body?.cancel().catch(() => undefined);
      await waitForRetry(backoffMs, signal);
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      throw new AzureNotFoundError(`Azure API resource was not found at ${url.pathname}`);
    }
    if (response.status !== 200) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Azure API returned HTTP ${response.status} for ${url.pathname}${detail ? `: ${detail.slice(0, 4_000)}` : ''}`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new TypeError(`Azure API returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    return asRecord(payload, 'Azure API response');
  }

  private async listVmMachines(signal: AbortSignal): Promise<AzureMachine[]> {
    const subscriptionPath = await this.subscriptionPath();
    const path = this.config.resourceGroup === undefined || this.config.resourceGroup.length === 0
      ? `${subscriptionPath}/providers/Microsoft.Compute/virtualMachines`
      : `${subscriptionPath}/resourceGroups/${encodeURIComponent(this.config.resourceGroup)}/providers/Microsoft.Compute/virtualMachines`;
    const url = new URL(path);
    url.searchParams.set('api-version', computeApiVersion);
    const values = await this.listResources(url, signal);
    return values.flatMap((value) => {
      const machine = machineFromVm(value);
      return machine === undefined ? [] : [machine];
    });
  }

  private async listScaleSets(signal: AbortSignal): Promise<JsonRecord[]> {
    const subscriptionPath = await this.subscriptionPath();
    const path = this.config.resourceGroup === undefined || this.config.resourceGroup.length === 0
      ? `${subscriptionPath}/providers/Microsoft.Compute/virtualMachineScaleSets`
      : `${subscriptionPath}/resourceGroups/${encodeURIComponent(this.config.resourceGroup)}/providers/Microsoft.Compute/virtualMachineScaleSets`;
    const url = new URL(path);
    url.searchParams.set('api-version', computeApiVersion);
    return this.listResources(url, signal);
  }

  private async listScaleSetMachines(scaleSet: JsonRecord, signal: AbortSignal): Promise<AzureMachine[]> {
    const scaleSetId = stringValue(scaleSet.id);
    const scaleSetName = stringValue(scaleSet.name);
    if (scaleSetId === undefined || scaleSetName === undefined) {return [];}
    const resourceGroup = resourceGroupFromId(scaleSetId);
    if (resourceGroup.length === 0) {return [];}
    const properties = recordValue(scaleSet.properties) ?? {};
    const orchestrationMode = stringValue(properties.orchestrationMode);
    const subscriptionPath = await this.subscriptionPath();
    const url = new URL(
      `${subscriptionPath}/resourceGroups/${encodeURIComponent(resourceGroup)}/providers/Microsoft.Compute/virtualMachineScaleSets/${encodeURIComponent(scaleSetName)}/virtualMachines`,
    );
    url.searchParams.set('api-version', computeApiVersion);
    if (orchestrationMode !== 'Flexible') {url.searchParams.set('$expand', 'instanceView');}
    const values = await this.listResources(url, signal);
    return values.flatMap((value) => {
      const machine = machineFromVm(value, scaleSetName);
      return machine === undefined ? [] : [machine];
    });
  }

  private async readPowerStates(signal: AbortSignal): Promise<Map<string, string>> {
    const subscriptionPath = await this.subscriptionPath();
    const url = new URL(`${subscriptionPath}/providers/Microsoft.Compute/virtualMachines`);
    url.searchParams.set('api-version', computeApiVersion);
    url.searchParams.set('statusOnly', 'true');
    try {
      const values = await this.listResources(url, signal);
      const states = new Map<string, string>();
      for (const machine of values) {
        const id = stringValue(machine.id);
        if (id === undefined) {continue;}
        const properties = recordValue(machine.properties) ?? {};
        const instanceView = recordValue(properties.instanceView) ?? {};
        states.set(id.toLowerCase(), powerState(instanceView.statuses));
      }
      this.lastPowerStates = states;
    } catch (error) {
      if (signal.aborted) {throw error;}
    }
    return this.lastPowerStates;
  }

  private async networkInterface(id: string, signal: AbortSignal): Promise<JsonRecord> {
    const key = id.toLowerCase();
    const existing = this.networkInterfaceCache.get(key);
    if (existing !== undefined &&
      (this.networkInterfaceExpiry.get(existing) ?? 0) > Date.now()) {
      this.networkInterfaceCache.delete(key);
      this.networkInterfaceCache.set(key, existing);
      return existing;
    }
    if (existing !== undefined) {this.networkInterfaceCache.delete(key);}
    const { environment } = await this.runtime();
    const url = new URL(id, environment.endpoint);
    if (url.origin !== new URL(environment.endpoint).origin || !url.pathname.startsWith('/subscriptions/')) {
      throw new TypeError(`Azure network interface ID ${JSON.stringify(id)} is outside the configured cloud endpoint`);
    }
    url.searchParams.set('api-version', networkApiVersion);
    url.searchParams.set('$expand', 'IPConfigurations/PublicIPAddress');
    const request = this.requestJson(url, signal).catch((error: unknown) => {
      if (this.networkInterfaceCache.get(key) === request) {this.networkInterfaceCache.delete(key);}
      throw error;
    });
    this.networkInterfaceExpiry.set(
      request, Date.now() + (this.config.refreshIntervalMs ?? 60_000),
    );
    this.networkInterfaceCache.set(key, request);
    while (this.networkInterfaceCache.size > maximumNetworkInterfaceCacheSize) {
      const oldest = this.networkInterfaceCache.keys().next().value as string | undefined;
      if (oldest === undefined) {break;}
      this.networkInterfaceCache.delete(oldest);
    }
    return request;
  }

  private async machineTarget(machine: AzureMachine, signal: AbortSignal): Promise<FileTargetGroup | undefined> {
    const labels: Record<string, string> = {
      [`${labelPrefix}subscription_id`]: this.config.subscriptionId,
      [`${labelPrefix}tenant_id`]: this.config.tenantId ?? '',
      [`${labelPrefix}machine_id`]: machine.id,
      [`${labelPrefix}machine_resource_group`]: resourceGroupFromId(machine.id),
      [`${labelPrefix}machine_name`]: machine.name,
      [`${labelPrefix}machine_computer_name`]: machine.computerName,
      [`${labelPrefix}machine_os_type`]: machine.osType,
      [`${labelPrefix}machine_location`]: machine.location,
      [`${labelPrefix}machine_size`]: machine.size,
      [`${labelPrefix}machine_state`]: machine.powerState,
    };
    if (machine.scaleSet.length > 0) {labels[`${labelPrefix}machine_scale_set`] = machine.scaleSet;}
    for (const [name, value] of Object.entries(machine.tags)) {
      if (typeof value === 'string') {labels[`${labelPrefix}machine_tag_${labelName(name)}`] = value;}
    }

    for (const networkInterfaceId of machine.networkInterfaces) {
      let networkInterface: JsonRecord;
      try {
        networkInterface = await this.networkInterface(networkInterfaceId, signal);
      } catch (error) {
        if (error instanceof AzureNotFoundError) {return undefined;}
        throw error;
      }
      const properties = recordValue(networkInterface.properties);
      if (properties === undefined) {continue;}
      if (typeof properties.primary !== 'boolean') {return undefined;}
      if (!properties.primary) {continue;}
      for (const ipConfig of objectItems(properties.ipConfigurations)) {
        const ipProperties = recordValue(ipConfig.properties);
        if (ipProperties === undefined) {continue;}
        const publicIpProperties = recordValue(recordValue(ipProperties.publicIPAddress)?.properties);
        const publicIp = stringValue(publicIpProperties?.ipAddress);
        if (publicIp !== undefined) {labels[`${labelPrefix}machine_public_ip`] = publicIp;}
        const privateIp = stringValue(ipProperties.privateIPAddress);
        if (privateIp === undefined) {
          throw new Error(`Azure could not find a private IP for VM ${machine.name}`);
        }
        labels[`${labelPrefix}machine_private_ip`] = privateIp;
        return groupForTarget(formatHostPort(privateIp, this.config.port), labels);
      }
    }
    return undefined;
  }
}

export async function validateAzureSdConfig(config: AzureSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new AzureDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
