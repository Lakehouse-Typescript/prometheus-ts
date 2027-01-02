import { compareLabelSets, labelsToObject, matchesLabels, type LabelMatcher, type MetricMetadata } from '../model/index.js';
import { parsePromQL } from '../promql/parser.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { applyRelabelConfigs } from '../relabeling/index.js';
import { stringify as stringifyYaml } from 'yaml';
import { sortCooperatively } from '../util/sort.js';
import { formatConfigBytes, formatConfigDuration } from './http-config-format.js';
import { redactConfigSecrets, relabelConfigToApi } from './http-config-source.js';
import { sendJson, sendJsonAsync, sendText, statusResponse } from './http-response.js';
import { parameters, parseRelabelLabels } from './http-query-utils.js';
import type { TargetMetricMetadataSet, TargetStatus } from '../scrape/manager.js';
import type { DroppedTarget } from '../scrape/targets.js';
import type { HttpCoreRequest } from './http-core-types.js';
import { targetsDataAsync } from './http-state.js';
import { badRequest, parseHttpInput } from './http-errors.js';

export async function handleScrapeRoutes(context: HttpCoreRequest): Promise<boolean> {
  if (await handleScrapePoolList(context)) {return true;}
  if (await handleScrapePoolConfig(context)) {return true;}
  if (await handleRelabelSteps(context)) {return true;}
  if (await handleTargets(context)) {return true;}
  if (await handleTargetsMetadata(context)) {return true;}
  return handleAlertmanagers(context);
}

async function handleScrapePoolList(context: HttpCoreRequest): Promise<boolean> {
  const { options, request, response, url } = context;
  if (url.pathname !== '/api/v1/scrape_pools') {return false;}
  if (request.method !== 'GET') {sendText(response, 405, 'Method not allowed'); return true;}
  const scrapePools = options.scrapeManager.getMetrics().pools.map(({ jobName }) => jobName);
  sendJson(response, 200, statusResponse({ scrapePools }));
  return true;
}

async function handleScrapePoolConfig(context: HttpCoreRequest): Promise<boolean> {
  const { options, request, response, url } = context;
  if (url.pathname !== '/api/v1/scrape_pools/config') {return false;}
  if (request.method !== 'GET') {sendText(response, 405, 'Method not allowed'); return true;}
  const params = await parameters(request, url);
  const scrapePool = params.get('scrapePool');
  if (!scrapePool) {throw badRequest('The scrapePool parameter is required');}
  const scrapeConfig = options.scrapeManager.getScrapeConfig(scrapePool);
  if (!scrapeConfig) {throw badRequest(`Scrape pool ${JSON.stringify(scrapePool)} does not exist`);}
  const source = options.scrapeManager.getScrapeConfigSource(scrapePool) ?? {};
  const yaml = stringifyYaml(redactConfigSecrets({
    ...source,
    job_name: scrapeConfig.jobName,
    scrape_interval: source.scrape_interval ?? formatConfigDuration(scrapeConfig.scrapeIntervalMs),
    scrape_timeout: source.scrape_timeout ?? formatConfigDuration(scrapeConfig.scrapeTimeoutMs),
    metrics_path: source.metrics_path ?? scrapeConfig.metricsPath,
    params: scrapeConfig.params ?? {},
    scheme: source.scheme ?? scrapeConfig.scheme,
    honor_labels: scrapeConfig.honorLabels,
    honor_timestamps: scrapeConfig.honorTimestamps,
    track_timestamps_staleness: scrapeConfig.trackTimestampsStaleness,
    extra_scrape_metrics: scrapeConfig.extraScrapeMetrics,
    scrape_native_histograms: scrapeConfig.scrapeNativeHistograms,
    convert_classic_histograms_to_nhcb: scrapeConfig.convertClassicHistogramsToNHCB,
    always_scrape_classic_histograms: scrapeConfig.alwaysScrapeClassicHistograms,
    native_histogram_bucket_limit: scrapeConfig.nativeHistogramBucketLimit,
    native_histogram_min_bucket_factor: scrapeConfig.nativeHistogramMinBucketFactor,
    scrape_protocols: scrapeConfig.scrapeProtocols,
    ...(scrapeConfig.fallbackScrapeProtocol === undefined ? {} : { fallback_scrape_protocol: scrapeConfig.fallbackScrapeProtocol }),
    metric_name_escaping_scheme: scrapeConfig.metricNameEscapingScheme,
    metric_name_validation_scheme: scrapeConfig.metricNameValidationScheme,
    enable_compression: scrapeConfig.enableCompression,
    body_size_limit: formatConfigBytes(scrapeConfig.bodySizeLimitBytes),
    sample_limit: scrapeConfig.sampleLimit,
    target_limit: scrapeConfig.targetLimit,
    keep_dropped_targets: scrapeConfig.keepDroppedTargets,
    label_limit: scrapeConfig.labelLimit,
    label_name_length_limit: scrapeConfig.labelNameLengthLimit,
    label_value_length_limit: scrapeConfig.labelValueLengthLimit,
    ...(scrapeConfig.relabelConfigs.length === 0 ? {} : { relabel_configs: scrapeConfig.relabelConfigs.map(relabelConfigToApi) }),
    ...(scrapeConfig.metricRelabelConfigs.length === 0 ? {} : { metric_relabel_configs: scrapeConfig.metricRelabelConfigs.map(relabelConfigToApi) }),
  }));
  sendJson(response, 200, statusResponse({ yaml }));
  return true;
}

