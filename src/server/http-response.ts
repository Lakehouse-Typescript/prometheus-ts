import { constants as http2Constants } from 'node:http2';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest } from 'node:http2';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { types } from 'node:util';
import type { StatusNotifications } from './notifications.js';

const httpMetricHandlers = new Set([
  '/',
  '/-/',
  '/-/healthy',
  '/-/ready',
  '/-/reload',
  '/-/quit',
  '/alerts',
  '/api/v1',
  '/api/v1/admin/tsdb/clean_tombstones',
  '/api/v1/admin/tsdb/delete_series',
  '/api/v1/admin/tsdb/snapshot',
  '/api/v1/alertmanagers',
  '/api/v1/alerts',
  '/api/v1/features',
  '/api/v1/format_query',
  '/api/v1/labels',
  '/api/v1/metadata',
  '/api/v1/notifications',
  '/api/v1/notifications/live',
  '/api/v1/openapi.yaml',
  '/api/v1/otlp/v1/metrics',
  '/api/v1/parse_query',
  '/api/v1/query',
  '/api/v1/query_cost',
  '/api/v1/query_exemplars',
  '/api/v1/query_range',
  '/api/v1/query_range_cost',
  '/api/v1/read',
  '/api/v1/rules',
  '/api/v1/scrape_pools',
  '/api/v1/scrape_pools/config',
  '/api/v1/series',
  '/api/v1/status/buildinfo',
  '/api/v1/status/config',
  '/api/v1/status/flags',
  '/api/v1/status/runtimeinfo',
  '/api/v1/status/self_metrics',
  '/api/v1/status/tsdb',
  '/api/v1/status/tsdb/blocks',
  '/api/v1/status/walreplay',
  '/api/v1/targets',
  '/api/v1/targets/metadata',
  '/api/v1/targets/relabel_steps',
  '/api/v1/write',
  '/federate',
  '/graph',
  '/metrics',
  '/query',
  '/rules',
  '/status',
  '/targets',
]);

export function statusResponse<T>(
  data: T,
  warnings: readonly string[] = [],
  infos: readonly string[] = [],
): Readonly<{
  status: 'success';
  data: T;
  warnings?: readonly string[];
  infos?: readonly string[];
}> {
  return {
    status: 'success',
    data,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(infos.length > 0 ? { infos } : {}),
  };
}

export function formatRuleEvaluationTimestamp(
  timestamp: number | undefined,
): string {
  return timestamp === undefined
    ? '0001-01-01T00:00:00Z'
    : new Date(timestamp).toISOString();
}

export function httpMetricHandler(
  path: string,
  outsideRoutePrefix: boolean,
): string {
  if (outsideRoutePrefix) {
    return 'unknown';
  }
  if (/^\/api\/v1\/label\/[^/]+\/values$/u.test(path)) {
    return '/api/v1/label/:name/values';
  }
  if (path === '/consoles' || path.startsWith('/consoles/')) {
    return '/consoles/*';
  }
  if (path === '/user' || path.startsWith('/user/')) {
    return '/user/*';
  }
  if (
    /^\/api\/v1\/search\/(?:metric_names|label_names|label_values)$/u.test(path)
  ) {
    return path;
  }
  return httpMetricHandlers.has(path) ? path : 'unknown';
}

export function errorResponse(
  error: unknown,
  errorType = 'bad_data',
): Readonly<{
  status: 'error';
  errorType: string;
  error: string;
}> {
  return {
    status: 'error',
    errorType,
    error: error instanceof Error ? error.message : String(error),
  };
}

export function ruleGroupNextToken(file: string, group: string): string {
  return createHash('sha256').update(`${file};${group}`).digest('hex');
}

export function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const text = JSON.stringify(body);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  response.end(text);
}

// Internal encoders can emit a single JSON value incrementally. Keep the
// surrounding envelope, backpressure and connection handling in one writer.
export class StreamedJson {
  constructor(readonly chunks: AsyncIterable<string>) {}

  async *parts(): AsyncGenerator<string> {
    for await (const chunk of this.chunks) {
      // A single label or histogram may exceed the ordinary batch size.
      let start = 0;
      while (start + 32_768 < chunk.length) {
        let end = start + 32_768;
        const last = chunk.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) {end -= 1;}
        yield chunk.slice(start, end);
        start = end;
      }
      yield chunk.slice(start);
    }
  }
}

