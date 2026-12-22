import { readFile } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { DnsSdConfig, DnsSdType } from '../config/index.js';
import type { FileTargetGroup } from './file.js';
import { log } from '../util/logger.js';

type DnsRecord = Readonly<{
  target: string;
  port?: number;
  labels: Readonly<Record<string, string>>;
}>;

const noAnswerCodes = new Set(['ENODATA', 'ENOTFOUND']);

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function formatTarget(host: string, port: number): string {
  const address = isIP(host) === 6 ? `[${host}]` : host;
  return `${address}:${port}`;
}

async function searchDomains(): Promise<Readonly<{ domains: readonly string[]; ndots: number }>> {
  try {
    const source = await readFile('/etc/resolv.conf', 'utf8');
    let domains: string[] = [];
    let ndots = 1;
    for (const line of source.split(/\r?\n/u)) {
      const directive = line.replace(/#.*/u, '').trim().split(/\s+/u);
      if (directive[0] === 'search') {domains = directive.slice(1);}
      else if (directive[0] === 'domain' && directive[1]) {domains = [directive[1]];}
      else if (directive[0] === 'options') {
        const option = directive.slice(1).find((value) => value.startsWith('ndots:'));
        const configured = option === undefined ? Number.NaN : Number(option.slice('ndots:'.length));
        if (Number.isInteger(configured) && configured >= 0) {ndots = configured;}
      }
    }
    return Object.freeze({ domains: Object.freeze([...new Set(domains)]), ndots });
  } catch {
    return Object.freeze({ domains: Object.freeze([]), ndots: 1 });
  }
}

function searchCandidates(name: string, domains: readonly string[], ndots: number): readonly string[] {
  if (name.endsWith('.')) {return Object.freeze([name]);}
  const absoluteName = name.replace(/\.+$/u, '');
  const searchNames = domains.map((domain) => `${absoluteName}.${domain.replace(/\.+$/u, '')}`);
  const dots = (absoluteName.match(/\./gu) ?? []).length;
  const candidates = dots >= ndots ? [absoluteName, ...searchNames] : [...searchNames, absoluteName];
  return Object.freeze([...new Set(candidates)]);
}

async function queryRecords(
  resolver: Resolver,
  type: DnsSdType,
  queryName: string,
  configuredName: string,
): Promise<readonly DnsRecord[]> {
  const labels = Object.freeze({ __meta_dns_name: configuredName });
  switch (type) {
    case 'A': {
      const addresses = await resolver.resolve4(queryName);
      return Object.freeze(addresses.map((target) => Object.freeze({ target, labels })));
    }
    case 'AAAA': {
      const addresses = await resolver.resolve6(queryName);
      return Object.freeze(addresses.map((target) => Object.freeze({ target, labels })));
    }
    case 'SRV': {
      const records = await resolver.resolveSrv(queryName);
      return Object.freeze(records.flatMap((record) => {
        const target = record.name.replace(/\.$/u, '');
        if (!target || target === '.') {return [];}
        return [Object.freeze({
          target,
          port: record.port,
          labels: Object.freeze({
            ...labels,
            __meta_dns_srv_record_target: record.name,
            __meta_dns_srv_record_port: String(record.port),
          }),
        })];
      }));
    }
    case 'MX': {
      const records = await resolver.resolveMx(queryName);
      return Object.freeze(records.flatMap((record) => {
        if (!record.exchange || record.exchange === '.') {return [];}
        return [Object.freeze({
          target: record.exchange.replace(/\.$/u, ''),
          labels: Object.freeze({ ...labels, __meta_dns_mx_record_target: record.exchange }),
        })];
      }));
    }
    case 'NS': {
      const records = await resolver.resolveNs(queryName);
      return Object.freeze(records.flatMap((target) => {
        if (!target || target === '.') {return [];}
        return [Object.freeze({
          target: target.replace(/\.$/u, ''),
          labels: Object.freeze({ ...labels, __meta_dns_ns_record_target: target }),
        })];
      }));
    }
  }
}

async function recordsForName(
  resolver: Resolver,
  config: DnsSdConfig,
  name: string,
  domains: readonly string[],
  ndots: number,
): Promise<readonly DnsRecord[]> {
  for (const candidate of searchCandidates(name, domains, ndots)) {
    try {
      const records = await queryRecords(resolver, config.type, candidate, name);
      if (records.length > 0) {return records;}
    } catch (error) {
      if (!noAnswerCodes.has(errorCode(error) ?? '')) {throw error;}
    }
  }
  return Object.freeze([]);
}

function createGroups(config: DnsSdConfig, records: readonly DnsRecord[]): readonly FileTargetGroup[] {
  if (config.type === 'A' || config.type === 'AAAA') {
    const port = config.port;
    if (port === undefined) {return Object.freeze([]);}
    return records.length === 0
      ? Object.freeze([])
      : Object.freeze([Object.freeze({
        targets: Object.freeze(records.map(({ target }) => formatTarget(target, port))),
        labels: records[0]!.labels,
      })]);
  }
  return Object.freeze(records.flatMap((record) => {
    const port = record.port ?? config.port;
    if (port === undefined) {return [];}
    return [Object.freeze({
      targets: Object.freeze([formatTarget(record.target, port)]),
      labels: record.labels,
    })];
  }));
}

export async function resolveDnsTargetGroups(
  config: DnsSdConfig,
  signal: AbortSignal,
): Promise<readonly FileTargetGroup[]> {
  const resolver = new Resolver();
  const cancel = (): void => resolver.cancel();
  if (signal.aborted) {throw signal.reason;}
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const search = await searchDomains();
    if (signal.aborted) {throw signal.reason;}
    const results = await Promise.allSettled(config.names.map(async (name) => {
      const records = await recordsForName(resolver, config, name, search.domains, search.ndots);
      return createGroups(config, records);
    }));
    if (signal.aborted) {throw signal.reason;}
    const groups: FileTargetGroup[] = [];
    let failures = 0;
    let firstError: unknown;
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {groups.push(...result.value);}
      else {
        failures += 1;
        firstError ??= result.reason;
        log('warn', `DNS discovery failed for ${config.names[index]}: ` +
          String(result.reason));
      }
    }
    if (failures === results.length && failures > 0) {throw firstError;}
    return Object.freeze(groups);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
