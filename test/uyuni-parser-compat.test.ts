import { afterEach, describe, expect, test, vi } from 'vitest';

const parserHarness = vi.hoisted(() => ({
  mode: 'normal' as 'normal' | 'alternate-text' | 'primitive-tree' | 'throw-primitive',
}));

vi.mock('fast-xml-parser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fast-xml-parser')>();
  const rewriteTextNodeKeys = (value: unknown): unknown => {
    if (Array.isArray(value)) {return value.map(rewriteTextNodeKeys);}
    if (typeof value !== 'object' || value === null) {return value;}
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key === '$' ? '#text' : key,
      rewriteTextNodeKeys(item),
    ]));
  };

  return {
    ...actual,
    XMLParser: class extends actual.XMLParser {
      override parse(xmlData: string, ...args: any[]): any {
        if (parserHarness.mode === 'throw-primitive') {throw 'parser rejected the response';}
        const parsed = super.parse(xmlData, ...args);
        if (parserHarness.mode === 'alternate-text') {return rewriteTextNodeKeys(parsed);}
        if (parserHarness.mode === 'primitive-tree' && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return { ...parsed, injected: [null, 42, true] };
        }
        return parsed;
      }
    },
  };
});

import { UyuniDiscovery } from '../src/discovery/uyuni.js';
import { HttpClient } from '../src/util/http-client.js';

function signal(): AbortSignal {
  return new AbortController().signal;
}

function rpcValue(value: unknown): string {
  if (typeof value === 'string') {return '<value><string>' + value.replaceAll('&', '&amp;').replaceAll('<', '&lt;') + '</string></value>';}
  if (typeof value === 'number') {return '<value><int>' + value + '</int></value>';}
  if (typeof value === 'boolean') {return '<value><boolean>' + (value ? '1' : '0') + '</boolean></value>';}
  if (Array.isArray(value)) {return '<value><array><data>' + value.map(rpcValue).join('') + '</data></array></value>';}
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value).map(([name, entry]) =>
      '<member><name>' + name + '</name>' + rpcValue(entry) + '</member>').join('');
    return '<value><struct>' + members + '</struct></value>';
  }
  return '<value><nil/></value>';
}

function rpcResponse(value: unknown): string {
  return '<methodResponse><params><param>' + rpcValue(value) + '</param></params></methodResponse>';
}

function mockResponses(): ReturnType<typeof vi.spyOn> {
  const request = vi.spyOn(HttpClient.prototype, 'request');
  request.mockImplementation(async (_input, init = {}) => {
    const method = /<methodName>(.*?)<\/methodName>/u.exec(String(init.body))?.[1];
    let value: unknown = [];
    if (method === 'auth.login') {value = 'token';}
    else if (method === 'system.listSystemGroupsForSystemsWithEntitlement') {value = [{ id: 1, system_groups: [] }];}
    return new Response(rpcResponse(value)) as never;
  });
  return request;
}

afterEach(() => {
  parserHarness.mode = 'normal';
  vi.restoreAllMocks();
});

describe('Uyuni parser compatibility paths', () => {
  test('accepts alternate text-node keys and primitive XML parser values', async () => {
    parserHarness.mode = 'alternate-text';
    const request = mockResponses();
    request.mockImplementation(async (_input, init = {}) => {
      const method = /<methodName>(.*?)<\/methodName>/u.exec(String(init.body))?.[1];
      let value = '<value><array><data/></array></value>';
      if (method === 'auth.login') {value = '<value><string marker="present">token</string></value>';}
      else if (method === 'system.listSystemGroupsForSystemsWithEntitlement') {
        value = '<value><array><data><value><struct>'
          + '<member><name>id</name><value><int>1</int></value></member>'
          + '<member><name>system_groups</name><value><array><data/></array></value></member>'
          + '<member><name>alternate</name><value marker="present">text</value></member>'
          + '</struct></value></data></array></value>';
      }
      const raw = '<methodResponse><params><param>' + (typeof value === 'string' && value.startsWith('<value>')
        ? value
        : rpcValue(value)) + '</param></params></methodResponse>';
      return new Response(raw) as never;
    });
    const discovery = new UyuniDiscovery({
      server: 'https://uyuni.example', username: 'user', password: 'pass', entitlement: 'monitoring', separator: ',',
    } as any);
    try {
      await expect(discovery.read(signal())).resolves.toEqual([]);
    } finally {
      await discovery.close();
    }

    parserHarness.mode = 'primitive-tree';
    mockResponses();
    const primitiveTreeDiscovery = new UyuniDiscovery({
      server: 'https://uyuni.example', username: 'user', password: 'pass', entitlement: 'monitoring', separator: ',',
    } as any);
    try {
      await expect(primitiveTreeDiscovery.read(signal())).resolves.toEqual([]);
    } finally {
      await primitiveTreeDiscovery.close();
    }
  });

  test('converts non-Error parser failures to readable XML errors', async () => {
    parserHarness.mode = 'throw-primitive';
    mockResponses();
    const discovery = new UyuniDiscovery({
      server: 'https://uyuni.example', username: 'user', password: 'pass', entitlement: 'monitoring', separator: ',',
    } as any);
    try {
      await expect(discovery.read(signal())).rejects.toThrow('Uyuni API returned invalid XML: parser rejected the response');
    } finally {
      await discovery.close();
    }
  });
});
