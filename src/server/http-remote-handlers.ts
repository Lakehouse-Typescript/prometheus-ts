import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DuplicateSampleError,
  FutureSampleError,
  OutOfOrderSampleError,
  type TimeSeriesDatabase,
} from '../tsdb/database.js';
import {
  decodeRemoteWriteV1RequestAsync,
  decodeRemoteWriteV2Async,
  decodeRemoteReadRequest,
  encodeRemoteReadSamplesBodyAsync,
  iterateRemoteReadChunkFramesAsync,
  MAX_REMOTE_READ_REQUEST_BYTES,
  RemoteWritePayloadTooLargeError,
  RemoteWriteUnsupportedError,
  RemoteReadUnsupportedError,
  selectRemoteReadResponseType,
  type RemoteWriteV2Mode,
} from '../remote/index.js';
import {
  closeIncompleteRequestAfterResponse,
  closeOversizedRequestAfterResponse,
  sendText,
  writeResponseChunk,
} from './http-response.js';
import { readRemoteReadBody } from './http-remote-read-body.js';
import { readRemoteWriteBody } from './http-remote-write-body.js';
import { appendRemoteWrite } from './remote-write-append.js';
import { remoteWriteDecodeBudget } from './remote-write-budget.js';
import { snappyBlockDecompressedLength } from '../remote/write-v1-snappy.js';
import { log } from '../util/logger.js';
import {
  RemoteReadHttpError,
  RemoteWriteHttpError,
} from './http-remote-errors.js';

export { handleOtlpMetrics } from './http-otlp-handler.js';

type RemoteWriteNegotiation = Readonly<
  { protocol: 'v1' } | { protocol: 'v2'; mode: RemoteWriteV2Mode }
>;

async function decodeRemoteWritePayload<T>(
  decode: () => Promise<T>,
): Promise<T> {
  try {
    return await decode();
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof TypeError ||
      error instanceof RangeError
    ) {
      throw new RemoteWriteHttpError(400, error.message, { cause: error });
    }
    throw error;
  }
}

const remoteWriteAccept = [
  'application/x-protobuf;proto=io.prometheus.write.v2.Request;mode=none',
  'application/x-protobuf;proto=io.prometheus.write.v2.Request;mode=stateless',
  'application/x-protobuf;proto=io.promet' +
    'heus.write.v2.Request;mode=stateless-s' +
    't',
  'application/x-protobuf;proto=prometheus.WriteRequest',
].join(', ');

function parseRemoteWriteContentType(
  contentType: string | undefined,
): Readonly<{ proto: string | undefined; mode: string | undefined }> {
  if (!contentType) {
    throw new RemoteWriteHttpError(
      415,
      'Content-Type must be application/x-protobuf',
    );
  }
  const [mediaType, ...parameters] = contentType.split(';');
  if (mediaType?.trim().toLowerCase() !== 'application/x-protobuf') {
    throw new RemoteWriteHttpError(
      415,
      'Content-Type must be application/x-protobuf',
    );
  }
  let proto: string | undefined;
  let mode: string | undefined;
  for (const parameter of parameters) {
    const separator = parameter.indexOf('=');
    if (separator < 0) {
      continue;
    }
    const name = parameter.slice(0, separator).trim().toLowerCase();
    const value = parameter
      .slice(separator + 1)
      .trim()
      .replace(/^"|"$/gu, '');
    if (name === 'proto') {
      proto = uniqueHeaderValue(proto, value, 'proto');
    }
    if (name === 'mode') {
      mode = uniqueHeaderValue(mode, value, 'mode');
    }
  }
  return { proto, mode };
}

function uniqueHeaderValue(
  current: string | undefined,
  next: string,
  name: string,
): string {
  if (current !== undefined) {
    throw new RemoteWriteHttpError(
      415,
      `Content-Type must contain one ${name} parameter`,
    );
  }
  return next;
}

