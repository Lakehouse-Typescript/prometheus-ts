import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, test, vi } from 'vitest';
import {
  closeIncompleteRequestAfterResponse,
  closeOversizedRequestAfterResponse,
  closeRequestAfterResponse,
  errorResponse,
  formatRuleEvaluationTimestamp,
  httpMetricHandler,
  sendBody,
  sendJson,
  sendJsonAsync,
  sendText,
  statusResponse,
  writeResponseChunk,
} from '../src/server/http-response.js';

class FakeResponse extends EventEmitter {
  destroyed = false;
  headersSent = false;
  shouldKeepAlive = true;
  statusCode: number | undefined;
  headers: Record<string, unknown> = {};
  chunks: Buffer[] = [];
  endValue: string | Buffer | undefined;
  destroyError: Error | undefined;
  writeResult = true;
  onWrite: (() => void) | undefined;

  writeHead(statusCode: number, headers: Record<string, unknown>): this {
    this.statusCode = statusCode;
    this.headers = { ...headers };
    this.headersSent = true;
    return this;
  }

  write(value: Buffer | string): boolean {
    this.chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
    this.onWrite?.();
    return this.writeResult;
  }

  end(value?: Buffer | string): this {
    this.endValue = value;
    if (value !== undefined) {
      this.chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
    }
    this.emit('finish');
    return this;
  }

  destroy(error?: Error): this {
    this.destroyed = true;
    this.destroyError = error;
    return this;
  }

  setHeader(name: string, value: string): this {
    this.headers[name] = value;
    return this;
  }
}

function response(): FakeResponse {
  return new FakeResponse();
}

function bodyText(target: FakeResponse): string {
  return Buffer.concat(target.chunks).toString('utf8');
}

