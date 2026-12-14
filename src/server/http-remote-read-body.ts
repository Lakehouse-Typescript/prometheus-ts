import type { IncomingMessage } from 'node:http';
import { RemoteWritePayloadTooLargeError } from '../remote/index.js';
import { RemoteReadHttpError } from './http-remote-errors.js';

export async function readRemoteReadBody(
  request: IncomingMessage,
  maxRequestBytes: number,
): Promise<Buffer> {
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined) {
    if (!/^\d+$/u.test(contentLength)) {
      request.resume();
      throw new RemoteReadHttpError(400,
        'Remote read Content-Length must be a non-negative integer',
      );
    }
    if (Number(contentLength) > maxRequestBytes) {
      throw new RemoteWritePayloadTooLargeError(
        `Remote read request exceeds ${maxRequestBytes} bytes`,
      );
    }
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > maxRequestBytes) {
      throw new RemoteWritePayloadTooLargeError(
        `Remote read request exceeds ${maxRequestBytes} bytes`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