function remoteWriteProtocol(
  proto: string | undefined,
  mode: string | undefined,
  version: string | undefined,
): RemoteWriteNegotiation {
  if (proto === 'io.prometheus.write.v2.Request') {
    if (!version || !/^2\.\d+\.\d+$/u.test(version)) {
      throw new RemoteWriteHttpError(
        415,
        `Unsupported remote write v2 version ${JSON.stringify(version ?? '')}`,
      );
    }
    const selectedMode = mode ?? 'none';
    if (
      selectedMode !== 'none' &&
      selectedMode !== 'stateless' &&
      selectedMode !== 'stateless-st'
    ) {
      throw new RemoteWriteHttpError(
        415,
        `Unsupported remote write v2 mode ${JSON.stringify(selectedMode)}`,
      );
    }
    return Object.freeze({ protocol: 'v2', mode: selectedMode });
  }
  if (proto !== undefined && proto !== 'prometheus.WriteRequest') {
    throw new RemoteWriteHttpError(
      415,
      `Unsupported remote write protobuf message ${JSON.stringify(proto)}`,
    );
  }
  if (mode !== undefined) {
    throw new RemoteWriteHttpError(
      415,
      'Remote write modes require the v2 Request message',
    );
  }
  if (version && version !== '0.1.0') {
    throw new RemoteWriteHttpError(
      415,
      `Unsupported remote write version ${JSON.stringify(version)}`,
    );
  }
  return Object.freeze({ protocol: 'v1' });
}

function validateRemoteWriteHeaders(
  request: IncomingMessage,
): RemoteWriteNegotiation {
  if (request.headers['content-encoding']?.toLowerCase().trim() !== 'snappy') {
    throw new RemoteWriteHttpError(415, 'Content-Encoding must be snappy');
  }
  const { proto, mode } = parseRemoteWriteContentType(
    request.headers['content-type'],
  );
  const rawVersion = request.headers['x-prometheus-remote-write-version'];
  const version = Array.isArray(rawVersion) ? undefined : rawVersion;
  return remoteWriteProtocol(proto, mode, version);
}

function validateRemoteReadHeaders(request: IncomingMessage): void {
  if (request.headers['content-encoding']?.toLowerCase().trim() !== 'snappy') {
    throw new RemoteReadHttpError(415, 'Content-Encoding must be snappy');
  }
  const contentType = request.headers['content-type'] ?? '';
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/x-protobuf') {
    throw new RemoteReadHttpError(
      415,
      'Content-Type must be application/x-protobuf',
    );
  }
  const rawVersion = request.headers['x-prometheus-remote-read-version'];
  const version = Array.isArray(rawVersion) ? undefined : rawVersion;
  if (version !== undefined && version !== '0.1.0') {
    throw new RemoteReadHttpError(
      415,
      `Unsupported remote read version ${JSON.stringify(version)}`,
    );
  }
}

