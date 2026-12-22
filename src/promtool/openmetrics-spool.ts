import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { deserialize, serialize } from 'node:v8';
import { ExpositionParseError } from '../exposition/prometheus-text-error.js';
import {
  createdTimestampResolver,
} from '../exposition/prometheus-text-created.js';
import { createExemplar, type Exemplar } from '../model/exemplar.js';
import {
  labelsFingerprint,
  normalizeLabels,
  withLabels,
  type Label,
} from '../model/labels.js';
import type { MetricMetadata } from '../model/metadata.js';
import {
  createStoredSample,
  isNativeHistogramSample,
  samplesEqual,
  type Sample,
  type TimeSeries,
} from '../model/sample.js';
import { DEFAULT_BLOCK_DURATION_MS } from '../tsdb/index.js';

// Escaped terminators preserve UTF-8 label ordering in SQLite blobs.
function seriesKey(labels: readonly Label[]): Buffer {
  let joined = '';
  for (const { name, value } of labels) {
    if (name.includes('\0') || value.includes('\0')) {
      return escapedSeriesKey(labels);
    }
    joined += name + '\0\0' + value + '\0\0';
  }
  return Buffer.from(joined);
}

function escapedSeriesKey(labels: readonly Label[]): Buffer {
  const parts: Buffer[] = [];
  for (const { name, value } of labels) {
    for (const text of [name, value]) {
      const bytes = Buffer.from(text);
      if (bytes.includes(0)) {
        for (const byte of bytes) {
          parts.push(
            byte === 0 ? Buffer.from([0, 255]) : Buffer.from([byte]),
          );
        }
      } else {
        parts.push(bytes);
      }
      parts.push(Buffer.from([0, 0]));
    }
  }
  return Buffer.concat(parts);
}

function blob(value: unknown): Buffer {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError('Invalid backfill spool record');
  }
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

export class OpenMetricsSpool {
  private readonly insertSample: StatementSync;
  private readonly insertExemplar: StatementSync;
  private recordsInTransaction = 0;
  private resolver: ReturnType<typeof createdTimestampResolver> | undefined;
  private lookupCreated: StatementSync | undefined;
  private readonly createdCache = new Map<string, number | undefined>();
  samples = 0;
  exemplars = 0;

