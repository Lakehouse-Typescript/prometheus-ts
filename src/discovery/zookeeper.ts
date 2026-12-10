import type { EventEmitter } from 'node:events';
import type { NerveSdConfig, ServersetSdConfig } from '../config/index.js';
import type { FileTargetGroup } from './file.js';

type ZooKeeperClientOptions = Readonly<{
  connect: string;
  timeout: number;
  debug_level: number;
  host_order_deterministic: boolean;
  data_as_buffer: boolean;
}>;
type ZooKeeperConstants = Readonly<{
  ZNONODE: number;
  ZOO_LOG_LEVEL_WARN: number;
  ZOO_SESSION_EVENT: number;
  ZOO_EXPIRED_SESSION_STATE: number;
  ZOO_CONNECTED_STATE: number;
}>;
type ZooKeeperClient = EventEmitter & Readonly<{
  setLogger: (logger: object | boolean) => void;
  init: (config: object | string) => unknown;
  get_children: (path: string, watch: boolean) => Promise<string[]>;
  w_get_children: (path: string, callback: (type: number, state: number, path: string) => void) => Promise<string[]>;
  get: (path: string, watch: boolean) => Promise<unknown[]>;
  w_get: (path: string, callback: (type: number, state: number, path: string) => void) => Promise<unknown[]>;
  w_exists: (path: string, callback: (type: number, state: number, path: string) => void) => Promise<unknown>;
  close: () => void;
}>;
type ZooKeeperModule = Readonly<{
  default: (new (options: ZooKeeperClientOptions) => ZooKeeperClient) & Readonly<{ constants: ZooKeeperConstants }>;
}>;
type JsonRecord = Record<string, unknown>;
type MemberParser = (data: Buffer, path: string) => FileTargetGroup | undefined;
type ClientEvent = Readonly<{ kind: 'connected' }>
  | Readonly<{ kind: 'connecting' }>
  | Readonly<{ kind: 'refresh' }>
  | Readonly<{ kind: 'closed' }>
  | Readonly<{ kind: 'error'; error: unknown }>;
type WatchState = {
  active: Set<string>;
};

const maxConcurrentReads = 16;
const defaultPort = 0;
let zooKeeperConstants: ZooKeeperConstants | undefined;

async function loadZooKeeperModule(): Promise<ZooKeeperModule['default']> {
  try {
    const loaded = await import('zookeeper') as unknown as ZooKeeperModule;
    zooKeeperConstants = loaded.default.constants;
    return loaded.default;
  } catch (error) {
    if (!(error instanceof Error)) {throw error;}
    const code = (error as NodeJS.ErrnoException).code;
    const missingNativeBuild = error.message.includes('No native build was found')
      || code === 'ERR_DLOPEN_FAILED';
    const missingPackage = error.message.includes("Cannot find package 'zookeeper'")
      || error.message.includes("Cannot find module 'zookeeper'")
      || code === 'ERR_MODULE_NOT_FOUND';
    if (!missingNativeBuild && !missingPackage) {throw error;}
    throw new Error(
      'ZooKeeper discovery requires the optional zookeeper package and a compatible native build. '
        + 'Install it in the application with `npm install zookeeper`; on Linux, provide Python 3, make, and a C/C++ compiler.',
      { cause: error },
    );
  }
}

function requiredZooKeeperConstants(): ZooKeeperConstants {
  if (!zooKeeperConstants) {throw new Error('ZooKeeper module is not loaded');}
  return zooKeeperConstants;
}

function record(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(context + ' must be an object');
  }
  return value as JsonRecord;
}

function stringField(source: JsonRecord, field: string, context: string): string {
  const value = source[field];
  if (value === undefined || value === null) {return '';}
  if (typeof value !== 'string') {throw new TypeError(context + '.' + field + ' must be a string');}
  return value;
}

function integerField(source: JsonRecord, field: string, context: string): number {
  const value = source[field];
  if (value === undefined || value === null) {return defaultPort;}
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(context + '.' + field + ' must be an integer');
  }
  return value;
}

