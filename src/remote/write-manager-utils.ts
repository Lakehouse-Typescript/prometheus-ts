import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  copyFile,
  link,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { RemoteWriteConfig } from '../config/index.js';
import { HttpClient, readHttpResponseText } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';

import type {
  JournalEntry,
  JournalCorruption,
  JournalLine,
  QueuedRequest,
  RemoteResponse,
  RequestSettings,
  ResponseResult,
} from './write-manager-types.js';
import {
  MAX_REMOTE_WRITE_REQUEST_BYTES,
  snappyBlockDecompressedLength,
} from './write-v1-snappy.js';

const maximumRemoteWriteBodyBase64Length =
  Math.ceil(MAX_REMOTE_WRITE_REQUEST_BYTES / 3) * 4;
const maximumRemoteWriteJournalLineBytes =
  maximumRemoteWriteBodyBase64Length + 4_096;
const remoteWriteBase64Alphabet =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const remoteWriteBase64Pattern = new RegExp(
  '^(?:[A-Za-z0-9+/]{4})*' + '(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$',
  'u',
);

export function queueIdentity(config: RemoteWriteConfig): string {
  return config.name ?? config.url;
}

export function displayTarget(config: RemoteWriteConfig): string {
  if (config.name) {
    return config.name;
  }
  const url = new URL(config.url);
  return `${url.protocol}//${url.host}${url.pathname}`;
}

export function queueMemoryItems(
  request: Pick<QueuedRequest, 'samples' | 'histograms' | 'exemplars'>,
): number {
  return Math.max(1, request.samples + request.histograms + request.exemplars);
}

export function queuePath(
  directory: string,
  config: RemoteWriteConfig,
): string {
  const key = createHash('sha256')
    .update(queueIdentity(config))
    .digest('hex')
    .slice(0, 32);
  return join(directory, `${key}.jsonl`);
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function cleanInterruptedJournalCompactions(
  path: string,
): Promise<void> {
  const directory = dirname(path);
  const temporaryPrefix = `${basename(path)}.tmp-`;
  const repairPrefix = `.repair-${basename(path)}-`;
  const entries = await readdir(directory, { withFileTypes: true });
  let removedAny = false;
  for (const entry of entries) {
    const interruptedCompaction =
      entry.isFile() && entry.name.startsWith(temporaryPrefix);
    const interruptedRepair =
      entry.isDirectory() && entry.name.startsWith(repairPrefix);
    if (!interruptedCompaction && !interruptedRepair) {
      continue;
    }
    await rm(join(directory, entry.name), { recursive: true, force: true });
    removedAny = true;
  }
  if (removedAny) {
    await syncDirectory(directory);
  }
}

export async function* readJournalLines(
  path: string,
): AsyncGenerator<JournalLine> {
  const stream = createReadStream(path);
  let lineOffset = 0;
  let lineLength = 0;
  let lineParts: Buffer[] = [];
  let oversized = false;
  const appendSegment = (segment: Buffer): void => {
    if (segment.length === 0) {
      return;
    }
    lineLength += segment.length;
    if (oversized) {
      return;
    }
    if (lineLength > maximumRemoteWriteJournalLineBytes) {
      oversized = true;
      lineParts = [];
      return;
    }
    lineParts.push(segment);
  };
  try {
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk)) {
        throw new TypeError(
          'Remote write queue journal stream returned non-binary data',
        );
      }
      let chunkOffset = 0;
      while (true) {
        const newlineOffset = chunk.indexOf(0x0a, chunkOffset);
        if (newlineOffset < 0) {
          break;
        }
        appendSegment(chunk.subarray(chunkOffset, newlineOffset));
        yield Object.freeze({
          offset: lineOffset,
          bytes: oversized
            ? Buffer.alloc(0)
            : Buffer.concat(lineParts, lineLength),
          terminated: true,
          oversized,
        });
        lineOffset += lineLength + 1;
        lineLength = 0;
        lineParts = [];
        oversized = false;
        chunkOffset = newlineOffset + 1;
      }
      appendSegment(chunk.subarray(chunkOffset));
    }
    if (lineLength > 0 || oversized) {
      yield Object.freeze({
        offset: lineOffset,
        bytes: oversized
          ? Buffer.alloc(0)
          : Buffer.concat(lineParts, lineLength),
        terminated: false,
        oversized,
      });
    }
  } finally {
    stream.destroy();
  }
}

