import { afterEach, describe, expect, test, vi } from 'vitest';
import { XMLParser } from 'fast-xml-parser';
import { EurekaDiscovery,validateEurekaSdConfig } from '../src/discovery/eureka.js';
import { HetznerDiscovery, validateHetznerSdConfig } from '../src/discovery/hetzner.js';
import { IonosDiscovery, validateIonosSdConfig } from '../src/discovery/ionos.js';
import { LinodeDiscovery, validateLinodeSdConfig } from '../src/discovery/linode.js';
import { NomadDiscovery } from '../src/discovery/nomad.js';
import { HttpClient } from '../src/util/http-client.js';

const request = vi.spyOn(HttpClient.prototype, 'request');

afterEach(() => request.mockReset());

function response(body: string, status = 200, headers: HeadersInit = {}): Response {
  return new Response(body, { status, headers });
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

describe('Eureka discovery', () => {
  test('maps JSON applications, ports, metadata and IPv6 host names', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example/eureka/' } as any);
    const calls: URL[] = [];
    request.mockImplementation(async (input) => {
      calls.push(input instanceof URL ? input : new URL(input.toString()));
      return response(JSON.stringify({ applications: { application: [
        { name: 'PAYMENTS', instance: [
          {
            instanceId: 'payments-1', hostName: '2001:db8::7', homePageUrl: 'https://pay.example/',
            ipAddr: '2001:db8::7', status: 'UP', port: { '$': 9443, '@enabled': 'true' },
            securePort: { '$': '8443', '@enabled': true },
            dataCenterInfo: { name: 'West', metadata: { zone: 'eu-1' } },
            metadata: { 'team/name': 'billing', numeric: 12, ignored: null },
          },
          { instanceId: 'legacy', hostName: 'legacy.example', port: { '$': 'not-a-port' } },
        ] },
      ] } }), 200, { 'content-type': 'application/json' });
    });

    const targets = await discovery.read(signal());

    expect(calls[0]?.href).toBe('http://eureka.example/eureka/apps');
    expect(targets).toHaveLength(2);
    expect(targets[0]).toMatchObject({
      targets: ['[2001:db8::7]:9443'],
      labels: {
        __meta_eureka_app_name: 'PAYMENTS', __meta_eureka_app_instance_hostname: '2001:db8::7',
        __meta_eureka_app_instance_port_enabled: 'true', __meta_eureka_app_instance_secure_port: '8443',
        __meta_eureka_app_instance_datacenterinfo_name: 'West',
        __meta_eureka_app_instance_datacenterinfo_metadata_zone: 'eu-1',
        __meta_eureka_app_instance_metadata_team_name: 'billing',
        __meta_eureka_app_instance_metadata_numeric: '12',
      },
    });
    expect(targets[1]?.targets).toEqual(['legacy.example:80']);
    await discovery.close();
  });

  test('parses XML safely and rejects malformed or unsupported payloads', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    request.mockResolvedValueOnce(response(
      '<applications><application><name>orders</name><instance><instanceId>o-1</instanceId><hostName>orders.local</hostName><port enabled="true">8080</port><metadata><owner>team&#45;one</owner></metadata></instance></application></applications>',
      200,
      { 'content-type': 'application/xml' },
    ) as never);
    const [target] = await discovery.read(signal());
    expect(target).toMatchObject({ targets: ['orders.local:8080'], labels: { __meta_eureka_app_instance_metadata_owner: 'team-one' } });

    request.mockResolvedValueOnce(response('<applications>&#0;</applications>', 200, { 'content-type': 'application/xml' }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('invalid XML');
    request.mockResolvedValueOnce(response('{', 200, { 'content-type': 'application/json' }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('invalid JSON');
    request.mockResolvedValueOnce(response('{}', 200, { 'content-type': 'application/octet-stream' }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('unsupported content type');
    await discovery.close();
  });

  test('retries transient server failures and accepts an empty application list', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    request
      .mockResolvedValueOnce(response('busy', 503, { 'retry-after': '0' }) as never)
      .mockResolvedValueOnce(response(JSON.stringify({ applications: { application: [] } }), 200, {
        'content-type': 'application/json',
      }) as never);

    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);
    await discovery.close();
  });

  test('retries network failures, honors HTTP-date backoff and rejects malformed application records', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    request
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce(response('busy', 503, { 'retry-after': new Date(0).toUTCString() }) as never)
      .mockResolvedValueOnce(response(JSON.stringify({ applications: { application: [] } }), 200, {
        'content-type': 'application/json',
      }) as never);

    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(3);

    request.mockResolvedValueOnce(response(JSON.stringify([]), 200, { 'content-type': 'application/json' }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('Eureka applications response must be an object');
    request.mockResolvedValueOnce(response(JSON.stringify({ applications: { application: [null] } }), 200, {
      'content-type': 'application/json',
    }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('Eureka application[0] must be an object');

    request.mockResolvedValueOnce(response('service missing', 404) as never);
    await expect(discovery.read(signal())).rejects.toThrow('Eureka API returned HTTP 404: service missing');
    expect(request).toHaveBeenCalledTimes(6);
    await discovery.close();
  });

  test('cancels a network retry delay with the caller abort reason', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    const controller = new AbortController();
    const reason = new Error('stop retrying');
    request.mockRejectedValueOnce(new Error('connection reset'));

    const pending = discovery.read(controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(request).toHaveBeenCalledTimes(1);
    await discovery.close();
  });

  test('rejects an absent applications document and preserves abort errors', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    request.mockResolvedValueOnce(response('{}', 200, { 'content-type': 'application/json' }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('must include applications');

    const controller = new AbortController();
    const aborted = new Error('stop discovery');
    controller.abort(aborted);
    request.mockRejectedValueOnce(aborted);
    await expect(discovery.read(controller.signal)).rejects.toBe(aborted);
    await discovery.close();
  });

  test('handles absent instances and Eureka port encodings', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    request.mockResolvedValueOnce(response(JSON.stringify({ Applications: { Application: [
      { Name: 'empty' },
      { name: 'null', Instance: null },
      { name: 'ports', instance: [
        { hostName: 'text.local', port: { '#text': '8101', enabled: 1 }, metadata: null, dataCenterInfo: null },
        { hostName: 'value.local', port: { value: '8102', enabled: 0 }, securePort: { '$': '8442', '@enabled': '1' } },
        { hostName: 'scalar.local', port: 8103 },
      ] },
    ] } }), 200, { 'content-type': 'application/json' }) as never);

    const targets = await discovery.read(signal());
    expect(targets.map((target) => target.targets[0])).toEqual([
      'text.local:8101', 'value.local:8102', 'scalar.local:8103',
    ]);
    expect(targets[0]?.labels).toMatchObject({ __meta_eureka_app_instance_port_enabled: 'true' });
    expect(targets[1]?.labels).toMatchObject({
      __meta_eureka_app_instance_port_enabled: 'false',
      __meta_eureka_app_instance_secure_port_enabled: 'true',
    });
    expect(targets[2]?.labels.__meta_eureka_app_instance_port_enabled).toBe('false');

    request.mockResolvedValueOnce(response('{"applications":{}}', 200, { 'content-type': 'application/json' }) as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);
    request.mockResolvedValueOnce(response('{"applications":{"application":null}}', 200, { 'content-type': 'application/json' }) as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);
    await discovery.close();
  });

  test('decodes every named XML entity and the remaining valid XML character ranges', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    request.mockResolvedValueOnce(response(
      '<applications><application><name>A&amp;B&lt;C&gt;D&quot;E&apos;F</name><instance><instanceId>&#x9;&#xA;&#xD;&#xE000;&#x10000;</instanceId><hostName>xml.local</hostName></instance><instance><instanceId>second</instanceId><hostName>second.local</hostName></instance></application></applications>',
      200,
      { 'content-type': 'text/xml; charset=utf-8' },
    ) as never);

    const targets = await discovery.read(signal());
    const target = targets[0];
    expect(target?.labels.__meta_eureka_app_name).toBe('A&B<C>D"E\'F');
    expect(target?.labels.instance).toBe('\t\n\r\uE000\u{10000}');
    expect(targets[1]?.targets).toEqual(['second.local:80']);
    await discovery.close();
  });

  test('handles XML parser nulls and non-Error failures', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    const nullParse = vi.spyOn(XMLParser.prototype, 'parse').mockReturnValueOnce({ applications: null } as never);
    request.mockResolvedValueOnce(response('<ignored/>', 200, { 'content-type': 'application/xml' }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('must include applications');
    nullParse.mockRestore();

    const throwingParse = vi.spyOn(XMLParser.prototype, 'parse').mockImplementationOnce(() => { throw 'xml parser token'; });
    request.mockResolvedValueOnce(response('<ignored/>', 200, { 'content-type': 'application/xml' }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('invalid XML: xml parser token');
    throwingParse.mockRestore();
    await discovery.close();
  });

  test('sniffs missing content types and handles response parsing failures', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    const untypedResponse = (body: string): Response => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: null,
      text: async () => body,
    }) as unknown as Response;
    request.mockResolvedValueOnce(untypedResponse('{"applications":{"application":[]}}') as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);
    request.mockResolvedValueOnce(untypedResponse('<applications><application><name>empty</name></application></applications>') as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);

    const jsonParse = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => { throw 'json parser token'; });
    request.mockResolvedValueOnce(response('{', 200, { 'content-type': 'application/json' }) as never);
    await expect(discovery.read(signal())).rejects.toThrow('invalid JSON: json parser token');
    jsonParse.mockRestore();

    const bodyErrorResponse = (error: unknown): Response => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: () => Promise.reject(error),
    }) as unknown as Response;
    request.mockResolvedValueOnce(bodyErrorResponse(new Error('body read failed')) as never);
    await expect(discovery.read(signal())).rejects.toThrow('Unable to parse Eureka API response: body read failed');
    request.mockResolvedValueOnce(bodyErrorResponse('body read token') as never);
    await expect(discovery.read(signal())).rejects.toThrow('Unable to parse Eureka API response: body read token');

    request.mockResolvedValueOnce({
      ok: false,
      status: 404,
      headers: new Headers(),
      body: null,
      text: () => Promise.reject(new Error('unavailable body')),
    } as unknown as Response);
    await expect(discovery.read(signal())).rejects.toThrow('Eureka API returned HTTP 404');

    request.mockResolvedValueOnce({
      ok: false,
      status: 503,
      headers: new Headers({ 'retry-after': '0' }),
      body: { cancel: () => Promise.reject(new Error('cancel failed')) },
      text: async () => '',
    } as unknown as Response);
    request.mockResolvedValueOnce(untypedResponse('{"applications":{"application":[]}}') as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);
    await discovery.close();
  });

  test('uses retry backoff and aborts pending Eureka retries promptly', async () => {
    const discovery = new EurekaDiscovery({ server: 'http://eureka.example' } as any);
    request
      .mockResolvedValueOnce(response('busy', 503, { 'retry-after': 'invalid' }) as never)
      .mockResolvedValueOnce(response('busy', 503) as never)
      .mockResolvedValueOnce({
        ok: true, status: 200, headers: new Headers(), body: null,
        text: async () => '{"applications":{"application":[]}}',
      } as unknown as Response);
    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(3);

    const initialAbort = new AbortController();
    request.mockImplementationOnce(async () => {
      initialAbort.abort(null);
      return response('busy', 503, { 'retry-after': '0' });
    });
    await expect(discovery.read(initialAbort.signal)).rejects.toThrow('Eureka discovery was aborted');

    const delayedAbort = new AbortController();
    request.mockResolvedValueOnce(response('busy', 503, { 'retry-after': '30' }) as never);
    const pending = discovery.read(delayedAbort.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    delayedAbort.abort(null);
    await expect(pending).rejects.toThrow('Eureka discovery was aborted');
    await discovery.close();
  });

  test('closes the HTTP client when validating Eureka configuration', async () => {
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);
    try {
      await expect(validateEurekaSdConfig({ server: 'http://eureka.example' } as any, '/tmp')).resolves.toBeUndefined();
      expect(validate).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      validate.mockRejectedValueOnce(new Error('invalid Eureka HTTP configuration'));
      await expect(validateEurekaSdConfig({ server: 'http://eureka.example' } as any, '/tmp')).rejects.toThrow('invalid Eureka HTTP configuration');
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
      close.mockRestore();
    }
  });
});

describe('Hetzner discovery', () => {
  test('paginates cloud resources and maps networks, image and labels', async () => {
    const discovery = new HetznerDiscovery({ role: 'hcloud', port: 9100, labelSelector: 'team=api' } as any);
    const calls: URL[] = [];
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      calls.push(url);
      if (url.pathname.endsWith('/networks')) {
        return response(JSON.stringify({ networks: [{ id: 42, name: 'private-net' }] }));
      }
      if (url.searchParams.get('page') === '2') {
        return response(JSON.stringify({ servers: [{ id: 2, public_net: { ipv4: { ip: '198.51.100.2' } } }] }));
      }
      return response(JSON.stringify({
        servers: [
          {
            id: 1, name: 'api', status: 'running', public_net: { ipv4: { ip: '198.51.100.1' }, ipv6: { network: '2001:db8::/64' } },
            private_net: [{ network: { id: 42 }, ip: '10.0.0.1' }, { network: { id: 9 }, ip: '10.0.0.9' }],
            location: { name: 'fsn1', network_zone: 'eu-central' },
            server_type: { name: 'cx22', cores: 2, cpu_type: 'shared', memory: 4.9, disk: 40 },
            image: { name: 'Debian', description: 'stable', os_version: '12', os_flavor: 'debian' },
            labels: { 'team/name': 'api', enabled: true },
          },
          { id: 3, public_net: { ipv4: { ip: '' } } },
        ],
        meta: { pagination: { next_page: 2 } },
      }));
    });

    const targets = await discovery.read(signal());

    // Like Prometheus 3.17, a server without a public IP is kept with no
    // address or public IP labels, so relabeling can choose a private IP.
    expect(targets).toHaveLength(3);
    expect(targets[1]?.targets).toEqual(['']);
    expect(targets[1]?.labels).toMatchObject({ __meta_hetzner_server_id: '3' });
    expect(Object.keys(targets[1]?.labels ?? {})).not.toEqual(
      expect.arrayContaining(['__address__']),
    );
    expect(targets[1]?.labels.__meta_hetzner_public_ipv4).toBeUndefined();
    expect(targets[0]).toMatchObject({
      targets: ['198.51.100.1:9100'],
      labels: {
        __meta_hetzner_server_id: '1', __meta_hetzner_public_ipv6_network: '2001:db8::/64',
        __meta_hetzner_hcloud_private_ipv4_private_net: '10.0.0.1',
        __meta_hetzner_hcloud_memory_size_gb: '4', __meta_hetzner_hcloud_image_name: 'Debian',
        __meta_hetzner_hcloud_labelpresent_team_name: 'true', __meta_hetzner_hcloud_label_enabled: 'true',
      },
    });
    expect(calls.filter((url) => url.pathname.endsWith('/servers')).map((url) => url.searchParams.get('page'))).toEqual(['1', '2']);
    expect(calls.find((url) => url.pathname.endsWith('/servers'))?.searchParams.get('label_selector')).toBe('team=api');
    await discovery.close();
  });

  test('maps Robot server subnets and reports non-retryable API failures', async () => {
    const discovery = new HetznerDiscovery({ role: 'robot', port: 80 } as any);
    request.mockResolvedValueOnce(response(JSON.stringify([
      { server: {
        server_number: 7, server_ip: '192.0.2.4', server_name: 'baremetal', status: 'ready', dc: 'FSN1',
        product: 'AX', cancelled: true,
        subnet: [{ ip: 'bad::/0', mask: 'x' }, { ip: '2001:db8::', mask: 64 }],
      } },
      { server: { server_ip: '' } },
    ])) as never);
    const targets = await discovery.read(signal());
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      targets: ['192.0.2.4:80'],
      labels: { __meta_hetzner_datacenter: 'fsn1', __meta_hetzner_public_ipv6_network: '2001:db8::/64', __meta_hetzner_robot_cancelled: 'true' },
    });
    request.mockResolvedValueOnce(response('denied', 403) as never);
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 403: denied');
    await discovery.close();
  });

  test('retries cloud throttling, follows string page numbers, and handles optional records', async () => {
    const discovery = new HetznerDiscovery({ role: 'hcloud', port: 9100 } as any);
    const attempts = new Map<string, number>();
    const calls: URL[] = [];
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      calls.push(url);
      const key = url.pathname + ':' + (url.searchParams.get('page') ?? '');
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      if (attempt === 1) {return response('busy', url.pathname.endsWith('/networks') ? 429 : 503, { 'retry-after': '0' });}
      if (url.pathname.endsWith('/networks')) {return response(JSON.stringify({ networks: [{ id: 7, name: 'private/net' }] }));}
      if (url.searchParams.get('page') === '2') {return response(JSON.stringify({ servers: [] }));}
      return response(JSON.stringify({
        servers: [{
          public_net: { ipv4: { ip: '198.51.100.7' } },
          private_net: [null, { network: { id: 7 }, ip: '10.0.0.7' }, { network: { id: 7 }, ip: null }],
          server_type: { memory: '4' },
          labels: { 'team/name': null },
        }],
        meta: { pagination: { next_page: '2' } },
      }));
    });

    const targets = await discovery.read(signal());

    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      targets: ['198.51.100.7:9100'],
      labels: {
        __meta_hetzner_hcloud_private_ipv4_private_net: '10.0.0.7',
        __meta_hetzner_hcloud_memory_size_gb: '',
        __meta_hetzner_hcloud_labelpresent_team_name: 'true',
        __meta_hetzner_hcloud_label_team_name: '',
      },
    });
    expect(calls.some((url) => url.pathname.endsWith('/servers') && url.searchParams.get('page') === '2')).toBe(true);
    expect([...attempts.values()].every((count) => count === 2)).toBe(true);
    await discovery.close();
  });

  test('rejects malformed Robot response and cloud resource records', async () => {
    const robot = new HetznerDiscovery({ role: 'robot', port: 80 } as any);
    request.mockResolvedValueOnce(response('{}') as never);
    await expect(robot.read(signal())).rejects.toThrow('response must be an array');
    await robot.close();

    const cloud = new HetznerDiscovery({ role: 'hcloud', port: 80 } as any);
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return response(JSON.stringify(url.pathname.endsWith('/servers') ? { servers: [null] } : { networks: [] }));
    });
    await expect(cloud.read(signal())).rejects.toThrow('servers[0] must be an object');
    await cloud.close();
  });

  test('maps sparse Cloud and Robot metadata and formats IPv6 targets', async () => {
    const cloud = new HetznerDiscovery({ role: 'hcloud', port: 9100 } as any);
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return response(JSON.stringify(url.pathname.endsWith('/servers')
        ? { servers: [{
          public_net: { ipv4: { ip: '192.0.2.20' }, ipv6: [] },
          image: [], location: null, server_type: [], private_net: {}, labels: [],
        }, { public_net: { ipv4: { ip: 42 } } }] }
        : { networks: [] }));
    });
    const cloudTargets = await cloud.read(signal());
    expect(cloudTargets.map(({ targets }) => targets)).toEqual([
      ['192.0.2.20:9100'], [''],
    ]);
    expect(cloudTargets[0]?.labels.__meta_hetzner_public_ipv6_network)
      .toBeUndefined();
    expect(cloudTargets[0]?.labels).toMatchObject({
      __meta_hetzner_server_id: '',
      __meta_hetzner_hcloud_memory_size_gb: '',
    });
    expect(cloudTargets[0]?.labels.__meta_hetzner_hcloud_image_name).toBeUndefined();
    await cloud.close();

    const robot = new HetznerDiscovery({ role: 'robot', port: 80 } as any);
    request.mockResolvedValueOnce(response(JSON.stringify([
      { server: { server_ip: '2001:db8::20', subnet: [null, [], { ip: '2001:db8::20', mask: 64 }] } },
      { server: { server_ip: '192.0.2.21', subnet: {} } },
      { server: { subnet: [] } },
    ])) as never);
    const robotTargets = await robot.read(signal());
    expect(robotTargets.map((target) => target.targets[0])).toEqual(['[2001:db8::20]:80', '192.0.2.21:80']);
    expect(robotTargets[0]?.labels.__meta_hetzner_public_ipv6_network).toBe('2001:db8::20/64');
    expect(robotTargets[1]?.labels.__meta_hetzner_datacenter).toBe('');
    await robot.close();
  });

  test('retries network failures and all Hetzner retry-after forms', async () => {
    const cloud = new HetznerDiscovery({ role: 'hcloud', port: 9100 } as any);
    let serverAttempts = 0;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/networks')) {return response(JSON.stringify({ networks: [] }));}
      serverAttempts += 1;
      if (serverAttempts === 1) {return response('busy', 503);}
      if (serverAttempts === 2) {return response('busy', 503, { 'retry-after': new Date(0).toUTCString() });}
      if (serverAttempts === 3) {return response('busy', 503, { 'retry-after': 'not-a-date' });}
      return response('busy', 503);
    });
    await expect(cloud.read(signal())).rejects.toThrow('Hetzner Cloud API returned HTTP 503');
    expect(serverAttempts).toBe(4);
    await cloud.close();
  });

  test('stops retries on abort, terminal network failures, and unreadable response bodies', async () => {
    const offline = new Error('network unavailable');
    const robot = new HetznerDiscovery({ role: 'robot', port: 80 } as any);
    request.mockRejectedValue(offline);
    await expect(robot.read(signal())).rejects.toBe(offline);
    expect(request).toHaveBeenCalledTimes(4);
    await robot.close();

    const preAborted = new AbortController();
    const preAbortReason = new Error('already aborted');
    preAborted.abort(preAbortReason);
    const cloud = new HetznerDiscovery({ role: 'hcloud', port: 9100 } as any);
    request.mockResolvedValue(response('busy', 429, { 'retry-after': '30' }) as never);
    await expect(cloud.read(preAborted.signal)).rejects.toBe(preAbortReason);

    const delayedAbort = new AbortController();
    const delayedAbortReason = new Error('stop retrying');
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return url.pathname.endsWith('/servers')
        ? response('busy', 429, { 'retry-after': '30' })
        : response(JSON.stringify({ networks: [] }));
    });
    const pendingRead = cloud.read(delayedAbort.signal);
    setTimeout(() => delayedAbort.abort(delayedAbortReason), 0);
    await expect(pendingRead).rejects.toBe(delayedAbortReason);
    await cloud.close();
  });

  test('rejects missing pages, non-Error JSON failures, and failed body cleanup', async () => {
    const cloud = new HetznerDiscovery({ role: 'hcloud', port: 80 } as any);
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return response(JSON.stringify(url.pathname.endsWith('/servers') ? {} : { networks: [] }));
    });
    await expect(cloud.read(signal())).rejects.toThrow('must include a servers array');

    const invalidJson = {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => { throw 'synthetic JSON failure'; },
    } as unknown as Response;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return url.pathname.endsWith('/servers') ? invalidJson : response(JSON.stringify({ networks: [] }));
    });
    await expect(cloud.read(signal())).rejects.toThrow('Hetzner API returned invalid JSON: synthetic JSON failure');

    const errorJson = {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => { throw new Error('invalid JSON payload'); },
    } as unknown as Response;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return url.pathname.endsWith('/servers') ? errorJson : response(JSON.stringify({ networks: [] }));
    });
    await expect(cloud.read(signal())).rejects.toThrow('Hetzner API returned invalid JSON: invalid JSON payload');

    let retryAttempt = 0;
    const unreadableRetryResponse = {
      ok: false,
      status: 503,
      headers: new Headers({ 'retry-after': '0' }),
      body: { cancel: async () => { throw new Error('body cancel failed'); } },
      text: async () => 'unavailable',
    } as unknown as Response;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/networks')) {return response(JSON.stringify({ networks: [] }));}
      retryAttempt += 1;
      return retryAttempt === 1 ? unreadableRetryResponse : response(JSON.stringify({ servers: [] }));
    });
    await expect(cloud.read(signal())).resolves.toEqual([]);

    const unreadableBody = {
      ok: false,
      status: 403,
      headers: new Headers(),
      text: async () => { throw new Error('body read failed'); },
    } as unknown as Response;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return url.pathname.endsWith('/servers') ? unreadableBody : response(JSON.stringify({ networks: [] }));
    });
    await expect(cloud.read(signal())).rejects.toThrow('Hetzner Cloud API returned HTTP 403');
    await cloud.close();
  });

  test('validates configuration and closes the HTTP client on both outcomes', async () => {
    const config = { role: 'hcloud', port: 80 } as any;
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);
    try {
      await expect(validateHetznerSdConfig(config, '/tmp')).resolves.toBeUndefined();
      expect(validate).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      const failure = new Error('invalid Hetzner HTTP configuration');
      validate.mockRejectedValueOnce(failure);
      await expect(validateHetznerSdConfig(config, '/tmp')).rejects.toBe(failure);
      expect(validate).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
      close.mockRestore();
    }
  });
});

