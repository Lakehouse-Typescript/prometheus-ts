import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzip, gunzip } from 'node:zlib';
import type { PrometheusConfig } from '../config/index.js';
import { DuplicateSampleError, OutOfOrderSampleError, type TimeSeriesDatabase } from '../tsdb/database.js';
import {
  decodeRemoteWriteV1RequestAsync,
  decodeRemoteWriteV2Async,
  decodeRemoteReadRequest,
  encodeRemoteReadSamplesBodyAsync,
  iterateRemoteReadChunkFramesAsync,
  MAX_REMOTE_WRITE_REQUEST_BYTES,
  RemoteWritePayloadTooLargeError,
  RemoteWriteUnsupportedError,
  RemoteReadUnsupportedError,
  selectRemoteReadResponseType,
  type RemoteWriteV2Mode,
} from '../remote/index.js';
import { MAX_OTLP_REQUEST_BYTES, type OtlpMetricsReceiver, type OtlpEncoding } from '../otlp/index.js';
import { closeOversizedRequestAfterResponse, sendText, writeResponseChunk } from './http-response.js';

class RemoteWriteHttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = 'RemoteWriteHttpError';
  }
}

class RemoteReadHttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = 'RemoteReadHttpError';
  }
}

class OtlpHttpError extends Error {
  constructor(readonly statusCode: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OtlpHttpError';
  }
}

class OtlpPayloadTooLargeError extends OtlpHttpError {
  constructor(message: string) {
    super(413, message);
    this.name = 'OtlpPayloadTooLargeError';
  }
}

type RemoteWriteNegotiation = Readonly<{ protocol: 'v1' } | { protocol: 'v2'; mode: RemoteWriteV2Mode }>;

const remoteWriteAccept = [
  'application/x-protobuf;proto=io.prometheus.write.v2.Request;mode=none',
  'application/x-protobuf;proto=io.prometheus.write.v2.Request;mode=stateless',
  'application/x-protobuf;proto=io.prometheus.write.v2.Request;mode=stateless-st',
  'application/x-protobuf;proto=prometheus.WriteRequest',
].join(', ');

function parseRemoteWriteContentType(
  contentType: string | undefined,
): Readonly<{ proto: string | undefined; mode: string | undefined }> {
  if (!contentType) {throw new RemoteWriteHttpError(415, 'Content-Type must be application/x-protobuf');}
  const [mediaType, ...parameters] = contentType.split(';');
  if (mediaType?.trim().toLowerCase() !== 'application/x-protobuf') {
    throw new RemoteWriteHttpError(415, 'Content-Type must be application/x-protobuf');
  }
  let proto: string | undefined;
  let mode: string | undefined;
  for (const parameter of parameters) {
    const separator = parameter.indexOf('=');
    if (separator < 0) {continue;}
    const name = parameter.slice(0, separator).trim().toLowerCase();
    const value = parameter.slice(separator + 1).trim().replace(/^"|"$/gu, '');
    if (name === 'proto') {proto = uniqueHeaderValue(proto, value, 'proto');}
    if (name === 'mode') {mode = uniqueHeaderValue(mode, value, 'mode');}
  }
  return { proto, mode };
}

function uniqueHeaderValue(current: string | undefined, next: string, name: string): string {
  if (current !== undefined) {throw new RemoteWriteHttpError(415, `Content-Type must contain one ${name} parameter`);}
  return next;
}

function remoteWriteProtocol(
  proto: string | undefined,
  mode: string | undefined,
  version: string | undefined,
): RemoteWriteNegotiation {
  if (proto === 'io.prometheus.write.v2.Request') {
    if (!version || !/^2\.\d+\.\d+$/u.test(version)) {
      throw new RemoteWriteHttpError(415, `Unsupported remote write v2 version ${JSON.stringify(version ?? '')}`);
    }
    const selectedMode = mode ?? 'none';
    if (selectedMode !== 'none' && selectedMode !== 'stateless' && selectedMode !== 'stateless-st') {
      throw new RemoteWriteHttpError(415, `Unsupported remote write v2 mode ${JSON.stringify(selectedMode)}`);
    }
    return Object.freeze({ protocol: 'v2', mode: selectedMode });
  }
  if (proto !== undefined && proto !== 'prometheus.WriteRequest') {
    throw new RemoteWriteHttpError(415, `Unsupported remote write protobuf message ${JSON.stringify(proto)}`);
  }
  if (mode !== undefined) {throw new RemoteWriteHttpError(415, 'Remote write modes require the v2 Request message');}
  if (version && version !== '0.1.0') {
    throw new RemoteWriteHttpError(415, `Unsupported remote write version ${JSON.stringify(version)}`);
  }
  return Object.freeze({ protocol: 'v1' });
}