async function handleRelabelSteps(context: HttpCoreRequest): Promise<boolean> {
  const { options, request, response, url } = context;
  if (url.pathname !== '/api/v1/targets/relabel_steps') {return false;}
  if (request.method !== 'GET') {sendText(response, 405, 'Method not allowed'); return true;}
  const params = await parameters(request, url);
  const scrapePool = params.get('scrapePool');
  const labelsText = params.get('labels');
  if (!scrapePool) {throw badRequest('The scrapePool parameter is required');}
  if (labelsText === null) {throw badRequest('The labels parameter is required');}
  const scrapeConfig = options.scrapeManager.getScrapeConfig(scrapePool);
  if (!scrapeConfig) {throw badRequest(`Scrape pool ${JSON.stringify(scrapePool)} does not exist`);}
  const steps = [];
  let labels = parseRelabelLabels(labelsText);
  for (const rule of scrapeConfig.relabelConfigs) {
    const output = applyRelabelConfigs(labels, [rule]);
    steps.push({ keep: output !== undefined, output: output === undefined ? {} : labelsToObject(output), rule: relabelConfigToApi(rule) });
    if (output === undefined) {break;}
    labels = output;
  }
  sendJson(response, 200, statusResponse({ steps }));
  return true;
}

async function handleTargets(context: HttpCoreRequest): Promise<boolean> {
  const { options, response, url, requestSignal } = context;
  if (url.pathname !== '/api/v1/targets') {return false;}
  const params = await parameters(context.request, url);
  const scrapePool = params.get('scrapePool');
  const state = params.get('state');
  const droppedSnapshot = state === 'active' ? [] : options.scrapeManager.getDroppedTargets();
  const activeSnapshot = state === 'dropped' ? [] : await options.scrapeManager.getTargetsAsync(requestSignal);
  const activeTargets = await filterActiveTargets(activeSnapshot, scrapePool, requestSignal);
  const droppedTargets = await filterDroppedTargets(droppedSnapshot, scrapePool, requestSignal);
  const data = await targetsDataAsync(activeTargets, droppedTargets, requestSignal);
  await sendJsonAsync(response, 200, statusResponse(data), requestSignal);
  return true;
}

async function filterActiveTargets(
  targets: readonly TargetStatus[],
  scrapePool: string | null,
  signal: AbortSignal,
): Promise<TargetStatus[]> {
  const selected: TargetStatus[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]!;
    if (scrapePool === null || target.job === scrapePool) {selected.push(target);}
    if (index > 0 && index % 1_024 === 0) {await yieldIfNeeded(signal);}
  }
  return selected;
}

async function filterDroppedTargets(
  targets: readonly DroppedTarget[],
  scrapePool: string | null,
  signal: AbortSignal,
): Promise<DroppedTarget[]> {
  const selected: DroppedTarget[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]!;
    if (scrapePool === null || target.jobName === scrapePool) {selected.push(target);}
    if (index > 0 && index % 1_024 === 0) {await yieldIfNeeded(signal);}
  }
  return selected;
}

