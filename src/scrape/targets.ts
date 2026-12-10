import type { PrometheusConfig, ScrapeConfig } from '../config/index.js';
import type { FileTargetGroup } from '../discovery/file.js';
import { getLabel, labelsFingerprint, normalizeLabels, type Label } from '../model/labels.js';
import { applyRelabelConfigs } from '../relabeling/index.js';
import { formatDuration, parseDuration } from '../util/duration.js';

export type Target = Readonly<{
  id: string;
  job: ScrapeConfig;
  address: string;
  socketPath: string | undefined;
  scheme: 'http' | 'https';
  metricsPath: string;
  requestParams?: Readonly<Record<string, readonly string[]>>;
  discoveredLabels: readonly Label[];
  labels: readonly Label[];
}>;

export type DroppedTarget = Readonly<{
  jobName: string;
  discoveredLabels: readonly Label[];
  error?: string;
}>;

export type TargetLists = Readonly<{
  activeTargets: readonly Target[];
  droppedTargets: readonly DroppedTarget[];
}>;

export type DiscoveredGroup = Readonly<{
  jobName: string;
  filePath?: string;
  group: FileTargetGroup;
}>;

export type TargetRelabelInspection = Readonly<{
  discoveredLabels: readonly Label[];
  labels: readonly Label[];
  error?: string;
}>;

type TargetBuild = Readonly<{
  target: Target | undefined;
  inspection: TargetRelabelInspection;
}>;

function scrapeUrl(target: Pick<Target, 'address' | 'socketPath' | 'scheme' | 'metricsPath' | 'requestParams'>): URL {
  const rawAddress = target.address.includes('://')
    ? target.address
    : `${target.scheme}://${target.address || (target.socketPath ? 'localhost' : '')}`;
  const url = new URL(rawAddress);
  url.pathname = target.metricsPath;
  const params = new URLSearchParams();
  for (const [name, values] of Object.entries(target.requestParams ?? {})) {
    for (const value of values) {params.append(name, value);}
  }
  params.sort();
  url.search = params.toString();
  return url;
}

function targetRequestParams(
  job: ScrapeConfig,
  labels: readonly Label[],
): Readonly<Record<string, readonly string[]>> {
  const params = new Map<string, string[]>();
  for (const [name, values] of Object.entries(job.params ?? {})) {params.set(name, [...values]);}
  for (const { name, value } of labels) {
    if (!name.startsWith('__param_')) {continue;}
    const paramName = name.slice('__param_'.length);
    const values = params.get(paramName);
    if (values && values.length > 0) {values[0] = value;}
    else {params.set(paramName, [value]);}
  }
  return Object.freeze(Object.fromEntries([...params].map(([name, values]) => (
    [name, Object.freeze(values)]
  ))));
}

function discoveredTargetLabels(
  job: ScrapeConfig,
  group: FileTargetGroup,
  filePath: string | undefined,
  address: string,
): readonly Label[] {
  const values = new Map(Object.entries(group.labels));
  if (filePath !== undefined) {values.set('__meta_filepath', filePath);}
  if (!values.has('job')) {values.set('job', job.jobName);}
  if (!values.has('__address__')) {values.set('__address__', address);}
  if (!values.has('__scheme__')) {values.set('__scheme__', job.scheme);}
  if (!values.has('__metrics_path__')) {values.set('__metrics_path__', job.metricsPath);}
  if (!values.get('__scrape_interval__')) {values.set('__scrape_interval__', formatDuration(job.scrapeIntervalMs));}
  if (!values.get('__scrape_timeout__')) {values.set('__scrape_timeout__', formatDuration(job.scrapeTimeoutMs));}
  for (const [name, paramValues] of Object.entries(job.params ?? {})) {
    if (paramValues.length === 0) {continue;}
    const paramLabel = '__param_' + name;
    if (!values.get(paramLabel)) {values.set(paramLabel, paramValues[0]!);}
  }
  if (!values.has('__scrape_native_histograms__')) {
    values.set('__scrape_native_histograms__', String(job.scrapeNativeHistograms));
  }
  if (!values.has('__convert_classic_histograms_to_nhcb__')) {
    values.set('__convert_classic_histograms_to_nhcb__', String(job.convertClassicHistogramsToNHCB));
  }
  if (!values.has('__always_scrape_classic_histograms__')) {
    values.set('__always_scrape_classic_histograms__', String(job.alwaysScrapeClassicHistograms));
  }
  return normalizeLabels([...values].map(([name, value]) => ({ name, value })));
}

