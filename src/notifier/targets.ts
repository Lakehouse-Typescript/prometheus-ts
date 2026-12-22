import { getLabel, normalizeLabels, type Label } from '../model/labels.js';

import type { AlertmanagerConfig, AlertmanagerHttpConfig } from '../config/index.js';

import { applyRelabelConfigs } from '../relabeling/index.js';
import type { RelabelConfig } from '../relabeling/index.js';

import type { DiscoveredGroup } from '../scrape/targets.js';
import { log } from '../util/logger.js';



export type AlertmanagerTarget = Readonly<{
  url: string;
  timeoutMs: number;
  httpConfig?: AlertmanagerHttpConfig;
  alertRelabelConfigs?: readonly RelabelConfig[];
}>;

function alertsPath(pathPrefix: string): string {
  const prefix = pathPrefix === '/' ? '' : pathPrefix.replace(/\/+$/u, '');
  return `${prefix}/api/v2/alerts`;
}

function createTargetLabels(
  address: string,
  config: AlertmanagerConfig,
  groupLabels: Readonly<Record<string, string>>,
  filePath?: string,
): readonly Label[] {
  const labels = new Map(Object.entries(groupLabels));
  if (filePath !== undefined) {labels.set('__meta_filepath', filePath);}
  if (!labels.has('__address__')) {labels.set('__address__', address);}
  if (!labels.has('__scheme__')) {labels.set('__scheme__', config.scheme);}
  if (!labels.has('__alerts_path__')) {labels.set('__alerts_path__', alertsPath(config.pathPrefix));}
  return normalizeLabels([...labels].map(([name, value]) => ({ name, value })));
}

function endpointUrl(
  address: string,
  scheme: string,
  path: string,
): string {
  if (scheme !== 'http' && scheme !== 'https') {
    throw new TypeError(`Alertmanager target scheme must be http or https, received ${JSON.stringify(scheme)}`);
  }
  if (!path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw new TypeError(`Alertmanager target path must be an absolute URL path, received ${JSON.stringify(path)}`);
  }
  const url = new URL(address.includes('://') ? address : `${scheme}://${address}`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`Unsupported Alertmanager target protocol ${JSON.stringify(url.protocol)}`);
  }
  if (url.username || url.password) {
    throw new TypeError('Alertmanager target credentials must be configured with http_config');
  }
  url.pathname = path;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function resolveTargetUrl(
  address: string,
  config: AlertmanagerConfig,
  labels: Readonly<Record<string, string>>,
  filePath: string | undefined,
  discovered: boolean,
): string | undefined {
  try {
    const relabeled = applyRelabelConfigs(
      createTargetLabels(address, config, labels, filePath),
      config.relabelConfigs,
    );
    if (!relabeled) {return undefined;}
    const targetAddress = getLabel(relabeled, '__address__');
    if (!targetAddress) {
      throw new TypeError('Alertmanager relabeling removed __address__');
    }
    const scheme = getLabel(relabeled, '__scheme__') ?? config.scheme;
    const path = getLabel(relabeled, '__alerts_path__')
      ?? alertsPath(config.pathPrefix);
    const url = endpointUrl(targetAddress, scheme, path);
    if (config.httpConfig?.tlsConfig && !url.startsWith('https:')) {
      throw new TypeError(
        'Alertmanager http_config.tls_config requires an https target',
      );
    }
    return url;
  } catch (error) {
    if (!discovered) {throw error;}
    log('warn', 'Ignoring an invalid discovered Alertmanager target');
    return undefined;
  }
}

export function createTargets(
  configs: readonly AlertmanagerConfig[],
  discoveredGroups: readonly (readonly DiscoveredGroup[])[],
): readonly AlertmanagerTarget[] {
  const targets = new Map<string, AlertmanagerTarget>();
  for (const [configIndex, config] of configs.entries()) {
    const groups = [
      ...config.staticConfigs.map((group) => ({
        group, filePath: undefined, discovered: false,
      })),
      ...(discoveredGroups[configIndex] ?? []).map(({ group, filePath }) => ({
        group, filePath, discovered: true,
      })),
    ];
    for (const { group, filePath, discovered } of groups) {
      for (const address of group.targets) {
        const url = resolveTargetUrl(
          address, config, group.labels, filePath, discovered,
        );
        if (!url) {continue;}
        const existing = targets.get(url);
        if (existing && JSON.stringify(existing.httpConfig ?? {}) !== JSON.stringify(config.httpConfig ?? {})) {
          throw new TypeError(`Alertmanager target ${JSON.stringify(url)} has conflicting http_config settings`);
        }
        if (existing && JSON.stringify(existing.alertRelabelConfigs ?? [])
          !== JSON.stringify(config.alertRelabelConfigs ?? [])) {
          throw new TypeError(
            'Alertmanager target has conflicting alert relabeling',
          );
        }
        if (!existing || config.timeoutMs < existing.timeoutMs) {
          targets.set(url, {
            url,
            timeoutMs: config.timeoutMs,
            ...(config.httpConfig === undefined ? {} : { httpConfig: config.httpConfig }),
            ...(config.alertRelabelConfigs?.length
              ? { alertRelabelConfigs: config.alertRelabelConfigs } : {}),
          });
        }
      }
    }
  }
  return Object.freeze([...targets.values()]);
}

