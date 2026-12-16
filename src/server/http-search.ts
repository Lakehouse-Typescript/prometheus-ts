import type { ServerResponse } from 'node:http';
import type { LabelMatcher, MetricMetadata } from '../model/index.js';
import type { TimeSeriesDatabase } from '../tsdb/database.js';
import type { ScrapeManager } from '../scrape/manager.js';
import { badRequest, parseHttpTimestamp } from './http-errors.js';
import { parseMatcherSets, parseBooleanParameter } from './http-query-utils.js';
import {
  parseSearchExpression,
  scoreSearchExpression,
  scoreSearchValue,
  type SearchBooleanExpression,
  type SearchFuzzAlgorithm,
  type SearchMatchOptions,
} from './search.js';

export type SearchEndpoint = 'metric_names' | 'label_names' | 'label_values';
type SearchCursor = Readonly<{ value: string; score?: number }>;
type SearchCandidate = Readonly<{ value: string; score: number }>;
type SearchRequest = Readonly<{
  parameters: URLSearchParams;
  matcherSets: readonly (readonly LabelMatcher[])[];
  start: number;
  end: number;
  limit: number;
  batchSize: number;
  sortBy: 'alpha' | 'score';
  sortDir: 'asc' | 'dsc';
  includeScore: boolean;
  includeMetadata: boolean;
  labelName?: string;
  searches: readonly string[];
  expression?: SearchBooleanExpression;
  matchOptions: SearchMatchOptions;
  cursor?: SearchCursor;
}>;

type SearchCursorPayload = Readonly<{
  version: 1;
  endpoint: SearchEndpoint;
  parameters: readonly (readonly [string, string])[];
  after: SearchCursor;
}>;

const validSearchAlgorithms = new Set<SearchFuzzAlgorithm>([
  'subsequence',
  'jarowinkler',
  'substring',
  'substring_left',
]);

function parseSearchCursor(
  input: URLSearchParams,
  endpoint: SearchEndpoint,
): Readonly<{ parameters: URLSearchParams; cursor?: SearchCursor }> {
  if (!input.has('cursor')) {
    return { parameters: input };
  }
  validateCursorParameterSet(input);
  const encoded = input.get('cursor')!;
  if (
    encoded.length === 0 ||
    encoded.length > 16_384 ||
    !/^[A-Za-z0-9_-]+$/u.test(encoded)
  ) {
    throw badRequest('cursor is invalid or exceeds the 16384-character limit');
  }
  const payload = decodeAndValidateSearchCursor(encoded, endpoint);
  const after = parseSearchCursorPosition(payload.after);
  const parameters = parseSearchCursorParameters(payload.parameters);
  return {
    parameters: new URLSearchParams(parameters),
    cursor: Object.freeze({
      value: after.value,
      ...(after.score === undefined ? {} : { score: after.score }),
    }),
  };
}

function validateCursorParameterSet(input: URLSearchParams): void {
  if (
    [...input.keys()].some((key) => key !== 'cursor') ||
    input.getAll('cursor').length !== 1
  ) {
    throw badRequest('cursor must be the only search parameter');
  }
}

function decodeAndValidateSearchCursor(
  encoded: string,
  endpoint: SearchEndpoint,
): SearchCursorPayload {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('cursor is invalid');
  }
  if (!isObjectRecord(value)) {
    throw badRequest('cursor is invalid');
  }
  const payload = value as Record<string, unknown>;
  if (
    payload.version !== 1 ||
    payload.endpoint !== endpoint ||
    !Array.isArray(payload.parameters)
  ) {
    throw badRequest('cursor does not belong to this search endpoint');
  }
  return payload as unknown as SearchCursorPayload;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSearchCursorPosition(value: unknown): SearchCursor {
  if (!isObjectRecord(value)) {
    throw badRequest('cursor is invalid');
  }
  const score = value.score;
  if (
    typeof value.value !== 'string' ||
    (score !== undefined &&
      (typeof score !== 'number' || !Number.isFinite(score)))
  ) {
    throw badRequest('cursor is invalid');
  }
  if (value.value === '') {
    throw badRequest('cursor cannot resume after an empty value');
  }
  if (Buffer.from(value.value, 'utf8').toString('utf8') !== value.value) {
    throw badRequest('cursor contains text that is not valid UTF-8');
  }
  return {
    value: value.value,
    ...(typeof score === 'number' ? { score } : {}),
  };
}

