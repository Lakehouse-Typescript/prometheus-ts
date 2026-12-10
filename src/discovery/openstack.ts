import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Headers as UndiciHeaders } from 'undici';
import type { HttpClientConfig, OpenStackSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import { serviceEndpoint } from './openstack-catalog.js';
import type { AuthInput } from './openstack-auth-types.js';

const metaPrefix = '__meta_openstack_';
const requestTimeoutMs = 60_000;
const pageSize = 1_000;

type JsonRecord = Record<string, unknown>;
type CachedToken = Readonly<{
  value: string;
  expiresAt: number;
  catalog: readonly JsonRecord[];
}>;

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

function scalarMap(value: unknown): JsonRecord {
  return record(value);
}

function sanitizeLabel(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/g, '_');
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

function endpointUrl(endpoint: string, path: string): URL {
  const base = new URL(endpoint);
  base.pathname = base.pathname.replace(/\/+$/u, '') + '/';
  return new URL(path.replace(/^\/+/, ''), base);
}

function identityIsV2(endpoint: string): boolean {
  return /(?:^|\/)v2(?:\.0)?\/?$/u.test(new URL(endpoint).pathname);
}

function identityAuthUrl(endpoint: string): URL {
  return endpointUrl(endpoint, identityIsV2(endpoint) ? 'tokens' : 'auth/tokens');
}

function listNextLink(payload: JsonRecord, key: string, current: URL): URL | undefined {
  const links = array(payload[key + '_links']);
  const next = links.find((value) => text(record(value).rel) === 'next');
  const href = text(record(next).href);
  if (href.length === 0) {return undefined;}
  const url = new URL(href, current);
  if (url.origin !== current.origin) {
    throw new TypeError('OpenStack pagination links must remain on the same service endpoint');
  }
  return url;
}

function tlsOnlyHttpConfig(config: OpenStackSdConfig): HttpClientConfig | undefined {
  if (config.tlsConfig === undefined) {return undefined;}
  return Object.freeze({
    tlsConfig: config.tlsConfig,
    followRedirects: true,
    proxyFromEnvironment: false,
    proxyConnectHeader: Object.freeze({}),
    httpHeaders: Object.freeze({}),
  });
}

function environmentOrConfigured(configured: string | undefined, environmentKey: string): string | undefined {
  if (configured !== undefined && configured.length > 0) {return configured;}
  const environmentValue = process.env[environmentKey];
  return environmentValue === undefined || environmentValue.length === 0 ? undefined : environmentValue;
}

class OpenStackApi {
  private readonly client: HttpClient;
  private token: CachedToken | undefined;

  constructor(
    private readonly config: OpenStackSdConfig,
    private readonly baseDirectory: string,
  ) {
    this.client = new HttpClient(tlsOnlyHttpConfig(config), baseDirectory);
  }

  async catalog(signal: AbortSignal): Promise<readonly JsonRecord[]> {
    const token = await this.ensureToken(signal);
    return token.catalog;
  }

  async list(
    endpoint: string,
    path: string,
    key: string,
    signal: AbortSignal,
    query: Readonly<Record<string, string>> = {},
  ): Promise<JsonRecord[]> {
    const token = await this.ensureToken(signal);
    const first = endpointUrl(endpoint, path);
    first.searchParams.set('limit', String(pageSize));
    for (const [name, value] of Object.entries(query)) {first.searchParams.set(name, value);}

    const result: JsonRecord[] = [];
    const visited = new Set<string>();
    let current: URL | undefined = first;
    while (current !== undefined) {
      if (visited.has(current.toString())) {throw new TypeError('OpenStack API returned a repeated pagination link');}
      visited.add(current.toString());
      const payload = await this.getJson(current, token.value, signal);
      const items = payload[key];
      if (!Array.isArray(items)) {throw new TypeError('OpenStack API response must contain an array named ' + key);}
      for (const value of items) {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw new TypeError('OpenStack API ' + key + ' entries must be objects');
        }
        result.push(value as JsonRecord);
      }
      current = listNextLink(payload, key, current);
    }
    return result;
  }

  async validate(): Promise<void> {
    await this.client.validate();
    const input = await this.authInput();
    if (identityIsV2(input.identityEndpoint)) {this.v2AuthBody(input);}
    else {this.v3AuthBody(input);}
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async ensureToken(signal: AbortSignal): Promise<CachedToken> {
    if (this.token && this.token.expiresAt - Date.now() > 30_000) {return this.token;}
    const input = await this.authInput();
    const v2 = identityIsV2(input.identityEndpoint);
    const requestBody = v2 ? this.v2AuthBody(input) : this.v3AuthBody(input);
    const response = await this.request(identityAuthUrl(input.identityEndpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(requestBody),
    }, undefined, signal);
    const tokenResponse = v2
      ? record(record(response.payload).access)
      : record(response.payload);
    const tokenData = v2 ? record(tokenResponse.token) : record(tokenResponse.token);
    const tokenValue = v2 ? text(tokenData.id) : response.headers.get('x-subject-token') ?? '';
    if (tokenValue.length === 0) {throw new TypeError('OpenStack identity response did not include a token');}
    const catalogValue = v2 ? tokenResponse.serviceCatalog : tokenData.catalog;
    if (!Array.isArray(catalogValue)) {throw new TypeError('OpenStack identity response did not include a service catalog');}
    const expiryText = text(v2 ? tokenData.expires : tokenData.expires_at);
    const expiry = expiryText.length === 0 ? Number.POSITIVE_INFINITY : Date.parse(expiryText);
    if (!Number.isFinite(expiry) && expiry !== Number.POSITIVE_INFINITY) {
      throw new TypeError('OpenStack identity response included an invalid token expiry');
    }
    this.token = Object.freeze({
      value: tokenValue,
      expiresAt: expiry,
      catalog: Object.freeze(catalogValue.map((value) => record(value))),
    });
    return this.token;
  }

  private async authInput(): Promise<AuthInput> {
    const identityEndpoint = environmentOrConfigured(this.config.identityEndpoint, 'OS_AUTH_URL');
    if (identityEndpoint === undefined) {
      throw new TypeError('OpenStack identity_endpoint or OS_AUTH_URL is required');
    }
    let parsedIdentityEndpoint: URL;
    try {
      parsedIdentityEndpoint = new URL(identityEndpoint);
    } catch {
      throw new TypeError('OpenStack identity_endpoint or OS_AUTH_URL must be an absolute HTTP or HTTPS URL');
    }
    if ((parsedIdentityEndpoint.protocol !== 'http:' && parsedIdentityEndpoint.protocol !== 'https:')
      || !parsedIdentityEndpoint.hostname
      || parsedIdentityEndpoint.username.length > 0
      || parsedIdentityEndpoint.password.length > 0
      || parsedIdentityEndpoint.search.length > 0
      || parsedIdentityEndpoint.hash.length > 0) {
      throw new TypeError('OpenStack identity_endpoint or OS_AUTH_URL must be an absolute HTTP or HTTPS URL without credentials, query, or fragment');
    }
    const password = this.config.passwordFile === undefined
      ? environmentOrConfigured(this.config.password, 'OS_PASSWORD')
      : (await readFile(resolve(this.baseDirectory, this.config.passwordFile), 'utf8')).replace(/\r?\n$/u, '');
    const applicationCredentialSecret = this.config.applicationCredentialSecretFile === undefined
      ? environmentOrConfigured(this.config.applicationCredentialSecret, 'OS_APPLICATION_CREDENTIAL_SECRET')
      : (await readFile(resolve(this.baseDirectory, this.config.applicationCredentialSecretFile), 'utf8')).replace(/\r?\n$/u, '');
    const username = environmentOrConfigured(this.config.username, 'OS_USERNAME');
    const userId = environmentOrConfigured(this.config.userId, 'OS_USER_ID');
    const projectName = environmentOrConfigured(this.config.projectName, 'OS_PROJECT_NAME');
    const projectId = environmentOrConfigured(this.config.projectId, 'OS_PROJECT_ID');
    const domainName = environmentOrConfigured(this.config.domainName, 'OS_DOMAIN_NAME');
    const domainId = environmentOrConfigured(this.config.domainId, 'OS_DOMAIN_ID');
    const applicationCredentialName = environmentOrConfigured(
      this.config.applicationCredentialName,
      'OS_APPLICATION_CREDENTIAL_NAME',
    );
    const applicationCredentialId = environmentOrConfigured(
      this.config.applicationCredentialId,
      'OS_APPLICATION_CREDENTIAL_ID',
    );
    return Object.freeze({
      identityEndpoint,
      ...(username === undefined ? {} : { username }),
      ...(userId === undefined ? {} : { userId }),
      ...(password === undefined ? {} : { password }),
      ...(projectName === undefined ? {} : { projectName }),
      ...(projectId === undefined ? {} : { projectId }),
      ...(domainName === undefined ? {} : { domainName }),
      ...(domainId === undefined ? {} : { domainId }),
      ...(applicationCredentialName === undefined ? {} : { applicationCredentialName }),
      ...(applicationCredentialId === undefined ? {} : { applicationCredentialId }),
      ...(applicationCredentialSecret === undefined ? {} : { applicationCredentialSecret }),
    });
  }

  private v2AuthBody(input: AuthInput): JsonRecord {
    if (input.applicationCredentialSecret !== undefined) {
      throw new TypeError('OpenStack Identity v2 does not support application credentials');
    }
    if (input.password === undefined || input.username === undefined) {
      throw new TypeError('OpenStack Identity v2 requires a username and password');
    }
    return {
      auth: {
        passwordCredentials: {
          username: input.username,
          password: input.password,
        },
        ...(input.projectId === undefined ? {} : { tenantId: input.projectId }),
        ...(input.projectId !== undefined || input.projectName === undefined ? {} : { tenantName: input.projectName }),
      },
    };
  }

  private v3AuthBody(input: AuthInput): JsonRecord {
    let identity: JsonRecord;
    if (input.applicationCredentialSecret !== undefined) {
      if (input.applicationCredentialId === undefined && input.applicationCredentialName === undefined) {
        throw new TypeError('OpenStack application credentials require application_credential_id or application_credential_name');
      }
      identity = {
        methods: ['application_credential'],
        application_credential: {
          ...(input.applicationCredentialId === undefined ? {} : { id: input.applicationCredentialId }),
          ...(input.applicationCredentialId !== undefined || input.applicationCredentialName === undefined
            ? {}
            : { name: input.applicationCredentialName }),
          secret: input.applicationCredentialSecret,
        },
      };
    } else {
      if (input.password === undefined || (input.userId === undefined && input.username === undefined)) {
        throw new TypeError('OpenStack Identity v3 requires a user ID or username and a password');
      }
      identity = {
        methods: ['password'],
        password: {
          user: {
            ...(input.userId === undefined ? {} : { id: input.userId }),
            ...(input.userId !== undefined || input.username === undefined ? {} : { name: input.username }),
            password: input.password,
            ...((input.domainId === undefined && input.domainName === undefined) || input.userId !== undefined
              ? {}
              : { domain: input.domainId === undefined ? { name: input.domainName } : { id: input.domainId } }),
          },
        },
      };
    }

    let project: Readonly<Record<string, unknown>> | undefined;
    if (input.projectId !== undefined) {
      project = { id: input.projectId };
    } else if (input.projectName !== undefined) {
      let domain: Readonly<Record<string, string | undefined>> | undefined;
      if (input.domainId !== undefined) {
        domain = { id: input.domainId };
      } else if (input.domainName !== undefined) {
        domain = { name: input.domainName };
      }
      project = { name: input.projectName, ...(domain === undefined ? {} : { domain }) };
    }
    return { auth: { identity, ...(project === undefined ? {} : { scope: { project } }) } };
  }

  private async getJson(url: URL, token: string, signal: AbortSignal): Promise<JsonRecord> {
    const response = await this.request(url, {}, token, signal);
    return record(response.payload);
  }

  private async request(
    url: URL,
    init: Readonly<{ method?: string; headers?: Record<string, string>; body?: string }>,
    token: string | undefined,
    signal: AbortSignal,
    allowTokenRefresh = true,
  ): Promise<Readonly<{ payload: unknown; headers: UndiciHeaders }>> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
      ...init.headers,
      ...(token === undefined ? {} : { 'x-auth-token': token }),
    };
    const response = await this.client.request(url, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    const body = await response.text();
    if (response.status === 401 && token !== undefined && allowTokenRefresh) {
      this.token = undefined;
      const refreshed = await this.ensureToken(signal);
      return this.request(url, init, refreshed.value, signal, false);
    }
    if (!response.ok) {
      throw new Error('OpenStack API ' + url.host + url.pathname + ' returned HTTP ' + response.status + (body ? ': ' + body.slice(0, 512) : ''));
    }
    try {
      return Object.freeze({ payload: JSON.parse(body) as unknown, headers: response.headers });
    } catch (error) {
      throw new TypeError('OpenStack API returned invalid JSON: ' + (error instanceof Error ? error.message : String(error)));
    }
  }
}