function parseTargetDuration(value: string, name: string): number {
  try {
    return parseDuration(value);
  } catch (error) {
    throw new TypeError('error parsing scrape ' + name + ': ' + (error as Error).message);
  }
}

function targetBoolean(labels: readonly Label[], labelName: string, fallback: boolean): boolean {
  const value = getLabel(labels, labelName);
  if (value === undefined) {return fallback;}
  if (value === 'true') {return true;}
  if (value === 'false') {return false;}
  throw new TypeError(`Relabeling set ${labelName} to ${JSON.stringify(value)}; expected true or false`);
}

type RelabeledTargetDetails = Readonly<{
  job: ScrapeConfig;
  address: string;
  socketPath: string | undefined;
  scheme: 'http' | 'https';
  metricsPath: string;
  labels: readonly Label[];
}>;

function validateRelabeledTarget(
  job: ScrapeConfig,
  originalAddress: string,
  relabeled: readonly Label[],
): RelabeledTargetDetails {
  const address = getLabel(relabeled, '__address__') ?? '';
  const socketPath = getLabel(relabeled, '__unix_socket__') || undefined;
  if (address === '' && socketPath === undefined) {
    throw new TypeError(`Relabeling removed __address__ for target ${JSON.stringify(originalAddress)}`);
  }
  const scheme = getLabel(relabeled, '__scheme__') ?? job.scheme;
  if (scheme !== 'http' && scheme !== 'https') {
    throw new TypeError(`Relabeling set an unsupported scheme for target ${JSON.stringify(originalAddress)}`);
  }
  const metricsPath = getLabel(relabeled, '__metrics_path__') ?? job.metricsPath;
  if (!metricsPath.startsWith('/')) {
    throw new TypeError(`Relabeling set an invalid metrics path for target ${JSON.stringify(originalAddress)}`);
  }
  const scrapeIntervalText = getLabel(relabeled, '__scrape_interval__') ?? '';
  const scrapeTimeoutText = getLabel(relabeled, '__scrape_timeout__') ?? '';
  const scrapeIntervalMs = parseTargetDuration(scrapeIntervalText, 'interval');
  if (scrapeIntervalMs === 0) {throw new TypeError('scrape interval cannot be 0');}
  const scrapeTimeoutMs = parseTargetDuration(scrapeTimeoutText, 'timeout');
  if (scrapeTimeoutMs === 0) {throw new TypeError('scrape timeout cannot be 0');}
  if (scrapeTimeoutMs > scrapeIntervalMs) {
    throw new TypeError(
      'scrape timeout cannot be greater than scrape interval (' + scrapeTimeoutText + ' > ' + scrapeIntervalText + ')',
    );
  }
  const scrapeNativeHistograms = targetBoolean(relabeled, '__scrape_native_histograms__', job.scrapeNativeHistograms);
  const targetJob: ScrapeConfig = Object.freeze({
    ...job,
    scrapeIntervalMs,
    scrapeTimeoutMs,
    scrapeNativeHistograms,
    scrapeProtocols: scrapeNativeHistograms
      ? job.scrapeProtocolsWithNativeHistograms
      : job.scrapeProtocolsWithoutNativeHistograms,
    convertClassicHistogramsToNHCB: targetBoolean(
      relabeled,
      '__convert_classic_histograms_to_nhcb__',
      job.convertClassicHistogramsToNHCB,
    ),
    alwaysScrapeClassicHistograms: targetBoolean(
      relabeled,
      '__always_scrape_classic_histograms__',
      job.alwaysScrapeClassicHistograms,
    ),
  });
  const labels = normalizeLabels([
    ...relabeled.filter(({ name }) => !name.startsWith('__meta_')),
    ...(getLabel(relabeled, 'instance') === undefined ? [{ name: 'instance', value: address }] : []),
  ]);
  return {
    job: targetJob,
    address,
    socketPath,
    scheme,
    metricsPath,
    labels,
  };
}