async function yieldIfNeeded(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await yieldToEventLoop();
  signal.throwIfAborted();
}

async function handleTargetsMetadata(context: HttpCoreRequest): Promise<boolean> {
  const { options, response, url, requestSignal } = context;
  if (url.pathname !== '/api/v1/targets/metadata') {return false;}
  const params = await parameters(context.request, url);
  const targetMatchers = parseTargetMatchers(params.get('match_target'), options.queryEngine.enableUnquotedUTF8Names);
  const limit = parseTargetMetadataLimit(params.get('limit'));
  const metricName = params.get('metric');
  const targets = await matchingTargetMetadata(options.scrapeManager.getTargetMetadata(), targetMatchers, requestSignal);
  await sortTargetMetadata(targets, requestSignal);
  const selected = limit === 0 ? targets : targets.slice(0, limit);
  const metadata = await collectTargetMetadata(selected, metricName, requestSignal);
  await sendJsonAsync(response, 200, statusResponse(metadata), requestSignal);
  return true;
}

function parseTargetMatchers(value: string | null, allowUnquotedUTF8Names: boolean): readonly LabelMatcher[] | undefined {
  if (!value) {return undefined;}
  const expression = parseHttpInput(() => parsePromQL(value, { allowUnquotedUTF8Names }));
  if (expression.kind !== 'selector' || expression.rangeMs !== undefined || expression.offsetExpression !== undefined) {
    throw badRequest(`Expected a target label selector, received ${JSON.stringify(value)}`);
  }
  return expression.matchers;
}

function parseTargetMetadataLimit(value: string | null): number {
  if (value !== null && !/^\d+$/u.test(value)) {throw badRequest('The limit parameter must be a non-negative integer');}
  const limit = value === null ? 0 : Number(value);
  if (!Number.isSafeInteger(limit)) {throw badRequest('The limit parameter exceeds the safe integer range');}
  return limit;
}

async function matchingTargetMetadata(
  all: readonly TargetMetricMetadataSet[],
  matchers: readonly LabelMatcher[] | undefined,
  signal: AbortSignal,
): Promise<TargetMetricMetadataSet[]> {
  const targets: TargetMetricMetadataSet[] = [];
  for (let index = 0; index < all.length; index += 1) {
    const target = all[index]!;
    if (!matchers || matchesLabels(target.targetLabels, matchers)) {targets.push(target);}
    if (index > 0 && index % 4_096 === 0) {signal.throwIfAborted(); await yieldToEventLoop(); signal.throwIfAborted();}
  }
  return targets;
}

async function sortTargetMetadata(targets: TargetMetricMetadataSet[], signal: AbortSignal): Promise<void> {
  await sortCooperatively(targets, (left, right) => compareLabelSets(left.targetLabels, right.targetLabels),
    () => signal.throwIfAborted());
}

async function collectTargetMetadata(
  targets: readonly TargetMetricMetadataSet[],
  metricName: string | null,
  signal: AbortSignal,
): Promise<Array<Readonly<{
  target: Record<string, string>;
  metric: string;
  type: MetricMetadata['type'];
  help: string;
  unit: MetricMetadata['unit'];
}>>> {
  const metadata: Array<Readonly<{
    target: Record<string, string>;
    metric: string;
    type: MetricMetadata['type'];
    help: string;
    unit: MetricMetadata['unit'];
  }>> = [];
  let processed = 0;
  for (const target of targets) {
    const targetLabels = labelsToObject(target.targetLabels);
    for (const entry of target.metadata) {
      if (!metricName || entry.metricFamilyName === metricName) {
        metadata.push({ target: targetLabels, metric: entry.metricFamilyName, type: entry.type, help: entry.help, unit: entry.unit });
      }
      processed += 1;
      if (processed % 4_096 === 0) {signal.throwIfAborted(); await yieldToEventLoop(); signal.throwIfAborted();}
    }
  }
  return metadata;
}

function handleAlertmanagers(context: HttpCoreRequest): boolean {
  if (context.url.pathname !== '/api/v1/alertmanagers') {return false;}
  sendJson(context.response, 200, statusResponse({
    activeAlertmanagers: context.options.notifier?.targets ?? [],
    droppedAlertmanagers: [],
  }));
  return true;
}
