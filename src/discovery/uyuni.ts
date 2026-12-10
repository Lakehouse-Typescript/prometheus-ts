import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { UyuniSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';

const apiPath = '/rpc/api';
const tokenLifetimeSeconds = 600;
const requestTimeoutMs = 30_000;
const metaPrefix = '__meta_uyuni_';
const xmlParser = new XMLParser({
  attributeNamePrefix: '@',
  ignoreAttributes: false,
  parseAttributeValue: false,
  parseTagValue: false,
  processEntities: false,
  textNodeName: '$',
  trimValues: false,
});

type XmlRecord = Record<string, unknown>;
type UyuniGroup = Readonly<{ id: number; name: string }>;
type UyuniSystem = Readonly<{ id: number; groups: readonly UyuniGroup[] }>;
type UyuniEndpoint = Readonly<{
  systemId: number;
  endpointName: string;
  port: number;
  path: string;
  module: string;
  exporterName: string;
  tlsEnabled: boolean;
}>;
type UyuniNetwork = Readonly<{ systemId: number; hostname: string; primaryFqdn: string }>;

function record(value: unknown): XmlRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as XmlRecord
    : {};
}

function list(value: unknown): unknown[] {
  if (value === undefined || value === null) {return [];}
  return Array.isArray(value) ? value : [value];
}

function xmlCodePointAllowed(value: number): boolean {
  return value === 0x9 || value === 0xa || value === 0xd
    || (value >= 0x20 && value <= 0xd7ff)
    || (value >= 0xe000 && value <= 0xfffd)
    || (value >= 0x10000 && value <= 0x10ffff);
}

function decodeXmlText(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/gu, (entity, reference: string) => {
    if (reference === 'amp') {return '&';}
    if (reference === 'lt') {return '<';}
    if (reference === 'gt') {return '>';}
    if (reference === 'quot') {return '"';}
    if (reference === 'apos') {return "'";}
    const codePoint = reference.startsWith('#x')
      ? Number.parseInt(reference.slice(2), 16)
      : Number.parseInt(reference.slice(1), 10);
    if (!Number.isInteger(codePoint) || !xmlCodePointAllowed(codePoint)) {
      throw new TypeError('Uyuni XML-RPC response contains an invalid numeric character reference: ' + entity);
    }
    return String.fromCodePoint(codePoint);
  });
}

function decodeXmlTree(value: unknown): unknown {
  if (typeof value === 'string') {return decodeXmlText(value);}
  if (Array.isArray(value)) {return value.map(decodeXmlTree);}
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeXmlTree(item)]));
  }
  return value;
}

function parseXmlResponse(value: string): unknown {
  if (/<!DOCTYPE\b|<!ENTITY\b/iu.test(value)) {
    throw new TypeError('Uyuni XML-RPC responses do not support document type or entity declarations');
  }
  const validation = XMLValidator.validate(value);
  if (validation !== true) {
    throw new TypeError('Uyuni API returned invalid XML at line ' + validation.err.line + ', column ' + validation.err.col
      + ': ' + validation.err.msg);
  }
  try {
    return decodeXmlTree(xmlParser.parse(value));
  } catch (error) {
    throw new TypeError('Uyuni API returned invalid XML: ' + (error instanceof Error ? error.message : String(error)));
  }
}

function xmlText(value: string): string {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || !xmlCodePointAllowed(codePoint)) {
      throw new TypeError('Uyuni XML-RPC arguments contain a character that is not allowed in XML 1.0');
    }
  }
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

function xmlRpcValue(value: string | number | readonly number[]): string {
  if (typeof value === 'string') {return '<value><string>' + xmlText(value) + '</string></value>';}
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {throw new TypeError('Uyuni XML-RPC integer arguments must be safe integers');}
    return '<value><int>' + String(value) + '</int></value>';
  }
  return '<value><array><data>' + value.map((item) => xmlRpcValue(item)).join('') + '</data></array></value>';
}

function xmlRpcRequest(method: string, parameters: readonly (string | number | readonly number[])[]): string {
  const params = parameters.map((parameter) => '<param>' + xmlRpcValue(parameter) + '</param>').join('');
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<methodCall><methodName>' + xmlText(method) + '</methodName><params>' + params + '</params></methodCall>';
}

function scalarText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  const item = record(value);
  if (typeof item.$ === 'string') {return item.$;}
  if (typeof item['#text'] === 'string') {return item['#text'];}
  return '';
}

function xmlRpcStruct(value: unknown): XmlRecord {
  const structValue = record(value).struct;
  const members = list(record(structValue).member);
  const result: XmlRecord = {};
  for (const memberValue of members) {
    const member = record(memberValue);
    const name = scalarText(member.name);
    if (!name) {continue;}
    result[name] = member.value === undefined ? undefined : decodeXmlRpcValue(member.value);
  }
  return result;
}