function instanceTargetGroups(
  servers: readonly JsonRecord[],
  ports: readonly JsonRecord[],
  floatingIps: readonly JsonRecord[],
  port: number,
): FileTargetGroup[] {
  const deviceByPort = new Map(ports.map((item) => [text(item.id), text(item.device_id)]));
  const floatingByDeviceAndFixed = new Map<string, string>();
  const floatingAddresses = new Set<string>();
  for (const floatingIp of floatingIps) {
    const portId = text(floatingIp.port_id);
    const fixedAddress = text(floatingIp.fixed_ip_address);
    const floatingAddress = text(floatingIp.floating_ip_address);
    if (!portId || !fixedAddress || !floatingAddress) {continue;}
    const deviceId = deviceByPort.get(portId);
    if (!deviceId) {continue;}
    floatingByDeviceAndFixed.set(JSON.stringify([deviceId, fixedAddress]), floatingAddress);
    floatingAddresses.add(floatingAddress);
  }

  const groups: FileTargetGroup[] = [];
  for (const server of servers) {
    const addresses = scalarMap(server.addresses);
    if (Object.keys(addresses).length === 0) {continue;}
    const flavor = scalarMap(server.flavor);
    const image = scalarMap(server.image);
    const flavorName = text(flavor.original_name) || text(flavor.id);
    const commonLabels: Record<string, string> = {
      [metaPrefix + 'instance_id']: text(server.id),
      [metaPrefix + 'instance_name']: text(server.name),
      [metaPrefix + 'instance_status']: text(server.status),
      [metaPrefix + 'instance_flavor']: flavorName,
      [metaPrefix + 'instance_image']: text(image.id),
      [metaPrefix + 'project_id']: text(server.project_id) || text(server.tenant_id),
      [metaPrefix + 'user_id']: text(server.user_id),
    };
    for (const [name, value] of Object.entries(record(server.metadata))) {
      commonLabels[metaPrefix + 'tag_' + sanitizeLabel(name)] = text(value);
    }

    for (const [pool, values] of Object.entries(addresses)) {
      for (const value of array(values)) {
        const address = text(record(value).addr);
        if (!address || floatingAddresses.has(address)) {continue;}
        const labels = {
          ...commonLabels,
          [metaPrefix + 'address_pool']: pool,
          [metaPrefix + 'private_ip']: address,
        };
        const floatingAddress = floatingByDeviceAndFixed.get(JSON.stringify([text(server.id), address]));
        if (floatingAddress !== undefined) {labels[metaPrefix + 'public_ip'] = floatingAddress;}
        groups.push(targetGroup(hostPort(address, port), labels));
      }
    }
  }
  return groups;
}

