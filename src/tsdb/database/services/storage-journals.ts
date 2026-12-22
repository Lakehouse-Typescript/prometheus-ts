import { open, readFile, rename, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  readPrometheusBlockIndex,
  readPrometheusBlockMeta,
} from '../../prometheus-block.js';
import {
  recoverCommittedPrometheusWalReplacement,
} from '../../prometheus-wal-repair.js';
import { syncDirectory } from '../locking.js';
import type { DeletionRecord } from '../options.js';

type CompactionCommitJournal = Readonly<{
  version: 1 | 2 | 3;
  outputs: readonly string[];
  parents: readonly string[];
  superseded: readonly string[];
  walReplacementStage?: string;
}>;

const walStagePattern = new RegExp(
  '^wal\\.stage-[0-9a-f]{8}-[0-9a-f]{4}-' +
    '[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  'u',
);

export function isWalStageName(value: unknown): value is string {
  return typeof value === 'string' && walStagePattern.test(value);
}

type PendingCompactionOutputs = Readonly<{
  version: 1;
  outputs: readonly string[];
}>;

export async function readPendingCompactionOutputsFile(
  blockDirectory: string,
): Promise<PendingCompactionOutputs | undefined> {
  let contents: Buffer;
  try {
    contents = await readFile(
      join(blockDirectory, 'compaction-pending-outputs.json'),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  const parsed = JSON.parse(contents.toString('utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError(
      'The TSDB pending compaction outputs journal must contain an object',
    );
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.version !== 1 ||
    !Array.isArray(record.outputs) ||
    record.outputs.length === 0 ||
    record.outputs.some(
      (value) =>
        typeof value !== 'string' ||
        !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(value),
    )
  ) {
    throw new TypeError(
      'The TSDB pending compaction outputs journal has an invalid format',
    );
  }
  const outputs = record.outputs as string[];
  if (new Set(outputs).size !== outputs.length) {
    throw new TypeError(
      'The TSDB pending compaction outputs journal contains ' +
        'duplicate block ULIDs',
    );
  }
  return Object.freeze({ version: 1, outputs: Object.freeze([...outputs]) });
}

export async function writeAtomicJsonFile(
  directory: string,
  filename: string,
  value: unknown,
): Promise<void> {
  const path = join(directory, filename);
  const temporaryPath = `${path}.tmp-${randomBytes(8).toString('hex')}`;
  const handle = await open(temporaryPath, 'wx');
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporaryPath, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(temporaryPath, path);
    await syncDirectory(directory);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export async function readCompactionCommitJournalFile(
  blockDirectory: string,
): Promise<CompactionCommitJournal | undefined> {
  let contents: Buffer;
  try {
    contents = await readFile(join(blockDirectory, 'compaction-commit.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  const parsed = JSON.parse(contents.toString('utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError(
      'The TSDB compaction commit journal must contain an object',
    );
  }
  const record = parsed as Record<string, unknown>;
  const readUlids = (
    key: 'outputs' | 'parents' | 'superseded',
  ): readonly string[] => {
    const values = record[key];
    if (
      !Array.isArray(values) ||
      values.some(
        (value) =>
          typeof value !== 'string' ||
          !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(value),
      )
    ) {
      throw new TypeError(
        `The TSDB compaction commit journal contains invalid ${key}`,
      );
    }
    const unique = new Set(values);
    if (unique.size !== values.length) {
      throw new TypeError(
        `The TSDB compaction commit journal contains duplicate ${key}`,
      );
    }
    return Object.freeze([...values] as string[]);
  };
  if (record.version !== 1 && record.version !== 2 && record.version !== 3) {
    throw new TypeError(
      'The TSDB compaction commit journal has an unsupported format',
    );
  }
  const outputs = readUlids('outputs');
  const parents = readUlids('parents');
  const superseded = record.version === 1 ? parents : readUlids('superseded');
  const walReplacementStage =
    record.version === 3 ? record.walReplacementStage : undefined;
  if (
    walReplacementStage !== undefined &&
    !isWalStageName(walReplacementStage)
  ) {
    throw new TypeError(
      'The TSDB compaction commit journal contains an invalid ' +
        'WAL replacement stage',
    );
  }
  if (
    (record.version === 1 && (outputs.length === 0 || parents.length === 0)) ||
    (record.version === 2 && superseded.length === 0) ||
    (record.version === 3 &&
      superseded.length === 0 &&
      outputs.length === 0 &&
      walReplacementStage === undefined) ||
    outputs.some((ulid) => superseded.includes(ulid)) ||
    parents.some((ulid) => !superseded.includes(ulid))
  ) {
    throw new TypeError(
      'The TSDB compaction commit journal contains an invalid block set',
    );
  }
  return Object.freeze({
    version: record.version,
    outputs,
    parents,
    superseded,
    ...(walReplacementStage === undefined ? {} : { walReplacementStage }),
  });
}

export async function recoverPendingCompactionWalReplacement(
  blockDirectory: string,
  walDirectory: string,
): Promise<void> {
  const journal = await readCompactionCommitJournalFile(blockDirectory);
  if (!journal?.walReplacementStage) {
    return;
  }
  const linkedParents = new Set<string>();
  for (const ulid of journal.outputs) {
    const directory = join(blockDirectory, ulid);
    const metadata = await readPrometheusBlockMeta(directory);
    const index = await readPrometheusBlockIndex(directory, {
      lazySeries: true,
    });
    if (metadata.ulid !== ulid || index.meta.ulid !== ulid) {
      throw new Error(
        `Committed TSDB compaction output ${ulid} does not match its directory`,
      );
    }
    for (const parent of metadata.compaction.parents ?? []) {
      linkedParents.add(parent.ulid);
    }
  }
  const expectedParents = new Set(journal.parents);
  if (
    linkedParents.size !== expectedParents.size ||
    [...linkedParents].some((ulid) => !expectedParents.has(ulid))
  ) {
    throw new TypeError(
      'The TSDB compaction commit journal does not match ' +
        'its output block parents',
    );
  }
  await recoverCommittedPrometheusWalReplacement(
    walDirectory,
    journal.walReplacementStage,
  );
}

export async function readDeletionJournal(
  storageDirectory: string,
): Promise<DeletionRecord[]> {
  let contents: Buffer;
  try {
    contents = await readFile(join(storageDirectory, 'deletions.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const parsed = JSON.parse(contents.toString('utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError('The TSDB deletion journal must contain an object');
  }
  const record = parsed as Record<string, unknown>;
  if ((record.version !== 1 && record.version !== 2)
    || !Array.isArray(record.deletions)
    || (record.version === 2 && record.deletions.length === 0)) {
    throw new TypeError('The TSDB deletion journal has an unsupported format');
  }
  return record.deletions.map((value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TypeError(
        'The TSDB deletion journal contains an invalid deletion',
      );
    }
    const deletion = value as Record<string, unknown>;
    if (record.version === 2 && (typeof deletion.seriesKey !== 'string'
      || deletion.seriesKey.length === 0)) {
      throw new TypeError(
        'The TSDB deletion journal contains an invalid series key',
      );
    }
    if (
      !Number.isSafeInteger(deletion.start) ||
      !Number.isSafeInteger(deletion.end) ||
      (deletion.start as number) > (deletion.end as number) ||
      !Array.isArray(deletion.matchers) ||
      deletion.matchers.length === 0
    ) {
      throw new TypeError(
        'The TSDB deletion journal contains an invalid range or matcher set',
      );
    }
    const matchers = deletion.matchers.map((matcherSet) => {
      if (!Array.isArray(matcherSet) || matcherSet.length === 0) {
        throw new TypeError(
          'The TSDB deletion journal contains an empty matcher set',
        );
      }
      return Object.freeze(
        matcherSet.map((matcher) => {
          if (
            typeof matcher !== 'object' ||
            matcher === null ||
            Array.isArray(matcher)
          ) {
            throw new TypeError(
              'The TSDB deletion journal contains an invalid label matcher',
            );
          }
          const item = matcher as Record<string, unknown>;
          if (
            typeof item.name !== 'string' ||
            typeof item.value !== 'string' ||
            (item.operator !== '=' &&
              item.operator !== '!=' &&
              item.operator !== '=~' &&
              item.operator !== '!~')
          ) {
            throw new TypeError(
              'The TSDB deletion journal contains an invalid label matcher',
            );
          }
          return Object.freeze({
            name: item.name,
            value: item.value,
            operator: item.operator,
          });
        }),
      );
    });
    return Object.freeze({
      start: deletion.start as number,
      end: deletion.end as number,
      matchers: Object.freeze(matchers),
      ...(record.version === 2
        ? { seriesKey: deletion.seriesKey as string } : {}),
    });
  });
}

export async function writeDeletionJournal(
  storageDirectory: string,
  deletions: readonly DeletionRecord[],
): Promise<void> {
  const path = join(storageDirectory, 'deletions.json');
  if (deletions.length === 0) {
    await rm(path, { force: true });
    await syncDirectory(storageDirectory);
    return;
  }
  const temporaryPath = `${path}.tmp-${randomBytes(8).toString('hex')}`;
  const handle = await open(temporaryPath, 'wx');
  try {
    const version = deletions.some(
      (deletion) => deletion.seriesKey !== undefined,
    ) ? 2 : 1;
    await handle.writeFile(`${JSON.stringify({ version, deletions })}\n`);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporaryPath, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(temporaryPath, path);
    await syncDirectory(storageDirectory);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}