describe('IONOS discovery', () => {
  test('maps NIC and volume metadata while skipping servers without IP addresses', async () => {
    const discovery = new IonosDiscovery({ datacenterId: 'dc/eu', port: 9200 } as any);
    const calls: URL[] = [];
    request.mockImplementation(async (input) => {
      calls.push(input instanceof URL ? input : new URL(input.toString()));
      return response(JSON.stringify({
        id: 'servers-collection',
        items: [
          {
            id: 'server-1', metadata: { state: 'RUNNING' },
            properties: {
              availabilityZone: 'AUTO', bootCdrom: { id: 'cd-1' }, cpuFamily: 'INTEL',
              name: 'edge', vmState: 'RUNNING', type: 'ENTERPRISE', bootVolume: { id: 'vol-boot' },
            },
            entities: {
              nics: { items: [
                { properties: { name: 'public/0', ips: ['192.0.2.1', '', 3] } },
                { properties: { ips: ['192.0.2.2'] } },
                null,
              ] },
              volumes: { items: [{ properties: { image: 'debian-12' } }] },
            },
          },
          { id: 'server-without-nic', entities: { nics: { items: [] } } },
        ],
      }));
    });

    const targets = await discovery.read(signal());

    expect(calls[0]?.pathname).toBe('/cloudapi/v6/datacenters/dc%2Feu/servers');
    expect(calls[0]?.searchParams.get('offset')).toBe('0');
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      targets: ['192.0.2.1:9200'],
      labels: {
        __meta_ionos_server_ip: ',192.0.2.1,192.0.2.2,', __meta_ionos_server_nic_ip_public_0: ',192.0.2.1,',
        __meta_ionos_server_nic_ip_unnamed: ',192.0.2.2,', __meta_ionos_server_servers_id: 'servers-collection',
        __meta_ionos_server_boot_cdrom_id: 'cd-1', __meta_ionos_server_boot_volume_id: 'vol-boot',
        __meta_ionos_server_boot_image_id: 'debian-12',
      },
    });
    await discovery.close();
  });

  test('retries transient responses and validates collection shape', async () => {
    const discovery = new IonosDiscovery({ datacenterId: 'dc-1', port: 80 } as any);
    request
      .mockResolvedValueOnce(response('busy', 429, { 'retry-after': '0' }) as never)
      .mockResolvedValueOnce(response(JSON.stringify({ items: null })) as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);

    request.mockResolvedValueOnce(response(JSON.stringify({ id: 'empty-servers', items: null })) as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);

    request.mockResolvedValueOnce(response(JSON.stringify({ items: {} })) as never);
    await expect(discovery.read(signal())).rejects.toThrow('items must be an array');
    request.mockResolvedValueOnce(response(JSON.stringify({ items: [null] })) as never);
    await expect(discovery.read(signal())).rejects.toThrow('servers[0] must be an object');
    request.mockResolvedValueOnce(response('{') as never);
    await expect(discovery.read(signal())).rejects.toThrow('returned invalid JSON');
    request.mockResolvedValueOnce(response('denied', 403) as never);
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 403: denied');
    await discovery.close();
  });

  test('maps sparse NIC metadata, optional collections and bracketed IPv6', async () => {
    const discovery = new IonosDiscovery({ datacenterId: 'dc-1', port: 80 } as any);
    request.mockResolvedValueOnce(response(JSON.stringify({ items: [
      { entities: { nics: { items: [null, [], { properties: null }, { properties: { ips: 'invalid' } }] } } },
      { entities: { nics: { items: {} } } },
      {
        properties: [], metadata: null,
        entities: { nics: { items: [{ properties: { name: 'public/0', ips: ['[2001:db8::40]', 9, ''] } }] }, volumes: { items: [] } },
      },
      { entities: { nics: { items: [{ properties: { ips: ['2001:db8::41'] } }] } } },
    ] })) as never);

    const groups = await discovery.read(signal());
    expect(groups).toHaveLength(2);
    expect(groups[0]?.targets).toEqual(['[2001:db8::40]:80']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_ionos_server_ip: ',[2001:db8::40],',
      __meta_ionos_server_nic_ip_public_0: ',[2001:db8::40],',
    });
    expect(groups[1]?.targets).toEqual(['[2001:db8::41]:80']);
    expect(groups[0]?.labels.__meta_ionos_server_servers_id).toBeUndefined();
    await discovery.close();
  });

  test('covers retry-after parsing, network retries and cancellation', async () => {
    const discovery = new IonosDiscovery({ datacenterId: 'dc-1', port: 80 } as any);
    let attempts = 0;
    request.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {return response('busy', 429);}
      if (attempts === 2) {return response('busy', 429, { 'retry-after': 'not-a-date' });}
      if (attempts === 3) {return response('busy', 429, { 'retry-after': new Date(0).toUTCString() });}
      return response('busy', 503);
    });
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 503');
    expect(attempts).toBe(4);

    request.mockResolvedValueOnce(response('busy', 429, { 'retry-after': '-1' }) as never)
      .mockResolvedValueOnce(response(JSON.stringify({ items: [] })) as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);

    const networkFailure = new Error('temporary network failure');
    request.mockRejectedValueOnce(networkFailure)
      .mockResolvedValueOnce(response(JSON.stringify({ items: [] })) as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);

    const abortedRequest = new AbortController();
    const abortedRequestReason = new Error('request aborted');
    request.mockImplementationOnce(async () => {
      abortedRequest.abort(abortedRequestReason);
      throw abortedRequestReason;
    });
    await expect(discovery.read(abortedRequest.signal)).rejects.toBe(abortedRequestReason);

    request.mockRejectedValue(new Error('network unavailable'));
    await expect(discovery.read(signal())).rejects.toThrow('network unavailable');

    const alreadyAborted = new AbortController();
    const abortReason = new Error('cancel before retry');
    alreadyAborted.abort(abortReason);
    request.mockResolvedValueOnce(response('busy', 429, { 'retry-after': '30' }) as never);
    await expect(discovery.read(alreadyAborted.signal)).rejects.toBe(abortReason);

    const delayedAbort = new AbortController();
    request.mockResolvedValueOnce(response('busy', 429, { 'retry-after': '30' }) as never);
    const pendingRead = discovery.read(delayedAbort.signal);
    setTimeout(() => delayedAbort.abort(new Error('cancel during retry')), 0);
    await expect(pendingRead).rejects.toThrow('cancel during retry');
    await discovery.close();
  });

  test('reports retry exhaustion, unreadable bodies, and both JSON failure types', async () => {
    const discovery = new IonosDiscovery({ datacenterId: 'dc-1', port: 80 } as any);
    const noDetail = {
      ok: false, status: 403, headers: new Headers(),
      text: async () => '',
    } as unknown as Response;
    request.mockResolvedValueOnce(noDetail as never);
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 403');

    const unreadableBody = {
      ok: false, status: 429, headers: new Headers({ 'retry-after': '0' }),
      body: { cancel: async () => { throw new Error('cancel failed'); } },
      text: async () => 'busy',
    } as unknown as Response;
    request.mockResolvedValueOnce(unreadableBody as never)
      .mockResolvedValueOnce(response(JSON.stringify({ items: [] })) as never);
    await expect(discovery.read(signal())).resolves.toEqual([]);

    const unreadableText = {
      ok: false, status: 403, headers: new Headers(),
      text: async () => { throw new Error('read failed'); },
    } as unknown as Response;
    request.mockResolvedValueOnce(unreadableText as never);
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 403');

    const nonErrorJson = {
      ok: true, status: 200, headers: new Headers(),
      json: async () => { throw 'synthetic JSON failure'; },
    } as unknown as Response;
    request.mockResolvedValueOnce(nonErrorJson as never);
    await expect(discovery.read(signal())).rejects.toThrow('invalid JSON: synthetic JSON failure');
    await discovery.close();
  });

  test('enforces the maximum page count for a full IONOS collection', async () => {
    const discovery = new IonosDiscovery({ datacenterId: 'dc-1', port: 80 } as any);
    const pageItems = new Array(1_000);
    let calls = 0;
    request.mockImplementation(async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ ...(calls === 1 ? { id: 'server-collection' } : {}), items: pageItems }),
      } as Response;
    });

    await expect(discovery.read(signal())).rejects.toThrow('pagination exceeded the configured page limit');
    expect(calls).toBe(10_000);
    await discovery.close();
  }, 30_000);

  test('closes HTTP validation resources after success and failure', async () => {
    const config = { datacenterId: 'dc-1', port: 80 } as any;
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);
    try {
      await expect(validateIonosSdConfig(config, '/tmp')).resolves.toBeUndefined();
      expect(validate).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      const failure = new Error('invalid IONOS HTTP configuration');
      validate.mockRejectedValueOnce(failure);
      await expect(validateIonosSdConfig(config, '/tmp')).rejects.toBe(failure);
      expect(validate).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
      close.mockRestore();
    }
  });
});