export function streamJsonArray<T>(
  items: readonly T[],
  convert: (item: T) => unknown,
  length = items.length,
): StreamedJson {
  async function* encode(): AsyncGenerator<string> {
    let text = '[';
    for (let index = 0; index < length; index += 1) {
      const value = convert(items[index]!);
      if (index > 0) {text += ',';}
      const item = value instanceof Promise ? await value : value;
      text += JSON.stringify(item) ?? 'null';
      if (text.length >= 32_768 || (index + 1) % 1_024 === 0) {
        yield text;
        text = '';
      }
    }
    yield text + ']';
  }
  return new StreamedJson(encode());
}

type JsonSerializeTask =
  | Readonly<{ kind: 'value'; value: unknown }>
  | Readonly<{ kind: 'text'; value: string }>
  | Readonly<{ kind: 'jsonString'; value: string; index: number }>
  | Readonly<{
      kind: 'array';
      value: readonly unknown[];
      index: number;
      length: number;
    }>
  | Readonly<{
      kind: 'object';
      value: Record<string, unknown>;
      keys: readonly string[];
      index: number;
      emitted: number;
    }>;

function jsonValueAfterToJSON(value: unknown, key: string): unknown {
  const valueType = typeof value;
  if (
    value === null ||
    (valueType !== 'object' &&
      valueType !== 'function' &&
      valueType !== 'bigint')
  ) {
    return value;
  }
  const toJSON = (value as { toJSON?: (key: string) => unknown }).toJSON;
  const normalized =
    typeof toJSON === 'function' ? toJSON.call(value, key) : value;
  if (typeof normalized !== 'object' || normalized === null) {
    return normalized;
  }
  if (types.isNumberObject(normalized)) {
    return Number(normalized);
  }
  if (types.isStringObject(normalized)) {
    return String(normalized);
  }
  if (types.isBooleanObject(normalized)) {
    return Boolean.prototype.valueOf.call(normalized);
  }
  if (types.isBigIntObject(normalized)) {
    return BigInt.prototype.valueOf.call(normalized);
  }
  return normalized;
}

function rawJsonText(value: unknown): string | undefined {
  const isRawJSON = (
    JSON as typeof JSON & {
      isRawJSON?: (candidate: unknown) => boolean;
    }
  ).isRawJSON;
  if (typeof isRawJSON !== 'function' || !isRawJSON.call(JSON, value)) {
    return undefined;
  }
  return (value as { rawJSON: string }).rawJSON;
}

type JsonSerializeState = Readonly<{
  stack: JsonSerializeTask[];
  ancestors: Set<object>;
  append: (value: string) => void;
}>;

function omittedJsonValue(value: unknown): boolean {
  return (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  );
}

function processArrayTask(
  task: Extract<JsonSerializeTask, { kind: 'array' }>,
  state: JsonSerializeState,
): number {
  if (task.index >= task.length) {
    state.append(']');
    state.ancestors.delete(task.value as object);
    return 1;
  }
  const value = jsonValueAfterToJSON(
    task.value[task.index],
    String(task.index),
  );
  state.stack.push({
    kind: 'array',
    value: task.value,
    index: task.index + 1,
    length: task.length,
  });
  state.stack.push(
    omittedJsonValue(value)
      ? { kind: 'text', value: 'null' }
      : { kind: 'value', value },
  );
  if (task.index > 0) {
    state.stack.push({ kind: 'text', value: ',' });
  }
  return 1;
}

function processObjectTask(
  task: Extract<JsonSerializeTask, { kind: 'object' }>,
  state: JsonSerializeState,
): void {
  if (task.index >= task.keys.length) {
    state.append('}');
    state.ancestors.delete(task.value);
    return;
  }
  const key = task.keys[task.index]!;
  const value = jsonValueAfterToJSON(task.value[key], key);
  if (omittedJsonValue(value)) {
    state.stack.push({ ...task, index: task.index + 1 });
    return;
  }
  state.stack.push({
    ...task,
    index: task.index + 1,
    emitted: task.emitted + 1,
  });
  state.stack.push({ kind: 'value', value });
  state.stack.push({ kind: 'text', value: ':' });
  state.stack.push({ kind: 'text', value: '"' });
  state.stack.push({ kind: 'jsonString', value: key, index: 0 });
  state.stack.push({ kind: 'text', value: '"' });
  if (task.emitted > 0) {
    state.stack.push({ kind: 'text', value: ',' });
  }
}