function validateRemoteWriteHeaders(request: IncomingMessage): RemoteWriteNegotiation {
  if (request.headers['content-encoding']?.toLowerCase().trim() !== 'snappy') {
    throw new RemoteWriteHttpError(415, 'Content-Encoding must be snappy');
  }
  const { proto, mode } = parseRemoteWriteContentType(request.headers['content-type']);
  const rawVersion = request.headers['x-prometheus-remote-write-version'];
  const version = Array.isArray(rawVersion) ? undefined : rawVersion;
  return remoteWriteProtocol(proto, mode, version);
}

async function readRemoteWriteBody(request: IncomingMessage): Promise<Buffer> {
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && Number(contentLength) > MAX_REMOTE_WRITE_REQUEST_BYTES) {
    throw new RemoteWritePayloadTooLargeError(`Remote write request exceeds ${MAX_REMOTE_WRITE_REQUEST_BYTES} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > MAX_REMOTE_WRITE_REQUEST_BYTES) {
      throw new RemoteWritePayloadTooLargeError(`Remote write request exceeds ${MAX_REMOTE_WRITE_REQUEST_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readRemoteReadBody(request: IncomingMessage): Promise<Buffer> {
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && Number(contentLength) > MAX_REMOTE_WRITE_REQUEST_BYTES) {
    throw new RemoteWritePayloadTooLargeError(`Remote read request exceeds ${MAX_REMOTE_WRITE_REQUEST_BYTES} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > MAX_REMOTE_WRITE_REQUEST_BYTES) {
      throw new RemoteWritePayloadTooLargeError(`Remote read request exceeds ${MAX_REMOTE_WRITE_REQUEST_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readOtlpBody(request: IncomingMessage): Promise<Buffer> {
  const contentEncoding = request.headers['content-encoding']?.toLowerCase().trim();
  if (contentEncoding !== undefined && contentEncoding !== '' && contentEncoding !== 'identity' && contentEncoding !== 'gzip') {
    request.resume();
    throw new OtlpHttpError(415, `Unsupported OTLP Content-Encoding ${JSON.stringify(contentEncoding)}`);
  }
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && !/^\d+$/u.test(contentLength)) {
    request.resume();
    throw new OtlpHttpError(400, 'OTLP Content-Length must be a non-negative integer');
  }
  if (contentLength !== undefined && Number(contentLength) > MAX_OTLP_REQUEST_BYTES) {
    throw new OtlpPayloadTooLargeError(`OTLP request exceeds ${MAX_OTLP_REQUEST_BYTES} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > MAX_OTLP_REQUEST_BYTES) {
      throw new OtlpPayloadTooLargeError(`OTLP request exceeds ${MAX_OTLP_REQUEST_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, size);
  if (contentEncoding === undefined || contentEncoding === '' || contentEncoding === 'identity') {return body;}
  const decompressed = await new Promise<Buffer>((resolve, reject) => {
    gunzip(body, { maxOutputLength: MAX_OTLP_REQUEST_BYTES }, (error, result) => {
      if (error) {reject(error);}
      else {resolve(result);}
    });
  }).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
      throw new OtlpPayloadTooLargeError(`OTLP request exceeds ${MAX_OTLP_REQUEST_BYTES} bytes`);
    }
    throw new OtlpHttpError(400, 'OTLP gzip body could not be decompressed', { cause: error });
  });
  return decompressed;
}

function acceptsGzip(header: string | undefined): boolean {
  if (!header) {return false;}
  let gzipQuality: number | undefined;
  let wildcardQuality: number | undefined;
  for (const entry of header.split(',')) {
    const [rawCoding, ...parameters] = entry.trim().split(';');
    const coding = rawCoding?.trim().toLowerCase();
    if (!coding) {continue;}
    let quality = 1;
    for (const parameter of parameters) {
      const [name, rawValue] = parameter.trim().split('=', 2);
      if (name?.trim().toLowerCase() !== 'q') {continue;}
      const value = rawValue?.trim();
      quality = value && /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/u.test(value) ? Number(value) : 0;
      break;
    }
    if (coding === 'gzip') {gzipQuality = quality;}
    else if (coding === '*') {wildcardQuality = quality;}
  }
  return (gzipQuality ?? wildcardQuality ?? 0) > 0;
}

function encodeVarint(value: bigint): Buffer {
  const bytes: number[] = [];
  let remainder = value;
  while (remainder >= 0x80n) {
    bytes.push(Number(remainder & 0x7fn) | 0x80);
    remainder >>= 7n;
  }
  bytes.push(Number(remainder));
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNumber: number, value: Buffer): Buffer {
  return Buffer.concat([encodeVarint(BigInt((fieldNumber << 3) | 2)), encodeVarint(BigInt(value.length)), value]);
}

function encodeOtlpPartialSuccess(rejectedDataPoints: number, errorMessage: string): Buffer {
  const rejected = encodeVarint(BigInt(rejectedDataPoints));
  const partialSuccess = Buffer.concat([
    encodeVarint(8n), rejected,
    encodeLengthDelimited(2, Buffer.from(errorMessage, 'utf8')),
  ]);
  return encodeLengthDelimited(1, partialSuccess);
}

function encodeOtlpResponse(encoding: OtlpEncoding, rejectedDataPoints = 0, errorMessage = ''): Buffer {
  if (rejectedDataPoints === 0 && errorMessage === '') {
    return encoding === 'json' ? Buffer.from('{}', 'utf8') : Buffer.alloc(0);
  }
  if (encoding === 'json') {
    return Buffer.from(JSON.stringify({ partialSuccess: {
      rejectedDataPoints: String(rejectedDataPoints),
      ...(errorMessage ? { errorMessage } : {}),
    } }), 'utf8');
  }
  return encodeOtlpPartialSuccess(rejectedDataPoints, errorMessage);
}

async function writeOtlpBody(
  response: ServerResponse,
  body: Buffer,
  encoding: OtlpEncoding,
  compress: boolean,
  statusCode = 200,
): Promise<void> {
  const payload = compress
    ? await new Promise<Buffer>((resolve, reject) => {
      gzip(body, (error, result) => error ? reject(error) : resolve(result));
    })
    : body;
  response.writeHead(statusCode, {
    'content-type': encoding === 'json' ? 'application/json' : 'application/x-protobuf',
    'content-length': String(payload.length),
    ...(compress ? { 'content-encoding': 'gzip' } : {}),
    'cache-control': 'no-store',
  });
  response.end(payload);
}

async function writeOtlpFailure(response: ServerResponse, statusCode: number, message: string): Promise<void> {
  const status = encodeLengthDelimited(2, Buffer.from(message, 'utf8'));
  await writeOtlpBody(response, status, 'protobuf', false, statusCode);
}

export async function handleOtlpMetrics(
  request: IncomingMessage,
  response: ServerResponse,
  receiver: OtlpMetricsReceiver | undefined,
  enabled: boolean,
  config: PrometheusConfig,
): Promise<void> {
  if (!enabled || !receiver) {
    await writeOtlpFailure(response, 404, 'OTLP metrics receiver is disabled. Enable --web.enable-otlp-receiver to accept requests.');
    return;
  }
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST');
    await writeOtlpFailure(response, 405, 'OTLP metrics requests use POST');
    return;
  }
  let encoding: OtlpEncoding = 'protobuf';
  let protocolHeaderValid = true;
  const contentType = request.headers['content-type'];
  if (contentType) {
    const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType === 'application/json') {encoding = 'json';}
    else if (mediaType !== 'application/x-protobuf') {protocolHeaderValid = false;}
  } else {
    protocolHeaderValid = false;
  }
  if (!protocolHeaderValid) {
    request.resume();
    await writeOtlpFailure(response, 415, 'Content-Type must be application/x-protobuf or application/json');
    return;
  }
  try {
    const body = await readOtlpBody(request);
    const result = await receiver.ingest(body, encoding, config.otlp);
    const errorMessage = result.warnings.join('; ');
    const payload = encodeOtlpResponse(encoding, result.rejectedDataPoints, errorMessage);
    await writeOtlpBody(response, payload, encoding, acceptsGzip(request.headers['accept-encoding']));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof OtlpPayloadTooLargeError) {closeOversizedRequestAfterResponse(request, response);}
    let statusCode = 500;
    if (error instanceof OtlpHttpError) {
      statusCode = error.statusCode;
    } else if (error instanceof RangeError && message.includes('exceeds')) {
      statusCode = 413;
    } else if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) {
      statusCode = 400;
    }
    await writeOtlpFailure(response, statusCode, message);
  }
}