function decodeXmlRpcValue(value: unknown): unknown {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return value;}
  const fields = record(value);
  if (fields.string !== undefined) {return scalarText(fields.string);}
  if (fields.int !== undefined || fields.i4 !== undefined || fields.i8 !== undefined) {
    const integer = Number(scalarText(fields.int ?? fields.i4 ?? fields.i8));
    if (!Number.isSafeInteger(integer)) {throw new TypeError('Uyuni XML-RPC returned an invalid integer');}
    return integer;
  }
  if (fields.boolean !== undefined) {
    const boolean = scalarText(fields.boolean);
    if (boolean !== '0' && boolean !== '1') {throw new TypeError('Uyuni XML-RPC returned an invalid boolean');}
    return boolean === '1';
  }
  if (fields.double !== undefined) {
    const number = Number(scalarText(fields.double));
    if (!Number.isFinite(number)) {throw new TypeError('Uyuni XML-RPC returned an invalid double');}
    return number;
  }
  if (fields.nil !== undefined) {return null;}
  if (fields.array !== undefined) {
    const data = record(record(fields.array).data);
    return list(data.value).map(decodeXmlRpcValue);
  }
  if (fields.struct !== undefined) {return xmlRpcStruct(fields);}
  if (fields['dateTime.iso8601'] !== undefined) {return scalarText(fields['dateTime.iso8601']);}
  if (fields.base64 !== undefined) {return scalarText(fields.base64);}
  if (fields.$ !== undefined) {return scalarText(fields.$);}
  if (fields['#text'] !== undefined) {return scalarText(fields['#text']);}
  if (Object.keys(fields).length === 0) {return '';}
  throw new TypeError('Uyuni XML-RPC returned an unsupported value type');
}

function xmlRpcResponse(xml: string): unknown {
  const root = record(parseXmlResponse(xml));
  const methodResponse = record(root.methodResponse);
  const fault = methodResponse.fault;
  if (fault !== undefined) {
    const decoded = decodeXmlRpcValue(record(fault).value);
    const details = record(decoded);
    const code = details.faultCode;
    const message = scalarText(details.faultString) || 'unknown XML-RPC fault';
    throw new Error('Uyuni XML-RPC fault' + (code === undefined ? '' : ' ' + scalarText(code)) + ': ' + message);
  }
  const params = record(methodResponse.params);
  const param = list(params.param)[0];
  if (param === undefined) {throw new TypeError('Uyuni XML-RPC response does not contain a result value');}
  return decodeXmlRpcValue(record(param).value);
}

function requiredRecord(value: unknown, context: string): XmlRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(context + ' must be an XML-RPC struct');
  }
  return value as XmlRecord;
}

function requiredInteger(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(context + ' must be an integer');
  }
  return value;
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== 'string') {throw new TypeError(context + ' must be a string');}
  return value;
}

function systemRecords(value: unknown): readonly UyuniSystem[] {
  if (!Array.isArray(value)) {throw new TypeError('Uyuni system groups response must be an array');}
  return Object.freeze(value.map((item, index) => {
    const itemContext = 'Uyuni system groups[' + index + ']';
    const system = requiredRecord(item, itemContext);
    const groupsValue = system.system_groups;
    if (!Array.isArray(groupsValue)) {throw new TypeError(itemContext + '.system_groups must be an array');}
    const groups = groupsValue.map((groupValue, groupIndex) => {
      const groupContext = itemContext + '.system_groups[' + groupIndex + ']';
      const group = requiredRecord(groupValue, groupContext);
      return Object.freeze({
        id: requiredInteger(group.id, groupContext + '.id'),
        name: requiredString(group.name, groupContext + '.name'),
      });
    });
    return Object.freeze({ id: requiredInteger(system.id, itemContext + '.id'), groups: Object.freeze(groups) });
  }));
}

function endpointRecords(value: unknown): readonly UyuniEndpoint[] {
  if (!Array.isArray(value)) {throw new TypeError('Uyuni endpoints response must be an array');}
  return Object.freeze(value.map((item, index) => {
    const context = 'Uyuni endpoints[' + index + ']';
    const endpoint = requiredRecord(item, context);
    const port = requiredInteger(endpoint.port, context + '.port');
    if (port < 1 || port > 65_535) {throw new RangeError(context + '.port must be from 1 to 65535');}
    if (typeof endpoint.tls_enabled !== 'boolean') {throw new TypeError(context + '.tls_enabled must be a boolean');}
    return Object.freeze({
      systemId: requiredInteger(endpoint.system_id, context + '.system_id'),
      endpointName: requiredString(endpoint.endpoint_name, context + '.endpoint_name'),
      port,
      path: requiredString(endpoint.path, context + '.path'),
      module: requiredString(endpoint.module, context + '.module'),
      exporterName: requiredString(endpoint.exporter_name, context + '.exporter_name'),
      tlsEnabled: endpoint.tls_enabled,
    });
  }));
}

