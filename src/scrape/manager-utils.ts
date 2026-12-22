import { createHash, randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { constants as zlibConstants, createGunzip, createZstdDecompress } from 'node:zlib';
import { createSample, normalizeLabels, type FloatSample, type Label, type Sample } from '../model/index.js';
import type { ScrapeConfig } from '../config/index.js';
import type { HttpClientRawResponse } from '../util/http-client.js';
import type { FileTargetGroup } from '../discovery/file.js';
import type { DiscoveredGroup, Target } from './targets.js';
import { ScrapeBodySizeLimitError } from '../error-definitions.js';


export const scrapeOffsetSeed = randomBytes(8).readBigUInt64BE(0);

export function collectDiscoveredGroups(
  jobs: readonly ScrapeConfig[],
  storedGroups: ReadonlyMap<string, readonly FileTargetGroup[]>,
  configurationsForJob: (job: ScrapeConfig) => readonly unknown[],
): DiscoveredGroup[] {
  const groups: DiscoveredGroup[] = [];
  for (const job of jobs) {
    const configurations = configurationsForJob(job);
    for (let index = 0; index < configurations.length; index += 1) {
      const discovered = storedGroups.get(JSON.stringify([job.jobName, index]));
      if (!discovered) {continue;}
      for (const group of discovered) {groups.push({ jobName: job.jobName, group });}
    }
  }
  return groups;
}

export async function readScrapeResponse(
  response: HttpClientRawResponse,
  bodySizeLimitBytes: number,
  enableZstdScrape: boolean,
): Promise<Uint8Array> {
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  let decoder: ReturnType<typeof createGunzip> | ReturnType<typeof createZstdDecompress> | undefined;
  if (encoding === undefined || encoding === '' || encoding === 'identity') {
    decoder = undefined;
  } else if (encoding === 'gzip' || encoding === 'x-gzip') {
    decoder = createGunzip({
      flush: zlibConstants.Z_SYNC_FLUSH,
      finishFlush: zlibConstants.Z_SYNC_FLUSH,
    });
  } else if (encoding === 'zstd') {
    if (!enableZstdScrape) {
      response.body.destroy();
      throw new TypeError('Scrape returned Zstandard content while zstd-scrape is disabled');
    }
    decoder = createZstdDecompress({
      flush: zlibConstants.ZSTD_e_continue,
      finishFlush: zlibConstants.ZSTD_e_end,
      params: { [zlibConstants.ZSTD_d_windowLogMax]: 23 },
    });
  } else {
    response.body.destroy();
    throw new TypeError(`Scrape returned unsupported content encoding ${JSON.stringify(encoding)}`);
  }

  const chunks: Buffer[] = [];
  let total = 0;
  const sink = new Writable({
    write(chunk: Buffer | Uint8Array, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (bodySizeLimitBytes > 0 && total > bodySizeLimitBytes) {
        callback(new ScrapeBodySizeLimitError(bodySizeLimitBytes));
        return;
      }
      chunks.push(buffer);
      callback();
    },
  });
  if (decoder) {await pipeline(response.body, decoder, sink);}
  else {await pipeline(response.body, sink);}
  return Buffer.concat(chunks, total);
}

export { ScrapeBodySizeLimitError } from '../error-definitions.js';

export async function enforceScrapeLimits(samples: readonly Sample[], job: ScrapeConfig, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (job.sampleLimit > 0 && samples.length > job.sampleLimit) {
    throw new RangeError(`Scrape has ${samples.length} samples after metric relabeling; sample_limit is ${job.sampleLimit}`);
  }
  if (job.labelLimit === 0 && job.labelNameLengthLimit === 0 &&
      job.labelValueLengthLimit === 0) {
    return;
  }
  for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex += 1) {
    if ((sampleIndex + 1) % 1_024 === 0 || signal.aborted) {await scrapeProcessingCheckpoint(signal);}
    const sample = samples[sampleIndex]!;
    if (job.labelLimit > 0 && sample.labels.length > job.labelLimit) {
      throw new RangeError(`Scraped sample ${sampleIndex + 1} has ${sample.labels.length} labels; label_limit is ${job.labelLimit}`);
    }
    if (job.labelNameLengthLimit === 0 && job.labelValueLengthLimit === 0) {continue;}
    for (const label of sample.labels) {
      const nameLength = Buffer.byteLength(label.name, 'utf8');
      if (job.labelNameLengthLimit > 0 && nameLength > job.labelNameLengthLimit) {
        throw new RangeError(`Scraped label name ${JSON.stringify(label.name)} has ${nameLength} UTF-8 bytes; label_name_length_limit is ${job.labelNameLengthLimit}`);
      }
      const valueLength = Buffer.byteLength(label.value, 'utf8');
      if (job.labelValueLengthLimit > 0 && valueLength > job.labelValueLengthLimit) {
        throw new RangeError(`Value for scraped label ${JSON.stringify(label.name)} has ${valueLength} UTF-8 bytes; label_value_length_limit is ${job.labelValueLengthLimit}`);
      }
    }
  }
}

