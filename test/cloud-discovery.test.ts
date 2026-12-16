import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GceDiscovery, validateGceSdConfig } from '../src/discovery/gce.js';
import {
  OutscaleDiscovery,
  validateOutscaleSdConfig,
} from '../src/discovery/outscale.js';
import {
  ScalewayDiscovery,
  validateScalewaySdConfig,
} from '../src/discovery/scaleway.js';
import {
  UyuniDiscovery,
  validateUyuniSdConfig,
} from '../src/discovery/uyuni.js';
import { HttpClient } from '../src/util/http-client.js';

const request = vi.spyOn(HttpClient.prototype, 'request');
const directories: string[] = [];
const requirePackage = createRequire(import.meta.url);

afterEach(async () => {
  request.mockReset();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function response(
  body: string,
  status = 200,
  headers: HeadersInit = {},
): Response {
  return new Response(body, { status, headers });
}

function mockHttp(
  handler: (url: URL, init: RequestInit) => Response | Promise<Response>,
): void {
  request.mockImplementation(async (input, init = {}) => {
    const url = input instanceof URL ? input : new URL(input.toString());
    return handler(url, init as RequestInit) as never;
  });
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

describe('Google Compute Engine discovery', () => {
  test('paginates instances and maps primary networking, tags, metadata, and labels', async () => {
    const calls: string[] = [];
    const client = {
      request: vi.fn(async ({ url }: { url: string }) => {
        calls.push(url);
        if (url.includes('pageToken=next')) {
          return {
            status: 200,
            data: {
              items: [
                { name: 'no-nic' },
                null,
                {
                  id: 8,
                  name: 'node-b',
                  networkInterfaces: [{ networkIP: '10.0.0.8' }],
                },
              ],
            },
          };
        }
        return {
          status: 200,
          data: {
            nextPageToken: 'next',
            items: [
              {
                id: '123',
                name: 'node-a',
                zone: 'zones/us-central1-a',
                status: 'RUNNING',
                machineType: 'zones/us-central1-a/machineTypes/e2',
                tags: { items: ['metrics', 4, 'public'] },
                networkInterfaces: [
                  {
                    name: 'nic0',
                    network: 'global/networks/default',
                    subnetwork: 'zones/a/subnetworks/private',
                    networkIP: '10.0.0.7',
                    accessConfigs: [
                      { type: 'ONE_TO_ONE_NAT', natIP: '198.51.100.7' },
                    ],
                  },
                  { name: 'nic-aux', networkIP: '10.0.1.7' },
                ],
                metadata: {
                  items: [
                    { key: 'team/name', value: 'platform' },
                    { key: 'numeric', value: 9 },
                    {},
                    null,
                  ],
                },
                labels: { 'app/name': 'api', build: 12, disabled: false },
              },
              { networkInterfaces: [] },
            ],
          },
        };
      }),
    };
    const discovery = new GceDiscovery({
      project: 'metrics/prod',
      zone: 'us-central1-a',
      port: 9100,
      filter: 'status = RUNNING',
      tagSeparator: ';',
    } as any);
    (discovery as any).clientPromise = Promise.resolve(client);

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      targets: ['10.0.0.7:9100'],
      labels: {
        __meta_gce_project: 'metrics/prod',
        __meta_gce_zone: 'zones/us-central1-a',
        __meta_gce_instance_id: '123',
        __meta_gce_tags: ';metrics;public;',
        __meta_gce_interface_ipv4_nic_aux: '10.0.1.7',
        __meta_gce_metadata_team_name: 'platform',
        __meta_gce_label_app_name: 'api',
        __meta_gce_public_ip: '198.51.100.7',
      },
    });
    expect(groups[1]?.targets).toEqual(['10.0.0.8:9100']);
    expect(new URL(calls[0] as string).searchParams.get('filter')).toBe(
      'status = RUNNING',
    );
    expect(new URL(calls[1] as string).searchParams.get('pageToken')).toBe(
      'next',
    );
  });

  test('rejects non-success responses, malformed payloads, and repeated page tokens', async () => {
    const discovery = new GceDiscovery({
      project: 'p',
      zone: 'z',
      port: 80,
      tagSeparator: ',',
    } as any);
    const client = { request: vi.fn(async () => ({ status: 503, data: {} })) };
    (discovery as any).clientPromise = Promise.resolve(client);
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 503');
    client.request.mockResolvedValueOnce({ status: 200, data: [] } as any);
    await expect(discovery.read(signal())).rejects.toThrow('must be an object');
    client.request
      .mockResolvedValueOnce({
        status: 200,
        data: { nextPageToken: 'again', items: [] },
      } as any)
      .mockResolvedValueOnce({
        status: 200,
        data: { nextPageToken: 'again', items: [] },
      } as any);
    await expect(discovery.read(signal())).rejects.toThrow(
      'repeated page token',
    );
  });

  test('fills missing instance metadata and keeps already bracketed IPv6 addresses', async () => {
    const client = {
      request: vi.fn(async () => ({
        status: 200,
        data: {
          items: [
            {
              networkInterfaces: [
                { name: 'nic/[primary]', networkIP: '[2001:db8::7]' },
              ],
              tags: { items: [12, null] },
              labels: { build: {} },
            },
          ],
        },
      })),
    };
    const discovery = new GceDiscovery({
      project: 'p',
      zone: 'z',
      port: 9100,
      tagSeparator: ',',
    } as any);
    (discovery as any).clientPromise = Promise.resolve(client);

    const groups = await discovery.read(signal());
    expect(groups).toMatchObject([
      {
        targets: ['[2001:db8::7]:9100'],
        labels: {
          __meta_gce_instance_id: '',
          __meta_gce_instance_name: '',
        },
      },
    ]);
    expect(groups[0]?.labels).not.toHaveProperty('__meta_gce_tags');
    expect(groups[0]?.labels).not.toHaveProperty('__meta_gce_label_build');
  });

  test('brackets raw IPv6 addresses and handles interfaces without an address or name', async () => {
    const client = {
      request: vi.fn(async () => ({
        status: 200,
        data: {
          items: [
            { networkInterfaces: [{ name: 'nic6', networkIP: '2001:db8::8' }] },
            { networkInterfaces: [{}] },
            { networkInterfaces: [{ name: 'nic-no-ip' }] },
          ],
        },
      })),
    };
    const discovery = new GceDiscovery({
      project: 'p',
      zone: 'z',
      port: 9100,
      tagSeparator: ',',
    } as any);
    (discovery as any).clientPromise = Promise.resolve(client);

    const groups = await discovery.read(signal());

    expect(groups.map(({ targets }) => targets[0])).toEqual([
      '[2001:db8::8]:9100',
      ':9100',
      ':9100',
    ]);
    expect(groups[1]?.labels.__meta_gce_private_ip).toBe('');
    expect(groups[2]?.labels.__meta_gce_interface_ipv4_nic_no_ip).toBe('');
  });

  test('validates credentials through the discovery and config entry points', async () => {
    const { GoogleAuth } = requirePackage(
      'google-auth-library',
    ) as typeof import('google-auth-library');
    const getClient = vi
      .spyOn(GoogleAuth.prototype, 'getClient')
      .mockResolvedValue({} as never);
    const config = {
      project: 'p',
      zone: 'z',
      port: 9100,
      tagSeparator: ',',
    } as any;

    try {
      await new GceDiscovery(config).validate();
      await validateGceSdConfig(config);
      expect(getClient).toHaveBeenCalledTimes(2);
    } finally {
      getClient.mockRestore();
    }
  });
});

describe('Outscale discovery API', () => {
  const config = () => ({
    endpoint: 'https://api.outscale.example/api/v1/',
    region: 'eu-west-2',
    accessKey: 'access',
    secretKey: 'secret',
    port: 9100,
  });

  test('signs paginated requests and prefers private IPv4 while exporting tags and placement', async () => {
    const calls: Array<{ url: URL; body: string; headers: Headers }> = [];
    mockHttp((url, init) => {
      calls.push({
        url,
        body: String(init.body),
        headers: new Headers(init.headers),
      });
      return response(
        JSON.stringify(
          calls.length === 1
            ? {
                Vms: [
                  {
                    VmId: 'vm-1',
                    PrivateIp: '10.0.0.7',
                    PublicIp: '198.51.100.7',
                    State: 'running',
                    Placement: { SubregionName: 'eu-west-2a' },
                    Tags: [
                      { Key: 'team/name', Value: 'metrics' },
                      {},
                      { Key: '', Value: 'empty' },
                      { Key: 'without-value' },
                    ],
                  },
                  { VmId: 'vm-no-address' },
                  { PrivateIp: '10.0.0.8' },
                ],
                NextPageToken: 'page-two',
              }
            : {
                Vms: [
                  {
                    VmId: null,
                    PublicIp: '2001:db8::2',
                    State: null,
                    Placement: null,
                    Tags: null,
                  },
                ],
              },
        ),
      );
    });
    const discovery = new OutscaleDiscovery(config() as any);

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(3);
    expect(groups[0]).toMatchObject({
      targets: ['10.0.0.7:9100'],
      labels: {
        __meta_outscale_vm_private_ip: '10.0.0.7',
        __meta_outscale_vm_public_ip: '198.51.100.7',
        __meta_outscale_vm_subregion: 'eu-west-2a',
        __meta_outscale_vm_tag_team_name: 'metrics',
      },
    });
    expect(groups[1]).toMatchObject({
      targets: ['10.0.0.8:9100'],
      labels: {
        __meta_outscale_vm_instance_id: '',
        __meta_outscale_vm_state: '',
        __meta_outscale_vm_private_ip: '10.0.0.8',
      },
    });
    expect(groups[2]?.targets).toEqual(['[2001:db8::2]:9100']);
    expect(calls.map((call) => JSON.parse(call.body))).toEqual([
      {},
      { NextPageToken: 'page-two' },
    ]);
    expect(calls[0]?.url.pathname).toBe('/api/v1/ReadVms');
    expect(calls[0]?.headers.get('authorization')).toContain(
      'AWS4-HMAC-SHA256',
    );
    expect(calls[0]?.headers.get('user-agent')).toContain('prometheus-ts/');
    await discovery.close();
  });

  test('reports missing secrets, HTTP errors, invalid JSON, and malformed response records', async () => {
    const missing = new OutscaleDiscovery({
      ...config(),
      secretKey: undefined,
      secretKeyFile: undefined,
    } as any);
    await expect(missing.read(signal())).rejects.toThrow(
      'secret key must not be empty',
    );
    await expect(missing.validate()).rejects.toThrow(
      'secret key must not be empty',
    );
    await missing.close();

    const discovery = new OutscaleDiscovery(config() as any);
    mockHttp(() => response('', 503));
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 503');
    mockHttp(() => response('unavailable', 503));
    await expect(discovery.read(signal())).rejects.toThrow(
      'HTTP 503: unavailable',
    );
    mockHttp(() => response('{'));
    await expect(discovery.read(signal())).rejects.toThrow('invalid JSON');
    const parse = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
      throw 'non-error parse failure';
    });
    mockHttp(() => response('{}'));
    await expect(discovery.read(signal())).rejects.toThrow(
      'non-error parse failure',
    );
    parse.mockRestore();
    mockHttp(() => response(JSON.stringify({ Vms: [{ PrivateIp: 3 }] })));
    await expect(discovery.read(signal())).rejects.toThrow(
      'PrivateIp must be a string',
    );
    mockHttp(() => response(JSON.stringify({ Vms: [7] })));
    await expect(discovery.read(signal())).rejects.toThrow(
      'Outscale VM must be an object',
    );
    mockHttp(() => response(JSON.stringify({ Vms: {} })));
    await expect(discovery.read(signal())).rejects.toThrow(
      'Vms must be an array',
    );
    mockHttp(() =>
      response(JSON.stringify({ Vms: [{ PrivateIp: '10.0.0.1', Tags: {} }] })),
    );
    await expect(discovery.read(signal())).rejects.toThrow(
      'Tags must be an array',
    );
    mockHttp(() =>
      response(
        JSON.stringify({ Vms: [{ PrivateIp: '10.0.0.1', Tags: [null] }] }),
      ),
    );
    await expect(discovery.read(signal())).rejects.toThrow(
      'Tags[0] must be an object',
    );
    mockHttp(() =>
      response(
        JSON.stringify({ Vms: [{ PrivateIp: '10.0.0.1', Placement: [] }] }),
      ),
    );
    await expect(discovery.read(signal())).rejects.toThrow(
      'Placement must be an object',
    );
    mockHttp(() => response(JSON.stringify({ Vms: [null] })));
    await expect(discovery.read(signal())).rejects.toThrow(
      'Outscale VM must be an object',
    );
    mockHttp(() => response(JSON.stringify({ Vms: null })));
    await expect(discovery.read(signal())).resolves.toEqual([]);
    mockHttp(() => response('{}'));
    await expect(discovery.read(signal())).resolves.toEqual([]);
    let page = 0;
    mockHttp(() =>
      response(
        JSON.stringify({ NextPageToken: ++page === 1 ? 'repeat' : 'repeat' }),
      ),
    );
    await expect(discovery.read(signal())).rejects.toThrow(
      'repeated pagination token',
    );
    await discovery.close();
  });

  test('handles IPv6 endpoints with ports and enforces the page limit', async () => {
    const { SignatureV4 } = requirePackage(
      '@smithy/signature-v4',
    ) as typeof import('@smithy/signature-v4');
    const signaturePrototype = SignatureV4.prototype as any;
    const originalSign = signaturePrototype.sign as (
      request: any,
    ) => Promise<any>;
    let signedRequest: any;
    signaturePrototype.sign = async (request: any) => {
      signedRequest ??= request;
      return {
        ...request,
        headers: {
          ...request.headers,
          host: 'signed-host',
          authorization: 'signed',
          'x-optional': undefined,
        },
      };
    };
    let requests = 0;
    mockHttp(() =>
      response(JSON.stringify({ NextPageToken: 'page-' + ++requests })),
    );
    const discovery = new OutscaleDiscovery({
      ...config(),
      endpoint: 'https://[2001:db8::1]:8443/api/v1',
    } as any);

    try {
      await expect(discovery.read(signal())).rejects.toThrow(
        'maximum page count',
      );
      expect(requests).toBe(10_000);
      expect(signedRequest).toMatchObject({
        hostname: '2001:db8::1',
        port: 8443,
      });
    } finally {
      signaturePrototype.sign = originalSign;
      await discovery.close();
    }
  }, 30_000);

  test('reads secret keys from files and validates signed client configuration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-outscale-'));
    directories.push(directory);
    await writeFile(join(directory, 'secret'), '  file-secret\n');
    const discovery = new OutscaleDiscovery(
      { ...config(), secretKey: undefined, secretKeyFile: 'secret' } as any,
      directory,
    );
    mockHttp(() => response(JSON.stringify({ Vms: [] })));
    await expect(
      validateOutscaleSdConfig(
        { ...config(), secretKey: undefined, secretKeyFile: 'secret' } as any,
        directory,
      ),
    ).resolves.toBeUndefined();
    await expect(discovery.read(signal())).resolves.toEqual([]);
    await discovery.close();
  });
});