function jsonRecord(data: Buffer, path: string, context: string): JsonRecord | undefined {
  try {
    return record(JSON.parse(data.toString('utf8')) as unknown, context + ' member ' + JSON.stringify(path));
  } catch {
    return undefined;
  }
}

function hostPort(host: string, port: number): string {
  const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return address.includes(':') ? '[' + address + ']:' + port : address + ':' + port;
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({
    targets: Object.freeze([address]),
    labels: Object.freeze(labels),
  });
}

function parseNerveMember(data: Buffer, path: string): FileTargetGroup | undefined {
  if (data.length === 0) {return undefined;}
  const member = jsonRecord(data, path, 'Nerve');
  if (member === undefined) {return undefined;}
  try {
    const host = stringField(member, 'host', 'Nerve');
    const port = integerField(member, 'port', 'Nerve');
    return targetGroup(hostPort(host, port), {
      __meta_nerve_path: path,
      __meta_nerve_endpoint_host: host,
      __meta_nerve_endpoint_port: String(port),
      __meta_nerve_endpoint_name: stringField(member, 'name', 'Nerve'),
    });
  } catch {
    return undefined;
  }
}

function sanitizeLabelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function parseServersetMember(data: Buffer, path: string): FileTargetGroup | undefined {
  if (data.length === 0) {return undefined;}
  const member = jsonRecord(data, path, 'Serverset');
  if (member === undefined) {return undefined;}
  try {
    const rawEndpoint = member.serviceEndpoint === undefined || member.serviceEndpoint === null
      ? {}
      : record(member.serviceEndpoint, 'Serverset member serviceEndpoint');
    const host = stringField(rawEndpoint, 'host', 'Serverset endpoint');
    const port = integerField(rawEndpoint, 'port', 'Serverset endpoint');
    const labels: Record<string, string> = {
      __meta_serverset_path: path,
      __meta_serverset_endpoint_host: host,
      __meta_serverset_endpoint_port: String(port),
      __meta_serverset_status: stringField(member, 'status', 'Serverset'),
      __meta_serverset_shard: String(integerField(member, 'shard', 'Serverset')),
    };
    if (member.additionalEndpoints !== undefined && member.additionalEndpoints !== null) {
      const endpoints = record(member.additionalEndpoints, 'Serverset member additionalEndpoints');
      for (const [name, endpointValue] of Object.entries(endpoints)) {
        const endpoint = record(endpointValue, 'Serverset endpoint ' + name);
        const labelName = sanitizeLabelName(name);
        labels['__meta_serverset_endpoint_host_' + labelName] = stringField(endpoint, 'host', 'Serverset endpoint');
        labels['__meta_serverset_endpoint_port_' + labelName] = String(integerField(endpoint, 'port', 'Serverset endpoint'));
      }
    }
    return targetGroup(hostPort(host, port), labels);
  } catch {
    return undefined;
  }
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function isMissingNode(value: unknown): boolean {
  return asError(value).message.split(' ', 1)[0] === String(requiredZooKeeperConstants().ZNONODE);
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {return Promise.reject(abortError(signal));}
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function pathChild(parent: string, child: string): string {
  return parent === '/' ? '/' + child : parent.replace(/\/+$/u, '') + '/' + child;
}

function normalizePath(path: string): string {
  const normalized = path.replace(/\/{2,}/gu, '/').replace(/\/+$/u, '');
  return normalized.length === 0 ? '/' : normalized;
}

class EventQueue {
  private readonly pending: ClientEvent[] = [];
  private resolvePending: (() => void) | undefined;

  push(event: ClientEvent): void {
    if (!this.pending.some((queued) => queued.kind === event.kind)) {this.pending.push(event);}
    const resolvePending = this.resolvePending;
    this.resolvePending = undefined;
    resolvePending?.();
  }

  async next(): Promise<ClientEvent> {
    while (this.pending.length === 0) {
      await new Promise<void>((resolve) => {
        this.resolvePending = resolve;
      });
    }
    return this.pending.shift() as ClientEvent;
  }
}

async function createClient(config: NerveSdConfig | ServersetSdConfig, events: EventQueue): Promise<ZooKeeperClient> {
  const ZooKeeper = await loadZooKeeperModule();
  const client = new ZooKeeper({
    connect: config.servers.join(','),
    timeout: config.timeoutMs,
    debug_level: ZooKeeper.constants.ZOO_LOG_LEVEL_WARN,
    host_order_deterministic: false,
    data_as_buffer: true,
  });
  client.setLogger(false);
  client.on('connect', () => events.push({ kind: 'connected' }));
  client.on('connecting', () => events.push({ kind: 'connecting' }));
  client.on('close', () => events.push({ kind: 'closed' }));
  client.on('error', (error: unknown) => events.push({ kind: 'error', error }));
  client.init({});
  return client;
}

async function waitForConnection(events: EventQueue, signal: AbortSignal): Promise<void> {
  while (true) {
    const event = await abortable(events.next(), signal);
    if (event.kind === 'connected') {return;}
    if (event.kind === 'closed') {throw new Error('ZooKeeper connection closed before connecting');}
    if (event.kind === 'error') {throw asError(event.error);}
  }
}

function watchCallback(
  key: string,
  state: WatchState,
  events: EventQueue,
): (type: number, connectionState: number, path: string) => void {
  return (type, connectionState) => {
    if (type === requiredZooKeeperConstants().ZOO_SESSION_EVENT) {
      if (connectionState === requiredZooKeeperConstants().ZOO_EXPIRED_SESSION_STATE) {
        events.push({ kind: 'closed' });
      } else if (connectionState === requiredZooKeeperConstants().ZOO_CONNECTED_STATE) {
        events.push({ kind: 'connected' });
      } else {
        events.push({ kind: 'connecting' });
      }
      return;
    }
    state.active.delete(key);
    events.push({ kind: 'refresh' });
  };
}

async function readChildren(
  client: ZooKeeperClient,
  path: string,
  watchState: WatchState | undefined,
  events: EventQueue,
  signal: AbortSignal,
): Promise<readonly string[]> {
  if (watchState === undefined) {return abortable(client.get_children(path, false), signal);}
  const key = 'children\0' + path;
  if (watchState.active.has(key)) {return abortable(client.get_children(path, false), signal);}
  watchState.active.add(key);
  try {
    return await abortable(client.w_get_children(path, watchCallback(key, watchState, events)), signal);
  } catch (error) {
    watchState.active.delete(key);
    throw error;
  }
}

async function readData(
  client: ZooKeeperClient,
  path: string,
  watchState: WatchState | undefined,
  events: EventQueue,
  signal: AbortSignal,
): Promise<Buffer> {
  let result: readonly unknown[];
  if (watchState === undefined) {
    result = await abortable(client.get(path, false), signal);
  } else {
    const key = 'data\0' + path;
    if (watchState.active.has(key)) {
      result = await abortable(client.get(path, false), signal);
    } else {
      watchState.active.add(key);
      try {
        result = await abortable(client.w_get(path, watchCallback(key, watchState, events)), signal);
      } catch (error) {
        watchState.active.delete(key);
        throw error;
      }
    }
  }
  const value = result[1];
  if (Buffer.isBuffer(value)) {return value;}
  if (typeof value === 'string') {return Buffer.from(value);}
  throw new TypeError('ZooKeeper returned node data in an unsupported format');
}

async function watchForNode(
  client: ZooKeeperClient,
  path: string,
  watchState: WatchState,
  events: EventQueue,
  signal: AbortSignal,
): Promise<boolean> {
  const key = 'exists\0' + path;
  if (watchState.active.has(key)) {return false;}
  watchState.active.add(key);
  try {
    await abortable(client.w_exists(path, watchCallback(key, watchState, events)), signal);
    return true;
  } catch (error) {
    if (isMissingNode(error)) {return false;}
    watchState.active.delete(key);
    throw error;
  }
}

async function scanTree(
  client: ZooKeeperClient,
  paths: readonly string[],
  parser: MemberParser,
  signal: AbortSignal,
  watchState?: WatchState,
  events = new EventQueue(),
): Promise<readonly FileTargetGroup[]> {
  const visited = new Set<string>();
  const groupsByPath = new Map<string, FileTargetGroup>();
  let currentPaths = [...new Set(paths.map(normalizePath))];
  while (currentPaths.length > 0) {
    const nextPaths: string[] = [];
    let offset = 0;
    const worker = async (): Promise<void> => {
      while (offset < currentPaths.length) {
        const path = currentPaths[offset];
        offset += 1;
        if (path === undefined || visited.has(path)) {continue;}
        visited.add(path);
        let children: readonly string[];
        try {
          children = await readChildren(client, path, watchState, events, signal);
        } catch (error) {
          if (!isMissingNode(error)) {throw error;}
          if (watchState !== undefined) {
            watchState.active.delete('children\0' + path);
            watchState.active.delete('data\0' + path);
            if (await watchForNode(client, path, watchState, events, signal)) {
              visited.delete(path);
              nextPaths.push(path);
            }
          }
          continue;
        }

        let data: Buffer;
        try {
          data = await readData(client, path, watchState, events, signal);
        } catch (error) {
          if (!isMissingNode(error)) {throw error;}
          if (watchState !== undefined) {
            watchState.active.delete('data\0' + path);
            if (await watchForNode(client, path, watchState, events, signal)) {
              visited.delete(path);
              nextPaths.push(path);
            }
          }
          continue;
        }

        const group = parser(data, path);
        if (group !== undefined) {groupsByPath.set(path, group);}
        for (const child of children) {nextPaths.push(pathChild(path, child));}
      }
    };
    await Promise.all(Array.from({ length: Math.min(maxConcurrentReads, currentPaths.length) }, worker));
    currentPaths = nextPaths;
  }
  return Object.freeze([...groupsByPath.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, group]) => group));
}