async function sendRemoteReadResponse(
  response: ServerResponse,
  database: TimeSeriesDatabase,
  decoded: ReturnType<typeof decodeRemoteReadRequest>,
  externalLabels: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<void> {
  const responseType = selectRemoteReadResponseType(decoded);
  if (responseType === 'samples') {
    await sendRemoteReadSamples(
      response,
      database,
      decoded.queries,
      externalLabels,
      signal,
    );
    return;
  }
  response.writeHead(200, {
    'content-type':
      'application/x-streamed-protobuf; proto=prometheus.ChunkedReadResponse',
    'cache-control': 'no-store',
  });
  for await (const frame of iterateRemoteReadChunkFramesAsync(
    database,
    decoded.queries,
    externalLabels,
    signal,
  )) {
    if (!(await writeResponseChunk(response, frame, signal))) {
      return;
    }
  }
  response.end();
}

async function sendRemoteReadSamples(
  response: ServerResponse,
  database: TimeSeriesDatabase,
  queries: ReturnType<typeof decodeRemoteReadRequest>['queries'],
  externalLabels: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<void> {
  const body = await encodeRemoteReadSamplesBodyAsync(
    database,
    queries,
    externalLabels,
    signal,
  );
  if (signal.aborted || response.destroyed) {
    return;
  }
  response.writeHead(200, {
    'content-type': 'application/x-protobuf',
    'content-encoding': 'snappy',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function remoteReadErrorStatus(error: unknown): number {
  if (error instanceof RemoteReadHttpError) {
    return error.statusCode;
  }
  if (error instanceof RemoteReadUnsupportedError) {
    return 415;
  }
  if (error instanceof RemoteWritePayloadTooLargeError) {
    return 413;
  }
  return 500;
}

async function handleRemoteReadError(
  request: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal,
  error: unknown,
): Promise<void> {
  if (signal.aborted || response.destroyed) {
    return;
  }
  const statusCode = remoteReadErrorStatus(error);
  if (statusCode >= 500) {
    const errorName = error instanceof Error ? error.name : typeof error;
    log(
      'error',
      `Unhandled remote read failure: ${request.method ?? 'UNKNOWN'} ` +
        `/api/v1/read (${errorName})`,
    );
  }
  if (response.headersSent) {
    response.destroy(error instanceof Error ? error : undefined);
    return;
  }
  if (error instanceof RemoteWritePayloadTooLargeError) {
    closeOversizedRequestAfterResponse(request, response);
  } else {
    closeIncompleteRequestAfterResponse(request, response);
  }
  let message = 'Internal server error';
  if (statusCode < 500) {
    message = error instanceof Error ? error.message : String(error);
  }
  sendText(response, statusCode, `${message}\n`);
}

export async function handleRemoteRead(
  request: IncomingMessage,
  response: ServerResponse,
  database: TimeSeriesDatabase,
  externalLabels: Readonly<Record<string, string>>,
  requestSignal: AbortSignal,
  maxRequestBytes = MAX_REMOTE_READ_REQUEST_BYTES,
): Promise<void> {
  if (request.method !== 'POST') {
    closeIncompleteRequestAfterResponse(request, response);
    response.writeHead(405, {
      allow: 'POST',
      'content-type': 'text/plain; charset=utf-8',
    });
    response.end('Method not allowed\n');
    return;
  }
  try {
    validateRemoteReadHeaders(request);
    if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0) {
      throw new RangeError(
        'Remote read request limit must be a positive safe integer',
      );
    }
    const body = await readRemoteReadBody(request, maxRequestBytes);
    let decoded: ReturnType<typeof decodeRemoteReadRequest>;
    try {
      decoded = decodeRemoteReadRequest(body, maxRequestBytes);
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        error instanceof TypeError ||
        error instanceof RangeError
      ) {
        throw new RemoteReadHttpError(400, error.message, { cause: error });
      }
      throw error;
    }
    if (requestSignal.aborted) {
      return;
    }
    await sendRemoteReadResponse(
      response,
      database,
      decoded,
      externalLabels,
      requestSignal,
    );
  } catch (error) {
    await handleRemoteReadError(request, response, requestSignal, error);
  }
}

function sendRemoteWriteV2Result(
  response: ServerResponse,
  written: Awaited<ReturnType<typeof appendRemoteWrite>>,
): void {
  response.writeHead(written.error ? 400 : 204, {
    'cache-control': 'no-store',
    'x-prometheus-remote-write-samples-written': String(written.floats),
    'x-prometheus-remote-write-histograms-written': String(written.histograms),
    'x-prometheus-remote-write-exemplars-written': String(written.exemplars),
  });
  response.end(written.error ? `${written.error.message}\n` : undefined);
}

function sendRemoteWriteV1Result(
  response: ServerResponse,
  written: Awaited<ReturnType<typeof appendRemoteWrite>>,
): void {
  sendText(response, written.error ? 400 : 200,
    written.error ? `${written.error.message}\n` : '');
}

export async function handleRemoteWrite(
  request: IncomingMessage,
  response: ServerResponse,
  database: TimeSeriesDatabase,
  enabled: boolean,
  enableTypeAndUnitLabels: boolean,
): Promise<void> {
  if (!enabled) {
    closeIncompleteRequestAfterResponse(request, response);
    sendText(
      response,
      404,
      'Remote write receiver is disabled. ' +
        'Enable --web.enable-remote-write-recei' +
        'ver to accept writes.\n',
    );
    return;
  }
  if (request.method !== 'POST') {
    closeIncompleteRequestAfterResponse(request, response);
    response.writeHead(405, {
      allow: 'POST',
      'content-type': 'text/plain; charset=utf-8',
    });
    response.end('Method not allowed\n');
    return;
  }
  let negotiation: RemoteWriteNegotiation | undefined;
  let releaseDecodeBudget: (() => void) | undefined;
  try {
    const checkRequestActive = (): void => {
      if (request.aborted || response.destroyed) {
        throw new DOMException(
          'Remote write request was cancelled',
          'AbortError',
        );
      }
    };
    negotiation = validateRemoteWriteHeaders(request);
    const body = await readRemoteWriteBody(request);
    const decodedBytes = await decodeRemoteWritePayload(async () =>
      snappyBlockDecompressedLength(body));
    releaseDecodeBudget = remoteWriteDecodeBudget.reserve(decodedBytes);
    if (!releaseDecodeBudget) {
      response.writeHead(503, {
        'content-type': 'text/plain; charset=utf-8',
        'retry-after': '1',
      });
      response.end('Remote write capacity is temporarily exhausted\n');
      return;
    }
    if (negotiation.protocol === 'v2') {
      const mode = negotiation.mode;
      const decoded = await decodeRemoteWritePayload(() =>
        decodeRemoteWriteV2Async(
          body,
          mode,
          enableTypeAndUnitLabels,
          checkRequestActive,
        ),
      );
      checkRequestActive();
      const written = await appendRemoteWrite(
        database,
        decoded.samples,
        decoded.exemplars,
        decoded.metadata,
      );
      sendRemoteWriteV2Result(response, written);
    } else {
      const decoded = await decodeRemoteWritePayload(() =>
        decodeRemoteWriteV1RequestAsync(body, checkRequestActive),
      );
      checkRequestActive();
      const written = await appendRemoteWrite(
        database,
        [...decoded.samples, ...decoded.histograms],
        decoded.exemplars,
        decoded.metadata,
      );
      sendRemoteWriteV1Result(response, written);
    }
  } catch (error) {
    if (request.aborted || response.destroyed) {
      return;
    }
    if (error instanceof RemoteWritePayloadTooLargeError) {
      closeOversizedRequestAfterResponse(request, response);
    } else {
      closeIncompleteRequestAfterResponse(request, response);
    }
    let statusCode = 500;
    if (error instanceof RemoteWriteHttpError) {
      statusCode = error.statusCode;
    } else if (error instanceof RemoteWriteUnsupportedError) {
      statusCode = 415;
    } else if (error instanceof RemoteWritePayloadTooLargeError) {
      statusCode = 413;
    } else if (
      error instanceof DuplicateSampleError ||
      error instanceof FutureSampleError ||
      error instanceof OutOfOrderSampleError
    ) {
      statusCode = 400;
    }
    if (statusCode >= 500) {
      const errorName = error instanceof Error ? error.name : typeof error;
      log(
        'error',
        `Unhandled remote write failure: ${request.method ?? 'UNKNOWN'} ` +
          `/api/v1/write (${errorName})`,
      );
    }
    let detail = 'Internal server error';
    if (statusCode < 500) {
      detail = error instanceof Error ? error.message : String(error);
    }
    const message = `${detail}\n`;
    const headers: Record<string, string> = {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(Buffer.byteLength(message)),
      'cache-control': 'no-store',
    };
    if (statusCode === 415) {
      headers.accept = remoteWriteAccept;
      headers['accept-encoding'] = 'snappy';
    }
    if (negotiation?.protocol === 'v2') {
      headers['x-prometheus-remote-write-samples-written'] = '0';
      headers['x-prometheus-remote-write-histograms-written'] = '0';
      headers['x-prometheus-remote-write-exemplars-written'] = '0';
    }
    response.writeHead(statusCode, headers);
    response.end(message);
  } finally {
    releaseDecodeBudget?.();
  }
}