function parseSearchCursorParameters(
  value: readonly (readonly [string, string])[],
): [string, string][] {
  const entries: [string, string][] = [];
  for (const entry of value) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      typeof entry[1] !== 'string'
    ) {
      throw badRequest('cursor is invalid');
    }
    if (
      entry[0] === 'cursor' ||
      Buffer.from(entry[1], 'utf8').toString('utf8') !== entry[1]
    ) {
      throw badRequest('cursor contains invalid search parameters');
    }
    entries.push([entry[0], entry[1]]);
  }
  return entries;
}

type ParsedSearchTerms = Readonly<{
  searches: readonly string[];
  expression?: SearchBooleanExpression;
}>;

type SearchFuzzOptions = Readonly<{
  fuzzThreshold: number;
  algorithm: SearchFuzzAlgorithm;
  caseSensitive: boolean;
  matchOptions: SearchMatchOptions;
}>;

type SearchSortOptions = Readonly<{
  sortBy: 'alpha' | 'score';
  sortDir: 'asc' | 'dsc';
}>;

export function parseSearchRequest(
  input: URLSearchParams,
  endpoint: SearchEndpoint,
  maxLimit: number,
  allowUnquotedUTF8Names: boolean,
): SearchRequest {
  if (!Number.isSafeInteger(maxLimit) || maxLimit < 0) {
    throw badRequest(
      'web.search.max-limit must be a non-negative safe integer',
    );
  }
  const restored = parseSearchCursor(input, endpoint);
  const parameters = restored.parameters;
  const { start, end } = parseSearchDateRange(parameters);
  const terms = parseSearchTerms(parameters);
  const fuzz = parseSearchFuzzOptions(parameters);
  const includeScore = readOptionalBoolean(parameters, 'include_score', false);
  const includeMetadata =
    endpoint === 'metric_names'
      ? readOptionalBoolean(parameters, 'include_metadata', false)
      : false;
  const sorting = parseSearchSortOptions(parameters);
  validateSearchSortCursor(sorting, terms, restored.cursor);
  const { limit, batchSize } = parseSearchPagination(parameters, maxLimit);
  const labelName = readSearchLabelName(parameters, endpoint);
  return Object.freeze({
    parameters,
    matcherSets: parseMatcherSets(parameters, allowUnquotedUTF8Names),
    start,
    end,
    limit,
    batchSize,
    sortBy: sorting.sortBy,
    sortDir: sorting.sortDir,
    includeScore,
    includeMetadata,
    ...(labelName === undefined ? {} : { labelName }),
    searches: terms.searches,
    ...(terms.expression === undefined ? {} : { expression: terms.expression }),
    matchOptions: fuzz.matchOptions,
    ...(restored.cursor === undefined ? {} : { cursor: restored.cursor }),
  });
}

function parseSearchDateRange(
  parameters: URLSearchParams,
): Readonly<{ start: number; end: number }> {
  const now = Date.now();
  const startText = parameters.get('start');
  const endText = parameters.get('end');
  const start = startText
    ? parseHttpTimestamp(startText, now - 60 * 60_000)
    : now - 60 * 60_000;
  const end = endText ? parseHttpTimestamp(endText, now) : now;
  if (end < start) {
    throw badRequest('end timestamp must not be before start timestamp');
  }
  return { start, end };
}

function parseSearchTerms(parameters: URLSearchParams): ParsedSearchTerms {
  const searches = parameters.getAll('search[]');
  if (searches.length > 32) {
    throw badRequest(
      `too many search[] terms: got ${searches.length}, maximum is 32`,
    );
  }
  const expressionText = parameters.get('search_expr');
  if (expressionText && searches.some((search) => search !== '')) {
    throw badRequest('search_expr cannot be used together with search[]');
  }
  const expression = expressionText
    ? parseSearchExpression(expressionText)
    : undefined;
  return { searches, ...(expression === undefined ? {} : { expression }) };
}

function parseSearchFuzzOptions(
  parameters: URLSearchParams,
): SearchFuzzOptions {
  const fuzzThreshold = parseFuzzThreshold(
    parameters.get('fuzz_threshold') ?? '',
  );
  const algorithm = parseFuzzAlgorithm(parameters.get('fuzz_alg') ?? '');
  const caseSensitive = readOptionalBoolean(parameters, 'case_sensitive', true);
  const matchOptions = Object.freeze({
    searches: parameters.getAll('search[]'),
    fuzzThreshold,
    fuzzAlgorithm: algorithm,
    caseSensitive,
  });
  return { fuzzThreshold, algorithm, caseSensitive, matchOptions };
}