describe('Linode discovery', () => {
  test('joins detailed IPv4 and IPv6 ranges, then refreshes after an unauthorized event poll', async () => {
    const discovery = new LinodeDiscovery({ port: 9100, region: 'eu-west', tagSeparator: ';' } as any);
    const calls: URL[] = [];
    let unauthorizedEvents = false;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      calls.push(url);
      if (url.pathname.endsWith('/account/events') && unauthorizedEvents) {return response('unauthorized', 401);}
      if (url.pathname.endsWith('/account/events')) {return response(JSON.stringify({ data: [] }));}
      if (url.pathname.endsWith('/linode/instances')) {return response(JSON.stringify({ data: [
        {
          id: 11, label: 'edge', image: 'linode/debian12', region: 'eu-west', type: 'g6-standard-2', status: 'running',
          ipv4: ['192.0.2.1', '192.0.2.2', '192.0.2.3'], ipv6: '2001:db8::1/128', tags: ['api', 'blue'],
          specs: { gpus: 1, disk: 80, memory: 4_096, vcpus: 2, transfer: 5 }, backups: { enabled: true },
        },
        { id: 12, ipv4: [] },
      ] }));}
      if (url.pathname.endsWith('/networking/ips')) {return response(JSON.stringify({ data: [
        { address: '192.0.2.1', public: true, rdns: 'public.example' },
        { address: '192.0.2.2', public: false, rdns: null },
        { address: '192.0.2.3', public: true, rdns: 'extra.example' },
        { address: '2001:db8::1', public: true, rdns: 'v6.example' },
      ] }));}
      return response(JSON.stringify({ data: [{ route_target: '2001:db8::1', range: '2001:db8::', prefix: 64 }] }));
    });

    const first = await discovery.read(signal());
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      targets: ['192.0.2.1:9100'],
      labels: {
        __meta_linode_private_ipv4: '192.0.2.2', __meta_linode_public_ipv4: '192.0.2.1',
        __meta_linode_public_ipv4_rdns: 'public.example', __meta_linode_public_ipv6: '2001:db8::1',
        __meta_linode_ipv6_ranges: ';2001:db8::/64;', __meta_linode_extra_ips: ';192.0.2.3;',
        __meta_linode_backups: 'enabled', __meta_linode_specs_memory_bytes: String(4_096 * 1_048_576),
      },
    });
    expect(calls.find((url) => url.pathname.endsWith('/linode/instances'))?.searchParams.get('page_size')).toBe('500');
    unauthorizedEvents = true;
    await expect(discovery.read(signal())).resolves.toHaveLength(1);
    expect(calls.filter((url) => url.pathname.endsWith('/linode/instances'))).toHaveLength(2);
    await discovery.close();
  });

  test('retries throttling, maps tolerant metadata, and reuses eventless results', async () => {
    const discovery = new LinodeDiscovery({ port: 9100, region: '', tagSeparator: '|' } as any);
    const calls: URL[] = [];
    let instanceAttempts = 0;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      calls.push(url);
      if (url.pathname.endsWith('/account/events')) {return response(JSON.stringify({ data: [] }));}
      if (url.pathname.endsWith('/linode/instances')) {
        instanceAttempts += 1;
        if (instanceAttempts === 1) {return response('busy', 429, { 'retry-after': '0' });}
        return response(JSON.stringify({ data: [{
          id: 8, label: 'edge', ipv4: ['198.51.100.8', '10.0.0.8', 9], ipv6: '2001:db8::8/64',
          specs: { gpus: '2.9', disk: 'bad', memory: '4096', vcpus: true, transfer: 3 },
          backups: { enabled: true }, tags: ['api', false, null],
        }], pages: 1 }));
      }
      if (url.pathname.endsWith('/networking/ips')) {return response(JSON.stringify({ data: [
        { address: '198.51.100.8', public: true, rdns: 'null' },
        { address: '10.0.0.8', public: false, rdns: 'private.example' },
      ], pages: 1 }));}
      return response(JSON.stringify({ data: [
        { route_target: '2001:db8::8', range: '2001:db8:8::', prefix: 64 },
        { route_target: '', range: 'ignored', prefix: 0 },
      ], pages: 1 }));
    });

    const first = await discovery.read(signal());

    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      targets: ['198.51.100.8:9100'],
      labels: {
        __meta_linode_private_ipv4: '10.0.0.8',
        __meta_linode_public_ipv4_rdns: '',
        __meta_linode_gpus: '2',
        __meta_linode_specs_disk_bytes: '0',
        __meta_linode_specs_memory_bytes: String(4096 * 1_048_576),
        __meta_linode_specs_vcpus: '0',
        __meta_linode_specs_transfer_bytes: String(3 * 1_073_741_824),
        __meta_linode_tags: '|api|false|',
        __meta_linode_ipv6_ranges: '|2001:db8:8::/64|',
      },
    });
    const collectionCallCount = calls.filter((url) => !url.pathname.endsWith('/account/events')).length;
    await discovery.read(signal());
    expect(calls.filter((url) => !url.pathname.endsWith('/account/events'))).toHaveLength(collectionCallCount);
    expect(instanceAttempts).toBe(2);
    await discovery.close();
  });

  test('rejects malformed collections, records and terminal HTTP errors', async () => {
    const discovery = new LinodeDiscovery({ port: 80, region: '', tagSeparator: ',' } as any);
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return response(JSON.stringify(url.pathname.endsWith('/linode/instances') ? { data: [null] } : { data: [] }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('Linode instances[0] must be an object');

    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return response(JSON.stringify(url.pathname.endsWith('/linode/instances') ? { data: [], pages: 1 } : { wrong: [] }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('must include a data array');

    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/linode/instances')) {return response('{');}
      return response(JSON.stringify({ data: [] }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('returned invalid JSON');
    await discovery.close();
  });

  test('maps IPv6 endpoints, unmatched addresses and sparse optional metadata', async () => {
    const discovery = new LinodeDiscovery({ port: 9100, region: '', tagSeparator: ';' } as any);
    const previousToken = process.env.LINODE_TOKEN;
    process.env.LINODE_TOKEN = 'linode-test-token';
    request.mockImplementation(async (input, init) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer linode-test-token');
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/linode/instances')) {return response(JSON.stringify({ data: [
        { ipv4: {} },
        {
          id: 20, ipv4: ['2001:db8::20', '203.0.113.20', '192.0.2.20', '192.0.2.21', 'unmatched'],
          ipv6: '2001:db8::20/128', backups: { enabled: false }, tags: null,
        },
      ], pages: 1 }));}
      if (url.pathname.endsWith('/networking/ips')) {return response(JSON.stringify({ data: [
        { address: '2001:db8::20', public: true, rdns: 'v6.example' },
        { address: '203.0.113.20', public: true, rdns: 'extra.example' },
        { address: '192.0.2.20', public: false, rdns: 'private.example' },
        { address: '192.0.2.21', public: 'unknown', rdns: 3 },
        { address: '', public: true },
      ] }));}
      return response(JSON.stringify({ data: [] }));
    });

    let groups: Awaited<ReturnType<typeof discovery.read>>;
    try {
      groups = await discovery.read(signal());
    } finally {
      if (previousToken === undefined) {delete process.env.LINODE_TOKEN;}
      else {process.env.LINODE_TOKEN = previousToken;}
    }
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      targets: ['[2001:db8::20]:9100'],
      labels: {
        __meta_linode_public_ipv4: '2001:db8::20',
        __meta_linode_public_ipv4_rdns: 'v6.example',
        __meta_linode_public_ipv6: '2001:db8::20',
        __meta_linode_private_ipv4: '192.0.2.20',
        __meta_linode_extra_ips: ';203.0.113.20;192.0.2.21;',
        __meta_linode_backups: 'disabled',
      },
    });
    expect(groups[0]?.labels.__meta_linode_tags).toBeUndefined();
    expect(groups[0]?.labels.__meta_linode_ipv6_ranges).toBeUndefined();
    await discovery.close();
  });

  test('refreshes after the event polling window and propagates non-401 failures', async () => {
    const discovery = new LinodeDiscovery({ port: 9100, region: '', tagSeparator: '|' } as any);
    let eventItems: unknown[] = [];
    let instanceReads = 0;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/account/events')) {
        return response(JSON.stringify({ data: eventItems }));
      }
      if (url.pathname.endsWith('/linode/instances')) {
        instanceReads += 1;
        return response(JSON.stringify({ data: [{ ipv4: ['192.0.2.30'] }], pages: 1 }));
      }
      return response(JSON.stringify({ data: [] }));
    });

    await discovery.read(signal());
    for (let poll = 0; poll < 9; poll += 1) {await discovery.read(signal());}
    expect(instanceReads).toBe(1);
    await discovery.read(signal());
    expect(instanceReads).toBe(2);
    eventItems = [{ event: 'instance-update' }];
    await discovery.read(signal());
    expect(instanceReads).toBe(3);

    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/account/events')) {return response('unavailable', 403);}
      return response(JSON.stringify({ data: [] }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 403');
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/account/events')) {return response(JSON.stringify({}));}
      return response(JSON.stringify({ data: [] }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('events response must include a data array');
    await discovery.close();
  });

  test('retries network and HTTP failures, aborts retries, and handles unreadable responses', async () => {
    const discovery = new LinodeDiscovery({ port: 9100, region: '', tagSeparator: '|' } as any);
    let attempts = 0;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (!url.pathname.endsWith('/linode/instances')) {return response(JSON.stringify({ data: [] }));}
      attempts += 1;
      if (attempts === 1) {return response('busy', 429);}
      if (attempts === 2) {return response('busy', 429, { 'retry-after': 'not-a-date' });}
      if (attempts === 3) {return response('busy', 429, { 'retry-after': new Date(0).toUTCString() });}
      return response('busy', 503);
    });
    await expect(discovery.read(signal())).rejects.toThrow('HTTP 503');
    expect(attempts).toBe(4);

    let networkAttempts = 0;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (!url.pathname.endsWith('/linode/instances')) {return response(JSON.stringify({ data: [] }));}
      networkAttempts += 1;
      if (networkAttempts === 1) {throw new Error('temporary network failure');}
      return response(JSON.stringify({ data: [] }));
    });
    await expect(discovery.read(signal())).resolves.toEqual([]);

    const retryDiscovery = new LinodeDiscovery({ port: 9100, region: '', tagSeparator: '|' } as any);
    const abortController = new AbortController();
    const abortReason = new Error('stop retry delay');
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return url.pathname.endsWith('/linode/instances')
        ? response('busy', 429, { 'retry-after': '30' })
        : response(JSON.stringify({ data: [] }));
    });
    const pendingRead = retryDiscovery.read(abortController.signal);
    setTimeout(() => abortController.abort(abortReason), 0);
    await expect(pendingRead).rejects.toBe(abortReason);

    const preAborted = new AbortController();
    preAborted.abort(new Error('already stopped'));
    request.mockImplementation(async () => response('busy', 429, { 'retry-after': '30' }));
    await expect(retryDiscovery.read(preAborted.signal)).rejects.toThrow('already stopped');

    const bodyCleanupFailure = {
      ok: false, status: 429, headers: new Headers({ 'retry-after': '0' }),
      body: { cancel: async () => { throw new Error('cancel failed'); } },
      text: async () => 'busy',
    } as unknown as Response;
    let bodyCleanupUsed = false;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/linode/instances') && !bodyCleanupUsed) {
        bodyCleanupUsed = true;
        return bodyCleanupFailure;
      }
      return response(JSON.stringify({ data: [] }));
    });
    await expect(retryDiscovery.read(signal())).resolves.toEqual([]);

    const responseErrorDiscovery = new LinodeDiscovery({ port: 9100, region: '', tagSeparator: '|' } as any);
    const unreadableText = {
      ok: false, status: 403, headers: new Headers(),
      text: async () => { throw new Error('read failed'); },
    } as unknown as Response;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return url.pathname.endsWith('/linode/instances') ? unreadableText : response(JSON.stringify({ data: [] }));
    });
    await expect(responseErrorDiscovery.read(signal())).rejects.toThrow('HTTP 403');

    const nonErrorJson = {
      ok: true, status: 200, headers: new Headers(),
      json: async () => { throw 'synthetic JSON failure'; },
    } as unknown as Response;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      return url.pathname.endsWith('/linode/instances') ? nonErrorJson : response(JSON.stringify({ data: [] }));
    });
    await expect(responseErrorDiscovery.read(signal())).rejects.toThrow('invalid JSON: synthetic JSON failure');
    await discovery.close();
    await retryDiscovery.close();
    await responseErrorDiscovery.close();
  });

  test('stops retries when the caller aborts or the network retry limit is reached', async () => {
    const abortController = new AbortController();
    const abortReason = new Error('cancel network request');
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/linode/instances')) {
        abortController.abort(abortReason);
        throw abortReason;
      }
      return response(JSON.stringify({ data: [] }));
    });
    await expect(new LinodeDiscovery({ port: 80, region: '', tagSeparator: ',' } as any).read(abortController.signal))
      .rejects.toBe(abortReason);

    let attempts = 0;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (url.pathname.endsWith('/linode/instances')) {
        attempts += 1;
        throw new Error('network unavailable');
      }
      return response(JSON.stringify({ data: [] }));
    });
    await expect(new LinodeDiscovery({ port: 80, region: '', tagSeparator: ',' } as any).read(signal()))
      .rejects.toThrow('network unavailable');
    expect(attempts).toBe(4);
  });

  test('follows full fallback pages and enforces the maximum collection size', async () => {
    const discovery = new LinodeDiscovery({ port: 80, region: '', tagSeparator: ',' } as any);
    const fullPage = Array.from({ length: 500 }, () => ({ ipv4: [] }));
    const calls: URL[] = [];
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      calls.push(url);
      if (url.pathname.endsWith('/linode/instances') && url.searchParams.get('page') === '1') {
        return response(JSON.stringify({ data: fullPage }));
      }
      return response(JSON.stringify({ data: [] }));
    });
    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(calls.filter((url) => url.pathname.endsWith('/linode/instances')).map((url) => url.searchParams.get('page')))
      .toEqual(['1', '2']);

    const limitDiscovery = new LinodeDiscovery({ port: 80, region: '', tagSeparator: ',' } as any);
    let instancePages = 0;
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      if (!url.pathname.endsWith('/linode/instances')) {return response(JSON.stringify({ data: [] }));}
      instancePages += 1;
      return response(JSON.stringify({ data: [], pages: 10_001 }));
    });
    await expect(limitDiscovery.read(signal())).rejects.toThrow('pagination exceeded the configured page limit');
    expect(instancePages).toBe(10_000);
    await discovery.close();
    await limitDiscovery.close();
  }, 30_000);

  test('validates the HTTP client and closes it after failure', async () => {
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);
    try {
      const config = { port: 80, region: '', tagSeparator: ',' } as any;
      await expect(validateLinodeSdConfig(config, '/tmp')).resolves.toBeUndefined();
      const failure = new Error('invalid Linode HTTP configuration');
      validate.mockRejectedValueOnce(failure);
      await expect(validateLinodeSdConfig(config, '/tmp')).rejects.toBe(failure);
      expect(validate).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
      close.mockRestore();
    }
  });
});