describe('Scaleway discovery API', () => {
  const baseConfig = (role: string) => ({
    role,
    apiUrl: 'https://api.scaleway.example/',
    projectId: 'project-1',
    zone: 'fr-par-1',
    accessKey: 'access',
    secretKey: 'secret',
    secretKeyFile: undefined,
    port: 9100,
    nameFilter: ['metrics'],
    tagsFilter: ['prometheus', 'production'],
  });

  test('retries rate limits, paginates instances, and resolves private NIC addresses', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scaleway-'));
    directories.push(directory);
    await writeFile(join(directory, 'secret'), ' token-from-file\n');
    const calls: URL[] = [];
    let serverAttempts = 0;
    mockHttp((url, init) => {
      calls.push(url);
      expect(new Headers(init.headers).get('x-auth-token')).toBe(
        'token-from-file',
      );
      if (url.pathname.endsWith('/servers')) {
        serverAttempts += 1;
        if (serverAttempts === 1) {
          return response('rate limited', 429, { 'retry-after': '0' });
        }
        if (url.searchParams.get('page') === '1') {
          return response(
            JSON.stringify({
              total_count: 3,
              servers: [
                {
                  id: 'i-1',
                  name: 'private-nic',
                  organization: 'org',
                  project: 'project-1',
                  state: 'running',
                  commercial_type: 'DEV1-S',
                  boot_type: 'local',
                  zone: 'fr-par-1',
                  tags: ['metrics', 'api'],
                  image: { id: 'img-1', name: 'Ubuntu', arch: 'x86_64' },
                  location: { cluster_id: 'cluster-1' },
                  security_group: { id: 'sg-1', name: 'private' },
                  private_nics: [{ id: 'nic-1' }],
                },
                {
                  id: 'i-2',
                  name: 'public',
                  zone: 'fr-par-1',
                  private_ip: '10.0.0.2',
                  ipv6: { address: '2001:db8::2' },
                  public_ip: { address: '198.51.100.2', family: 'inet' },
                  public_ips: [
                    { address: '192.0.2.2', family: 'inet' },
                    { address: '2001:db8::3', family: 'inet6' },
                    {},
                  ],
                },
              ],
            }),
          );
        }
        return response(
          JSON.stringify({
            total_count: 3,
            servers: [{ id: 'i-3', name: 'empty', zone: 'fr-par-1' }],
          }),
        );
      }
      return response(
        JSON.stringify({
          ips: [
            {
              is_ipv6: true,
              resource: { id: 'nic-1' },
              address: '2001:db8::1',
            },
            { resource: { id: 'nic-1' }, address: { ip: '10.0.0.1' } },
          ],
        }),
      );
    });
    const discovery = new ScalewayDiscovery(
      {
        ...baseConfig('instance'),
        secretKey: undefined,
        secretKeyFile: 'secret',
      } as any,
      directory,
    );

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      targets: ['10.0.0.1:9100'],
      labels: {
        __meta_scaleway_instance_region: 'fr-par',
        __meta_scaleway_instance_private_ipv4: '10.0.0.1',
        __meta_scaleway_instance_tags: ',metrics,api,',
        __meta_scaleway_instance_image_name: 'Ubuntu',
        __meta_scaleway_instance_security_group_name: 'private',
      },
    });
    expect(groups[1]).toMatchObject({
      targets: ['10.0.0.2:9100'],
      labels: {
        __meta_scaleway_instance_public_ipv4: '198.51.100.2',
        __meta_scaleway_instance_public_ipv6: '2001:db8::2',
        __meta_scaleway_instance_public_ipv4_addresses: ',192.0.2.2,',
        __meta_scaleway_instance_public_ipv6_addresses: ',2001:db8::3,',
      },
    });
    expect(serverAttempts).toBe(3);
    expect(
      calls
        .find((url) => url.pathname.endsWith('/servers'))
        ?.searchParams.getAll('tags'),
    ).toEqual(['prometheus,production']);
    expect(calls.some((url) => url.pathname.endsWith('/ips'))).toBe(true);
    await discovery.close();
  });

  test('joins bare metal offers and operating systems and splits public IP families', async () => {
    mockHttp((url) => {
      if (url.pathname.endsWith('/servers')) {
        return response(
          JSON.stringify({
            servers: [
              {
                id: 'bm-1',
                name: 'database',
                project_id: 'project-1',
                status: 'ready',
                zone: 'fr-par-1',
                offer_id: 'offer-1',
                install: { os_id: 'os-1' },
                tags: ['database', 5],
                ips: [
                  { address: '2001:db8::1', version: 'ipv6' },
                  { address: '192.0.2.50', version: 'inet' },
                ],
              },
              { id: 'bm-no-ip', status: 'installing', ips: [] },
            ],
          }),
        );
      }
      if (url.pathname.endsWith('/offers')) {
        return response(
          JSON.stringify({ offers: [{ id: 'offer-1', name: 'EM-A315X-SSD' }] }),
        );
      }
      return response(
        JSON.stringify({ os: [{ id: 'os-1', name: 'Debian', version: '12' }] }),
      );
    });
    const discovery = new ScalewayDiscovery(baseConfig('baremetal') as any);

    await expect(discovery.read(signal())).resolves.toMatchObject([
      {
        targets: ['192.0.2.50:9100'],
        labels: {
          __meta_scaleway_baremetal_type: 'EM-A315X-SSD',
          __meta_scaleway_baremetal_os_name: 'Debian',
          __meta_scaleway_baremetal_os_version: '12',
          __meta_scaleway_baremetal_tags: ',database,5,',
          __meta_scaleway_baremetal_public_ipv6: '2001:db8::1',
        },
      },
    ]);
    await discovery.close();
  });

  test('rejects invalid credentials, JSON, response shapes, and non-retryable statuses', async () => {
    const invalid = new ScalewayDiscovery({
      ...baseConfig('instance'),
      secretKey: '',
    } as any);
    await expect(invalid.read(signal())).rejects.toThrow(
      'secret key must not be empty',
    );
    await invalid.close();

    const discovery = new ScalewayDiscovery(baseConfig('instance') as any);
    mockHttp(() => response('{'));
    await expect(discovery.read(signal())).rejects.toThrow('invalid JSON');
    mockHttp(() => response(JSON.stringify({})));
    await expect(discovery.read(signal())).rejects.toThrow(
      'must include a servers array',
    );
    mockHttp(() => response('not found', 404));
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 404');
    await discovery.close();
  });

  test('maps sparse instances and brackets IPv6 addresses without unnecessary IPAM requests', async () => {
    const calls: URL[] = [];
    mockHttp((url) => {
      calls.push(url);
      if (!url.pathname.endsWith('/servers')) {
        throw new Error('unexpected IPAM request');
      }
      return response(
        JSON.stringify({
          servers: [
            {
              id: 'ipv6',
              zone: '',
              image: { arch: null },
              location: { hypervisor_id: 'hypervisor-1', node_id: 'node-1' },
              public_ips: [
                {},
                { address: '2001:db8::3', family: 'ipv6' },
                { address: '2001:db8::4', family: '6' },
                { address: '192.0.2.3', family: 'unknown' },
              ],
              ipv6: { address: '2001:db8::1' },
              public_ip: { address: '2001:db8::2', family: 'ipv6' },
            },
            { id: 'no-address', private_nics: [] },
          ],
        }),
      );
    });
    const discovery = new ScalewayDiscovery({
      ...baseConfig('instance'),
      apiUrl: 'https://api.scaleway.example',
      nameFilter: [],
      tagsFilter: [],
    } as any);

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      targets: ['[2001:db8::2]:9100'],
      labels: {
        __meta_scaleway_instance_public_ipv6: '2001:db8::1',
        __meta_scaleway_instance_public_ipv6_addresses:
          ',2001:db8::3,2001:db8::4,',
        __meta_scaleway_instance_public_ipv4_addresses: ',192.0.2.3,',
        __meta_scaleway_instance_location_hypervisor_id: 'hypervisor-1',
        __meta_scaleway_instance_location_node_id: 'node-1',
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.searchParams.has('name')).toBe(false);
    expect(calls[0]?.searchParams.has('tags')).toBe(false);
    await discovery.close();
  });

  test('resolves sparse private NIC records and skips unusable IPAM addresses', async () => {
    mockHttp((url) => {
      if (url.pathname.endsWith('/servers')) {
        return response(
          JSON.stringify({
            servers: [
              {
                id: 'nic-host',
                private_nics: [
                  {},
                  { id: 'missing' },
                  { id: 'empty' },
                  { id: 'nic-good' },
                ],
              },
            ],
          }),
        );
      }
      return response(
        JSON.stringify({
          ips: [
            {
              is_ipv6: true,
              resource: { id: 'nic-good' },
              address: '2001:db8::1',
            },
            { resource: {}, address: '10.0.0.8' },
            { resource: { id: 'empty' }, address: {} },
            { resource: { id: 'nic-good' }, address: '10.0.0.9' },
          ],
        }),
      );
    });
    const discovery = new ScalewayDiscovery({
      ...baseConfig('instance'),
      nameFilter: [],
      tagsFilter: [],
    } as any);

    await expect(discovery.read(signal())).resolves.toMatchObject([
      {
        targets: ['10.0.0.9:9100'],
        labels: { __meta_scaleway_instance_private_ipv4: '10.0.0.9' },
      },
    ]);
    await discovery.close();
  });

  test('handles bare metal records without optional metadata and keeps the first IP in each family', async () => {
    mockHttp((url) => {
      if (url.pathname.endsWith('/servers')) {
        return response(
          JSON.stringify({
            servers: [
              {
                id: 'bm-2',
                status: 'ready',
                ips: [
                  {},
                  { address: '203.0.113.9', version: 'unknown' },
                  { address: '192.0.2.60', version: '4' },
                  { address: '192.0.2.61', version: 'ipv4' },
                  { address: '2001:db8::5', version: '6' },
                  { address: '2001:db8::6', version: 'ipv6' },
                ],
              },
              { id: 'bm-empty', ips: 'invalid' },
            ],
          }),
        );
      }
      if (url.pathname.endsWith('/offers')) {
        return response(JSON.stringify({ offers: [] }));
      }
      return response(JSON.stringify({ os: [] }));
    });
    const discovery = new ScalewayDiscovery({
      ...baseConfig('baremetal'),
      apiUrl: 'https://api.scaleway.example',
      nameFilter: [],
      tagsFilter: [],
    } as any);

    await expect(discovery.read(signal())).resolves.toMatchObject([
      {
        targets: ['192.0.2.60:9100'],
        labels: {
          __meta_scaleway_baremetal_public_ipv4: '192.0.2.60',
          __meta_scaleway_baremetal_public_ipv6: '2001:db8::5',
        },
      },
    ]);
    await discovery.close();
  });

  test('follows a full page when total_count is unavailable and stops on an empty page', async () => {
    const pages: string[] = [];
    mockHttp((url) => {
      if (!url.pathname.endsWith('/servers')) {
        throw new Error('unexpected IPAM request');
      }
      pages.push(url.searchParams.get('page') ?? '');
      return response(
        JSON.stringify({
          servers:
            url.searchParams.get('page') === '1'
              ? Array.from({ length: 100 }, () => ({}))
              : [],
          total_count: 'unknown',
        }),
      );
    });
    const discovery = new ScalewayDiscovery({
      ...baseConfig('instance'),
      nameFilter: [],
      tagsFilter: [],
    } as any);

    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(pages).toEqual(['1', '2']);
    await discovery.close();
  });

  test('rejects malformed instance items and validates secret keys while closing clients', async () => {
    const discovery = new ScalewayDiscovery(baseConfig('instance') as any);
    mockHttp(() => response(JSON.stringify({ servers: [null] })));
    await expect(discovery.read(signal())).rejects.toThrow(
      'Scaleway instances[0] must be an object',
    );
    await discovery.close();

    await expect(
      validateScalewaySdConfig(baseConfig('instance') as any, process.cwd()),
    ).resolves.toBeUndefined();
    await expect(
      validateScalewaySdConfig(
        {
          ...baseConfig('instance'),
          secretKey: undefined,
          secretKeyFile: undefined,
        } as any,
        process.cwd(),
      ),
    ).rejects.toThrow('secret key must not be empty');
  });

  test('retries transient transport and HTTP failures and handles retry-after dates', async () => {
    let transportAttempts = 0;
    mockHttp(() => {
      transportAttempts += 1;
      if (transportAttempts === 1) {
        throw new Error('temporary socket failure');
      }
      return response(JSON.stringify({ servers: [] }));
    });
    const transportDiscovery = new ScalewayDiscovery(
      baseConfig('instance') as any,
    );
    await expect(transportDiscovery.read(signal())).resolves.toEqual([]);
    expect(transportAttempts).toBe(2);
    await transportDiscovery.close();

    let statusAttempts = 0;
    mockHttp(() => {
      statusAttempts += 1;
      return statusAttempts === 1
        ? response('unavailable', 503, {
            'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT',
          })
        : response(JSON.stringify({ servers: [] }));
    });
    const statusDiscovery = new ScalewayDiscovery(
      baseConfig('instance') as any,
    );
    await expect(statusDiscovery.read(signal())).resolves.toEqual([]);
    expect(statusAttempts).toBe(2);
    await statusDiscovery.close();

    let cancelAttempts = 0;
    mockHttp(() => {
      cancelAttempts += 1;
      if (cancelAttempts > 1) {
        return response(JSON.stringify({ servers: [] }));
      }
      return {
        ok: false,
        status: 503,
        headers: new Headers({ 'retry-after': '0' }),
        body: {
          cancel: async () => {
            throw new Error('cancel failed');
          },
        },
      } as unknown as Response;
    });
    const cancelDiscovery = new ScalewayDiscovery(
      baseConfig('instance') as any,
    );
    await expect(cancelDiscovery.read(signal())).resolves.toEqual([]);
    expect(cancelAttempts).toBe(2);
    await cancelDiscovery.close();
  });

  test('stops retries on abort and reports exhausted network retries', async () => {
    const aborted = new AbortController();
    aborted.abort(new Error('request aborted'));
    mockHttp(() => Promise.reject(new Error('socket closed')) as never);
    const abortedDiscovery = new ScalewayDiscovery(
      baseConfig('instance') as any,
    );
    await expect(abortedDiscovery.read(aborted.signal)).rejects.toThrow(
      'socket closed',
    );
    await abortedDiscovery.close();

    mockHttp(() => Promise.reject(new Error('socket closed')) as never);
    const exhaustedDiscovery = new ScalewayDiscovery(
      baseConfig('instance') as any,
    );
    await expect(exhaustedDiscovery.read(signal())).rejects.toThrow(
      'socket closed',
    );
    await exhaustedDiscovery.close();
  });

  test('aborts a retry delay and preserves terminal response failures', async () => {
    const controller = new AbortController();
    mockHttp(() => {
      setTimeout(() => controller.abort(new Error('retry aborted')), 0);
      return response('try later', 503, { 'retry-after': '120' });
    });
    const discovery = new ScalewayDiscovery(baseConfig('instance') as any);
    await expect(discovery.read(controller.signal)).rejects.toThrow(
      'retry aborted',
    );
    await discovery.close();

    mockHttp(() => response('', 404));
    const emptyError = new ScalewayDiscovery(baseConfig('instance') as any);
    await expect(emptyError.read(signal())).rejects.toThrow('HTTP 404');
    await emptyError.close();

    mockHttp(
      () =>
        ({
          ok: false,
          status: 404,
          headers: new Headers(),
          body: null,
          text: async () => {
            throw new Error('body read failed');
          },
        }) as unknown as Response,
    );
    const unreadableError = new ScalewayDiscovery(
      baseConfig('instance') as any,
    );
    await expect(unreadableError.read(signal())).rejects.toThrow('HTTP 404');
    await unreadableError.close();
  });

  test('covers retry delay defaults and abort signals with no reason', async () => {
    let attempts = 0;
    mockHttp(() => {
      attempts += 1;
      return attempts === 1
        ? response('try later', 503)
        : response(JSON.stringify({ servers: [] }));
    });
    const fallback = new ScalewayDiscovery(baseConfig('instance') as any);
    await expect(fallback.read(signal())).resolves.toEqual([]);
    expect(attempts).toBe(2);
    await fallback.close();

    const alreadyAborted = new AbortController();
    Object.defineProperty(alreadyAborted.signal, 'reason', {
      configurable: true,
      get: () => null,
    });
    alreadyAborted.abort();
    mockHttp(() =>
      response('invalid retry header', 503, { 'retry-after': 'not-a-date' }),
    );
    const immediate = new ScalewayDiscovery(baseConfig('instance') as any);
    await expect(immediate.read(alreadyAborted.signal)).rejects.toThrow(
      'Scaleway discovery was aborted',
    );
    await immediate.close();

    const delayedAbort = new AbortController();
    Object.defineProperty(delayedAbort.signal, 'reason', {
      configurable: true,
      get: () => null,
    });
    mockHttp(() => {
      setTimeout(() => delayedAbort.abort(), 0);
      return response('invalid retry header', 503, {
        'retry-after': 'not-a-date',
      });
    });
    const delayed = new ScalewayDiscovery(baseConfig('instance') as any);
    await expect(delayed.read(delayedAbort.signal)).rejects.toThrow(
      'Scaleway discovery was aborted',
    );
    await delayed.close();
  });

  test('handles non-Error JSON failures and exhausted retryable statuses', async () => {
    mockHttp(
      () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          json: async () => {
            throw 'invalid payload';
          },
        }) as unknown as Response,
    );
    const invalid = new ScalewayDiscovery(baseConfig('instance') as any);
    await expect(invalid.read(signal())).rejects.toThrow(
      'invalid JSON: invalid payload',
    );
    await invalid.close();

    let attempts = 0;
    mockHttp(() => {
      attempts += 1;
      return response('still unavailable', 503, { 'retry-after': '0' });
    });
    const exhausted = new ScalewayDiscovery(baseConfig('instance') as any);
    await expect(exhausted.read(signal())).rejects.toThrow(
      'HTTP 503: still unavailable',
    );
    expect(attempts).toBe(4);
    await exhausted.close();
  });

  test('stops pagination at the configured page limit', async () => {
    mockHttp(() =>
      response(
        JSON.stringify({
          total_count: Number.MAX_SAFE_INTEGER,
          servers: Array.from({ length: 100 }, () => ({})),
        }),
      ),
    );
    const discovery = new ScalewayDiscovery({
      ...baseConfig('instance'),
      nameFilter: [],
      tagsFilter: [],
    } as any);

    await expect(discovery.read(signal())).rejects.toThrow(
      'pagination exceeded the configured page limit',
    );
    await discovery.close();
  }, 30_000);
});