  private constructor(
    private readonly directory: string,
    private readonly db: DatabaseSync,
    private readonly customLabels: readonly Label[],
    private readonly openMetrics2: boolean,
  ) {
    db.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = FILE;
      PRAGMA cache_size = -8192;
      CREATE TABLE samples (
        id INTEGER PRIMARY KEY, block_start INTEGER NOT NULL,
        series BLOB NOT NULL, timestamp INTEGER NOT NULL,
        sample BLOB NOT NULL, line INTEGER NOT NULL, candidate INTEGER NOT NULL
      );
      CREATE TABLE exemplars (
        id INTEGER PRIMARY KEY, series BLOB NOT NULL, exemplar BLOB NOT NULL
      );
      CREATE TABLE created (
        identity BLOB PRIMARY KEY, timestamp INTEGER NOT NULL,
        series BLOB NOT NULL, line INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX samples_order ON samples(block_start, series, timestamp, id);
      CREATE INDEX samples_created ON samples(id) WHERE candidate = 1;
      CREATE INDEX exemplars_series ON exemplars(series);
      BEGIN;
    `);
    this.insertSample = db.prepare(
      'INSERT INTO samples(block_start, series, timestamp, sample, ' +
        'line, candidate) VALUES (?, ?, ?, ?, ?, ?)',
    );
    this.insertExemplar = db.prepare(
      'INSERT INTO exemplars(series, exemplar) VALUES (?, ?)',
    );
  }

  static async create(
    customLabels: readonly Label[],
    openMetrics2: boolean,
    temporaryDirectory: string,
  ): Promise<OpenMetricsSpool> {
    await mkdir(temporaryDirectory, { recursive: true });
    const directory = await mkdtemp(
      join(temporaryDirectory, '.promtool-backfill-'),
    );
    let db: DatabaseSync | undefined;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(join(directory, 'spool.sqlite'));
      return new OpenMetricsSpool(directory, db, customLabels, openMetrics2);
    } catch (error) {
      db?.close();
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private recordWritten(): void {
    if (++this.recordsInTransaction === 8_192) {
      this.db.exec('COMMIT; BEGIN;');
      this.recordsInTransaction = 0;
    }
  }

  private labelsWithCustom(labels: readonly Label[]): readonly Label[] {
    return this.customLabels.length === 0
      ? normalizeLabels(labels)
      : withLabels(labels, this.customLabels, { overwrite: true });
  }

  addSample(sample: Sample, line: number): void {
    const labels = this.labelsWithCustom(sample.labels);
    const block =
      Math.floor(sample.timestamp / DEFAULT_BLOCK_DURATION_MS) *
      DEFAULT_BLOCK_DURATION_MS;
    const name = sample.labels.find(({ name }) => name === '__name__')?.value;
    const candidate =
      !this.openMetrics2 && name?.endsWith('_created') ? 1 : 0;
    this.insertSample.run(
      block,
      seriesKey(labels),
      sample.timestamp,
      serialize(sample),
      line,
      candidate,
    );
    this.samples += 1;
    this.recordWritten();
  }

  addExemplar(exemplar: Exemplar): void {
    this.insertExemplar.run(
      seriesKey(exemplar.seriesLabels),
      serialize(exemplar),
    );
    this.exemplars += 1;
    this.recordWritten();
  }

  async finish(
    metadata: readonly MetricMetadata[],
    signal?: AbortSignal,
  ): Promise<void> {
    this.db.exec('COMMIT');
    if (this.openMetrics2) {
      return;
    }
    this.resolver = createdTimestampResolver(metadata);
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO created(identity, timestamp, series, line) ' +
        'VALUES (?, ?, ?, ?)',
    );
    this.db.exec('BEGIN');
    let count = 0;
    for (const row of this.db
      .prepare(
        'SELECT sample, line FROM samples WHERE candidate = 1 ORDER BY id',
      )
      .iterate()) {
      const sample = deserialize(blob(row.sample)) as Sample;
      if (isNativeHistogramSample(sample)) {
        continue;
      }
      const line = Number(row.line);
      const created = this.resolver.created(sample, line);
      if (created) {
        const result = insert.run(
          Buffer.from(created.identity),
          created.timestamp,
          seriesKey(sample.labels),
          line,
        );
        if (Number(result.changes) === 0) {
          const family = sample.labels
            .find(({ name }) => name === '__name__')!
            .value.slice(0, -'_created'.length);
          throw new ExpositionParseError(
            `Metric family ${JSON.stringify(family)} has more than one ` +
              'created timestamp for a label set',
            line,
          );
        }
      }
      if (++count % 4_096 === 0) {
        signal?.throwIfAborted();
        await yieldToEventLoop();
      }
    }
    this.db.exec('COMMIT');
    const invalid = this.db
      .prepare(
        'SELECT created.line FROM created JOIN exemplars ' +
          'ON created.series = exemplars.series LIMIT 1',
      )
      .get();
    if (invalid) {
      throw new ExpositionParseError(
        'Exemplars are not allowed on created timestamp samples',
        Number(invalid.line),
      );
    }
    this.lookupCreated = this.db.prepare(
      'SELECT timestamp FROM created WHERE identity = ?',
    );
  }

  *blocks(): Generator<number> {
    for (const row of this.db
      .prepare(
        'SELECT DISTINCT block_start FROM samples ORDER BY block_start',
      )
      .iterate()) {
      yield Number(row.block_start);
    }
  }

  private startTimestamp(sample: Sample): number | undefined {
    if (!this.resolver || isNativeHistogramSample(sample)) {
      return undefined;
    }
    const identity = this.resolver.target(sample);
    if (identity === undefined) {
      return undefined;
    }
    if (this.createdCache.has(identity)) {
      return this.createdCache.get(identity);
    }
    const row = this.lookupCreated!.get(Buffer.from(identity));
    const timestamp = row === undefined ? undefined : Number(row.timestamp);
    if (this.createdCache.size >= 4_096) {
      this.createdCache.delete(this.createdCache.keys().next().value!);
    }
    this.createdCache.set(identity, timestamp);
    return timestamp;
  }

  async *chunks(
    block: number,
    signal?: AbortSignal,
  ): AsyncGenerator<TimeSeries> {
    const query = this.db.prepare(
      'SELECT series, sample, line, candidate FROM samples ' +
        'WHERE block_start = ? ORDER BY series, timestamp, id',
    );
    let key: Buffer | undefined;
    let labels: readonly Label[] | undefined;
    let samples: Sample[] = [];
    let previous: Sample | undefined;
    let count = 0;
    for (const row of query.iterate(block)) {
      if (++count % 4_096 === 0) {
        signal?.throwIfAborted();
        await yieldToEventLoop();
      }
      const original = deserialize(blob(row.sample)) as Sample;
      if (
        Number(row.candidate) === 1 &&
        !isNativeHistogramSample(original) &&
        this.resolver?.created(original, Number(row.line))
      ) {
        continue;
      }
      if (
        !Number.isSafeInteger(block) ||
        !Number.isSafeInteger(block + DEFAULT_BLOCK_DURATION_MS)
      ) {
        throw new RangeError(
          `OpenMetrics sample time range at ${block} is outside ` +
            'the supported timestamp range',
        );
      }
      const currentKey = blob(row.series);
      if (key && !key.equals(currentKey)) {
        if (samples.length > 0) {
          yield { labels: labels!, samples: Object.freeze(samples) };
        }
        samples = [];
        previous = undefined;
      }
      if (!key || !key.equals(currentKey)) {
        key = Buffer.from(currentKey);
        labels = this.labelsWithCustom(original.labels);
      }
      const startTimestamp = this.startTimestamp(original);
      const sample = createStoredSample({
        ...original,
        labels: labels!,
        ...(startTimestamp === undefined ? {} : { startTimestamp }),
      });
      if (previous?.timestamp === sample.timestamp) {
        if (!samplesEqual(previous, sample)) {
          throw new TypeError(
            'OpenMetrics input contains conflicting samples for ' +
              `${labelsFingerprint(labels!)} at ${sample.timestamp}`,
          );
        }
        continue;
      }
      samples.push(sample);
      previous = sample;
      if (samples.length === 120) {
        yield { labels: labels!, samples: Object.freeze(samples) };
        samples = [];
      }
    }
    signal?.throwIfAborted();
    if (samples.length > 0) {
      yield { labels: labels!, samples: Object.freeze(samples) };
    }
  }

  async *exemplarBatches(
    signal?: AbortSignal,
  ): AsyncGenerator<readonly Exemplar[]> {
    let batch: Exemplar[] = [];
    for (const row of this.db
      .prepare('SELECT exemplar FROM exemplars ORDER BY id')
      .iterate()) {
      const exemplar = deserialize(blob(row.exemplar)) as Exemplar;
      batch.push(
        createExemplar({
          ...exemplar,
          seriesLabels: this.labelsWithCustom(exemplar.seriesLabels),
        }),
      );
      if (batch.length === 1_024) {
        signal?.throwIfAborted();
        yield batch;
        batch = [];
        await yieldToEventLoop();
      }
    }
    signal?.throwIfAborted();
    if (batch.length > 0) {
      yield batch;
    }
  }

  async close(): Promise<void> {
    try {
      this.db.close();
    } finally {
      await rm(this.directory, { recursive: true, force: true });
    }
  }
}