function networkRecords(value: unknown): ReadonlyMap<number, UyuniNetwork> {
  if (!Array.isArray(value)) {throw new TypeError('Uyuni network response must be an array');}
  const networks = new Map<number, UyuniNetwork>();
  for (const [index, item] of value.entries()) {
    const context = 'Uyuni network[' + index + ']';
    const network = requiredRecord(item, context);
    const hostname = requiredString(network.hostname, context + '.hostname');
    networks.set(requiredInteger(network.system_id, context + '.system_id'), Object.freeze({
      systemId: requiredInteger(network.system_id, context + '.system_id'),
      hostname,
      primaryFqdn: requiredString(network.primary_fqdn, context + '.primary_fqdn'),
    }));
  }
  return networks;
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return formattedHost + ':' + port;
}

function targetGroups(
  endpoints: readonly UyuniEndpoint[],
  systems: ReadonlyMap<number, readonly UyuniGroup[]>,
  networks: ReadonlyMap<number, UyuniNetwork>,
  separator: string,
): readonly FileTargetGroup[] {
  return Object.freeze(endpoints.map((endpoint) => {
    const network = networks.get(endpoint.systemId);
    if (!network || network.hostname.length === 0) {
      throw new TypeError('Uyuni network response does not contain a hostname for system ' + endpoint.systemId);
    }
    const address = hostPort(network.hostname, endpoint.port);
    const labels: Record<string, string> = {
      __address__: address,
      [metaPrefix + 'minion_hostname']: network.hostname,
      [metaPrefix + 'primary_fqdn']: network.primaryFqdn,
      [metaPrefix + 'system_id']: String(endpoint.systemId),
      [metaPrefix + 'groups']: (systems.get(endpoint.systemId) ?? []).map((group) => group.name).join(separator),
      [metaPrefix + 'endpoint_name']: endpoint.endpointName,
      [metaPrefix + 'exporter']: endpoint.exporterName,
      [metaPrefix + 'proxy_module']: endpoint.module,
      [metaPrefix + 'metrics_path']: endpoint.path,
      [metaPrefix + 'scheme']: endpoint.tlsEnabled ? 'https' : 'http',
    };
    return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
  }));
}

function apiUrl(server: string): URL {
  const url = new URL(server);
  url.pathname = url.pathname.replace(/\/+$/u, '') + apiPath;
  return url;
}

export class UyuniDiscovery {
  private readonly client: HttpClient;
  private readonly endpoint: URL;
  private token: string | undefined;
  private tokenExpiresAt = 0;

  constructor(private readonly config: UyuniSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
    this.endpoint = apiUrl(config.server);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    try {
      const token = await this.loginIfNeeded(signal);
      const systems = systemRecords(await this.call(
        'system.listSystemGroupsForSystemsWithEntitlement',
        [token, this.config.entitlement],
        signal,
      ));
      const systemsById = new Map(systems.map((system) => [system.id, system.groups]));
      const systemIds = systems.map((system) => system.id).sort((left, right) => left - right);
      const endpoints = endpointRecords(await this.call('system.monitoring.listEndpoints', [token, systemIds], signal));
      const networks = networkRecords(await this.call('system.getNetworkForSystems', [token, systemIds], signal));
      return targetGroups(endpoints, systemsById, networks, this.config.separator);
    } catch (error) {
      this.tokenExpiresAt = 0;
      throw error;
    }
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async loginIfNeeded(signal: AbortSignal): Promise<string> {
    if (this.token !== undefined && Date.now() < this.tokenExpiresAt) {return this.token;}
    const token = await this.call('auth.login', [this.config.username, this.config.password, tokenLifetimeSeconds], signal);
    if (typeof token !== 'string' || token.length === 0) {throw new TypeError('Uyuni login returned an empty token');}
    this.token = token;
    this.tokenExpiresAt = Date.now() + tokenLifetimeSeconds * 500;
    return token;
  }

  private async call(
    method: string,
    parameters: readonly (string | number | readonly number[])[],
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await this.client.request(this.endpoint, {
      method: 'POST',
      headers: {
        accept: 'text/xml, application/xml',
        'content-type': 'text/xml; charset=utf-8',
        'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
      },
      body: xmlRpcRequest(method, parameters),
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error('Uyuni API returned HTTP ' + response.status + (body ? ': ' + body.slice(0, 512) : ''));
    }
    return xmlRpcResponse(body);
  }
}

export async function validateUyuniSdConfig(config: UyuniSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new UyuniDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