abstract class ZooKeeperDiscovery {
  private activeClient: ZooKeeperClient | undefined;
  private readonly releasedClients = new WeakSet<ZooKeeperClient>();

  protected constructor(
    private readonly config: NerveSdConfig | ServersetSdConfig,
    private readonly parser: MemberParser,
  ) {}

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const events = new EventQueue();
    const client = await createClient(this.config, events);
    this.activeClient = client;
    try {
      await waitForConnection(events, signal);
      return await scanTree(client, this.config.paths, this.parser, signal);
    } finally {
      this.releaseClient(client);
    }
  }

  async watch(
    signal: AbortSignal,
    onGroups: (groups: readonly FileTargetGroup[]) => void | Promise<void>,
  ): Promise<void> {
    const events = new EventQueue();
    const client = await createClient(this.config, events);
    this.activeClient = client;
    const watchState: WatchState = { active: new Set() };
    try {
      await waitForConnection(events, signal);
      while (!signal.aborted) {
        const groups = await scanTree(client, this.config.paths, this.parser, signal, watchState, events);
        if (signal.aborted) {return;}
        await onGroups(groups);
        const event = await abortable(events.next(), signal);
        if (event.kind === 'refresh' || event.kind === 'connected') {continue;}
        if (event.kind === 'connecting') {continue;}
        if (event.kind === 'closed') {throw new Error('ZooKeeper session closed');}
        throw asError(event.error);
      }
    } finally {
      this.releaseClient(client);
    }
  }

  async close(): Promise<void> {
    const client = this.activeClient;
    if (client !== undefined) {this.releaseClient(client);}
  }

  private releaseClient(client: ZooKeeperClient): void {
    if (this.releasedClients.has(client)) {return;}
    this.releasedClients.add(client);
    if (this.activeClient === client) {this.activeClient = undefined;}
    client.removeAllListeners();
    client.close();
  }
}

export class NerveDiscovery extends ZooKeeperDiscovery {
  constructor(config: NerveSdConfig) {
    super(config, parseNerveMember);
  }
}

export class ServersetDiscovery extends ZooKeeperDiscovery {
  constructor(config: ServersetSdConfig) {
    super(config, parseServersetMember);
  }
}
