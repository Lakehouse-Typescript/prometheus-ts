import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { OpenStackDiscovery, validateOpenStackSdConfig } from '../src/discovery/openstack.js';
import { HttpClient } from '../src/util/http-client.js';

const request = vi.spyOn(HttpClient.prototype, 'request');
const directories: string[] = [];

afterEach(() => {
  request.mockReset();
  vi.unstubAllEnvs();
  return Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function config(overrides: Record<string, unknown> = {}): any {
  return {
    identityEndpoint: 'https://identity.example/v3', username: 'metrics', password: 'secret',
    projectName: 'observability', domainName: 'Default', role: 'instance', region: 'region-a',
    refreshIntervalMs: 60_000, port: 9100, allTenants: false, availability: 'public', ...overrides,
  };
}

function response(body: unknown, init: ResponseInit = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, ...init });
}

function catalog(): unknown[] {
  return [
    { type: 'compute', endpoints: [
      { region_id: 'region-b', interface: 'public', url: 'https://wrong.example/v2' },
      { region_id: 'region-a', interface: 'public', url: 'https://compute.example/v2/project' },
    ] },
    { type: 'network', endpoints: [{ region: 'region-a', publicURL: 'https://network.example/v2.0' }] },
    { type: 'load-balancer', endpoints: [{ region_id: 'region-a', interface: 'public', url: 'https://lb.example/v2' }] },
  ];
}

function tokenResponse(value = 'token-1'): Response {
  return response({ token: { expires_at: '2099-01-01T00:00:00Z', catalog: catalog() } }, {
    headers: { 'x-subject-token': value },
  });
}

function mock(handler: (url: URL, init: RequestInit) => Response | Promise<Response>): void {
  request.mockImplementation(async (input, init = {}) => {
    const url = input instanceof URL ? input : new URL(input.toString());
    return handler(url, init as RequestInit) as never;
  });
}

