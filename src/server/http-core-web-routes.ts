import { readConsoleLibraries, readWebFile, renderPrometheusConsole, webFileContentType } from './consoles.js';
import { activeMetricMetadata, collectSearchCandidates, metricMetadataForSearchName, pageSearchCandidates, parseSearchRequest, writeSearchStream, type SearchEndpoint } from './http-search.js';
import { renderPrometheusPage } from './ui.js';
import { sendBody, sendJson, sendText, statusResponse } from './http-response.js';
import { parameters } from './http-query-utils.js';
import type { HttpCoreRequest } from './http-core-types.js';

export async function handleWebRoutes(context: HttpCoreRequest): Promise<boolean> {
  if (await handleFeatureRoute(context)) {return true;}
  if (await handleSearchRoute(context)) {return true;}
  if (handleDashboardRoute(context)) {return true;}
  if (await handleConsoleRoute(context)) {return true;}
  return handleUserAssets(context);
}

async function handleFeatureRoute(context: HttpCoreRequest): Promise<boolean> {
  const { options, url, response } = context;
  if (url.pathname !== '/api/v1/features') {return false;}
  const enabled = new Set((options.flags?.['enable-feature'] ?? '').split(',').map((feature) => feature.trim()).filter(Boolean));
  sendJson(response, 200, statusResponse({
    prometheus: { agent_mode: options.agentMode ?? false, server_mode: !(options.agentMode ?? false) },
    api: {
      admin: options.enableAdminApi ?? false,
      lifecycle: options.enableLifecycle ?? false,
      remote_write_receiver: options.enableRemoteWriteReceiver ?? false,
      query_cost: options.queryEngine.enableQueryCost,
      promql_per_step_stats: options.queryEngine.enablePerStepStats,
      promql_native_histograms_as_classic: options.queryEngine.enableNativeHistogramsAsClassic,
      search_api: options.queryEngine.enableSearchApi,
      type_and_unit_labels: options.queryEngine.enableTypeAndUnitLabels,
      otlp_native_delta_ingestion: options.enableOtlpNativeDeltaIngestion ?? false,
    },
    otlp_receiver: {
      enabled: options.enableOtlpReceiver ?? false,
      delta_conversion: enabled.has('otlp-deltatocumulative'),
      native_delta_ingestion: options.enableOtlpNativeDeltaIngestion ?? false,
    },
    promql: {
      experimental_functions: options.queryEngine.enableExperimentalFunctions,
      unquoted_utf8_names: options.queryEngine.enableUnquotedUTF8Names,
      binop_fill_modifiers: options.queryEngine.enablePromQLBinopFillModifiers,
      delayed_name_removal: options.queryEngine.enableDelayedNameRemoval,
      native_histograms_as_classic: options.queryEngine.enableNativeHistogramsAsClassic,
      use_start_timestamps: options.queryEngine.useStartTimestamps,
    },
    rules: {
      concurrent_rule_eval: options.enableConcurrentRuleEval ?? false,
      recording_rule_metadata: true,
      auto_recording_metadata: options.ruleManager?.autoRecordingMetadata ?? false,
      type_and_unit_labels: options.enableTypeAndUnitLabels ?? false,
    },
    scrape: {
      metadata_relabeling: options.enableMetadataRelabeling ?? false,
      type_and_unit_labels: options.enableTypeAndUnitLabels ?? false,
      start_timestamp_synthesis: options.enableStartTimestampSynthesis ?? false,
      openmetrics2: options.enableOpenMetrics2 ?? false,
      zstd: enabled.has('zstd-scrape'),
    },
    tsdb: {
      exemplar_storage: options.enableExemplarStorage ?? false,
      memory_snapshot_on_shutdown: !(options.agentMode ?? false) && enabled.has('memory-snapshot-on-shutdown'),
      start_timestamp_storage: enabled.has('st-storage'),
      created_timestamp_zero_ingestion: enabled.has('created-timestamp-zero-ingestion'),
    },
  }));
  return true;
}