function parseFuzzThreshold(text: string): number {
  if (text === '') {
    return 0;
  }
  if (!/^\d+$/u.test(text)) {
    throw badRequest('fuzz_threshold must be an integer from 0 to 100');
  }
  const threshold = Number(text);
  if (!Number.isSafeInteger(threshold) || threshold > 100) {
    throw badRequest('fuzz_threshold must be an integer from 0 to 100');
  }
  return threshold;
}

function parseFuzzAlgorithm(text: string): SearchFuzzAlgorithm {
  const algorithm = text === '' ? 'subsequence' : (text as SearchFuzzAlgorithm);
  if (!validSearchAlgorithms.has(algorithm)) {
    throw badRequest(
      'unsupported fuzz_alg ' +
        `${JSON.stringify(text)}` +
        ': choose subsequence, jarowinkler, ' +
        'substring, or substring_left',
    );
  }
  return algorithm;
}

function readOptionalBoolean(
  parameters: URLSearchParams,
  name: string,
  fallback: boolean,
): boolean {
  return parameters.has(name)
    ? parseBooleanParameter(parameters.get(name)!, name)
    : fallback;
}

function parseSearchSortOptions(
  parameters: URLSearchParams,
): SearchSortOptions {
  const sortByText = parameters.get('sort_by') ?? '';
  if (sortByText !== '' && sortByText !== 'alpha' && sortByText !== 'score') {
    throw badRequest(
      `invalid sort_by ${JSON.stringify(sortByText)}: choose alpha or score`,
    );
  }
  const sortDirText = parameters.get('sort_dir') ?? '';
  validateSearchSortDirection(sortByText, sortDirText);
  return {
    sortBy: sortByText === 'score' ? 'score' : 'alpha',
    sortDir: sortDirText === 'dsc' ? 'dsc' : 'asc',
  };
}

function validateSearchSortDirection(sortBy: string, sortDir: string): void {
  if (sortDir !== '' && sortBy === '') {
    throw badRequest('sort_dir is only valid when sort_by is set');
  }
  if (sortDir !== '' && sortBy === 'score') {
    throw badRequest('sort_dir is not supported for sort_by=score');
  }
  if (sortDir !== '' && sortDir !== 'asc' && sortDir !== 'dsc') {
    throw badRequest(
      `invalid sort_dir ${JSON.stringify(sortDir)}: choose asc or dsc`,
    );
  }
}

function validateSearchSortCursor(
  sorting: SearchSortOptions,
  terms: ParsedSearchTerms,
  cursor: SearchCursor | undefined,
): void {
  if (
    sorting.sortBy === 'score' &&
    !terms.expression &&
    terms.searches.every((search) => search === '')
  ) {
    throw badRequest('sort_by=score requires search[] or search_expr');
  }
  if (cursor && (sorting.sortBy === 'score') !== (cursor.score !== undefined)) {
    throw badRequest('cursor score does not match the search sort mode');
  }
  if (cursor?.score !== undefined && (cursor.score < 0 || cursor.score > 1)) {
    throw badRequest('cursor score must be between 0 and 1');
  }
}

function parseSearchPagination(
  parameters: URLSearchParams,
  maxLimit: number,
): Readonly<{ limit: number; batchSize: number }> {
  const limit = parseSearchLimit(parameters.get('limit') ?? '', maxLimit);
  const batchSize = parseSearchBatchSize(
    parameters.get('batch_size') ?? '',
    limit,
  );
  return { limit, batchSize };
}

function parseSearchLimit(text: string, maxLimit: number): number {
  const defaultLimit = maxLimit > 0 ? Math.min(100, maxLimit) : 100;
  if (text === '') {
    return defaultLimit;
  }
  if (!/^\d+$/u.test(text)) {
    throw badRequest('limit must be a positive integer');
  }
  const limit = Number(text);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw badRequest('limit must be a positive integer');
  }
  if (maxLimit > 0 && limit > maxLimit) {
    throw badRequest(
      'limit ' +
        `${limit}` +
        ' exceeds the configured maximum (' +
        `${maxLimit}` +
        ', see --web.search.max-limit)',
    );
  }
  return limit;
}

function parseSearchBatchSize(text: string, limit: number): number {
  if (text === '') {
    return Math.min(100, limit);
  }
  if (!/^\d+$/u.test(text)) {
    throw badRequest('batch_size must be a positive integer');
  }
  const batchSize = Number(text);
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw badRequest('batch_size must be a positive integer');
  }
  return Math.min(batchSize, 1_000, limit);
}