describe('OpenStack discovery', () => {
  test('discovers paginated instances, maps floating IPs and sanitizes metadata labels', async () => {
    const urls: URL[] = [];
    mock((url, init) => {
      urls.push(url);
      if (url.pathname === '/v3/auth/tokens') {
        const body = JSON.parse(String(init.body)) as any;
        expect(body.auth.identity.password.user).toMatchObject({ name: 'metrics', domain: { name: 'Default' } });
        expect(body.auth.scope.project).toMatchObject({ name: 'observability', domain: { name: 'Default' } });
        return tokenResponse();
      }
      expect(new Headers(init.headers).get('x-auth-token')).toBe('token-1');
      if (url.pathname === '/v2/project/servers/detail') {
        if (url.searchParams.get('marker') === 'next') {return response({ servers: [
          { id: 'server-2', addresses: { private: [{ addr: '2001:db8::2' }] } },
        ] });}
        return response({ servers: [
          { id: 'server-1', name: 'api', status: 'ACTIVE', project_id: 'project-1', flavor: { original_name: 'small' }, image: { id: 'image-1' }, metadata: { 'team/name': 'platform' }, addresses: { private: [{ addr: '10.0.0.1' }, { addr: '198.51.100.4' }], public: [{ addr: '2001:db8::1' }] } },
          { id: 'empty', addresses: {} },
        ], servers_links: [{ rel: 'next', href: '/v2/project/servers/detail?marker=next' }] });
      }
      if (url.pathname === '/v2.0/ports') {return response({ ports: [{ id: 'port-1', device_id: 'server-1' }] });}
      if (url.pathname === '/v2.0/floatingips') {return response({ floatingips: [
        { port_id: 'port-1', fixed_ip_address: '10.0.0.1', floating_ip_address: '203.0.113.10' },
      ] });}
      throw new Error('unexpected OpenStack request ' + url);
    });
    const discovery = new OpenStackDiscovery(config());

    const groups = await discovery.read(new AbortController().signal);

    expect(groups.map((group) => group.targets[0])).toEqual(['10.0.0.1:9100', '198.51.100.4:9100', '[2001:db8::1]:9100', '[2001:db8::2]:9100']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_openstack_instance_flavor: 'small', __meta_openstack_instance_image: 'image-1',
      __meta_openstack_project_id: 'project-1', __meta_openstack_tag_team_name: 'platform',
      __meta_openstack_public_ip: '203.0.113.10',
    });
    expect(groups[1]?.labels.__meta_openstack_public_ip).toBeUndefined();
    expect(urls.find((url) => url.pathname.endsWith('/servers/detail'))?.searchParams.get('all_tenants')).toBeNull();
    expect(urls.filter((url) => url.pathname.endsWith('/servers/detail'))).toHaveLength(2);
    await discovery.close();
  });

  test('discovers hypervisors without requiring a network service', async () => {
    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      expect(url.pathname).toBe('/v2/project/os-hypervisors/detail');
      return response({ hypervisors: [
        { host_ip: '2001:db8::8', hypervisor_hostname: 'hv-a', id: 7, state: 'up', status: 'enabled', hypervisor_type: 'KVM' },
        { hypervisor_hostname: 'no-address' },
      ] });
    });
    const discovery = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([
      { targets: ['[2001:db8::8]:9100'], labels: { __meta_openstack_hypervisor_hostname: 'hv-a', __meta_openstack_hypervisor_type: 'KVM' } },
    ]);
    await discovery.close();
  });

  test('discovers load balancers from PROMETHEUS listeners and their floating addresses', async () => {
    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      if (url.pathname === '/v2/lbaas/loadbalancers') {return response({ loadbalancers: [
        { id: 'lb-1', name: 'metrics', vip_address: '10.0.0.9', vip_port_id: 'vip-port', tags: ['observability', 'metrics'] },
        { id: 'lb-2', vip_address: '10.0.0.10' },
      ] });}
      if (url.pathname === '/v2/lbaas/listeners') {return response({ listeners: [
        { protocol: 'prometheus', protocol_port: 9090, loadbalancers: [{ id: 'lb-1' }] },
        { protocol: 'HTTP', protocol_port: 8080, loadbalancers: [{ id: 'lb-2' }] },
      ] });}
      if (url.pathname === '/v2.0/floatingips') {return response({ floatingips: [
        { port_id: 'vip-port', floating_ip_address: '198.51.100.9' },
      ] });}
      throw new Error('unexpected OpenStack request ' + url);
    });
    const discovery = new OpenStackDiscovery(config({ role: 'loadbalancer' }));
    await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([
      { targets: ['10.0.0.9:9090'], labels: { __meta_openstack_loadbalancer_tags: 'observability,metrics', __meta_openstack_loadbalancer_floating_ip: '198.51.100.9' } },
    ]);
    await discovery.close();
  });

  test('supports identity v2 and refreshes a cached token once after an unauthorized request', async () => {
    let tokenNumber = 0;
    let resourceAttempts = 0;
    mock((url, init) => {
      if (url.pathname === '/v2.0/tokens') {
        tokenNumber += 1;
        const body = JSON.parse(String(init.body)) as any;
        expect(body.auth.passwordCredentials).toEqual({ username: 'legacy', password: 'password' });
        return response({ access: { token: { id: 'v2-' + tokenNumber, expires: '2099-01-01T00:00:00Z' }, serviceCatalog: catalog() } });
      }
      resourceAttempts += 1;
      if (resourceAttempts === 1) {return response('expired', { status: 401 });}
      expect(new Headers(init.headers).get('x-auth-token')).toBe('v2-2');
      return response({ hypervisors: [] });
    });
    const discovery = new OpenStackDiscovery(config({
      identityEndpoint: 'https://identity.example/v2.0', username: 'legacy', password: 'password',
      projectId: 'project-id', role: 'hypervisor',
    }));

    await expect(discovery.read(new AbortController().signal)).resolves.toEqual([]);
    expect(tokenNumber).toBe(2);
    expect(resourceAttempts).toBe(2);
    await discovery.close();
  });

  test('rejects invalid auth inputs, malformed pagination and cross-origin service links', async () => {
    await expect(new OpenStackDiscovery(config({ identityEndpoint: 'relative', password: undefined })).validate())
      .rejects.toThrow('absolute HTTP or HTTPS URL');
    await expect(new OpenStackDiscovery(config({ applicationCredentialSecret: 'secret' })).validate())
      .rejects.toThrow('application_credential_id or application_credential_name');

    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      if (url.pathname === '/v2/project/servers/detail') {return response({ servers: [], servers_links: [{ rel: 'next', href: 'https://other.example/steal' }] });}
      if (url.pathname === '/v2.0/ports' || url.pathname === '/v2.0/floatingips') {return response({ [url.pathname.endsWith('ports') ? 'ports' : 'floatingips']: [] });}
      throw new Error('unexpected OpenStack request ' + url);
    });
    const discovery = new OpenStackDiscovery(config());
    await expect(discovery.read(new AbortController().signal)).rejects.toThrow('same service endpoint');
    await discovery.close();
  });

  test('validates identity URL forms and both v2 credential requirements', async () => {
    vi.stubEnv('OS_AUTH_URL', '');
    await expect(new OpenStackDiscovery(config({ identityEndpoint: undefined })).validate())
      .rejects.toThrow('identity_endpoint or OS_AUTH_URL is required');
    await expect(new OpenStackDiscovery(config({ identityEndpoint: 'ftp://identity.example/v3' })).validate())
      .rejects.toThrow('absolute HTTP or HTTPS URL');
    await expect(new OpenStackDiscovery(config({ identityEndpoint: 'https://identity.example/v3?region=a' })).validate())
      .rejects.toThrow('without credentials, query, or fragment');
    await expect(new OpenStackDiscovery(config({ identityEndpoint: 'https://user@identity.example/v3' })).validate())
      .rejects.toThrow('without credentials, query, or fragment');
    await expect(new OpenStackDiscovery(config({ identityEndpoint: 'https://identity.example/v3#token' })).validate())
      .rejects.toThrow('without credentials, query, or fragment');

    await expect(new OpenStackDiscovery(config({
      identityEndpoint: 'https://identity.example/v2.0', applicationCredentialSecret: 'secret',
    })).validate()).rejects.toThrow('does not support application credentials');
    await expect(new OpenStackDiscovery(config({
      identityEndpoint: 'https://identity.example/v2.0', username: undefined, password: undefined,
    })).validate()).rejects.toThrow('requires a username and password');
    await expect(new OpenStackDiscovery(config({ tlsConfig: {} })).validate()).resolves.toBeUndefined();
  });

  test('uses environment credentials and builds v3 user and application credential bodies', async () => {
    vi.stubEnv('OS_AUTH_URL', 'https://environment-identity.example/v3');
    vi.stubEnv('OS_USERNAME', 'environment-user');
    vi.stubEnv('OS_PASSWORD', 'environment-password');
    vi.stubEnv('OS_PROJECT_NAME', 'environment-project');
    vi.stubEnv('OS_DOMAIN_ID', 'environment-domain');
    const bodies: any[] = [];
    mock((url, init) => {
      if (url.pathname.endsWith('/auth/tokens')) {
        bodies.push(JSON.parse(String(init.body)));
        return tokenResponse();
      }
      return response({ hypervisors: [] });
    });
    const environmentDiscovery = new OpenStackDiscovery(config({
      identityEndpoint: undefined, username: '', password: '', projectName: '', domainName: '', role: 'hypervisor',
    }));
    await expect(environmentDiscovery.read(new AbortController().signal)).resolves.toEqual([]);
    expect(bodies[0]?.auth.identity.password.user).toMatchObject({ name: 'environment-user', password: 'environment-password' });
    expect(bodies[0]?.auth.scope.project).toMatchObject({ name: 'environment-project', domain: { id: 'environment-domain' } });
    await environmentDiscovery.close();

    const appBodies: any[] = [];
    mock((url, init) => {
      if (url.pathname.endsWith('/auth/tokens')) {
        appBodies.push(JSON.parse(String(init.body)));
        return tokenResponse();
      }
      return response({ hypervisors: [] });
    });
    const appCredentialDiscovery = new OpenStackDiscovery(config({
      username: undefined, password: undefined, userId: 'user-id', domainId: 'user-domain',
      applicationCredentialSecret: 'credential-secret', applicationCredentialId: 'credential-id',
      projectId: 'project-id', role: 'hypervisor',
    }));
    await expect(appCredentialDiscovery.read(new AbortController().signal)).resolves.toEqual([]);
    expect(appBodies[0]?.auth.identity).toMatchObject({
      methods: ['application_credential'],
      application_credential: { id: 'credential-id', secret: 'credential-secret' },
    });
    expect(appBodies[0]?.auth.scope.project).toEqual({ id: 'project-id' });
    await appCredentialDiscovery.close();

    const namedBodies: any[] = [];
    vi.stubEnv('OS_DOMAIN_ID', '');
    mock((url, init) => {
      if (url.pathname.endsWith('/auth/tokens')) {
        namedBodies.push(JSON.parse(String(init.body)));
        return tokenResponse();
      }
      return response({ hypervisors: [] });
    });
    const namedCredentialDiscovery = new OpenStackDiscovery(config({
      username: undefined, password: undefined, projectId: undefined, projectName: 'project-name',
      applicationCredentialSecret: 'credential-secret', applicationCredentialName: 'credential-name',
      domainName: 'project-domain', role: 'hypervisor',
    }));
    await expect(namedCredentialDiscovery.read(new AbortController().signal)).resolves.toEqual([]);
    expect(namedBodies[0]?.auth.identity.application_credential).toEqual({ name: 'credential-name', secret: 'credential-secret' });
    expect(namedBodies[0]?.auth.scope.project).toEqual({ name: 'project-name', domain: { name: 'project-domain' } });
    await namedCredentialDiscovery.close();
  });

  test('rejects malformed identity responses, API payloads, and repeated pagination links', async () => {
    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return response({ token: { catalog: catalog() } });}
      throw new Error('resource request must not follow a missing token');
    });
    const missingToken = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(missingToken.read(new AbortController().signal)).rejects.toThrow('did not include a token');
    await missingToken.close();

    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return response({ token: { id: 'missing-catalog' } }, { headers: { 'x-subject-token': 'token' } });}
      throw new Error('resource request must not follow a missing catalog');
    });
    const missingCatalog = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(missingCatalog.read(new AbortController().signal)).rejects.toThrow('did not include a service catalog');
    await missingCatalog.close();

    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return response({ token: { expires_at: 'invalid', catalog: catalog() } }, { headers: { 'x-subject-token': 'token' } });}
      throw new Error('resource request must not follow an invalid expiry');
    });
    const invalidExpiry = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(invalidExpiry.read(new AbortController().signal)).rejects.toThrow('invalid token expiry');
    await invalidExpiry.close();

    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      if (url.pathname.endsWith('/os-hypervisors/detail')) {return response({ hypervisors: [null] });}
      throw new Error('unexpected request');
    });
    const invalidEntry = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(invalidEntry.read(new AbortController().signal)).rejects.toThrow('entries must be objects');
    await invalidEntry.close();

    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      return response({ hypervisors: [], hypervisors_links: [{ rel: 'next', href: url.toString() }] });
    });
    const repeatedLink = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(repeatedLink.read(new AbortController().signal)).rejects.toThrow('repeated pagination link');
    await repeatedLink.close();
  });

  test('maps sparse instance networks and filters malformed floating IP relationships', async () => {
    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      if (url.pathname.endsWith('/servers/detail')) {return response({ servers: [
        { id: 'fallback-project', tenant_id: 'tenant', flavor: { id: 'flavor-id' }, addresses: {
          private: [null, {}, { addr: '' }, { addr: '10.0.0.11' }, { addr: '203.0.113.11' }],
        } },
        { id: 'no-pool', addresses: { public: 'not-an-array' } },
        { id: 'empty', addresses: null },
      ] });}
      if (url.pathname.endsWith('/ports')) {return response({ ports: [
        { id: 'missing-device', device_id: '' }, { id: 'port-1', device_id: 'fallback-project' },
      ] });}
      if (url.pathname.endsWith('/floatingips')) {return response({ floatingips: [
        {}, { port_id: 'missing-device', fixed_ip_address: '10.0.0.11', floating_ip_address: '198.51.100.11' },
        { port_id: 'port-1', fixed_ip_address: '10.0.0.11', floating_ip_address: '198.51.100.11' },
        { port_id: 'port-1', fixed_ip_address: '', floating_ip_address: '198.51.100.12' },
      ] });}
      throw new Error('unexpected request ' + url);
    });
    const discovery = new OpenStackDiscovery(config({ allTenants: true }));

    const groups = await discovery.read(new AbortController().signal);
    expect(groups).toMatchObject([
      {
        targets: ['10.0.0.11:9100'],
        labels: { __meta_openstack_instance_flavor: 'flavor-id', __meta_openstack_project_id: 'tenant', __meta_openstack_public_ip: '198.51.100.11' },
      },
      { targets: ['203.0.113.11:9100'], labels: { __meta_openstack_project_id: 'tenant' } },
    ]);
    expect(groups[1]?.labels).not.toHaveProperty('__meta_openstack_public_ip');
    await discovery.close();
  });

  test('filters load balancers without valid listeners, addresses, or ports', async () => {
    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      if (url.pathname.endsWith('/lbaas/loadbalancers')) {return response({ loadbalancers: [
        { id: 'lb-ok', vip_address: '2001:db8::9', vip_port_id: 'port-ok', tags: [null, '', 'metrics'] },
        { id: 'no-listener', vip_address: '10.0.0.2' },
        { id: 'no-address', vip_port_id: 'port-invalid' },
        { id: 'bad-port', vip_address: '10.0.0.4', vip_port_id: 'port-invalid' },
      ] });}
      if (url.pathname.endsWith('/lbaas/listeners')) {return response({ listeners: [
        { protocol: 'PROMETHEUS', protocol_port: 9200, loadbalancers: [{ id: 'lb-ok' }, {}, { id: 'lb-ok' }] },
        { protocol: 'PROMETHEUS', protocol_port: 0, loadbalancers: [{ id: 'bad-port' }] },
        { protocol: 'PROMETHEUS', protocol_port: 9300, loadbalancers: [{ id: 'no-address' }] },
        { protocol: 'HTTP', protocol_port: 8080, loadbalancers: [{ id: 'no-listener' }] },
        { protocol: 'PROMETHEUS', protocol_port: 9400, loadbalancers: 'invalid' },
      ] });}
      if (url.pathname.endsWith('/floatingips')) {return response({ floatingips: [
        {}, { port_id: 'port-ok', floating_ip_address: '198.51.100.9' }, { port_id: '', floating_ip_address: 'invalid' },
      ] });}
      throw new Error('unexpected request ' + url);
    });
    const discovery = new OpenStackDiscovery(config({ role: 'loadbalancer' }));

    await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([{
      targets: ['[2001:db8::9]:9200'],
      labels: {
        __meta_openstack_loadbalancer_tags: 'metrics',
        __meta_openstack_loadbalancer_floating_ip: '198.51.100.9',
      },
    }]);
    await discovery.close();
  });

  test('loads auth secrets from files and validates through the public helper', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-openstack-'));
    directories.push(directory);
    await writeFile(join(directory, 'password'), 'password-from-file\n');
    await writeFile(join(directory, 'application-secret'), 'app-secret-from-file\r\n');
    const configWithFiles = config({
      password: undefined,
      passwordFile: 'password',
      applicationCredentialSecret: undefined,
      applicationCredentialSecretFile: 'application-secret',
      applicationCredentialId: 'credential-id',
    });

    await expect(validateOpenStackSdConfig(configWithFiles, directory)).resolves.toBeUndefined();
    await expect(validateOpenStackSdConfig(config({ identityEndpoint: 'https://identity.example/v3?bad=1' }), directory))
      .rejects.toThrow('without credentials, query, or fragment');
  });

  test('supports v2 tenant names and v3 user IDs without project scope', async () => {
    const bodies: any[] = [];
    mock((url, init) => {
      if (url.pathname === '/v2.0/tokens') {
        bodies.push(JSON.parse(String(init.body)));
        return response({ access: {
          token: { id: 'legacy-token', expires: '2099-01-01T00:00:00Z' }, serviceCatalog: catalog(),
        } });
      }
      if (url.pathname.endsWith('/auth/tokens')) {
        bodies.push(JSON.parse(String(init.body)));
        return tokenResponse();
      }
      return response({ hypervisors: [] });
    });

    const v2 = new OpenStackDiscovery(config({
      identityEndpoint: 'https://identity.example/v2.0', projectId: undefined, projectName: 'legacy-tenant',
      role: 'hypervisor',
    }));
    await expect(v2.read(new AbortController().signal)).resolves.toEqual([]);
    expect(bodies[0]?.auth.scope).toBeUndefined();
    expect(bodies[0]?.auth.tenantName).toBe('legacy-tenant');
    await v2.close();

    const v3 = new OpenStackDiscovery(config({
      username: undefined, userId: 'user-id', password: 'user-password', domainId: undefined,
      projectName: undefined, projectId: undefined, role: 'hypervisor',
    }));
    await expect(v3.read(new AbortController().signal)).resolves.toEqual([]);
    expect(bodies[1]?.auth.identity.password.user).toMatchObject({ id: 'user-id' });
    expect(bodies[1]?.auth.scope).toBeUndefined();
    await v3.close();

    const domainIdDiscovery = new OpenStackDiscovery(config({
      username: 'domain-user', password: 'user-password', domainId: 'user-domain',
      projectName: undefined, projectId: undefined, role: 'hypervisor',
    }));
    await expect(domainIdDiscovery.read(new AbortController().signal)).resolves.toEqual([]);
    expect(bodies[2]?.auth.identity.password.user).toMatchObject({ name: 'domain-user', domain: { id: 'user-domain' } });
    await domainIdDiscovery.close();

    const noDomainDiscovery = new OpenStackDiscovery(config({
      username: 'plain-user', password: 'user-password', domainName: undefined, domainId: undefined,
      projectName: 'plain-project', projectId: undefined, role: 'hypervisor',
    }));
    await expect(noDomainDiscovery.read(new AbortController().signal)).resolves.toEqual([]);
    expect(bodies[3]?.auth.scope.project).toEqual({ name: 'plain-project' });
    await noDomainDiscovery.close();

    await expect(new OpenStackDiscovery(config({ username: undefined, userId: undefined, password: undefined })).validate())
      .rejects.toThrow('requires a user ID or username and a password');
  });

  test('uses fallback service catalog endpoints and rejects catalogs without compute', async () => {
    const fallbackCatalog = [{
      type: 'compute', endpoints: [
        { interface: 'internal', url: 'https://wrong.example/v2' },
        { publicURL: 'https://compute-fallback.example/v2' },
      ],
    }];
    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {
        return response({ token: { expires_at: '', catalog: fallbackCatalog } }, { headers: { 'x-subject-token': 'fallback-token' } });
      }
      expect(url.origin).toBe('https://compute-fallback.example');
      return response({ hypervisors: [] });
    });
    const fallback = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(fallback.read(new AbortController().signal)).resolves.toEqual([]);
    await fallback.close();

    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {
        return response({ token: { expires_at: '', catalog: [{ type: 'compute', endpoints: [] }] } }, { headers: { 'x-subject-token': 'token' } });
      }
      throw new Error('no resource endpoint should be requested');
    });
    const missingCompute = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(missingCompute.read(new AbortController().signal)).rejects.toThrow('has no public compute endpoint');
    await missingCompute.close();
  });

  test('reports empty HTTP errors, non-Error JSON failures, and invalid list shapes', async () => {
    mock((url) => url.pathname === '/v3/auth/tokens'
      ? response('', { status: 503 })
      : response({ hypervisors: [] }));
    const failedAuth = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(failedAuth.read(new AbortController().signal)).rejects.toThrow('returned HTTP 503');
    await failedAuth.close();

    mock((url) => url.pathname === '/v3/auth/tokens'
      ? response('maintenance', { status: 503 })
      : response({ hypervisors: [] }));
    const failedAuthWithBody = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(failedAuthWithBody.read(new AbortController().signal)).rejects.toThrow('HTTP 503: maintenance');
    await failedAuthWithBody.close();

    mock((url) => url.pathname === '/v3/auth/tokens' ? response('{') : response({ hypervisors: [] }));
    const syntaxError = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(syntaxError.read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    await syntaxError.close();

    const parse = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => { throw 'non-Error parse failure'; });
    mock((url) => url.pathname === '/v3/auth/tokens' ? response('ignored') : response({ hypervisors: [] }));
    const failedJson = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(failedJson.read(new AbortController().signal)).rejects.toThrow('invalid JSON: non-Error parse failure');
    await failedJson.close();
    parse.mockRestore();

    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      return response({ hypervisors: null });
    });
    const malformedList = new OpenStackDiscovery(config({ role: 'hypervisor' }));
    await expect(malformedList.read(new AbortController().signal)).rejects.toThrow('must contain an array named hypervisors');
    await malformedList.close();
  });

  test('does not attach empty load balancer tags or unmatched floating addresses', async () => {
    mock((url) => {
      if (url.pathname === '/v3/auth/tokens') {return tokenResponse();}
      if (url.pathname.endsWith('/lbaas/loadbalancers')) {return response({ loadbalancers: [
        { id: 'bare', vip_address: '10.0.0.50', vip_port_id: 'unmatched', tags: [null, '', {}] },
        { id: 'orphan', vip_address: '10.0.0.51' },
      ] });}
      if (url.pathname.endsWith('/lbaas/listeners')) {return response({ listeners: [
        { protocol: 'PROMETHEUS', protocol_port: 9200, loadbalancers: [{ id: 'bare' }] },
      ] });}
      if (url.pathname.endsWith('/floatingips')) {return response({ floatingips: [
        { port_id: '', floating_ip_address: '198.51.100.50' }, { port_id: 'unmatched', floating_ip_address: '' },
      ] });}
      throw new Error('unexpected request ' + url);
    });
    const discovery = new OpenStackDiscovery(config({ role: 'loadbalancer' }));
    const groups = await discovery.read(new AbortController().signal);
    expect(groups).toMatchObject([{ targets: ['10.0.0.50:9200'] }]);
    expect(groups[0]?.labels).not.toHaveProperty('__meta_openstack_loadbalancer_tags');
    expect(groups[0]?.labels).not.toHaveProperty('__meta_openstack_loadbalancer_floating_ip');
    await discovery.close();
  });
});