async function handleSearchRoute(context: HttpCoreRequest): Promise<boolean> {
  const { options, request, response, url } = context;
  const match = url.pathname.match(/^\/api\/v1\/search\/(metric_names|label_names|label_values)$/u);
  if (!match?.[1]) {return false;}
  if (!options.queryEngine.enableSearchApi) {
    sendJson(response, 404, { status: 'error', errorType: 'not_found', error: `Unknown endpoint ${url.pathname}` });
    return true;
  }
  const endpoint = match[1] as SearchEndpoint;
  const params = await parameters(request, url, true);
  const searchRequest = parseSearchRequest(
    params,
    endpoint,
    options.webSearchMaxLimit ?? 10_000,
    options.queryEngine.enableUnquotedUTF8Names,
  );
  const candidates = collectSearchCandidates(options.database, endpoint, searchRequest);
  const page = pageSearchCandidates(candidates, searchRequest);
  const warnings = (options.remoteReadManager?.getMetrics().endpoints ?? options.config.remoteReadConfigs.length) > 0
    ? ['Search results include local TSDB data only; configured remote-read backends do not support indexed search.']
    : [];
  const metadata = searchRequest.includeMetadata ? activeMetricMetadata(options.scrapeManager) : undefined;
  await writeSearchStream(response, endpoint, searchRequest, page, warnings, (candidate) => {
    const score = searchRequest.includeScore ? { score: candidate.score } : {};
    if (endpoint === 'metric_names') {
      const entry = metadata ? metricMetadataForSearchName(candidate.value, metadata) : undefined;
      return {
        name: candidate.value,
        ...score,
        ...(entry ? { type: entry.type, ...(entry.help ? { help: entry.help } : {}), ...(entry.unit ? { unit: entry.unit } : {}) } : {}),
      };
    }
    if (endpoint === 'label_names') {return { name: candidate.value, ...score };}
    return { value: candidate.value, ...score };
  });
  return true;
}

function handleDashboardRoute(context: HttpCoreRequest): boolean {
  const { options, request, response, url, routePrefix } = context;
  const paths = ['/', '/query', '/graph', '/targets', '/alerts', '/rules', '/status'];
  if (request.method !== 'GET' || !paths.includes(url.pathname)) {return false;}
  sendText(response, 200, renderPrometheusPage(options.agentMode ?? false, routePrefix), 'text/html; charset=utf-8');
  return true;
}

async function handleConsoleRoute(context: HttpCoreRequest): Promise<boolean> {
  const { options, request, response, url } = context;
  if (url.pathname !== '/consoles' && !url.pathname.startsWith('/consoles/')) {return false;}
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('allow', 'GET, HEAD');
    sendText(response, 405, 'Method not allowed\n');
    return true;
  }
  const requestPath = url.pathname.slice('/consoles'.length).replace(/^\/+/, '');
  const consoleFile = await readWebFile(options.consoleTemplatesPath ?? 'consoles', requestPath, true);
  if (!consoleFile) {sendText(response, 404, 'Console template not found\n'); return true;}
  const decodedPath = decodeURIComponent(requestPath);
  const rawParams = Object.create(null) as Record<string, string[]>;
  const params = Object.create(null) as Record<string, string>;
  for (const [name, value] of url.searchParams) {
    if (!Object.hasOwn(rawParams, name)) {rawParams[name] = []; params[name] = value;}
    rawParams[name]!.push(value);
  }
  const html = await renderPrometheusConsole(
    consoleFile.bytes.toString('utf8'),
    await readConsoleLibraries(options.consoleLibrariesPath ?? 'console_libraries'),
    {
      Path: decodedPath.replace(/^\/+|\/+$/gu, ''),
      Params: params,
      RawParams: rawParams,
      ExternalLabels: options.config.externalLabels,
      ExternalURL: options.externalUrl ?? '',
    },
    Date.now(),
    options.queryEngine,
    context.requestSignal,
  );
  sendBody(response, 200, html, 'text/html; charset=utf-8', request.method);
  return true;
}

async function handleUserAssets(context: HttpCoreRequest): Promise<boolean> {
  const { options, request, response, url } = context;
  if (url.pathname !== '/user' && !url.pathname.startsWith('/user/')) {return false;}
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('allow', 'GET, HEAD');
    sendText(response, 405, 'Method not allowed\n');
    return true;
  }
  await serveUserAsset(options.userAssetsPath, url.pathname, request.method!, response);
  return true;
}

async function serveUserAsset(
  basePath: string | undefined,
  pathname: string,
  method: string,
  response: import('node:http').ServerResponse,
): Promise<void> {
  const requestPath = pathname.slice('/user/'.length);
  const asset = basePath ? await readWebFile(basePath, requestPath) : undefined;
  if (!asset) {sendText(response, 404, 'User asset not found\n'); return;}
  sendBody(response, 200, asset.bytes, webFileContentType(asset.path), method);
}