function processValueTask(value: unknown, state: JsonSerializeState): void {
  if (value === null) {
    state.append('null');
    return;
  }
  if (typeof value === 'string') {
    state.append('"');
    state.stack.push({ kind: 'text', value: '"' });
    state.stack.push({ kind: 'jsonString', value, index: 0 });
    return;
  }
  if (typeof value === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
      throw new TypeError('JSON response body is not serializable');
    }
    state.append(encoded);
    return;
  }
  if (typeof value !== 'object') {
    throw new TypeError('JSON response body is not serializable');
  }
  const rawText = rawJsonText(value);
  if (rawText !== undefined) {
    state.append(rawText);
    return;
  }
  if (state.ancestors.has(value)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  state.ancestors.add(value);
  if (Array.isArray(value)) {
    state.append('[');
    state.stack.push({
      kind: 'array',
      value: value as readonly unknown[],
      index: 0,
      length: value.length,
    });
    return;
  }
  state.append('{');
  state.stack.push({
    kind: 'object',
    value: value as Record<string, unknown>,
    keys: Object.keys(value),
    index: 0,
    emitted: 0,
  });
}

function processJsonSerializeTask(
  task: JsonSerializeTask,
  state: JsonSerializeState,
): number {
  if (task.kind === 'text') {
    state.append(task.value);
    return 1;
  }
  if (task.kind === 'jsonString') {
    if (task.index >= task.value.length) {
      return 0;
    }
    const end = Math.min(task.value.length, task.index + 8_192);
    const encoded = JSON.stringify(task.value.slice(task.index, end))!;
    state.append(encoded.slice(1, -1));
    state.stack.push({ ...task, index: end });
    return end - task.index;
  }
  if (task.kind === 'array') {
    return processArrayTask(task, state);
  }
  if (task.kind === 'object') {
    processObjectTask(task, state);
    return 1;
  }
  processValueTask(task.value, state);
  return 1;
}

async function* serializeJsonChunks(
  body: unknown,
  signal: AbortSignal,
): AsyncGenerator<Buffer> {
  const root = jsonValueAfterToJSON(body, '');
  if (omittedJsonValue(root)) {
    throw new TypeError('JSON response body is not serializable');
  }
  const stack: JsonSerializeTask[] = [{ kind: 'value', value: root }];
  const ancestors = new Set<object>();
  let pending = '';
  let pendingBytes = 0;
  let processed = 0;
  let nextYieldAt = 8_192;
  const append = (value: string): void => {
    pending += value;
    pendingBytes += Buffer.byteLength(value, 'utf8');
  };
  const flush = (): Buffer | undefined => {
    if (pendingBytes === 0) {
      return undefined;
    }
    const chunk = Buffer.from(pending, 'utf8');
    pending = '';
    pendingBytes = 0;
    return chunk;
  };
  const state: JsonSerializeState = { stack, ancestors, append };
  while (stack.length > 0) {
    if (signal.aborted) {
      throw (
        signal.reason ??
        new DOMException('HTTP request was cancelled', 'AbortError')
      );
    }
    const task = stack.pop()!;
    if (task.kind === 'value' && task.value instanceof StreamedJson) {
      let parts = 0;
      for await (const text of task.value.parts()) {
        signal.throwIfAborted();
        append(text);
        if (++parts % 4 === 0 || pendingBytes >= 131_072) {
          await yieldToEventLoop();
          signal.throwIfAborted();
        }
        if (pendingBytes >= 131_072) {yield flush()!;}
      }
      continue;
    }
    processed += processJsonSerializeTask(task, state);
    if (pendingBytes >= 262_144) {
      const chunk = flush();
      if (chunk) {
        yield chunk;
      }
    }
    if (processed >= nextYieldAt) {
      await yieldToEventLoop();
      while (nextYieldAt <= processed) {
        nextYieldAt += 8_192;
      }
      if (signal.aborted) {
        throw (
          signal.reason ??
          new DOMException('HTTP request was cancelled', 'AbortError')
        );
      }
    }
  }
  const chunk = flush();
  if (chunk) {
    yield chunk;
  }
}