function readSearchLabelName(
  parameters: URLSearchParams,
  endpoint: SearchEndpoint,
): string | undefined {
  if (endpoint !== 'label_values') {
    return undefined;
  }
  const labelName = parameters.get('label') ?? '';
  if (!labelName) {
    throw badRequest('missing required parameter "label"');
  }
  return labelName;
}

function compareSearchStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function compareSearchCandidates(
  left: SearchCandidate,
  right: SearchCandidate,
  sortBy: SearchRequest['sortBy'],
  sortDir: SearchRequest['sortDir'],
): number {
  if (sortBy === 'score' && left.score !== right.score) {
    return right.score - left.score;
  }
  const alpha = compareSearchStrings(left.value, right.value);
  return sortBy === 'alpha' && sortDir === 'dsc' ? -alpha : alpha;
}

export function collectSearchCandidates(
  database: TimeSeriesDatabase,
  endpoint: SearchEndpoint,
  request: SearchRequest,
): readonly SearchCandidate[] {
  const range = { start: request.start, end: request.end };
  const values =
    endpoint === 'label_names'
      ? database.iterateSearchLabelNames(request.matcherSets, range)
      : database.iterateSearchLabelValues(
          endpoint === 'metric_names' ? '__name__' : request.labelName!,
          request.matcherSets,
          range,
        );
  const after = request.cursor
    ? { value: request.cursor.value, score: request.cursor.score ?? 0 }
    : undefined;
  const capacity =
    request.limit < Number.MAX_SAFE_INTEGER ? request.limit + 1 : request.limit;
  const best: SearchCandidate[] = [];
  const compare = (left: SearchCandidate, right: SearchCandidate): number =>
    compareSearchCandidates(left, right, request.sortBy, request.sortDir);
  const siftDown = (index: number): void => {
    while (true) {
      const left = index * 2 + 1;
      if (left >= best.length) {
        return;
      }
      const right = left + 1;
      const worseChild =
        right < best.length && compare(best[right]!, best[left]!) > 0
          ? right
          : left;
      if (compare(best[index]!, best[worseChild]!) >= 0) {
        return;
      }
      [best[index], best[worseChild]] = [best[worseChild]!, best[index]!];
      index = worseChild;
    }
  };
  for (const value of values) {
    const score = request.expression
      ? scoreSearchExpression(value, request.expression, request.matchOptions)
      : scoreSearchValue(value, request.matchOptions);
    if (score === undefined) {
      continue;
    }
    const candidate = { value, score };
    if (after && compare(candidate, after) <= 0) {
      continue;
    }
    if (best.length < capacity) {
      best.push(candidate);
      let index = best.length - 1;
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2);
        if (compare(best[parent]!, best[index]!) >= 0) {
          break;
        }
        [best[parent], best[index]] = [best[index]!, best[parent]!];
        index = parent;
      }
    } else if (capacity > 0 && compare(candidate, best[0]!) < 0) {
      best[0] = candidate;
      siftDown(0);
    }
  }
  return best.sort(compare);
}

export function pageSearchCandidates(
  candidates: readonly SearchCandidate[],
  request: SearchRequest,
): Readonly<{ results: readonly SearchCandidate[]; hasMore: boolean }> {
  return Object.freeze({
    results: Object.freeze(candidates.slice(0, request.limit)),
    hasMore: candidates.length > request.limit,
  });
}

function encodeSearchCursor(
  endpoint: SearchEndpoint,
  request: SearchRequest,
  after: SearchCandidate,
): string | undefined {
  if (
    after.value === '' ||
    Buffer.from(after.value, 'utf8').toString('utf8') !== after.value
  ) {
    return undefined;
  }
  const parameters = new URLSearchParams(request.parameters);
  parameters.set('start', String(request.start / 1_000));
  parameters.set('end', String(request.end / 1_000));
  const payload: SearchCursorPayload = {
    version: 1,
    endpoint,
    parameters: [...parameters.entries()],
    after: Object.freeze({
      value: after.value,
      ...(request.sortBy === 'score' ? { score: after.score } : {}),
    }),
  };
  const cursor = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  return cursor.length <= 16_384 ? cursor : undefined;
}

