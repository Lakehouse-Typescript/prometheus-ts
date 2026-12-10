import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../util/logger.js';
import { createMetricMetadata, createStoredMetricMetadata, type MetricMetadata, type MetricMetadataSource, type StoredMetricMetadata } from '../model/metadata.js';
import { metadataSourcesFilename, walGenerationFilename } from './prometheus-wal-primitives.js';
import type { WalReplayStatus } from './wal-replay-status.js';

export function metadataIdentity(entry: StoredMetricMetadata): string {
  return JSON.stringify([
    entry.metadata.metricFamilyName,
    entry.source,
    entry.metadata.type,
    entry.metadata.help,
    entry.metadata.unit,
  ]);
}

export function metadataValuesIdentity(entry: StoredMetricMetadata): string {
  return JSON.stringify([
    entry.metadata.metricFamilyName,
    entry.metadata.type,
    entry.metadata.help,
    entry.metadata.unit,
  ]);
}

function validateMetadataSidecar(input: unknown): readonly StoredMetricMetadata[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {throw new TypeError('Invalid WAL metadata source sidecar');}
  const record = input as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.metadata)) {throw new TypeError('Unsupported WAL metadata source sidecar');}
  return Object.freeze(record.metadata.map((value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {throw new TypeError('Invalid WAL metadata source entry');}
    const entry = value as Record<string, unknown>;
    if (typeof entry.source !== 'string' || typeof entry.metadata !== 'object' || entry.metadata === null || Array.isArray(entry.metadata)) {
      throw new TypeError('Invalid WAL metadata source entry');
    }
    const metadata = entry.metadata as Record<string, unknown>;
    if (typeof metadata.metricFamilyName !== 'string' || typeof metadata.type !== 'string'
      || typeof metadata.help !== 'string' || typeof metadata.unit !== 'string') {
      throw new TypeError('Invalid WAL metadata source metadata');
    }
    return createStoredMetricMetadata({
      source: entry.source as MetricMetadataSource,
      metadata: createMetricMetadata({
        metricFamilyName: metadata.metricFamilyName,
        type: metadata.type as MetricMetadata['type'],
        help: metadata.help,
        unit: metadata.unit,
      }),
    });
  }));
}

export async function readMetadataSidecar(
  directory: string,
  walReplayStatus?: WalReplayStatus,
): Promise<readonly StoredMetricMetadata[] | undefined> {
  const path = join(directory, metadataSourcesFilename);
  try {
    return validateMetadataSidecar(JSON.parse(await readFile(path, 'utf8')) as unknown);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return undefined;}
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof SyntaxError || error instanceof TypeError || code !== undefined) {
      const reason = error instanceof Error ? error.message : String(error);
      walReplayStatus?.recordMetadataSourceSidecarRecovery();
      log('warn', `Unable to read or validate WAL metadata source sidecar ${JSON.stringify(path)}; metadata values will be recovered from the WAL with the default source "remote_write": ${reason}`);
      return undefined;
    }
    throw error;
  }
}

export async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function readOrCreateWalGeneration(directory: string): Promise<string> {
  const path = join(directory, walGenerationFilename);
  try {
    const generation = (await readFile(path, 'utf8')).trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(generation)) {
      return generation;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
  }
  const generation = randomUUID();
  const temporary = `${path}.tmp-${randomUUID()}`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(generation);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  await rename(temporary, path);
  await syncDirectory(directory);
  return generation;
}

export async function writeMetadataSidecar(directory: string, metadata: readonly StoredMetricMetadata[]): Promise<void> {
  const unique = new Map<string, StoredMetricMetadata>();
  for (const entry of metadata) {unique.set(metadataIdentity(entry), entry);}
  const temporary = join(directory, '.' + metadataSourcesFilename + '.tmp-' + randomUUID());
  const destination = join(directory, metadataSourcesFilename);
  const handle = await open(temporary, 'wx');
  try {
    await handle.writeFile(JSON.stringify({ version: 1, metadata: [...unique.values()] }));
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, destination);
    await syncDirectory(directory);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