describe('HTTP response helpers coverage', () => {
  test('preserves JSON semantics for boxed and raw values', async () => {
    const shared = { value: 'shared' };
    const payload = {
      string: Object('text'), boolean: Object(false), number: Object(12),
      raw: JSON.rawJSON('123'),
      repeated: [shared, shared],
      date: new Date('2026-01-01T00:00:00Z'),
    };
    const target = response();
    await sendJsonAsync(
      target as unknown as ServerResponse, 200, payload,
      new AbortController().signal,
    );
    expect(bodyText(target)).toBe(JSON.stringify(payload));
  });

  test('serializes JSON values and streams large bodies in bounded chunks', async () => {
    const payload = {
      omitted: undefined,
      array: [undefined, () => 'skip', Symbol('skip'), null, new Number(4)],
      nested: { escaped: 'quote " slash \\ newline\n' },
      custom: { toJSON: (key: string) => ({ key, value: 'custom' }) },
    };
    const target = response();
    await sendJsonAsync(
      target as unknown as ServerResponse,
      202,
      payload,
      new AbortController().signal,
    );
    expect(target.statusCode).toBe(202);
    expect(target.headers['content-type']).toBe(
      'application/json; charset=utf-8',
    );
    expect(target.headers['cache-control']).toBe('no-store');
    expect(bodyText(target)).toBe(JSON.stringify(payload));
    expect(target.endValue).toBeUndefined();

    const large = response();
    await sendJsonAsync(
      large as unknown as ServerResponse,
      200,
      'x'.repeat(4_194_303),
      new AbortController().signal,
    );
    expect(large.chunks.length).toBeGreaterThanOrEqual(16);
    expect(bodyText(large)).toBe(JSON.stringify('x'.repeat(4_194_303)));
    expect(large.endValue).toBeUndefined();
  });

  test('rejects unsupported and circular JSON values before headers are sent', async () => {
    const bigIntTarget = response();
    await expect(
      sendJsonAsync(
        bigIntTarget as unknown as ServerResponse,
        200,
        Object(1n),
        new AbortController().signal,
      ),
    ).rejects.toThrow('Do not know how to serialize a BigInt');
    expect(bigIntTarget.headersSent).toBe(false);

    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const cyclicTarget = response();
    await expect(
      sendJsonAsync(
        cyclicTarget as unknown as ServerResponse,
        200,
        cyclic,
        new AbortController().signal,
      ),
    ).rejects.toThrow('Converting circular structure to JSON');

    await expect(
      sendJsonAsync(
        response() as unknown as ServerResponse,
        200,
        undefined,
        new AbortController().signal,
      ),
    ).rejects.toThrow('JSON response body is not serializable');
  });

  test('stops JSON streaming on abort or a destroyed response', async () => {
    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new Error('stop now'));
    const abortedTarget = response();
    await expect(sendJsonAsync(
      abortedTarget as unknown as ServerResponse,
      200,
      { data: 'x'.repeat(300_000) },
      alreadyAborted.signal,
    )).rejects.toThrow('stop now');
    expect(abortedTarget.headersSent).toBe(false);

    const destroyed = response();
    destroyed.destroyed = true;
    await sendJsonAsync(
      destroyed as unknown as ServerResponse,
      200,
      { data: 'x'.repeat(300_000) },
      new AbortController().signal,
    );
    expect(destroyed.headersSent).toBe(false);

    const stopAfterFirstWrite = new AbortController();
    const stopped = response();
    stopped.onWrite = () => stopAfterFirstWrite.abort();
    await sendJsonAsync(
      stopped as unknown as ServerResponse,
      200,
      'x'.repeat(300_000),
      stopAfterFirstWrite.signal,
    );
    expect(stopped.endValue).toBeUndefined();

    const duringYield = new AbortController();
    const abortDuringSerialize = sendJsonAsync(
      response() as unknown as ServerResponse,
      200,
      'x'.repeat(300_000),
      duringYield.signal,
    );
    setImmediate(() =>
      duringYield.abort(new Error('cancelled during serialization')),
    );
    await expect(abortDuringSerialize).rejects.toThrow(
      'cancelled during serialization',
    );

    const signalWithoutReason = { aborted: false, reason: undefined };
    const abortWithoutReason = sendJsonAsync(
      response() as unknown as ServerResponse,
      200,
      'x'.repeat(300_000),
      signalWithoutReason as unknown as AbortSignal,
    );
    setImmediate(() => {signalWithoutReason.aborted = true;});
    await expect(abortWithoutReason).rejects.toMatchObject({
      name: 'AbortError',
    });

    const withoutReason = {
      aborted: true,
      reason: undefined,
    } as unknown as AbortSignal;
    await expect(sendJsonAsync(
      response() as unknown as ServerResponse, 200, 'body', withoutReason,
    )).rejects.toMatchObject({ name: 'AbortError' });

    const abortAtChunkYield = new AbortController();
    const yielded = response();
    yielded.onWrite = () => {
      if (yielded.chunks.length === 16) {
        setImmediate(() => abortAtChunkYield.abort());
      }
    };
    await sendJsonAsync(
      yielded as unknown as ServerResponse,
      200,
      'x'.repeat(4_194_303),
      abortAtChunkYield.signal,
    );
    expect(yielded.endValue).toBeUndefined();

    const destroyedAfterWrite = response();
    let destroyedReads = 0;
    Object.defineProperty(destroyedAfterWrite, 'destroyed', {
      get: () => {destroyedReads += 1; return destroyedReads >= 4;},
    });
    await sendJsonAsync(
      destroyedAfterWrite as unknown as ServerResponse,
      200,
      'x'.repeat(300_000),
      new AbortController().signal,
    );
    expect(destroyedReads).toBe(4);

    const backpressuredResponse = response();
    let backpressureWrites = 0;
    backpressuredResponse.write = (value: Buffer | string): boolean => {
      backpressuredResponse.chunks.push(
        Buffer.isBuffer(value) ? value : Buffer.from(value),
      );
      backpressureWrites += 1;
      if (backpressureWrites === 2) {
        setImmediate(() => {
          backpressuredResponse.destroyed = true;
          backpressuredResponse.emit('close');
        });
        return false;
      }
      return true;
    };
    await sendJsonAsync(
      backpressuredResponse as unknown as ServerResponse,
      200,
      'x'.repeat(300_000),
      new AbortController().signal,
    );
    expect(backpressuredResponse.endValue).toBeUndefined();
  });

  test('destroys a partially written response when serialization fails', async () => {
    const body = {
      large: 'x'.repeat(262_143),
      get broken(): never {throw new Error('late serialization failure');},
    };
    const target = response();
    await expect(
      sendJsonAsync(
        target as unknown as ServerResponse,
        200,
        body,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(target.destroyed).toBe(true);
    expect(target.destroyError?.message).toBe('late serialization failure');

    const nonErrorTarget = response();
    const nonError = {
      large: 'x'.repeat(262_143),
      get broken(): never {throw 'late non-error';},
    };
    await expect(
      sendJsonAsync(
        nonErrorTarget as unknown as ServerResponse,
        200,
        nonError,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(nonErrorTarget.destroyed).toBe(true);
    expect(nonErrorTarget.destroyError).toBeUndefined();
  });

  test('handles writable backpressure, close, error, and abort races', async () => {
    const drainTarget = response();
    drainTarget.writeResult = false;
    const drained = writeResponseChunk(
      drainTarget as unknown as ServerResponse,
      Buffer.from('data'),
    );
    queueMicrotask(() => drainTarget.emit('drain'));
    await expect(drained).resolves.toBe(true);

    const closeTarget = response();
    closeTarget.writeResult = false;
    const closed = writeResponseChunk(
      closeTarget as unknown as ServerResponse,
      Buffer.from('data'),
    );
    queueMicrotask(() => {
      closeTarget.destroyed = true;
      closeTarget.emit('close');
    });
    await expect(closed).resolves.toBe(false);

    const errorTarget = response();
    errorTarget.writeResult = false;
    const writeError = writeResponseChunk(
      errorTarget as unknown as ServerResponse,
      Buffer.from('data'),
    );
    const error = new Error('socket failed');
    queueMicrotask(() => errorTarget.emit('error', error));
    await expect(writeError).rejects.toBe(error);

    const abortController = new AbortController();
    const abortTarget = response();
    abortTarget.writeResult = false;
    const aborted = writeResponseChunk(
      abortTarget as unknown as ServerResponse,
      Buffer.from('data'),
      abortController.signal,
    );
    queueMicrotask(() => abortController.abort());
    await expect(aborted).resolves.toBe(false);

    const raceController = new AbortController();
    const raceTarget = response();
    raceTarget.writeResult = false;
    const originalOnce = raceTarget.once.bind(raceTarget);
    raceTarget.once = ((
      event: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => {
      const result = originalOnce(event, listener);
      if (event === 'drain') {
        raceController.abort();
      }
      return result;
    }) as typeof raceTarget.once;
    await expect(writeResponseChunk(
      raceTarget as unknown as ServerResponse,
      Buffer.from('data'),
      raceController.signal,
    )).resolves.toBe(false);

    const destroyedTarget = response();
    destroyedTarget.destroyed = true;
    await expect(
      writeResponseChunk(
        destroyedTarget as unknown as ServerResponse,
        Buffer.from('data'),
      ),
    ).resolves.toBe(false);
  });

  test('sets response headers and applies connection closing rules', () => {
    const jsonTarget = response();
    sendJson(jsonTarget as unknown as ServerResponse, 200, { data: 'ok' });
    expect(bodyText(jsonTarget)).toBe('{"data":"ok"}');
    expect(jsonTarget.headers['content-length']).toBe(
      Buffer.byteLength('{"data":"ok"}'),
    );

    const textTarget = response();
    sendText(textTarget as unknown as ServerResponse, 201, 'hello');
    expect(textTarget.endValue).toBe('hello');

    const headTarget = response();
    sendBody(
      headTarget as unknown as ServerResponse,
      204,
      Buffer.from('hidden'),
      'text/plain',
      'HEAD',
    );
    expect(headTarget.endValue).toBeUndefined();
    expect(headTarget.headers['x-content-type-options']).toBe('nosniff');

    const keepAlive = response();
    closeRequestAfterResponse(
      { httpVersionMajor: 1 } as IncomingMessage as never,
      keepAlive as unknown as ServerResponse,
    );
    expect(keepAlive.shouldKeepAlive).toBe(false);
    expect(keepAlive.headers.connection).toBe('close');

    const completed = response();
    closeIncompleteRequestAfterResponse(
      { complete: true, httpVersionMajor: 1 } as IncomingMessage as never,
      completed as unknown as ServerResponse,
    );
    expect(completed.headers.connection).toBeUndefined();

    const incomplete = response();
    closeIncompleteRequestAfterResponse(
      { complete: false, httpVersionMajor: 1 } as IncomingMessage as never,
      incomplete as unknown as ServerResponse,
    );
    expect(incomplete.headers.connection).toBe('close');

    const stream = { close: vi.fn() };
    const http2Response = response();
    closeOversizedRequestAfterResponse(
      { httpVersionMajor: 2, stream } as unknown as IncomingMessage,
      http2Response as unknown as ServerResponse,
    );
    http2Response.emit('finish');
    expect(stream.close).toHaveBeenCalled();
  });

  test('formats status values, error values, and metric route names', () => {
    expect(statusResponse(1)).toEqual({ status: 'success', data: 1 });
    expect(statusResponse(1, ['warning'], ['info'])).toEqual({
      status: 'success', data: 1, warnings: ['warning'], infos: ['info'],
    });
    expect(errorResponse(new Error('bad'))).toMatchObject({
      error: 'bad',
      errorType: 'bad_data',
    });
    expect(
      errorResponse({ toString: () => 'bad object' }, 'internal'),
    ).toMatchObject({ error: 'bad object', errorType: 'internal' });
    expect(formatRuleEvaluationTimestamp(undefined)).toBe(
      '0001-01-01T00:00:00Z',
    );
    expect(formatRuleEvaluationTimestamp(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(httpMetricHandler('/api/v1/label/job/values', false)).toBe(
      '/api/v1/label/:name/values',
    );
    expect(httpMetricHandler('/consoles/home', false)).toBe('/consoles/*');
    expect(httpMetricHandler('/user/profile', false)).toBe('/user/*');
    expect(httpMetricHandler('/api/v1/search/label_values', false)).toBe(
      '/api/v1/search/label_values',
    );
    expect(httpMetricHandler('/api/v1/query', true)).toBe('unknown');
    expect(httpMetricHandler('/unknown', false)).toBe('unknown');
  });
});
