import { labelsFingerprint, type MetricMetadata } from '../model/index.js';
import type { Exemplar } from '../model/exemplar.js';
import {
  collectFederationExemplars,
  parseFederationMatcherSets,
  renderFederationResponse,
} from '../exposition/federation.js';
import { parameters } from './http-query-utils.js';
import { requestQueryContext } from './http-secured-server.js';
import type { TimeSeriesDatabase } from '../tsdb/database.js';
import type { HttpCoreRequest } from './http-core-types.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { parseHttpInput } from './http-errors.js';

export async function handleFederationRoute(
  context: HttpCoreRequest,
): Promise<boolean> {
  const { options, request, response, url, requestSignal } = context;
  if (url.pathname !== '/federate') {
    return false;
  }
  const params = await parameters(request, url);
  const matcherSets = parseHttpInput(() =>
    parseFederationMatcherSets(
      params,
      options.queryEngine.enableUnquotedUTF8Names,
    ),
  );
  const timestamp = Date.now();
  const lookbackMs = options.queryEngine.lookbackDeltaMs;
  const range = { start: timestamp - lookbackMs, end: timestamp };
  const sampleStart = Math.max(Number.MIN_SAFE_INTEGER, range.start);
  const queryContext = requestQueryContext(requestSignal);
  const prepared = await options.database.prepareQuery(
    matcherSets.map((matchers) => ({
      start: sampleStart,
      end: range.end,
      matchers,
    })),
    queryContext,
  );
  const selected = new Map<
    string,
    ReturnType<TimeSeriesDatabase['selectInstant']>[number]
  >();
  const selectedExemplars: Exemplar[] = [];
  for (const matchers of matcherSets) {
    await selectFederationSamples(
      prepared,
      matchers,
      timestamp,
      lookbackMs,
      queryContext,
      selected,
    );
    await collectFederationSeriesExemplars(
      options.database,
      matchers,
      range,
      queryContext,
      selectedExemplars,
    );
  }
  const samples = [...selected.values()];
  const metadata = options.enableOpenMetrics2
    ? await readFederationMetadata(options.database, samples)
    : [];
  const payload = renderFederationResponse(
    samples,
    collectFederationExemplars(selectedExemplars),
    options.config.externalLabels,
    request.headers.accept,
    options.enableOpenMetrics2 ?? false,
    metadata,
  );
  response.writeHead(200, {
    'content-type': payload.contentType,
    vary: 'Accept',
  });
  response.end(payload.body);
  return true;
}

async function selectFederationSamples(
  prepared: Awaited<ReturnType<TimeSeriesDatabase['prepareQuery']>>,
  matchers: Parameters<TimeSeriesDatabase['selectInstant']>[0],
  timestamp: number,
  lookbackMs: number,
  context: ReturnType<typeof requestQueryContext>,
  selected: Map<
    string,
    ReturnType<TimeSeriesDatabase['selectInstant']>[number]
  >,
): Promise<void> {
  if (prepared.iterateInstant) {
    for await (const sample of prepared.iterateInstant(
      matchers,
      timestamp,
      lookbackMs,
      context,
    )) {
      selected.set(labelsFingerprint(sample.labels), sample);
    }
    return;
  }
  for (const sample of prepared.selectInstant(
    matchers,
    timestamp,
    lookbackMs,
    context,
  )) {
    selected.set(labelsFingerprint(sample.labels), sample);
  }
}

async function collectFederationSeriesExemplars(
  database: TimeSeriesDatabase,
  matchers: Parameters<TimeSeriesDatabase['selectInstant']>[0],
  range: Readonly<{ start: number; end: number }>,
  context: ReturnType<typeof requestQueryContext>,
  exemplars: Exemplar[],
): Promise<void> {
  const selected = await database.selectExemplarsAsync(
    matchers,
    range,
    context,
  );
  for (const exemplar of selected) {
    exemplars.push(exemplar);
    if (exemplars.length % 4_096 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
}

async function readFederationMetadata(
  database: TimeSeriesDatabase,
  samples: readonly ReturnType<TimeSeriesDatabase['selectInstant']>[number][],
): Promise<readonly MetricMetadata[]> {
  const metricNames = new Set(
    samples
      .map(
        (sample) =>
          sample.labels.find(({ name }) => name === '__name__')?.value,
      )
      .filter((name): name is string => name !== undefined),
  );
  for (const name of Array.from(metricNames)) {
    if (name.endsWith('_total')) {
      metricNames.add(name.slice(0, -'_total'.length));
    }
  }
  return database.metricMetadata({ metricNames: [...metricNames] });
}
