import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { readPrometheusBlockMeta, type PrometheusBlockMeta } from '../tsdb/prometheus-block.js';

const blockIdPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;

export type TsdbBlockSummary = Readonly<{
  ulid: string;
  minTime: number;
  maxTime: number;
  durationMs: number;
  numSamples: number;
  numChunks: number;
  numSeries: number;
  sizeBytes: number;
}>;

type BlockDirectory = Readonly<{ path: string; entries: readonly import('node:fs').Dirent[] }>;

async function readDirectory(path: string): Promise<readonly import('node:fs').Dirent[]> {
  return readdir(path, { withFileTypes: true });
}

async function resolveBlocksDirectory(path: string): Promise<BlockDirectory> {
  const entries = await readDirectory(path);
  const directBlocks = entries.filter((entry) => entry.isDirectory() && blockIdPattern.test(entry.name));
  if (directBlocks.length > 0) {return Object.freeze({ path, entries: directBlocks });}

  const nestedBlocks = entries.find((entry) => entry.isDirectory() && entry.name === 'blocks');
  if (nestedBlocks) {
    const nestedPath = join(path, 'blocks');
    const nestedEntries = await readDirectory(nestedPath);
    return Object.freeze({
      path: nestedPath,
      entries: nestedEntries.filter((entry) => entry.isDirectory() && blockIdPattern.test(entry.name)),
    });
  }

  return Object.freeze({ path, entries: directBlocks });
}

export async function listTsdbBlockDirectories(path = 'data'): Promise<readonly string[]> {
  const blocksDirectory = await resolveBlocksDirectory(path);
  return Object.freeze(blocksDirectory.entries
    .map((entry) => join(blocksDirectory.path, entry.name))
    .sort((left, right) => left.localeCompare(right)));
}

async function directorySize(directory: string): Promise<number> {
  let total = 0;
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of await readDirectory(current)) {
      const entryPath = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.isFile()) {
        const details = await stat(entryPath);
        total += details.size;
        if (!Number.isSafeInteger(total)) {throw new RangeError(`Block size exceeds the supported integer range at ${entryPath}`);}
      }
    }
  }
  return total;
}

function summarizeBlock(meta: PrometheusBlockMeta, sizeBytes: number): TsdbBlockSummary {
  const durationMs = meta.maxTime - meta.minTime;
  if (!Number.isSafeInteger(durationMs)) {throw new RangeError(`Block ${meta.ulid} duration exceeds the supported integer range`);}
  return Object.freeze({
    ulid: meta.ulid,
    minTime: meta.minTime,
    maxTime: meta.maxTime,
    durationMs,
    numSamples: meta.stats.numSamples,
    numChunks: meta.stats.numChunks,
    numSeries: meta.stats.numSeries,
    sizeBytes,
  });
}

export async function listTsdbBlocks(path = 'data'): Promise<readonly TsdbBlockSummary[]> {
  const blocksDirectory = await resolveBlocksDirectory(path);
  const blocks = await Promise.all(blocksDirectory.entries.map(async (entry) => {
    const directory = join(blocksDirectory.path, entry.name);
    const meta = await readPrometheusBlockMeta(directory);
    if (meta.ulid !== basename(directory)) {throw new TypeError(`Block directory ${directory} does not match metadata ULID ${meta.ulid}`);}
    return summarizeBlock(meta, await directorySize(directory));
  }));
  blocks.sort((left, right) => left.minTime - right.minTime || left.ulid.localeCompare(right.ulid));
  return Object.freeze(blocks);
}

export async function findTsdbBlockDirectory(path = 'data', ulid?: string): Promise<string> {
  const blocksDirectory = await resolveBlocksDirectory(path);
  const candidates = await Promise.all(blocksDirectory.entries.map(async (entry) => {
    const directory = join(blocksDirectory.path, entry.name);
    const meta = await readPrometheusBlockMeta(directory);
    if (meta.ulid !== entry.name) {throw new TypeError(`Block directory ${directory} does not match metadata ULID ${meta.ulid}`);}
    return Object.freeze({ directory, meta });
  }));
  if (ulid !== undefined) {
    const candidate = candidates.find(({ meta }) => meta.ulid === ulid);
    if (!candidate) {throw new TypeError(`TSDB block ${JSON.stringify(ulid)} was not found in ${path}`);}
    return candidate.directory;
  }
  candidates.sort((left, right) => right.meta.maxTime - left.meta.maxTime || right.meta.ulid.localeCompare(left.meta.ulid));
  const latest = candidates[0];
  if (!latest) {throw new TypeError(`No TSDB blocks found in ${path}`);}
  return latest.directory;
}

function formatDuration(durationMs: number): string {
  if (durationMs === 0) {return '0s';}
  if (durationMs < 1_000) {return `${durationMs}ms`;}
  const hours = Math.floor(durationMs / 3_600_000);
  const minutes = Math.floor((durationMs % 3_600_000) / 60_000);
  const seconds = (durationMs % 60_000) / 1_000;
  const secondsText = Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(3).replace(/0+$/u, '').replace(/\.$/u, '')}s`;
  if (hours > 0) {return `${hours}h${minutes}m${secondsText}`;}
  if (minutes > 0) {return `${minutes}m${secondsText}`;}
  return secondsText;
}

function formatTime(timestamp: number, humanReadable: boolean): string {
  if (!humanReadable) {return String(timestamp);}
  const seconds = Math.trunc(timestamp / 1_000);
  const date = new Date(seconds * 1_000);
  if (!Number.isFinite(date.getTime())) {return String(timestamp);}
  return `${date.toISOString().replace('T', ' ').replace('.000Z', ' +0000 UTC')}`;
}

function formatBytes(bytes: number, humanReadable: boolean): string {
  if (!humanReadable || bytes < 1_024) {return String(bytes);}
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let amount = bytes;
  let unit = 'B';
  for (const candidate of units) {
    amount /= 1_024;
    unit = candidate;
    if (amount < 1_024 || candidate === units.at(-1)) {break;}
  }
  return `${amount.toFixed(1)} ${unit}`;
}

export function formatTsdbBlockList(blocks: readonly TsdbBlockSummary[], humanReadable = false): string {
  const headers = ['BLOCK ULID', 'MIN TIME', 'MAX TIME', 'DURATION', 'NUM SAMPLES', 'NUM CHUNKS', 'NUM SERIES', 'SIZE'];
  const rows = blocks.map((block) => [
    block.ulid,
    formatTime(block.minTime, humanReadable),
    formatTime(block.maxTime, humanReadable),
    formatDuration(block.durationMs),
    String(block.numSamples),
    String(block.numChunks),
    String(block.numSeries),
    formatBytes(block.sizeBytes, humanReadable),
  ]);
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => row[column]!.length)));
  const formatRow = (row: readonly string[]): string => row.map((value, column) => value.padEnd(widths[column]!)).join('  ').trimEnd();
  return [formatRow(headers), ...rows.map(formatRow)].join('\n');
}
