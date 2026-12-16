import { readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  readPrometheusBlockIndex,
  readPrometheusBlockMeta,
  type PrometheusBlock,
  type PrometheusBlockMeta,
} from '../../prometheus-block.js';
import {
  iteratePrometheusBlockSeriesInRange,
} from '../../prometheus-block/selections.js';
import { syncDirectory } from '../locking.js';
import { directoryByteSize } from '../options.js';
import { emptyBlockSeries } from '../early.js';
import type { DatabaseStorageStateContext } from '../runtime.js';
import type { DatabaseStorageStateService } from './storage-state.js';

export class DatabaseBlockLoadingService {
  constructor(
    private readonly runtime: DatabaseStorageStateContext,
    private readonly owner: DatabaseStorageStateService,
  ) {}
  async readBlocks(): Promise<PrometheusBlock[]> {
    const pendingCommit = await this.owner.readCompactionCommitJournal();
    let entries;
    try {
      entries = await readdir(this.runtime.state.blockDirectory, {
        withFileTypes: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const blockDirectories = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(entry.name),
      )
      .map((entry) => join(this.runtime.state.blockDirectory, entry.name))
      .sort();
    const blocks: PrometheusBlock[] = [];
    const deletableBlockDirectories: string[] = [];
    const unreadableBlocks: Array<
      Readonly<{
        directory: string;
        ulid: string;
        error: unknown;
        meta?: PrometheusBlockMeta;
      }>
    > = [];
    for (const directory of blockDirectories) {
      try {
        const block = await this.readBlockDirectory(directory);
        if (block) {
          blocks.push(block);
        } else {
          deletableBlockDirectories.push(directory);
        }
      } catch (error) {
        const meta = await readPrometheusBlockMeta(directory).catch(
          () => undefined,
        );
        unreadableBlocks.push(
          Object.freeze({
            directory,
            ulid: basename(directory),
            error,
            ...(meta === undefined ? {} : { meta }),
          }),
        );
      }
    }
    if (!pendingCommit) {
      await this.discardVerifiedInterruptedCompactions(
        blocks,
        unreadableBlocks,
        deletableBlockDirectories,
      );
    }
    const supersededBlockUlids = validateLoadedBlocks(
      blocks,
      unreadableBlocks,
      pendingCommit,
    );
    const supersededBlocks = blocks.filter((block) =>
      supersededBlockUlids.has(block.meta.ulid),
    );
    const activeBlockUlids = new Set(blocks.map((block) => block.meta.ulid));
    const overlappingCompactions = pendingCommit
      ? []
      : blocks.filter(
          (block) =>
            block.meta.compaction.parents?.some((parent) =>
              activeBlockUlids.has(parent.ulid),
            ) ?? false,
        );
    if (overlappingCompactions.length > 0) {
      throw new Error(
        'TSDB contains overlapping compaction blocks ' +
          'without a commit journal; ' +
          'preserve the blocks and resolve the compaction before opening ' +
          'the database',
      );
    }
    const supersededBlockDirectories = [...supersededBlockUlids].map((ulid) =>
      join(this.runtime.state.blockDirectory, ulid),
    );
    const supersededDirectories = [
      ...new Set([...deletableBlockDirectories, ...supersededBlockDirectories]),
    ];
    if (supersededDirectories.length > 0) {
      await Promise.all(
        supersededDirectories.map((directory) =>
          this.owner.removeObsoleteBlockPath(directory),
        ),
      );
      await syncDirectory(this.runtime.state.blockDirectory);
    }
    for (const block of supersededBlocks) {
      this.runtime.state.blockIndexes.delete(block.meta.ulid);
      this.runtime.state.blockSizeBytesByUlid.delete(block.meta.ulid);
    }
    if (pendingCommit) {
      await this.owner.clearCompactionCommitJournal();
    }
    const activeBlocks = blocks.filter(
      (block) => !supersededBlockUlids.has(block.meta.ulid),
    );
    activeBlocks.sort(
      (left, right) =>
        left.meta.minTime - right.meta.minTime ||
        left.meta.ulid.localeCompare(right.meta.ulid),
    );
    return activeBlocks;
  }

  private async discardVerifiedInterruptedCompactions(
    blocks: PrometheusBlock[],
    unreadable: Array<
      Readonly<{
        directory: string;
        ulid: string;
        error: unknown;
        meta?: PrometheusBlockMeta;
      }>
    >,
    obsolete: string[],
  ): Promise<void> {
    const byId = new Map(blocks.map((block) => [block.meta.ulid, block]));
    const candidates = [
      ...blocks.map((block) => ({
        directory: block.directory,
        meta: block.meta,
      })),
      ...unreadable.flatMap((block) =>
        block.meta?.ulid === block.ulid
          ? [{ directory: block.directory, meta: block.meta }]
          : [],
      ),
    ];
    const referenced = new Set(
      candidates.flatMap(
        ({ meta }) => meta.compaction.parents?.map(({ ulid }) => ulid) ?? [],
      ),
    );
    const verified = new Set<string>();
    const discarded = new Set<string>();
    for (const candidate of candidates) {
      const parents = candidate.meta.compaction.parents ?? [];
      if (parents.length === 0 || referenced.has(candidate.meta.ulid)) {
        continue;
      }
      const sources = parents.map((parent) => byId.get(parent.ulid));
      if (
        sources.some(
          (source, index) =>
            !source ||
            source.meta.compaction.level >= candidate.meta.compaction.level ||
            source.meta.minTime !== parents[index]!.minTime ||
            source.meta.maxTime !== parents[index]!.maxTime,
        )
      ) {
        continue;
      }
      let complete = true;
      for (const source of sources) {
        if (verified.has(source!.meta.ulid)) {
          continue;
        }
        const index = this.runtime.state.blockIndexes.get(source!.meta.ulid)!;
        try {
          for await (const _series of iteratePrometheusBlockSeriesInRange(
            source!.directory,
            index,
            {
              minTime: source!.meta.minTime,
              maxTime: source!.meta.maxTime,
            },
          )) {
            /* Consume each chunk to verify the source. */
          }
          verified.add(source!.meta.ulid);
        } catch {
          complete = false;
          break;
        }
      }
      if (!complete) {
        continue;
      }
      discarded.add(candidate.meta.ulid);
      obsolete.push(candidate.directory);
    }
    if (discarded.size === 0) {
      return;
    }
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
      const ulid = blocks[index]!.meta.ulid;
      if (!discarded.has(ulid)) {
        continue;
      }
      blocks.splice(index, 1);
      this.runtime.state.blockIndexes.delete(ulid);
      this.runtime.state.blockSizeBytesByUlid.delete(ulid);
    }
    for (let index = unreadable.length - 1; index >= 0; index -= 1) {
      if (discarded.has(unreadable[index]!.ulid)) {
        unreadable.splice(index, 1);
      }
    }
  }

  private async readBlockDirectory(
    directory: string,
  ): Promise<PrometheusBlock | undefined> {
    const metadata = await readPrometheusBlockMeta(directory);
    if (metadata.ulid !== basename(directory)) {
      throw new Error(
        `TSDB block metadata ULID ${metadata.ulid} does not match ` +
          `directory ${basename(directory)}`,
      );
    }
    if (metadata.compaction.deletable) {
      return undefined;
    }
    const directoryEntries = await readdir(directory, { withFileTypes: true });
    let removedMetadataTemporaryFile = false;
    for (const entry of directoryEntries) {
      if (!entry.isFile() || !/^meta\.json\.tmp(?:-|$)/u.test(entry.name)) {
        continue;
      }
      await rm(join(directory, entry.name), { force: true });
      removedMetadataTemporaryFile = true;
    }
    if (removedMetadataTemporaryFile) {
      await syncDirectory(directory);
    }
    const [index, size] = await Promise.all([
      readPrometheusBlockIndex(directory, { lazySeries: true }),
      directoryByteSize(directory),
    ]);
    if (index.meta.ulid !== basename(directory)) {
      throw new Error(
        `TSDB block metadata ULID ${index.meta.ulid} does not match ` +
          `directory ${basename(directory)}`,
      );
    }
    this.runtime.state.blockIndexes.set(index.meta.ulid, index);
    this.runtime.state.blockSizeBytesByUlid.set(index.meta.ulid, size);
    return Object.freeze({
      directory,
      meta: index.meta,
      series: emptyBlockSeries,
    });
  }
}

type CompactionCommit = NonNullable<
  Awaited<
    ReturnType<DatabaseStorageStateService['readCompactionCommitJournal']>
  >
>;
type UnreadableBlock = Readonly<{
  directory: string;
  ulid: string;
  error: unknown;
}>;

function validateLoadedBlocks(
  blocks: readonly PrometheusBlock[],
  unreadableBlocks: readonly UnreadableBlock[],
  pendingCommit: CompactionCommit | undefined,
): Set<string> {
  const supersededBlockUlids = new Set(pendingCommit?.superseded ?? []);
  const blockByUlid = new Map(blocks.map((block) => [block.meta.ulid, block]));
  const pendingOutputUlids = new Set(pendingCommit?.outputs ?? []);
  const missingOutputs = [...pendingOutputUlids].filter(
    (ulid) => !blockByUlid.has(ulid),
  );
  if (missingOutputs.length > 0) {
    const causes = unreadableBlocks
      .filter((block) => pendingOutputUlids.has(block.ulid))
      .map(
        ({ directory, error }) =>
          new Error(
            `Unable to read committed TSDB compaction output ${directory}`,
            { cause: error },
          ),
      );
    const message =
      'Committed TSDB compaction output is missing: ' +
      missingOutputs.join(', ');
    throw causes.length > 0
      ? new AggregateError(causes, message)
      : new Error(message);
  }
  const committedParentUlids = new Set(pendingCommit?.parents ?? []);
  if (pendingCommit) {
    const linkedParentUlids = new Set(
      [...pendingOutputUlids].flatMap(
        (ulid) =>
          blockByUlid
            .get(ulid)!
            .meta.compaction.parents?.map((parent) => parent.ulid) ?? [],
      ),
    );
    if (
      linkedParentUlids.size !== committedParentUlids.size ||
      [...linkedParentUlids].some((ulid) => !committedParentUlids.has(ulid))
    ) {
      throw new TypeError(
        'The TSDB compaction commit journal does not match ' +
          'its output block parents',
      );
    }
  }
  const unrecoverableBlocks = unreadableBlocks.filter(
    (block) => !supersededBlockUlids.has(block.ulid),
  );
  if (unrecoverableBlocks.length > 0) {
    const errors = unrecoverableBlocks.map(
      ({ directory, error }) =>
        new Error(`Unable to read TSDB block ${directory}`, { cause: error }),
    );
    if (errors.length === 1) {
      throw errors[0];
    }
    throw new AggregateError(errors, 'Unable to read TSDB blocks');
  }
  return supersededBlockUlids;
}
