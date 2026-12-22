import type { IncomingMessage, ServerResponse } from 'node:http';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  formatPrometheusFloat,
  labelsToObject,
  normalizeLabels,
  matchesLabels,
  validateLabelName,
  type MetricMetadata,
} from '../model/index.js';
import { decodeEscapedName } from '../exposition/prometheus-text.js';
import {
  formatRuleEvaluationTimestamp,
  ruleGroupNextToken,
  sendJsonAsync,
  statusResponse,
} from './http-response.js';
import type { PrometheusHttpServerOptions } from './http.js';
import {
  metadataResultSelectionLimit,
  metadataTimeRange,
  parameters,
  parseBooleanParameter,
  parseMatcherSets,
  parseQueryResultLimit,
  parseRequiredMatcherSets,
} from './http-query-utils.js';
import { withRequestQueryTimeout } from './http-secured-server.js';
import { sortCooperatively } from '../util/sort.js';
import type { RuleGroupStatus, RuleStatus } from '../rules/manager.js';
import { badRequest, parseHttpInput } from './http-errors.js';

export async function handleSeriesSelectionApiRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  requestSignal: AbortSignal,
): Promise<boolean> {
  if (url.pathname === '/api/v1/labels') {
    const params = await parameters(request, url);
    const matcherSets = parseMatcherSets(
      params,
      options.queryEngine.enableUnquotedUTF8Names,
    );
    const range = metadataTimeRange(params);
    const limit = parseQueryResultLimit(params.get('limit'));
    const sortedNames = await withRequestQueryTimeout(
      options.queryEngine,
      requestSignal,
      (context) =>
        options.database.labelNamesAsync(
          matcherSets,
          range,
          context.signal,
          metadataResultSelectionLimit(limit),
        ),
    );
    const namesTruncated = limit > 0 && sortedNames.length > limit;
    const warnings = namesTruncated ? ['results truncated due to limit'] : [];
    await sendJsonAsync(
      response,
      200,
      statusResponse(
        namesTruncated ? sortedNames.slice(0, limit) : sortedNames,
        warnings,
      ),
      requestSignal,
    );
    return true;
  }

  const labelValuesMatch = url.pathname.match(
    /^\/api\/v1\/label\/([^/]+)\/values$/u,
  );
  if (labelValuesMatch?.[1]) {
    const params = await parameters(request, url);
    let name: string;
    try {
      name = decodeEscapedName(
        decodeURIComponent(labelValuesMatch[1]),
        'values',
      );
    } catch (error) {
      throw badRequest(error instanceof Error ? error.message : String(error));
    }
    parseHttpInput(() => validateLabelName(name));
    const matcherSets = parseMatcherSets(
      params,
      options.queryEngine.enableUnquotedUTF8Names,
    );
    const range = metadataTimeRange(params);
    const limit = parseQueryResultLimit(params.get('limit'));
    const sortedValues = await withRequestQueryTimeout(
      options.queryEngine,
      requestSignal,
      (context) =>
        options.database.labelValuesAsync(
          name,
          matcherSets,
          range,
          context.signal,
          metadataResultSelectionLimit(limit),
        ),
    );
    const valuesTruncated = limit > 0 && sortedValues.length > limit;
    const warnings = valuesTruncated ? ['results truncated due to limit'] : [];
    await sendJsonAsync(
      response,
      200,
      statusResponse(
        valuesTruncated ? sortedValues.slice(0, limit) : sortedValues,
        warnings,
      ),
      requestSignal,
    );
    return true;
  }

  if (url.pathname === '/api/v1/series') {
    const params = await parameters(request, url);
    const matcherSets = parseRequiredMatcherSets(
      params,
      options.queryEngine.enableUnquotedUTF8Names,
    );
    const range = metadataTimeRange(params);
    const limit = parseQueryResultLimit(params.get('limit'));
    const { series, truncated } = await withRequestQueryTimeout(
      options.queryEngine,
      requestSignal,
      async (context) => {
        const selectedLabels = await options.database.selectSeriesLabels(
          matcherSets,
          range,
          context.signal,
          metadataResultSelectionLimit(limit),
        );
        const truncated = limit > 0 && selectedLabels.length > limit;
        const labelsForResponse = truncated
          ? selectedLabels.slice(0, limit)
          : selectedLabels;
        const series: Record<string, string>[] = [];
        for (let index = 0; index < labelsForResponse.length; index += 1) {
          const labels = labelsForResponse[index];
          if (labels) {
            series.push(labelsToObject(labels));
          }
          if (index > 0 && index % 4_096 === 0) {
            context.checkTimeout();
            await yieldToEventLoop();
            context.checkTimeout();
          }
        }
        return Object.freeze({ series, truncated });
      },
    );
    await sendJsonAsync(
      response,
      200,
      statusResponse(
        series,
        truncated ? ['results truncated due to limit'] : [],
      ),
      requestSignal,
    );
    return true;
  }

  return false;
}