export async function sendJsonAsync(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  signal: AbortSignal,
): Promise<void> {
  const chunks = serializeJsonChunks(body, signal);
  try {
    const first = await chunks.next();
    if (signal.aborted || response.destroyed) {
      return;
    }
    response.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    let writtenChunks = 0;
    if (!first.done) {
      if (!(await writeResponseChunk(response, first.value, signal))) {
        return;
      }
      writtenChunks = 1;
    }
    while (true) {
      if (signal.aborted || response.destroyed) {
        return;
      }
      const next = await chunks.next();
      if (next.done) {
        break;
      }
      if (!(await writeResponseChunk(response, next.value, signal))) {
        return;
      }
      writtenChunks += 1;
      if (writtenChunks % 16 === 0) {
        await yieldToEventLoop();
        if (signal.aborted || response.destroyed) {
          return;
        }
      }
    }
    response.end();
  } catch (error) {
    if (response.headersSent) {
      response.destroy(error instanceof Error ? error : undefined);
      return;
    }
    throw error;
  } finally {
    await chunks.return(undefined);
  }
}

export function sendText(
  response: ServerResponse,
  statusCode: number,
  body: string,
  contentType = 'text/plain; charset=utf-8',
): void {
  response.writeHead(statusCode, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

export function closeRequestAfterResponse(
  request: IncomingMessage,
  response: ServerResponse,
): void {
  if (request.httpVersionMajor === 2) {
    const http2Request = request as unknown as Http2ServerRequest;
    response.once('finish', () =>
      http2Request.stream.close(http2Constants.NGHTTP2_NO_ERROR),
    );
    return;
  }
  response.shouldKeepAlive = false;
  response.setHeader('connection', 'close');
}

export function closeIncompleteRequestAfterResponse(
  request: IncomingMessage,
  response: ServerResponse,
): void {
  if (!request.complete) {
    closeRequestAfterResponse(request, response);
  }
}

export function closeOversizedRequestAfterResponse(
  request: IncomingMessage,
  response: ServerResponse,
): void {
  closeRequestAfterResponse(request, response);
}

export function sendBody(
  response: ServerResponse,
  statusCode: number,
  body: Buffer | string,
  contentType: string,
  method: string,
): void {
  response.writeHead(statusCode, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(method === 'HEAD' ? undefined : body);
}

export async function writeResponseChunk(
  response: ServerResponse,
  chunk: Buffer,
  signal?: AbortSignal,
): Promise<boolean> {
  if (response.destroyed || signal?.aborted) {
    return false;
  }
  if (response.write(chunk)) {
    return !response.destroyed && !signal?.aborted;
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      response.off('drain', onDrain);
      response.off('close', onClose);
      response.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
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
    const onAbort = (): void => {
      cleanup();
      resolve();
    };
    response.once('drain', onDrain);
    response.once('close', onClose);
    response.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }
  });
  return !response.destroyed && !signal?.aborted;
}

export async function serveNotificationStream(
  request: IncomingMessage,
  response: ServerResponse,
  notifications: StatusNotifications,
): Promise<void> {
  const subscription = notifications.subscribe();
  if (!subscription) {
    response.writeHead(204, { 'cache-control': 'no-store' });
    response.end();
    return;
  }
  const unsubscribe = (): void => subscription.unsubscribe();
  response.once('close', unsubscribe);
  try {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      ...(request.httpVersionMajor < 2 ? { connection: 'keep-alive' } : {}),
      'x-accel-buffering': 'no',
    });
    response.write(': connected\n\n');
    for await (const notification of subscription.events) {
      if (response.destroyed) {
        return;
      }
      const writable = response.write(
        `data: ${JSON.stringify(notification)}\n\n`,
      );
      if (!writable) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const resume = (): void => {
            if (settled) {
              return;
            }
            settled = true;
            response.off('drain', resume);
            response.off('close', resume);
            notifications.shutdownController.signal.removeEventListener(
              'abort',
              resume,
            );
            resolve();
          };
          response.once('drain', resume);
          response.once('close', resume);
          notifications.shutdownController.signal.addEventListener(
            'abort',
            resume,
            { once: true },
          );
          if (notifications.shutdownController.signal.aborted) {
            resume();
          }
        });
      }
    }
  } finally {
    response.off('close', unsubscribe);
    unsubscribe();
    if (!response.destroyed && !response.writableEnded) {
      response.end();
    }
  }
}