export async function writeSearchStream<T extends object>(
  response: ServerResponse,
  endpoint: SearchEndpoint,
  request: SearchRequest,
  page: Readonly<{ results: readonly SearchCandidate[]; hasMore: boolean }>,
  warnings: readonly string[],
  render: (candidate: SearchCandidate) => T,
): Promise<void> {
  response.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.flushHeaders();
  const writeLine = async (value: unknown): Promise<void> => {
    if (response.destroyed) {
      return;
    }
    if (response.write(`${JSON.stringify(value)}\n`)) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        response.removeListener('drain', onDrain);
        response.removeListener('close', onClose);
        response.removeListener('error', onError);
      };
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onClose = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      response.once('drain', onDrain);
      response.once('close', onClose);
      response.once('error', onError);
      if (response.destroyed) {
        onClose();
      }
    });
  };
  try {
    if (page.results.length === 0) {
      await writeLine({
        results: [],
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    } else {
      for (
        let index = 0;
        index < page.results.length;
        index += request.batchSize
      ) {
        const batch = page.results
          .slice(index, index + request.batchSize)
          .map(render);
        await writeLine({
          results: batch,
          ...(index === 0 && warnings.length > 0 ? { warnings } : {}),
        });
        if (response.destroyed) {
          return;
        }
      }
    }

    const trailerWarnings: string[] = [];
    const trailer: {
      status: 'success';
      has_more: boolean;
      returned: number;
      next_cursor?: string;
      warnings?: readonly string[];
    } = {
      status: 'success',
      has_more: page.hasMore,
      returned: page.results.length,
    };
    if (page.hasMore) {
      const last = page.results.at(-1)!;
      const cursor = encodeSearchCursor(endpoint, request, last);
      if (cursor) {
        trailer.next_cursor = cursor;
      } else {
        trailerWarnings.push(
          last.value === ''
            ? 'A next_cursor could not be created ' +
                'because the last result is empty.'
            : 'A next_cursor could not be created ' +
                'because it exceeds the 16384-character ' +
                'limit or contains invalid text.',
        );
      }
    }
    if (trailerWarnings.length > 0) {
      trailer.warnings = trailerWarnings;
    }
    await writeLine(trailer);
    if (!response.destroyed) {
      response.end();
    }
  } catch {
    response.destroy();
  }
}

const searchMetadataCache = new WeakMap<
  ScrapeManager,
  Readonly<{
    createdAt: number;
    metadata: ReadonlyMap<string, readonly MetricMetadata[]>;
  }>
>();

export function activeMetricMetadata(
  scrapeManager: ScrapeManager,
): ReadonlyMap<string, readonly MetricMetadata[]> {
  const now = Date.now();
  const cached = searchMetadataCache.get(scrapeManager);
  if (cached && now - cached.createdAt < 5_000) {
    return cached.metadata;
  }
  const metadata = new Map<string, MetricMetadata[]>();
  for (const target of scrapeManager.getTargetMetadata()) {
    for (const entry of target.metadata) {
      const family = metadata.get(entry.metricFamilyName) ?? [];
      if (!family.some((existing) => existing.type === entry.type)) {
        family.push(entry);
      }
      metadata.set(entry.metricFamilyName, family);
    }
  }
  const immutable = new Map(
    [...metadata].map(
      ([name, entries]) => [name, Object.freeze([...entries])] as const,
    ),
  );
  searchMetadataCache.set(
    scrapeManager,
    Object.freeze({ createdAt: now, metadata: immutable }),
  );
  return immutable;
}

export function metricMetadataForSearchName(
  metricName: string,
  metadata: ReadonlyMap<string, readonly MetricMetadata[]>,
): MetricMetadata | undefined {
  const exact = metadata.get(metricName)?.[0];
  if (exact) {
    return exact;
  }
  const suffixes: readonly Readonly<{
    suffix: string;
    types: readonly MetricMetadata['type'][];
  }>[] = [
    { suffix: '_bucket', types: ['histogram', 'gaugehistogram'] },
    { suffix: '_gsum', types: ['gaugehistogram'] },
    { suffix: '_gcount', types: ['gaugehistogram'] },
    { suffix: '_total', types: ['counter'] },
    { suffix: '_sum', types: ['histogram', 'gaugehistogram', 'summary'] },
    { suffix: '_count', types: ['histogram', 'gaugehistogram', 'summary'] },
    { suffix: '_info', types: ['info'] },
  ];
  for (const { suffix, types } of suffixes) {
    if (!metricName.endsWith(suffix)) {
      continue;
    }
    const familyName = metricName.slice(0, -suffix.length);
    if (
      (suffix === '_total' && familyName.endsWith('_total')) ||
      (suffix === '_info' && familyName.endsWith('_info'))
    ) {
      continue;
    }
    const family = metadata
      .get(familyName)
      ?.find((entry) => types.includes(entry.type));
    if (family) {
      return family;
    }
  }
  return undefined;
}
