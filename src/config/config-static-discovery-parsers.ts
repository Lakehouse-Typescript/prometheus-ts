import { basename } from "node:path";
import { parseDuration } from "../util/duration.js";
import { type StaticConfig, type FileSdConfig, type DnsSdType, type DnsSdConfig } from './config-discovery-types.js';
import { asRecord, asString, parseLabelMap, rejectUnsupportedKeys } from './config-basic-parsers.js';

export function parseStaticConfigs(
  value: unknown,
  jobName: string,
  contextPrefix = 'scrape_configs',
  allowEmptyTargets = false,
): readonly StaticConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError(`${contextPrefix}.${jobName}.static_configs must be a sequence`);}
  return value.map((input, index) => {
    const record = asRecord(input, `${contextPrefix}.${jobName}.static_configs[${index}]`);
    const targets = record.targets;
    if (!Array.isArray(targets) || (!allowEmptyTargets && targets.length === 0)) {
      const expectation = allowEmptyTargets ? 'a sequence' : 'a non-empty sequence';
      throw new TypeError(`${contextPrefix}.${jobName}.static_configs[${index}].targets must be ${expectation}`);
    }
    return Object.freeze({
      targets: Object.freeze(targets.map((target, targetIndex) => asString(
        target,
        `${contextPrefix}.${jobName}.static_configs[${index}].targets[${targetIndex}]`,
      ))),
      labels: parseLabelMap(record.labels, `${contextPrefix}.${jobName}.static_configs[${index}].labels`),
    });
  });
}

export function parseFileSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly FileSdConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError(`${contextPrefix}.${jobName}.file_sd_configs must be a sequence`);}
  return Object.freeze(value.map((input, index): FileSdConfig => {
    const context = `${contextPrefix}.${jobName}.file_sd_configs[${index}]`;
    const record = asRecord(input, context);
    if (!Array.isArray(record.files) || record.files.length === 0) {
      throw new TypeError(`${context}.files must be a non-empty sequence`);
    }
    const files = record.files.map((file, fileIndex) => {
      const pattern = asString(file, `${context}.files[${fileIndex}]`);
      if (!/\.(?:json|ya?ml)$/iu.test(pattern)) {
        throw new TypeError(`${context}.files[${fileIndex}] must end in .json, .yml, or .yaml`);
      }
      const filename = basename(pattern);
      const stars = [...pattern].filter((character) => character === '*').length;
      if (stars > 1 || (stars === 1 && !filename.includes('*')) || /[?{}]/u.test(pattern)) {
        throw new TypeError(`${context}.files[${fileIndex}] supports one '*' in the final path segment`);
      }
      return pattern;
    });
    const refreshIntervalMs = record.refresh_interval === undefined
      ? 300_000
      : parseDuration(asString(record.refresh_interval, `${context}.refresh_interval`));
    if (refreshIntervalMs <= 0) {throw new RangeError(`${context}.refresh_interval must be positive`);}
    return Object.freeze({ files: Object.freeze(files), refreshIntervalMs });
  }));
}

export function parseDnsSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly DnsSdConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError(`${contextPrefix}.${jobName}.dns_sd_configs must be a sequence`);}
  const types: readonly DnsSdType[] = ['A', 'AAAA', 'SRV', 'MX', 'NS'];
  return Object.freeze(value.map((input, index): DnsSdConfig => {
    const context = `${contextPrefix}.${jobName}.dns_sd_configs[${index}]`;
    const record = asRecord(input, context);
    rejectUnsupportedKeys(record, ['names', 'type', 'port', 'refresh_interval'], context);
    if (!Array.isArray(record.names) || record.names.length === 0) {
      throw new TypeError(`${context}.names must be a non-empty sequence`);
    }
    const names = record.names.map((name, nameIndex) => asString(name, `${context}.names[${nameIndex}]`));
    const typeValue = record.type === undefined ? 'SRV' : asString(record.type, `${context}.type`);
    if (!types.includes(typeValue as DnsSdType)) {
      throw new TypeError(`${context}.type must be A, AAAA, SRV, MX, or NS`);
    }
    const type = typeValue as DnsSdType;
    let port: number | undefined;
    if (record.port !== undefined) {
      if (typeof record.port !== 'number' || !Number.isInteger(record.port) || record.port < 0 || record.port > 65_535) {
        throw new RangeError(`${context}.port must be an integer between 0 and 65535`);
      }
      port = record.port;
    }
    if (type !== 'SRV' && (!port || port < 1)) {
      throw new RangeError(`${context}.port must be between 1 and 65535 for ${type} records`);
    }
    const refreshIntervalMs = record.refresh_interval === undefined
      ? 30_000
      : parseDuration(asString(record.refresh_interval, `${context}.refresh_interval`));
    if (refreshIntervalMs <= 0) {throw new RangeError(`${context}.refresh_interval must be positive`);}
    return Object.freeze({
      names: Object.freeze(names),
      type,
      ...(port === undefined ? {} : { port }),
      refreshIntervalMs,
    });
  }));
}