export async function preserveRemoteWriteJournalRecovery(
  path: string,
  originalBytes: number,
  corruptionCount: number,
  corruptions: readonly JournalCorruption[],
  recoveredRecordCount: number,
): Promise<string> {
  const directory = dirname(path);
  const journalName = basename(path);
  const temporary = join(directory, `.repair-${journalName}-${randomUUID()}`);
  const archive = join(directory, `.corrupt-${journalName}-${randomUUID()}`);
  await mkdir(temporary, { mode: 0o700 });
  try {
    const originalPath = join(temporary, journalName);
    await link(path, originalPath).catch(() => copyFile(path, originalPath));
    const original = await open(originalPath, 'r+');
    try {
      await original.sync();
    } finally {
      await original.close();
    }
    const manifest = await open(join(temporary, 'recovery.json'), 'wx', 0o600);
    try {
      await manifest.writeFile(
        `${JSON.stringify(
          {
            version: 1,
            createdAt: new Date().toISOString(),
            sourceJournal: journalName,
            originalBytes,
            corruptionCount,
            corruptionDetailsTruncated: corruptionCount > corruptions.length,
            recoveredRecordCount,
            corruptions,
          },
          null,
          2,
        )}\n`,
      );
      await manifest.sync();
    } finally {
      await manifest.close();
    }
    await syncDirectory(temporary);
    await rename(temporary, archive);
    await syncDirectory(directory);
    return archive;
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }
}

export async function requestSettings(
  config: RemoteWriteConfig,
): Promise<RequestSettings> {
  const client = new HttpClient(config.httpConfig, process.cwd());
  try {
    await client.validate();
    return Object.freeze({ client });
  } catch (error) {
    await client.close();
    throw error;
  }
}

export function retryAfterMs(header: string | undefined): number | undefined {
  if (!header) {
    return undefined;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(seconds * 1_000));
  }
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

export function waitForRetry(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const deadline = performance.now() + milliseconds;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const schedule = (): void => {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {finish(); return;}
      timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
      timer.unref();
    };
    signal.addEventListener('abort', finish, { once: true });
    schedule();
  });
}

export async function sendSingleRequest(
  url: URL,
  headers: Readonly<Record<string, string>>,
  settings: RequestSettings,
  body: Buffer,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<RemoteResponse> {
  const requestSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(timeoutMs),
  ]);
  const response = await settings.client.request(url, {
    method: 'POST',
    headers,
    body,
    signal: requestSignal,
  });
  const responseBody = await readHttpResponseText(response, 4_096);
  const responseHeaders = Object.fromEntries(
    [
      'retry-after',
      'x-prometheus-remote-write-samples-written',
      'x-prometheus-remote-write-histograms-written',
      'x-prometheus-remote-write-exemplars-written',
    ].map((name) => [name, response.headers.get(name) ?? undefined]),
  );
  return Object.freeze({
    statusCode: response.status,
    headers: responseHeaders,
    body: responseBody,
  });
}

export async function sendRequest(
  config: RemoteWriteConfig,
  settings: RequestSettings,
  queued: QueuedRequest,
  signal: AbortSignal,
): Promise<RemoteResponse> {
  const isV2 = queued.protobufMessage === 'io.prometheus.write.v2.Request';
  const headers: Readonly<Record<string, string>> = {
    'content-encoding': 'snappy',
    'content-type': isV2
      ? 'application/x-protobuf;proto=io.promet' +
        'heus.write.v2.Request' +
        `${queued.mode === 'none' ? '' : `;mode=${queued.mode}`}`
      : 'application/x-protobuf',
    'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
    'x-prometheus-remote-write-version': isV2 ? '2.0.0' : '0.1.0',
    ...config.headers,
  };
  return sendSingleRequest(
    new URL(config.url),
    headers,
    settings,
    queued.body,
    config.timeoutMs,
    signal,
  );
}

export function responseResult(
  config: RemoteWriteConfig,
  queued: QueuedRequest,
  response: RemoteResponse,
): ResponseResult {
  const detail = response.body.trim();
  const error = new Error(
    'Remote write endpoint returned HTTP ' +
      `${response.statusCode}` +
      `${detail ? `: ${detail}` : ''}`,
  );
  if (response.statusCode >= 200 && response.statusCode < 300) {
    if (response.statusCode === 202) {
      return { success: true, permanent: false };
    }
    if (queued.protobufMessage === 'io.prometheus.write.v2.Request') {
      const writtenHeaders = [
        'x-prometheus-remote-write-samples-written',
        'x-prometheus-remote-write-histograms-written',
        'x-prometheus-remote-write-exemplars-written',
      ];
      if (
        writtenHeaders.every((header) => response.headers[header] === undefined)
      ) {
        return {
          success: false,
          permanent: true,
          error: new Error(
            'Remote write v2 receiver omitted all written headers; ' +
              'check receiver protocol support',
          ),
        };
      }
      const expected = [
        ['x-prometheus-remote-write-samples-written', queued.samples],
        ['x-prometheus-remote-write-histograms-written', queued.histograms],
      ] as const;
      let droppedSamples = 0;
      for (const [header, count] of expected) {
        const value = response.headers[header] ?? '0';
        if (!/^\d+$/u.test(value) || Number(value) > count) {
          return {
            success: false,
            permanent: false,
            error: new Error(
              'Remote write v2 response header ' +
                `${header}` +
                ' is invalid for ' +
                `${count}` +
                ' written',
            ),
          };
        }
        droppedSamples += count - Number(value);
      }
      const writtenExemplarsText =
        response.headers['x-prometheus-remote-write-exemplars-written'] ?? '0';
      if (
        !/^\d+$/u.test(writtenExemplarsText) ||
        Number(writtenExemplarsText) > queued.exemplars
      ) {
        return {
          success: false,
          permanent: false,
          error: new Error(
            'Remote write v2 response did not confirm a valid exemplar count',
          ),
        };
      }
      return {
        success: true,
        permanent: false,
        droppedSamples,
        droppedExemplars: queued.exemplars - Number(writtenExemplarsText),
      };
    }
    return { success: true, permanent: false };
  }
  if (
    response.statusCode >= 500 ||
    (response.statusCode === 429 && config.queueConfig.retryOnHttp429 === true)
  ) {
    const retry = retryAfterMs(response.headers['retry-after']);
    return {
      success: false,
      permanent: false,
      error,
      ...(retry === undefined ? {} : { retryAfterMs: retry }),
    };
  }
  return { success: false, error, permanent: true };
}