function xmlValue(value: unknown): string {
  if (typeof value === 'string') {
    return (
      '<value><string>' +
      value.replaceAll('&', '&amp;').replaceAll('<', '&lt;') +
      '</string></value>'
    );
  }
  if (typeof value === 'number') {
    return '<value><int>' + value + '</int></value>';
  }
  if (typeof value === 'boolean') {
    return '<value><boolean>' + (value ? '1' : '0') + '</boolean></value>';
  }
  if (Array.isArray(value)) {
    return (
      '<value><array><data>' +
      value.map(xmlValue).join('') +
      '</data></array></value>'
    );
  }
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value)
      .map(
        ([name, entry]) =>
          '<member><name>' + name + '</name>' + xmlValue(entry) + '</member>',
      )
      .join('');
    return '<value><struct>' + members + '</struct></value>';
  }
  return '<value><nil/></value>';
}

function xmlResponse(value: unknown): string {
  return (
    '<?xml version="1.0"?><methodResponse><params><param>' +
    xmlValue(value) +
    '</param></params></methodResponse>'
  );
}

function xmlResponseRaw(value: string): string {
  return (
    '<?xml version="1.0"?><methodResponse><params><param>' +
    value +
    '</param></params></methodResponse>'
  );
}

describe('Uyuni XML-RPC discovery API', () => {
  const config = () => ({
    server: 'https://uyuni.example/prefix/',
    username: 'prom<&',
    password: 'secret',
    entitlement: 'monitoring',
    separator: '|',
  });

  test('logs in, joins system groups/endpoints/network data, caches the token, and escapes request values', async () => {
    const calls: string[] = [];
    mockHttp((url, init) => {
      calls.push(String(init.body));
      expect(url.pathname).toBe('/prefix/rpc/api');
      const method = /<methodName>(.*?)<\/methodName>/u.exec(
        String(init.body),
      )?.[1];
      let value: unknown;
      if (method === 'auth.login') {
        value = 'session-token';
      } else if (
        method === 'system.listSystemGroupsForSystemsWithEntitlement'
      ) {
        value = [
          { id: 1, system_groups: [{ id: 10, name: 'web & api' }] },
          { id: 2, system_groups: [] },
        ];
      } else if (method === 'system.monitoring.listEndpoints') {
        value = [
          {
            system_id: 1,
            endpoint_name: 'node exporter',
            port: 9100,
            path: '/metrics',
            module: 'node',
            exporter_name: 'node_exporter',
            tls_enabled: true,
          },
          {
            system_id: 2,
            endpoint_name: 'proxy',
            port: 9200,
            path: '/probe',
            module: 'http',
            exporter_name: 'blackbox',
            tls_enabled: false,
          },
        ];
      } else {
        value = [
          { system_id: 1, hostname: 'node-1', primary_fqdn: 'node-1.example' },
          {
            system_id: 2,
            hostname: '2001:db8::5',
            primary_fqdn: 'ipv6.example',
          },
        ];
      }
      return response(xmlResponse(value));
    });
    const discovery = new UyuniDiscovery(config() as any);

    const first = await discovery.read(signal());
    const second = await discovery.read(signal());

    expect(first).toHaveLength(2);
    expect(first[0]).toMatchObject({
      targets: ['node-1:9100'],
      labels: {
        __meta_uyuni_groups: 'web & api',
        __meta_uyuni_scheme: 'https',
        __meta_uyuni_metrics_path: '/metrics',
        __meta_uyuni_endpoint_name: 'node exporter',
        __meta_uyuni_minion_hostname: 'node-1',
      },
    });
    expect(first[1]?.targets).toEqual(['[2001:db8::5]:9200']);
    expect(second).toEqual(first);
    expect(
      calls.filter((body) =>
        body.includes('<methodName>auth.login</methodName>'),
      ),
    ).toHaveLength(1);
    expect(calls[0]).toContain('prom&lt;&amp;');
    expect(calls[1]).toContain('session-token');
    await discovery.close();
  });

  test('surfaces XML-RPC faults, invalid XML, failed requests, and malformed result records', async () => {
    const discovery = new UyuniDiscovery(config() as any);
    mockHttp(() =>
      response(
        '<methodResponse><fault>' +
          xmlValue({ faultCode: 42, faultString: 'denied' }) +
          '</fault></methodResponse>',
      ),
    );
    await expect(discovery.read(signal())).rejects.toThrow(
      'Uyuni XML-RPC fault 42: denied',
    );
    mockHttp(() =>
      response(
        '<methodResponse><fault>' + xmlValue({}) + '</fault></methodResponse>',
      ),
    );
    await expect(discovery.read(signal())).rejects.toThrow(
      'Uyuni XML-RPC fault: unknown XML-RPC fault',
    );
    mockHttp(() => response('<!DOCTYPE x [<!ENTITY e "bad">]><x>&e;</x>'));
    await expect(discovery.read(signal())).rejects.toThrow(
      'do not support document type',
    );
    mockHttp(() => response('<methodResponse>'));
    await expect(discovery.read(signal())).rejects.toThrow(
      'Uyuni API returned invalid XML at line',
    );
    mockHttp(() => response('unavailable', 503));
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 503');
    mockHttp(() => response('', 503));
    await expect(discovery.read(signal())).rejects.toThrow(
      'Uyuni API returned HTTP 503',
    );
    mockHttp(() => response(xmlResponse('')));
    await expect(discovery.read(signal())).rejects.toThrow('empty token');
    mockHttp(() => response(xmlResponse('token')));
    await expect(discovery.read(signal())).rejects.toThrow(
      'Uyuni system groups response must be an array',
    );
    mockHttp(() => response('<methodResponse><params/></methodResponse>'));
    await expect(discovery.read(signal())).rejects.toThrow(
      'does not contain a result value',
    );
    mockHttp(() =>
      response('<methodResponse><params><param/></params></methodResponse>'),
    );
    await expect(discovery.read(signal())).rejects.toThrow('empty token');
    await discovery.close();
  });

  test('decodes XML-RPC scalar variants and valid XML character references', async () => {
    const calls: string[] = [];
    const token =
      '<value><string>token &lt;&gt;&quot;&ap' +
      'os;&amp;&#65;&#x1F642;B&#9;&#10;&#13;&' +
      '#x20;&#xD7FF;&#xE000;&#xFFFD;&#x10000;' +
      '&#x10FFFF;</string></value>';
    const member = (name: string, value: string) =>
      '<member><name>' + name + '</name>' + value + '</member>';
    const extras = [
      member('direct-text', '<value>plain</value>'),
      member('inline-text', '<value marker="yes">plain</value>'),
      member('i4', '<value><i4 marker="yes">4</i4></value>'),
      member('i8', '<value><i8>8</i8></value>'),
      member('double', '<value><double>1.25</double></value>'),
      member('boolean', '<value><boolean>1</boolean></value>'),
      member('nil', '<value><nil/></value>'),
      member(
        'date',
        '<value><dateTime.iso8601>20261206T00:00:00</dateTime.iso8601></value>',
      ),
      member('binary', '<value><base64>YWJj</base64></value>'),
      member(
        'array',
        '<value><array><data><value><string>nes' +
          'ted</string></value></data></array></v' +
          'alue>',
      ),
      member('struct', '<value><struct/></value>'),
      member('empty-text', '<value><i4 marker="empty"/></value>'),
      '<member><name></name><value><string>ignored</string></value></member>',
      '<member><name>missing-value</name></member>',
    ].join('');
    const groups = xmlResponseRaw(
      '<value><array><data><value><struct>' +
        member('id', '<value><int>1</int></value>') +
        member('system_groups', '<value><array><data/></array></value>') +
        extras +
        '</struct></value></data></array></value>',
    );
    mockHttp((_url, init) => {
      calls.push(String(init.body));
      const method = /<methodName>(.*?)<\/methodName>/u.exec(
        String(init.body),
      )?.[1];
      if (method === 'auth.login') {
        return response(xmlResponseRaw(token));
      }
      if (method === 'system.listSystemGroupsForSystemsWithEntitlement') {
        return response(groups);
      }
      return response(xmlResponse([]));
    });
    const discovery = new UyuniDiscovery(config() as any);

    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(calls[1]).toContain('token &lt;&gt;&quot;&apos;&amp;A🙂B');
    await discovery.close();

    const readWithMember = async (name: string, value: string) => {
      const groupResponse = xmlResponseRaw(
        '<value><array><data><value><struct>' +
          member('id', '<value><int>1</int></value>') +
          member('system_groups', '<value><array><data/></array></value>') +
          member(name, value) +
          '</struct></value></data></array></value>',
      );
      mockHttp((_url, init) => {
        const method = /<methodName>(.*?)<\/methodName>/u.exec(
          String(init.body),
        )?.[1];
        if (method === 'auth.login') {
          return response(xmlResponse('token'));
        }
        if (method === 'system.listSystemGroupsForSystemsWithEntitlement') {
          return response(groupResponse);
        }
        return response(xmlResponse([]));
      });
      const current = new UyuniDiscovery(config() as any);
      try {
        return await current.read(signal());
      } finally {
        await current.close();
      }
    };
    await expect(
      readWithMember('invalid-int', '<value><i8>9007199254740993</i8></value>'),
    ).rejects.toThrow('Uyuni XML-RPC returned an invalid integer');
    await expect(
      readWithMember('invalid-boolean', '<value><boolean>2</boolean></value>'),
    ).rejects.toThrow('Uyuni XML-RPC returned an invalid boolean');
    await expect(
      readWithMember('invalid-double', '<value><double>NaN</double></value>'),
    ).rejects.toThrow('Uyuni XML-RPC returned an invalid double');
    await expect(
      readWithMember(
        'unsupported',
        '<value><unsupported>value</unsupported></value>',
      ),
    ).rejects.toThrow('Uyuni XML-RPC returned an unsupported value type');
  });

  test('validates Uyuni client configuration and closes the client after validation', async () => {
    const validate = vi
      .spyOn(HttpClient.prototype, 'validate')
      .mockResolvedValue(undefined);
    const close = vi
      .spyOn(HttpClient.prototype, 'close')
      .mockResolvedValue(undefined);
    try {
      await expect(
        validateUyuniSdConfig(config() as any, '/tmp'),
      ).resolves.toBeUndefined();
      expect(validate).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();

      const failure = new Error('invalid Uyuni credentials');
      validate.mockRejectedValue(failure);
      await expect(validateUyuniSdConfig(config() as any, '/tmp')).rejects.toBe(
        failure,
      );
      expect(validate).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
      close.mockRestore();
    }
  });

  test('validates Uyuni records, XML character references, and endpoint-to-network joins', async () => {
    const readWith = async (
      groups: unknown,
      endpoints: unknown = [],
      networks: unknown = [],
    ) => {
      const discovery = new UyuniDiscovery(config() as any);
      mockHttp((_url, init) => {
        const method = /<methodName>(.*?)<\/methodName>/u.exec(
          String(init.body),
        )?.[1];
        let value: unknown;
        if (method === 'auth.login') {
          value = 'token';
        } else if (
          method === 'system.listSystemGroupsForSystemsWithEntitlement'
        ) {
          value = groups;
        } else if (method === 'system.monitoring.listEndpoints') {
          value = endpoints;
        } else {
          value = networks;
        }
        return response(xmlResponse(value));
      });
      try {
        return await discovery.read(signal());
      } finally {
        await discovery.close();
      }
    };

    await expect(readWith([{ id: 1 }])).rejects.toThrow(
      'system_groups must be an array',
    );
    await expect(readWith([null])).rejects.toThrow(
      'system groups[0] must be an XML-RPC struct',
    );
    await expect(readWith([[]])).rejects.toThrow(
      'system groups[0] must be an XML-RPC struct',
    );
    await expect(readWith([{ id: 1, system_groups: [{}] }])).rejects.toThrow(
      'system_groups[0].id must be an integer',
    );
    await expect(
      readWith([{ id: 1, system_groups: [{ id: 2, name: 3 }] }]),
    ).rejects.toThrow('system_groups[0].name must be a string');
    await expect(readWith([], null)).rejects.toThrow(
      'Uyuni endpoints response must be an array',
    );
    await expect(readWith([], [], null)).rejects.toThrow(
      'Uyuni network response must be an array',
    );
    await expect(readWith([], [{ port: 0 }])).rejects.toThrow(
      'port must be from 1 to 65535',
    );
    await expect(readWith([], [{ port: 65_536 }])).rejects.toThrow(
      'port must be from 1 to 65535',
    );
    await expect(
      readWith(
        [],
        [
          {
            system_id: 1,
            endpoint_name: 'node',
            port: 9100,
            path: '/metrics',
            module: 'node',
            exporter_name: 'node',
            tls_enabled: 'true',
          },
        ],
      ),
    ).rejects.toThrow('tls_enabled must be a boolean');
    await expect(
      readWith(
        [],
        [
          {
            system_id: 1,
            endpoint_name: 'node',
            port: 9100,
            path: '/metrics',
            module: 'node',
            exporter_name: 'node',
            tls_enabled: true,
          },
        ],
      ),
    ).rejects.toThrow('does not contain a hostname for system 1');
    await expect(
      readWith(
        [],
        [
          {
            system_id: 2,
            endpoint_name: 'node',
            port: 9100,
            path: '/metrics',
            module: 'node',
            exporter_name: 'node',
            tls_enabled: true,
          },
        ],
        [{ system_id: 2, hostname: '', primary_fqdn: '' }],
      ),
    ).rejects.toThrow('does not contain a hostname for system 2');

    await expect(
      readWith(
        [{ id: 1, system_groups: [] }],
        [
          {
            system_id: 2,
            endpoint_name: 'node',
            port: 9100,
            path: '/metrics',
            module: 'node',
            exporter_name: 'node',
            tls_enabled: false,
          },
        ],
        [{ system_id: 2, hostname: 'node-2', primary_fqdn: 'node-2.example' }],
      ),
    ).resolves.toMatchObject([
      { labels: { __meta_uyuni_groups: '', __meta_uyuni_scheme: 'http' } },
    ]);

    const invalidReference = new UyuniDiscovery(config() as any);
    mockHttp(() =>
      response(
        '<?xml version="1.0"?><methodResponse><' +
          'params><param><value><string>&#0;</str' +
          'ing></value></param></params></methodR' +
          'esponse>',
      ),
    );
    await expect(invalidReference.read(signal())).rejects.toThrow(
      'invalid numeric character reference',
    );
    await invalidReference.close();

    const invalidUsername = new UyuniDiscovery({
      ...config(),
      username: 'invalid\u0000user',
    } as any);
    await expect(invalidUsername.read(signal())).rejects.toThrow(
      'not allowed in XML 1.0',
    );
    await invalidUsername.close();

    mockHttp((_url, init) => {
      const method = /<methodName>(.*?)<\/methodName>/u.exec(
        String(init.body),
      )?.[1];
      return response(xmlResponse(method === 'auth.login' ? 'token' : []));
    });
    const invalidNumber = new UyuniDiscovery({
      ...config(),
      entitlement: Number.NaN,
    } as any);
    await expect(invalidNumber.read(signal())).rejects.toThrow(
      'integer arguments must be safe integers',
    );
    await invalidNumber.close();
  });
});