describe('Nomad discovery', () => {
  test('resolves registrations, query options and service tags', async () => {
    const discovery = new NomadDiscovery({
      server: 'http://nomad.example/', namespace: 'monitoring', region: 'eu', allowStale: true, tagSeparator: ';',
    } as any);
    const calls: URL[] = [];
    request.mockImplementation(async (input) => {
      const url = input instanceof URL ? input : new URL(input.toString());
      calls.push(url);
      if (url.pathname.endsWith('/v1/services')) {return response(JSON.stringify([
        { Services: [{ ServiceName: 'api/service' }, { ServiceName: '' }] }, { Services: 'invalid' },
      ]));}
      return response(JSON.stringify([{
        Address: '2001:db8::9', Datacenter: 'eu1', NodeID: 'node-1', Namespace: 'monitoring', ID: 'svc-1',
        Port: '9100', Tags: ['metrics', 9, 'api'],
      }]));
    });

    const targets = await discovery.read(signal());

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.searchParams).toMatchObject(new URLSearchParams({ namespace: 'monitoring', region: 'eu', stale: 'true' }));
    }
    expect(calls[1]?.pathname).toBe('/v1/service/api%2Fservice');
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      targets: ['[2001:db8::9]:9100'],
      labels: { __meta_nomad_dc: 'eu1', __meta_nomad_service_id: 'svc-1', __meta_nomad_tags: ';metrics;9;api;' },
    });
    await discovery.close();
  });

  test('retries transient responses, forwards the token and rejects invalid payloads', async () => {
    const previousToken = process.env.NOMAD_TOKEN;
    process.env.NOMAD_TOKEN = '  nomad-secret  ';
    try {
      const discovery = new NomadDiscovery({
        server: 'http://nomad.example', namespace: 'default', region: 'global', allowStale: false, tagSeparator: ',',
      } as any);
      const headers: HeadersInit[] = [];
      request.mockImplementation(async (_input, init) => {
        headers.push(init?.headers ?? {});
        if (headers.length === 1) {return response('busy', 503, { 'retry-after': '0' });}
        return response('[]');
      });
      await expect(discovery.read(signal())).resolves.toEqual([]);
      expect(headers).toEqual([
        expect.objectContaining({ 'x-nomad-token': 'nomad-secret' }),
        expect.objectContaining({ 'x-nomad-token': 'nomad-secret' }),
      ]);
      await discovery.close();

      const malformed = new NomadDiscovery({
        server: 'http://nomad.example', namespace: 'default', region: 'global', allowStale: false, tagSeparator: ',',
      } as any);
      request.mockResolvedValueOnce(response('{}') as never);
      await expect(malformed.read(signal())).rejects.toThrow('services response must be an array');
      request.mockResolvedValueOnce(response('{') as never);
      await expect(malformed.read(signal())).rejects.toThrow('returned invalid JSON');
      request.mockResolvedValueOnce(response('denied', 403) as never);
      await expect(malformed.read(signal())).rejects.toThrow('HTTP 403: denied');
      await malformed.close();
    } finally {
      if (previousToken === undefined) {delete process.env.NOMAD_TOKEN;}
      else {process.env.NOMAD_TOKEN = previousToken;}
    }
  });
});