function createBuiltTarget(
  job: ScrapeConfig,
  discoveredLabels: readonly Label[],
  details: RelabeledTargetDetails,
): Target {
  const target: Omit<Target, 'id'> = {
    job: details.job,
    address: details.address,
    socketPath: details.socketPath,
    scheme: details.scheme,
    metricsPath: details.metricsPath,
    requestParams: targetRequestParams(job, details.labels),
    discoveredLabels,
    labels: normalizeLabels(details.labels.filter(({ name }) => !name.startsWith('__'))),
  };
  return Object.freeze({
    ...target,
    id: JSON.stringify([
      job.jobName,
      labelsFingerprint(details.labels),
      scrapeUrl(target).toString(),
      target.socketPath,
      details.job.scrapeNativeHistograms,
      details.job.convertClassicHistogramsToNHCB,
      details.job.alwaysScrapeClassicHistograms,
      details.job.scrapeIntervalMs,
      details.job.scrapeTimeoutMs,
    ]),
  });
}

function buildTarget(job: ScrapeConfig, group: FileTargetGroup, filePath: string | undefined, address: string): TargetBuild {
  let discoveredLabels: readonly Label[] = Object.freeze([]);
  try {
    discoveredLabels = discoveredTargetLabels(job, group, filePath, address);
    const relabeled = applyRelabelConfigs(discoveredLabels, job.relabelConfigs);
    if (!relabeled) {
      return Object.freeze({
        target: undefined,
        inspection: Object.freeze({ discoveredLabels, labels: Object.freeze([]) }),
      });
    }
    const details = validateRelabeledTarget(job, address, relabeled);
    const target = createBuiltTarget(job, discoveredLabels, details);
    return Object.freeze({
      target,
      inspection: Object.freeze({ discoveredLabels, labels: target.labels }),
    });
  } catch (error) {
    return Object.freeze({
      target: undefined,
      inspection: Object.freeze({
        discoveredLabels,
        labels: Object.freeze([]),
        error: error instanceof Error ? error.message : String(error),
      }),
    });
  }
}

function targetGroupsForJob(job: ScrapeConfig, discoveredGroups: readonly DiscoveredGroup[]): readonly DiscoveredGroup[] {
  return Object.freeze([
    ...job.staticConfigs.map((group) => Object.freeze({ jobName: job.jobName, group })),
    ...discoveredGroups.filter(({ jobName }) => jobName === job.jobName),
  ]);
}

export function createTargetLists(config: PrometheusConfig, discoveredGroups: readonly DiscoveredGroup[] = []): TargetLists {
  const targets: Target[] = [];
  const droppedTargets: DroppedTarget[] = [];
  for (const job of config.scrapeConfigs) {
    for (const { group, filePath } of targetGroupsForJob(job, discoveredGroups)) {
      for (const address of group.targets) {
        const result = buildTarget(job, group, filePath, address);
        if (result.inspection.error) {
          droppedTargets.push(Object.freeze({
            jobName: job.jobName,
            discoveredLabels: result.inspection.discoveredLabels,
            error: result.inspection.error,
          }));
          continue;
        }
        if (result.target) {targets.push(result.target);}
        else {droppedTargets.push(Object.freeze({
          jobName: job.jobName,
          discoveredLabels: result.inspection.discoveredLabels,
        }));}
      }
    }
  }
  return Object.freeze({
    activeTargets: Object.freeze(targets),
    droppedTargets: Object.freeze(droppedTargets),
  });
}

export function createTargetList(config: PrometheusConfig, discoveredGroups: readonly DiscoveredGroup[] = []): Target[] {
  return [...createTargetLists(config, discoveredGroups).activeTargets];
}

export function inspectTargetRelabeling(
  config: PrometheusConfig,
  jobName: string,
  discoveredGroups: readonly DiscoveredGroup[],
): readonly TargetRelabelInspection[] {
  const job = config.scrapeConfigs.find(({ jobName: name }) => name === jobName);
  if (!job) {throw new TypeError(`Scrape job ${JSON.stringify(jobName)} does not exist`);}
  const results: TargetRelabelInspection[] = [];
  const seen = new Set<string>();
  for (const { group, filePath } of targetGroupsForJob(job, discoveredGroups)) {
    for (const address of group.targets) {
      const { inspection } = buildTarget(job, group, filePath, address);
      const key = JSON.stringify(inspection);
      if (seen.has(key)) {continue;}
      seen.add(key);
      results.push(inspection);
    }
  }
  return Object.freeze(results);
}

export function targetUrl(target: Pick<Target, 'address' | 'socketPath' | 'scheme' | 'metricsPath' | 'requestParams'>): URL {
  return scrapeUrl(target);
}