export async function scrapeProcessingCheckpoint(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {throw signal.reason ?? new DOMException('Scrape processing was cancelled', 'AbortError');}
  await yieldToEventLoop();
  if (signal?.aborted) {throw signal.reason ?? new DOMException('Scrape processing was cancelled', 'AbortError');}
}

export function mergeLabels(
  metricLabels: readonly Label[],
  target: readonly Label[],
  honorLabels: boolean,
): readonly Label[] {
  // Follows Prometheus mutateSampleLabels, where an empty label value counts as absent.
  const metricValues = new Map(metricLabels.map(({ name, value }) => [name, value]));
  const labels = new Map(metricValues);
  if (honorLabels) {
    // An exposed label with an empty value still wins, which removes the target label.
    for (const { name, value } of target) {
      if (!metricValues.has(name)) {labels.set(name, value);}
    }
  } else {
    const conflicts = target.flatMap(({ name }) => {
      const value = metricValues.get(name);
      return value === undefined || value === '' ? [] : [{ name, value }];
    }).sort((left, right) => left.name.length - right.name.length);
    for (const { name, value } of target) {labels.set(name, value);}
    for (const conflict of conflicts) {
      let exportedName = `exported_${conflict.name}`;
      while ((labels.get(exportedName) ?? '') !== '') {exportedName = `exported_${exportedName}`;}
      labels.set(exportedName, conflict.value);
    }
  }
  return normalizeLabels([...labels]
    .filter(([, value]) => value !== '')
    .map(([name, value]) => ({ name, value })));
}

export function sameLabels(left: readonly Label[], right: readonly Label[]): boolean {
  return left.length === right.length && left.every((label, index) => {
    const candidate = right[index];
    return candidate?.name === label.name && candidate.value === label.value;
  });
}

export function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {return resolve();}
    const timer = setTimeout(finish, milliseconds);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function scrapeStartupDelay(target: Target): number {
  const interval = target.job.scrapeIntervalMs;
  const targetHash = createHash('sha256').update(target.id).digest().readBigUInt64BE(0);
  const phase = Number((targetHash ^ scrapeOffsetSeed) % BigInt(interval));
  const currentPhase = Date.now() % interval;
  return phase >= currentPhase ? phase - currentPhase : interval - (currentPhase - phase);
}

export function metricSample(name: string, labels: readonly Label[], timestamp: number, value: number): FloatSample {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: name }, ...labels]),
    timestamp,
    value,
  });
}

export function labelsFromStorageError(error: unknown): readonly Label[] | undefined {
  if (typeof error !== 'object' || error === null || !('sample' in error)) {return undefined;}
  const sample = error.sample;
  if (typeof sample !== 'object' || sample === null || !('labels' in sample) || !Array.isArray(sample.labels)) {
    return undefined;
  }
  return sample.labels as readonly Label[];
}