function hypervisorTargetGroups(hypervisors: readonly JsonRecord[], port: number): FileTargetGroup[] {
  return hypervisors.map((hypervisor) => {
    const host = text(hypervisor.host_ip);
    const labels: Record<string, string> = {
      [metaPrefix + 'hypervisor_host_ip']: host,
      [metaPrefix + 'hypervisor_hostname']: text(hypervisor.hypervisor_hostname),
      [metaPrefix + 'hypervisor_id']: text(hypervisor.id),
      [metaPrefix + 'hypervisor_state']: text(hypervisor.state),
      [metaPrefix + 'hypervisor_status']: text(hypervisor.status),
      [metaPrefix + 'hypervisor_type']: text(hypervisor.hypervisor_type),
    };
    return targetGroup(hostPort(host, port), labels);
  }).filter((group) => group.targets[0] !== ':' + port);
}

function loadBalancerTargetGroups(
  loadBalancers: readonly JsonRecord[],
  listeners: readonly JsonRecord[],
  floatingIps: readonly JsonRecord[],
): FileTargetGroup[] {
  const listenersByLoadBalancer = new Map<string, JsonRecord[]>();
  for (const listener of listeners) {
    for (const value of array(listener.loadbalancers)) {
      const id = text(record(value).id);
      if (id.length === 0) {continue;}
      const values = listenersByLoadBalancer.get(id) ?? [];
      values.push(listener);
      listenersByLoadBalancer.set(id, values);
    }
  }
  const floatingByPort = new Map(floatingIps
    .filter((item) => text(item.port_id).length > 0 && text(item.floating_ip_address).length > 0)
    .map((item) => [text(item.port_id), text(item.floating_ip_address)]));

  const groups: FileTargetGroup[] = [];
  for (const loadBalancer of loadBalancers) {
    const listener = (listenersByLoadBalancer.get(text(loadBalancer.id)) ?? [])
      .find((candidate) => text(candidate.protocol).toUpperCase() === 'PROMETHEUS');
    if (!listener) {continue;}
    const address = text(loadBalancer.vip_address);
    const port = Number(listener.protocol_port);
    if (!address || !Number.isInteger(port) || port < 1 || port > 65_535) {continue;}
    const labels: Record<string, string> = {
      [metaPrefix + 'loadbalancer_id']: text(loadBalancer.id),
      [metaPrefix + 'loadbalancer_name']: text(loadBalancer.name),
      [metaPrefix + 'loadbalancer_operating_status']: text(loadBalancer.operating_status),
      [metaPrefix + 'loadbalancer_provisioning_status']: text(loadBalancer.provisioning_status),
      [metaPrefix + 'loadbalancer_availability_zone']: text(loadBalancer.availability_zone),
      [metaPrefix + 'loadbalancer_vip']: address,
      [metaPrefix + 'loadbalancer_provider']: text(loadBalancer.provider),
      [metaPrefix + 'project_id']: text(loadBalancer.project_id),
    };
    const tags = array(loadBalancer.tags).map(text).filter((tag) => tag.length > 0);
    if (tags.length > 0) {labels[metaPrefix + 'loadbalancer_tags'] = tags.join(',');}
    const floatingIp = floatingByPort.get(text(loadBalancer.vip_port_id));
    if (floatingIp !== undefined) {labels[metaPrefix + 'loadbalancer_floating_ip'] = floatingIp;}
    groups.push(targetGroup(hostPort(address, port), labels));
  }
  return groups;
}

