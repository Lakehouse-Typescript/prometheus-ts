import type { IncomingMessage } from 'node:http';
import {
  MAX_REMOTE_WRITE_REQUEST_BYTES,
  RemoteWritePayloadTooLargeError,
} from '../remote/index.js';
import { RemoteWriteHttpError } from './http-remote-errors.js';

export async function readRemoteWriteBody(
  request: IncomingMessage,
): Promise<Buffer> {
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && !/^\d+$/u.test(contentLength)) {
    request.resume();
    throw new RemoteWriteHttpError(400,
      'Remote write Content-Length must be a non-negative integer',
    );
  }
  if (
    contentLength !== undefined
    && Number(contentLength) > MAX_REMOTE_WRITE_REQUEST_BYTES
  ) {
    throw new RemoteWritePayloadTooLargeError(
      `Remote write request exceeds ${MAX_REMOTE_WRITE_REQUEST_BYTES} bytes`,
    );
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > MAX_REMOTE_WRITE_REQUEST_BYTES) {
      throw new RemoteWritePayloadTooLargeError(
        `Remote write request exceeds ${MAX_REMOTE_WRITE_REQUEST_BYTES} bytes`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