export function validateEnqueueJournalEntry(
  entry: Extract<JournalEntry, { type: 'enqueue' }>,
): number {
  if (!hasValidEnqueueCounts(entry)) {
    throw new TypeError('Invalid remote write queue request record');
  }
  if (
    entry.shard !== undefined &&
    (!Number.isSafeInteger(entry.shard) || entry.shard < 0)
  ) {
    throw new TypeError('Invalid remote write queue shard');
  }
  if (!hasValidEnqueueTimestampRange(entry)) {
    throw new TypeError('Invalid remote write queue request timestamp range');
  }
  const protobufMessage = entry.protobufMessage ?? 'prometheus.WriteRequest';
  const mode = entry.mode ?? 'none';
  const validMessage =
    protobufMessage === 'prometheus.WriteRequest' ||
    protobufMessage === 'io.prometheus.write.v2.Request';
  const validMode =
    mode === 'none' || mode === 'stateless' || mode === 'stateless-st';
  validateRemoteWriteJournalBody(entry.body);
  if (!validMessage || !validMode) {
    throw new TypeError('Invalid remote write queue request record');
  }
  const prefix = Buffer.from(entry.body.slice(0, 12), 'base64');
  return snappyBlockDecompressedLength(prefix, Number.MAX_SAFE_INTEGER);
}

export function validateRemoteWriteJournalBody(body: string): void {
  if (body.length > maximumRemoteWriteBodyBase64Length) {
    throw new TypeError(
      'Remote write queue request exceeds the maximum request size',
    );
  }
  if (body.length % 4 !== 0 || !remoteWriteBase64Pattern.test(body)) {
    throw new TypeError('Invalid remote write queue request body');
  }
  let padding = 0;
  if (body.endsWith('=')) {
    padding = body.endsWith('==') ? 2 : 1;
  }
  const decodedLength = (body.length / 4) * 3 - padding;
  if (decodedLength > MAX_REMOTE_WRITE_REQUEST_BYTES) {
    throw new TypeError(
      'Remote write queue request exceeds the maximum request size',
    );
  }
  if (padding > 0) {
    const finalValue = remoteWriteBase64Alphabet.indexOf(
      body[body.length - padding - 1]!,
    );
    const unusedBits = padding === 2 ? 4 : 2;
    if (finalValue < 0 || (finalValue & ((1 << unusedBits) - 1)) !== 0) {
      throw new TypeError('Invalid remote write queue request body');
    }
  }
}

export function decodeRemoteWriteJournalBody(body: string): Buffer {
  validateRemoteWriteJournalBody(body);
  const decoded = Buffer.from(body, 'base64');
  if (decoded.length > MAX_REMOTE_WRITE_REQUEST_BYTES) {
    throw new TypeError(
      'Remote write queue request exceeds the maximum request size',
    );
  }
  return decoded;
}

function hasValidEnqueueCounts(
  entry: Extract<JournalEntry, { type: 'enqueue' }>,
): boolean {
  return (
    typeof entry.body === 'string' &&
    Number.isSafeInteger(entry.samples) &&
    Number.isSafeInteger(entry.histograms) &&
    Number.isSafeInteger(entry.exemplars) &&
    entry.samples >= 0 &&
    entry.histograms >= 0 &&
    entry.exemplars >= 0 &&
    Number.isSafeInteger(entry.samples + entry.histograms) &&
    typeof entry.id === 'string' &&
    entry.id.length > 0
  );
}

function hasValidEnqueueTimestampRange(
  entry: Extract<JournalEntry, { type: 'enqueue' }>,
): boolean {
  return !(
    (entry.minTimestamp !== undefined &&
      !Number.isSafeInteger(entry.minTimestamp)) ||
    (entry.maxTimestamp !== undefined &&
      !Number.isSafeInteger(entry.maxTimestamp)) ||
    (entry.minTimestamp !== undefined &&
      entry.maxTimestamp !== undefined &&
      entry.minTimestamp > entry.maxTimestamp)
  );
}

export function journalLine(entry: JournalEntry): Buffer {
  return Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
}