export class OpenStackDiscovery {
  private readonly api: OpenStackApi;

  constructor(private readonly config: OpenStackSdConfig, baseDirectory = process.cwd()) {
    this.api = new OpenStackApi(config, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const refreshController = new AbortController();
    const refreshSignal = AbortSignal.any([signal, refreshController.signal]);
    try {
      const catalog = await this.api.catalog(refreshSignal);
      const computeEndpoint = serviceEndpoint(catalog, 'compute', this.config.region, this.config.availability);
      if (this.config.role === 'hypervisor') {
        const hypervisors = await this.api.list(computeEndpoint, 'os-hypervisors/detail', 'hypervisors', refreshSignal);
        return Object.freeze(hypervisorTargetGroups(hypervisors, this.config.port));
      }

      const networkEndpoint = serviceEndpoint(catalog, 'network', this.config.region, this.config.availability);
      if (this.config.role === 'instance') {
        const [servers, ports, floatingIps] = await Promise.all([
          this.api.list(computeEndpoint, 'servers/detail', 'servers', refreshSignal, {
            ...(this.config.allTenants ? { all_tenants: '1' } : undefined),
          }),
          this.api.list(networkEndpoint, 'ports', 'ports', refreshSignal),
          this.api.list(networkEndpoint, 'floatingips', 'floatingips', refreshSignal),
        ]);
        return Object.freeze(instanceTargetGroups(servers, ports, floatingIps, this.config.port));
      }

      const loadBalancerEndpoint = serviceEndpoint(catalog, 'load-balancer', this.config.region, this.config.availability);
      const [loadBalancers, listeners, floatingIps] = await Promise.all([
        this.api.list(loadBalancerEndpoint, 'lbaas/loadbalancers', 'loadbalancers', refreshSignal),
        this.api.list(loadBalancerEndpoint, 'lbaas/listeners', 'listeners', refreshSignal),
        this.api.list(networkEndpoint, 'floatingips', 'floatingips', refreshSignal),
      ]);
      return Object.freeze(loadBalancerTargetGroups(loadBalancers, listeners, floatingIps));
    } catch (error) {
      refreshController.abort(error);
      throw error;
    }
  }

  async validate(): Promise<void> {
    await this.api.validate();
  }

  async close(): Promise<void> {
    await this.api.close();
  }
}

export async function validateOpenStackSdConfig(config: OpenStackSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new OpenStackDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
