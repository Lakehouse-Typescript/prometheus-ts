import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzip, createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import type { PrometheusConfig } from '../config/index.js';
import {
  DuplicateSampleError,
  FutureSampleError,
  OutOfOrderSampleError,
} from '../tsdb/database.js';
import {
  OtlpRequestError,
  type OtlpMetricsReceiver,
  type OtlpEncoding,
} from '../otlp/receiver.js';
import {
  closeIncompleteRequestAfterResponse,
  closeOversizedRequestAfterResponse,
} from './http-response.js';
import {
  OtlpHttpError,
  OtlpPayloadTooLargeError,
} from './http-remote-errors.js';

function isOtlpRequestLimitError(error: unknown): boolean {
  return (
    error instanceof RangeError &&
    /^(?:OTLP request exceeds \d+ bytes|request exceeds receiver limit)$/u.test(
      error.message,
    )
  );
}
import { log } from '../util/logger.js';

async function readOtlpBody(
  request: IncomingMessage,
  maxRequestBytes: number,
): Promise<Buffer> {
  const contentEncoding = request.headers['content-encoding']
    ?.toLowerCase()
    .trim();
  if (
    contentEncoding !== undefined &&
    contentEncoding !== '' &&
    contentEncoding !== 'identity' &&
    contentEncoding !== 'gzip'
  ) {
    request.resume();
    throw new OtlpHttpError(
      415,
      `Unsupported OTLP Content-Encoding ${JSON.stringify(contentEncoding)}`,
    );
  }
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && !/^\d+$/u.test(contentLength)) {
    request.resume();
    throw new OtlpHttpError(
      400,
      'OTLP Content-Length must be a non-negative integer',
    );
  }
  if (contentLength !== undefined && Number(contentLength) > maxRequestBytes) {
    throw new OtlpPayloadTooLargeError(
      `OTLP request exceeds ${maxRequestBytes} bytes`,
    );
  }
  const tooLarge = (): OtlpPayloadTooLargeError =>
    new OtlpPayloadTooLargeError(
      `OTLP request exceeds ${maxRequestBytes} bytes`,
    );
  async function* limitedInput(): AsyncGenerator<Buffer> {
    let size = 0;
    for await (const part of request.iterator({ destroyOnReturn: false })) {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
      size += chunk.length;
      if (size > maxRequestBytes) {
        throw tooLarge();
      }
      yield chunk;
    }
  }
  const input = Readable.from(limitedInput());
  const inflater = contentEncoding === 'gzip' ? createGunzip() : undefined;
  if (inflater) {
    input.on('error', (error) => inflater.destroy(error));
    input.pipe(inflater);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of inflater ?? input) {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
      size += chunk.length;
      if (size > maxRequestBytes) {
        throw tooLarge();
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    if (error instanceof OtlpPayloadTooLargeError) {
      throw error;
    }
    if (!inflater) {
      throw error;
    }
    throw new OtlpHttpError(400, 'OTLP gzip body could not be decompressed', {
      cause: error,
    });
  } finally {
    input.destroy();
    inflater?.destroy();
  }
}