function validateRemoteReadHeaders(request: IncomingMessage): void {
  if (request.headers['content-encoding']?.toLowerCase().trim() !== 'snappy') {
    throw new RemoteReadHttpError(415, 'Content-Encoding must be snappy');
  }
  const contentType = request.headers['content-type']?.toLowerCase() ?? '';
  if (!contentType.startsWith('application/x-protobuf')) {
    throw new RemoteReadHttpError(415, 'Content-Type must be application/x-protobuf');
  }
  const rawVersion = request.headers['x-prometheus-remote-read-version'];
  const version = Array.isArray(rawVersion) ? undefined : rawVersion;
  if (version !== undefined && version !== '0.1.0') {
    throw new RemoteReadHttpError(415, `Unsupported remote read version ${JSON.stringify(version)}`);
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
    await sendRemoteReadSamples(response, database, decoded.queries, externalLabels, signal);
    return;
  }
  response.writeHead(200, {
    'content-type': 'application/x-streamed-protobuf; proto=prometheus.ChunkedReadResponse',
    'cache-control': 'no-store',
  });
  for await (const frame of iterateRemoteReadChunkFramesAsync(database, decoded.queries, externalLabels, signal)) {
    if (!await writeResponseChunk(response, frame, signal)) {return;}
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
  const body = await encodeRemoteReadSamplesBodyAsync(database, queries, externalLabels, signal);
  if (signal.aborted || response.destroyed) {return;}
  response.writeHead(200, {
    'content-type': 'application/x-protobuf',
    'content-encoding': 'snappy',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function remoteReadErrorStatus(error: unknown): number {
  if (error instanceof RemoteReadHttpError) {return error.statusCode;}
  if (error instanceof RemoteReadUnsupportedError) {return 415;}
  if (error instanceof RemoteWritePayloadTooLargeError) {return 413;}
  if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) {return 400;}
  return 500;
}

async function handleRemoteReadError(
  request: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal,
  error: unknown,
): Promise<void> {
  if (signal.aborted || response.destroyed) {return;}
  if (response.headersSent) {
    response.destroy(error instanceof Error ? error : undefined);
    return;
  }
  if (error instanceof RemoteWritePayloadTooLargeError) {closeOversizedRequestAfterResponse(request, response);}
  sendText(response, remoteReadErrorStatus(error), `${error instanceof Error ? error.message : String(error)}\n`);
}

export async function handleRemoteRead(
  request: IncomingMessage,
  response: ServerResponse,
  database: TimeSeriesDatabase,
  externalLabels: Readonly<Record<string, string>>,
  requestSignal: AbortSignal,
): Promise<void> {
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' });
    response.end('Method not allowed\n');
    return;
  }
  try {
    validateRemoteReadHeaders(request);
    const decoded = decodeRemoteReadRequest(await readRemoteReadBody(request));
    if (requestSignal.aborted) {return;}
    await sendRemoteReadResponse(response, database, decoded, externalLabels, requestSignal);
  } catch (error) {
    await handleRemoteReadError(request, response, requestSignal, error);
  }
}

export async function handleRemoteWrite(
  request: IncomingMessage,
  response: ServerResponse,
  database: TimeSeriesDatabase,
  enabled: boolean,
  enableTypeAndUnitLabels: boolean,
): Promise<void> {
  if (!enabled) {
    sendText(response, 404, 'Remote write receiver is disabled. Enable --web.enable-remote-write-receiver to accept writes.\n');
    return;
  }
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' });
    response.end('Method not allowed\n');
    return;
  }
  let negotiation: RemoteWriteNegotiation | undefined;
  try {
    const checkRequestActive = (): void => {
      if (request.aborted || response.destroyed) {
        throw new DOMException('Remote write request was cancelled', 'AbortError');
      }
    };
    negotiation = validateRemoteWriteHeaders(request);
    const body = await readRemoteWriteBody(request);
    if (negotiation.protocol === 'v2') {
      const decoded = await decodeRemoteWriteV2Async(
        body,
        negotiation.mode,
        enableTypeAndUnitLabels,
        checkRequestActive,
      );
      checkRequestActive();
      const exemplarsWritten = await database.appendWithData(decoded.samples, decoded.exemplars, decoded.metadata);
      response.writeHead(204, {
        'cache-control': 'no-store',
        'x-prometheus-remote-write-samples-written': String(decoded.floatSamplesWritten),
        'x-prometheus-remote-write-histograms-written': String(decoded.histogramsWritten),
        'x-prometheus-remote-write-exemplars-written': String(exemplarsWritten),
      });
      response.end();
    } else {
      const decoded = await decodeRemoteWriteV1RequestAsync(body, checkRequestActive);
      checkRequestActive();
      await database.appendWithData(decoded.samples, decoded.exemplars, decoded.metadata);
      sendText(response, 200, '');
    }
  } catch (error) {
    if (request.aborted || response.destroyed) {return;}
    if (error instanceof RemoteWritePayloadTooLargeError) {closeOversizedRequestAfterResponse(request, response);}
    let statusCode = 500;
    if (error instanceof RemoteWriteHttpError) {
      statusCode = error.statusCode;
    } else if (error instanceof RemoteWriteUnsupportedError) {
      statusCode = 415;
    } else if (error instanceof RemoteWritePayloadTooLargeError) {
      statusCode = 413;
    } else if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError
      || error instanceof DuplicateSampleError || error instanceof OutOfOrderSampleError) {
      statusCode = 400;
    }
    const message = `${error instanceof Error ? error.message : String(error)}\n`;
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
  }
}