type RuleQuery = Readonly<{
  ruleType: string;
  excludeAlerts: boolean;
  groupLimit: number;
  groupNextToken: string;
  ruleNames: ReadonlySet<string>;
  ruleGroups: ReadonlySet<string>;
  files: ReadonlySet<string>;
  ruleMatchers: ReturnType<typeof parseMatcherSets>;
}>;

type RuleProgress = { count: number };

function singleOptionalParameter(
  params: URLSearchParams,
  name: string,
): string | undefined {
  const values = params.getAll(name);
  if (values.length > 1) {
    throw badRequest(`${name} may only be specified once`);
  }
  return values[0];
}

function parseMetadataLimit(params: URLSearchParams, name: string): number {
  const text = params.get(name);
  if (text === null) {
    return 0;
  }
  if (!/^\d+$/u.test(text)) {
    throw badRequest(`The ${name} parameter must be a non-negative integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw badRequest(`The ${name} parameter exceeds the safe integer range`);
  }
  return value;
}

async function handleMetricMetadata(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  requestSignal: AbortSignal,
): Promise<boolean> {
  const params = await parameters(request, url);
  const metricNames = params.getAll('metric').filter((name) => name.length > 0);
  const requestedNames =
    metricNames.length === 0 ? undefined : new Set(metricNames);
  const limit = parseMetadataLimit(params, 'limit');
  const limitPerMetric = parseMetadataLimit(params, 'limit_per_metric');
  const grouped = new Map<string, Map<string, MetricMetadata>>();
  const metadataQuery = metricNames.length === 0 ? {} : { metricNames };
  const storedMetadata = await options.database.metricMetadataAsync(
    metadataQuery,
    requestSignal,
  );
  let processedMetadata = 0;
  for (const metadata of storedMetadata) {
    addMetadataVariant(grouped, metadata);
    processedMetadata = await countMetadataProgress(
      processedMetadata,
      requestSignal,
    );
  }
  for (const target of options.scrapeManager.getTargetMetadata()) {
    for (const metadata of target.metadata) {
      if (!requestedNames || requestedNames.has(metadata.metricFamilyName)) {
        addMetadataVariant(grouped, metadata);
      }
      processedMetadata = await countMetadataProgress(
        processedMetadata,
        requestSignal,
      );
    }
  }
  const families = await orderedMetadataFamilies(grouped, limit, requestSignal);
  const data = await formatMetadataFamilies(
    families,
    limitPerMetric,
    requestSignal,
  );
  await sendJsonAsync(response, 200, statusResponse(data), requestSignal);
  return true;
}

function addMetadataVariant(
  grouped: Map<string, Map<string, MetricMetadata>>,
  metadata: MetricMetadata,
): void {
  const variants =
    grouped.get(metadata.metricFamilyName) ?? new Map<string, MetricMetadata>();
  variants.set(
    JSON.stringify([metadata.type, metadata.help, metadata.unit]),
    metadata,
  );
  grouped.set(metadata.metricFamilyName, variants);
}

async function countMetadataProgress(
  count: number,
  signal: AbortSignal,
): Promise<number> {
  const next = count + 1;
  if (next % 1_024 === 0) {
    signal.throwIfAborted();
    await yieldToEventLoop();
    signal.throwIfAborted();
  }
  return next;
}

async function orderedMetadataFamilies(
  grouped: Map<string, Map<string, MetricMetadata>>,
  limit: number,
  signal: AbortSignal,
): Promise<[string, Map<string, MetricMetadata>][]> {
  const sorted = [...grouped];
  await sortCooperatively(
    sorted,
    ([left], [right]) => left.localeCompare(right),
    () => signal.throwIfAborted(),
  );
  return limit === 0 ? sorted : sorted.slice(0, limit);
}

async function formatMetadataFamilies(
  families: readonly [string, Map<string, MetricMetadata>][],
  limitPerMetric: number,
  signal: AbortSignal,
): Promise<Record<string, { type: string; help: string; unit: string }[]>> {
  const data: Record<string, { type: string; help: string; unit: string }[]> =
    Object.create(null) as Record<
      string,
      { type: string; help: string; unit: string }[]
    >;
  let processed = 0;
  for (const [name, variants] of families) {
    const entries = await sortedMetadataVariants(
      variants,
      limitPerMetric,
      signal,
    );
    data[name] = entries;
    processed = await countMetadataProgress(processed, signal);
  }
  return data;
}

async function sortedMetadataVariants(
  variants: Map<string, MetricMetadata>,
  limit: number,
  signal: AbortSignal,
): Promise<{ type: string; help: string; unit: string }[]> {
  const sorted = [...variants.values()];
  await sortCooperatively(
    sorted,
    (left, right) =>
      left.type.localeCompare(right.type) ||
      left.help.localeCompare(right.help) ||
      left.unit.localeCompare(right.unit),
    () => signal.throwIfAborted(),
  );
  const selected = limit === 0 ? sorted : sorted.slice(0, limit);
  return selected.map(({ type, help, unit }) => ({ type, help, unit }));
}

function parseRuleQuery(
  params: URLSearchParams,
  options: PrometheusHttpServerOptions,
): RuleQuery {
  const ruleType = singleOptionalParameter(params, 'type') ?? '';
  if (ruleType !== '' && ruleType !== 'alert' && ruleType !== 'record') {
    throw badRequest('type must be alert or record');
  }
  const excludeAlertsValue = singleOptionalParameter(params, 'exclude_alerts');
  const excludeAlerts =
    excludeAlertsValue === undefined
      ? false
      : parseBooleanParameter(excludeAlertsValue, 'exclude_alerts');
  const groupLimit = parseGroupLimit(
    singleOptionalParameter(params, 'group_limit') ?? '',
  );
  const groupNextToken =
    singleOptionalParameter(params, 'group_next_token') ?? '';
  if (
    groupNextToken !== '' &&
    (!params.has('group_limit') || groupLimit === 0)
  ) {
    throw badRequest('group_next_token requires a positive group_limit');
  }
  const ruleNames = new Set(params.getAll('rule_name[]').filter(Boolean));
  const ruleGroups = new Set(params.getAll('rule_group[]').filter(Boolean));
  const files = new Set(params.getAll('file[]').filter(Boolean));
  const matchParams = new URLSearchParams();
  for (const selector of params.getAll('match[]')) {
    if (selector.trim() !== '') {
      matchParams.append('match[]', selector);
    }
  }
  const ruleMatchers = parseMatcherSets(
    matchParams,
    options.queryEngine.enableUnquotedUTF8Names,
  );
  return {
    ruleType,
    excludeAlerts,
    groupLimit,
    groupNextToken,
    ruleNames,
    ruleGroups,
    files,
    ruleMatchers,
  };
}

function parseGroupLimit(value: string): number {
  if (value === '') {
    return 0;
  }
  if (!/^[+-]?\d+$/u.test(value)) {
    throw badRequest('group_limit must be a valid number');
  }
  const parsed = BigInt(value);
  if (parsed < 0n || parsed > 2_147_483_647n) {
    throw badRequest('group_limit must be a non-negative 32-bit integer');
  }
  return Number(parsed);
}

function ruleTypeMatches(rule: RuleStatus, query: RuleQuery): boolean {
  return (
    query.ruleType === '' ||
    (query.ruleType === 'alert' && rule.type === 'alerting') ||
    (query.ruleType === 'record' && rule.type === 'recording')
  );
}

async function collectMatchingRules(
  group: RuleGroupStatus,
  query: RuleQuery,
  signal: AbortSignal,
  progress: RuleProgress,
): Promise<RuleStatus[]> {
  const matching: RuleStatus[] = [];
  for (const rule of group.rules) {
    if (
      ruleTypeMatches(rule, query) &&
      (query.ruleNames.size === 0 || query.ruleNames.has(rule.name))
    ) {
      const labels = normalizeLabels(
        Object.entries(rule.labels).map(([name, value]) => ({ name, value })),
      );
      if (
        query.ruleMatchers.some((matchers) => matchesLabels(labels, matchers))
      ) {
        matching.push(rule);
      }
    }
    await checkRuleProgress(progress, signal);
  }
  return matching;
}

async function checkRuleProgress(
  progress: RuleProgress,
  signal: AbortSignal,
): Promise<void> {
  progress.count += 1;
  if (progress.count % 1_024 === 0) {
    signal.throwIfAborted();
    await yieldToEventLoop();
    signal.throwIfAborted();
  }
}

async function serializeRule(
  rule: RuleStatus,
  excludeAlerts: boolean,
  signal: AbortSignal,
  progress: RuleProgress,
): Promise<Record<string, unknown>> {
  const responseRule: Record<string, unknown> = {
    name: rule.name,
    type: rule.type,
    health: rule.health,
    query: rule.query,
    lastEvaluation: formatRuleEvaluationTimestamp(rule.lastEvaluation),
    evaluationTime: rule.evaluationDurationSeconds,
    lastError: rule.lastError ?? '',
    ...(Object.keys(rule.labels).length > 0 ? { labels: rule.labels } : {}),
    ...(rule.type === 'alerting'
      ? {
          state: rule.state ?? 'unknown',
          annotations: rule.annotations ?? {},
          duration: (rule.forMs ?? 0) / 1_000,
          keepFiringFor: (rule.keepFiringForMs ?? 0) / 1_000,
        }
      : {}),
  };
  if (rule.type === 'alerting' && !excludeAlerts) {
    responseRule.alerts = await serializeRuleAlerts(
      rule.alerts,
      signal,
      progress,
    );
  }
  await checkRuleProgress(progress, signal);
  return responseRule;
}

async function serializeRuleAlerts(
  alerts: RuleStatus['alerts'],
  signal: AbortSignal,
  progress: RuleProgress,
): Promise<Record<string, unknown>[]> {
  const serialized: Record<string, unknown>[] = [];
  for (const alert of alerts) {
    serialized.push({
      activeAt: new Date(alert.activeAt).toISOString(),
      annotations: alert.annotations,
      labels: alert.labels,
      state: alert.state,
      value: formatPrometheusFloat(alert.value),
    });
    await checkRuleProgress(progress, signal);
  }
  return serialized;
}

function ruleGroupHealth(
  group: RuleGroupStatus,
  rules: readonly RuleStatus[],
): 'err' | 'unknown' | 'ok' {
  if (
    group.lastError !== undefined ||
    rules.some((rule) => rule.health === 'err')
  ) {
    return 'err';
  }
  if (rules.every((rule) => rule.health === 'unknown')) {
    return 'unknown';
  }
  return 'ok';
}

async function serializeRuleGroup(
  group: RuleGroupStatus,
  rules: readonly RuleStatus[],
  excludeAlerts: boolean,
  signal: AbortSignal,
  progress: RuleProgress,
): Promise<Record<string, unknown>> {
  const serializedRules: Record<string, unknown>[] = [];
  for (const rule of rules) {
    serializedRules.push(
      await serializeRule(rule, excludeAlerts, signal, progress),
    );
  }
  return {
    name: group.name,
    file: group.file,
    interval: group.intervalMs / 1_000,
    queryOffset: group.queryOffsetMs / 1_000,
    limit: group.limit,
    lastEvaluation: formatRuleEvaluationTimestamp(group.lastEvaluation),
    evaluationTime: group.evaluationDurationSeconds ?? 0,
    health: ruleGroupHealth(group, rules),
    lastError: group.lastError ?? '',
    rules: serializedRules,
  };
}

function groupMatchesFilters(
  group: RuleGroupStatus,
  query: RuleQuery,
): boolean {
  return (
    (query.ruleGroups.size === 0 || query.ruleGroups.has(group.name)) &&
    (query.files.size === 0 || query.files.has(group.file))
  );
}

async function buildRulesPage(
  options: PrometheusHttpServerOptions,
  query: RuleQuery,
  signal: AbortSignal,
): Promise<
  Readonly<{
    groups: readonly Record<string, unknown>[];
    nextGroupToken?: string;
  }>
> {
  const pageGroups: Record<string, unknown>[] = [];
  const progress: RuleProgress = { count: 0 };
  let nextGroupToken: string | undefined;
  let foundGroupStart = query.groupNextToken === '';
  const ruleManager = options.ruleManager;
  if (!ruleManager) {
    return { groups: pageGroups };
  }
  for await (const group of ruleManager.iterateGroupsAsync(signal, {
    includeAlerts: !query.excludeAlerts,
  })) {
    if (
      !foundGroupStart &&
      ruleGroupNextToken(group.file, group.name) === query.groupNextToken
    ) {
      foundGroupStart = true;
    }
    if (!foundGroupStart || !groupMatchesFilters(group, query)) {
      continue;
    }
    const matching = await collectMatchingRules(group, query, signal, progress);
    if (matching.length === 0) {
      continue;
    }
    if (query.groupLimit > 0 && pageGroups.length >= query.groupLimit) {
      nextGroupToken = ruleGroupNextToken(group.file, group.name);
      break;
    }
    pageGroups.push(
      await serializeRuleGroup(
        group,
        matching,
        query.excludeAlerts,
        signal,
        progress,
      ),
    );
  }
  if (!foundGroupStart) {
    throw badRequest(
      'group_next_token no longer matches the loaded rule groups',
    );
  }
  return {
    groups: pageGroups,
    ...(nextGroupToken === undefined ? {} : { nextGroupToken }),
  };
}

async function handleRulesRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  signal: AbortSignal,
): Promise<boolean> {
  const query = parseRuleQuery(await parameters(request, url), options);
  const page = await buildRulesPage(options, query, signal);
  await sendJsonAsync(
    response,
    200,
    statusResponse({
      groups: page.groups,
      ...(page.nextGroupToken === undefined
        ? {}
        : { groupNextToken: page.nextGroupToken }),
    }),
    signal,
  );
  return true;
}

async function handleAlertsRoute(
  options: PrometheusHttpServerOptions,
  response: ServerResponse,
  signal: AbortSignal,
): Promise<boolean> {
  const alertStatuses =
    (await options.ruleManager?.getAlertsAsync(signal)) ?? [];
  const alerts = alertStatuses.map((alert) => ({
    labels: alert.labels,
    annotations: alert.annotations,
    state: alert.state,
    activeAt: new Date(alert.activeAt).toISOString(),
    value: formatPrometheusFloat(alert.value),
  }));
  await sendJsonAsync(response, 200, statusResponse({ alerts }), signal);
  return true;
}

export async function handleMetadataAndRulesApiRoute(
  options: PrometheusHttpServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  requestSignal: AbortSignal,
): Promise<boolean> {
  if (url.pathname === '/api/v1/metadata') {
    return handleMetricMetadata(options, request, response, url, requestSignal);
  }
  if (url.pathname === '/api/v1/rules') {
    return handleRulesRoute(options, request, response, url, requestSignal);
  }
  if (url.pathname === '/api/v1/alerts') {
    return handleAlertsRoute(options, response, requestSignal);
  }
  return false;
}