function acceptsGzip(header: string | undefined): boolean {
  if (!header) {
    return false;
  }
  let gzipQuality: number | undefined;
  let wildcardQuality: number | undefined;
  for (const entry of header.split(',')) {
    const [rawCoding, ...parameters] = entry.trim().split(';');
    const coding = rawCoding?.trim().toLowerCase();
    if (!coding) {
      continue;
    }
    let quality = 1;
    for (const parameter of parameters) {
      const rawParameter = parameter.trim();
      const separator = rawParameter.indexOf('=');
      const name =
        separator === -1 ? rawParameter : rawParameter.slice(0, separator);
      const rawValue =
        separator === -1 ? undefined : rawParameter.slice(separator + 1);
      if (name?.trim().toLowerCase() !== 'q') {
        continue;
      }
      const value = rawValue?.trim();
      quality =
        value && /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.test(value)
          ? Number(value)
          : 0;
      break;
    }
    if (coding === 'gzip') {
      gzipQuality = quality;
    } else if (coding === '*') {
      wildcardQuality = quality;
    }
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
  return Buffer.concat([
    encodeVarint(BigInt((fieldNumber << 3) | 2)),
    encodeVarint(BigInt(value.length)),
    value,
  ]);
}

function encodeOtlpPartialSuccess(
  rejectedDataPoints: number,
  errorMessage: string,
): Buffer {
  const rejected = encodeVarint(BigInt(rejectedDataPoints));
  const partialSuccess = Buffer.concat([
    encodeVarint(8n),
    rejected,
    encodeLengthDelimited(2, Buffer.from(errorMessage, 'utf8')),
  ]);
  return encodeLengthDelimited(1, partialSuccess);
}

function encodeOtlpResponse(
  encoding: OtlpEncoding,
  rejectedDataPoints = 0,
  errorMessage = '',
): Buffer {
  if (rejectedDataPoints === 0 && errorMessage === '') {
    return encoding === 'json' ? Buffer.from('{}', 'utf8') : Buffer.alloc(0);
  }
  if (encoding === 'json') {
    return Buffer.from(
      JSON.stringify({
        partialSuccess: {
          rejectedDataPoints: String(rejectedDataPoints),
          ...(errorMessage ? { errorMessage } : {}),
        },
      }),
      'utf8',
    );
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
        gzip(body, (error, result) =>
          error ? reject(error) : resolve(result),
        );
      })
    : body;
  response.writeHead(statusCode, {
    'content-type':
      encoding === 'json' ? 'application/json' : 'application/x-protobuf',
    'content-length': String(payload.length),
    ...(compress ? { 'content-encoding': 'gzip' } : {}),
    'cache-control': 'no-store',
  });
  response.end(payload);
}

async function writeOtlpFailure(
  response: ServerResponse,
  statusCode: number,
  message: string,
): Promise<void> {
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
    closeIncompleteRequestAfterResponse(request, response);
    await writeOtlpFailure(
      response,
      404,
      'OTLP metrics receiver is disabled. ' +
        'Enable --web.enable-otlp-receiver to accept requests.',
    );
    return;
  }
  if (request.method !== 'POST') {
    closeIncompleteRequestAfterResponse(request, response);
    response.setHeader('allow', 'POST');
    await writeOtlpFailure(response, 405, 'OTLP metrics requests use POST');
    return;
  }
  let encoding: OtlpEncoding = 'protobuf';
  let protocolHeaderValid = true;
  const contentType = request.headers['content-type'];
  if (contentType) {
    const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType === 'application/json') {
      encoding = 'json';
    } else if (mediaType !== 'application/x-protobuf') {
      protocolHeaderValid = false;
    }
  } else {
    protocolHeaderValid = false;
  }
  if (!protocolHeaderValid) {
    closeIncompleteRequestAfterResponse(request, response);
    await writeOtlpFailure(
      response,
      415,
      'Content-Type must be application/x-protobuf or application/json',
    );
    return;
  }
  const releaseRequest = receiver.tryAcquireRequest();
  if (!releaseRequest) {
    closeIncompleteRequestAfterResponse(request, response);
    response.setHeader('retry-after', '1');
    await writeOtlpFailure(response, 503, 'OTLP receiver is busy');
    return;
  }
  try {
    const body = await readOtlpBody(request, receiver.maxRequestBytes);
    const result = await receiver.ingest(body, encoding, config.otlp);
    const errorMessage = result.warnings.join('; ');
    const payload = encodeOtlpResponse(
      encoding,
      result.rejectedDataPoints,
      errorMessage,
    );
    await writeOtlpBody(
      response,
      payload,
      encoding,
      acceptsGzip(request.headers['accept-encoding']),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      error instanceof OtlpPayloadTooLargeError ||
      isOtlpRequestLimitError(error)
    ) {
      closeOversizedRequestAfterResponse(request, response);
    } else {
      closeIncompleteRequestAfterResponse(request, response);
    }
    let statusCode = 500;
    if (isOtlpRequestLimitError(error)) {
      statusCode = 413;
    } else if (error instanceof OtlpHttpError) {
      statusCode = error.statusCode;
    } else if (
      error instanceof OtlpRequestError ||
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
        `Unhandled OTLP metrics failure: ${request.method ?? 'UNKNOWN'} ` +
          '/api/v1/otlp/v1/metrics ' +
          `(${errorName})`,
      );
    }
    await writeOtlpFailure(
      response,
      statusCode,
      statusCode >= 500 ? 'Internal server error' : message,
    );
  } finally {
    releaseRequest();
  }
}
