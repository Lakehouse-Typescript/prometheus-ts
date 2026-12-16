import type {
  JournalCorruption,
  JournalEntry,
  PendingRequest,
} from './write-manager-types.js';
import { readJournalLines } from './write-manager-utils.js';

export type RemoteWriteJournalScan = {
  enqueued: Map<string, PendingRequest>;
  corruptions: JournalCorruption[];
  corruptionCount: number;
  validRecordCount: number;
  firstCorruptionError: Error | undefined;
  needsTerminator: boolean;
};

type ParsedJournalLine =
  | Readonly<{ entry: JournalEntry }>
  | Readonly<{
      error: Error;
      reason: string;
    }>;

function parseJournalLine(
  payload: Buffer,
  decoder: TextDecoder,
): ParsedJournalLine {
  let json: string;
  try {
    json = decoder.decode(payload);
  } catch {
    return {
      error: new TypeError('Invalid remote write queue journal encoding'),
      reason: 'Invalid UTF-8',
    };
  }
  try {
    return { entry: JSON.parse(json) as JournalEntry };
  } catch (error) {
    const parseError =
      error instanceof Error
        ? error
        : new SyntaxError('Invalid remote write queue journal JSON');
    return { error: parseError, reason: 'Invalid JSON' };
  }
}

function recordJournalCorruption(
  result: RemoteWriteJournalScan,
  offset: number,
  reason: string,
  error: Error,
): void {
  result.corruptionCount += 1;
  result.firstCorruptionError ??= error;
  if (result.corruptions.length < 100) {
    result.corruptions.push(
      Object.freeze({ offset, reason: reason.slice(0, 200) }),
    );
  }
}

export async function scanRemoteWriteJournal(
  path: string,
  fileSize: number,
  enqueued: Map<string, PendingRequest>,
  applyEntry: (entry: JournalEntry, offset: number, length: number) => void,
): Promise<RemoteWriteJournalScan> {
  const result: RemoteWriteJournalScan = {
    enqueued,
    corruptions: [],
    corruptionCount: 0,
    validRecordCount: 0,
    firstCorruptionError: undefined,
    needsTerminator: false,
  };
  if (fileSize === 0) {
    return result;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const record of readJournalLines(path)) {
    if (record.oversized) {
      recordJournalCorruption(
        result,
        record.offset,
        'Journal record exceeds the maximum allowed size',
        new RangeError('Remote write queue journal record is too large'),
      );
      continue;
    }
    let payload = record.bytes;
    if (record.terminated && payload[payload.length - 1] === 0x0d) {
      payload = payload.subarray(0, payload.length - 1);
    }
    if (payload.length === 0) {
      continue;
    }
    const parsed = parseJournalLine(payload, decoder);
    if (!('entry' in parsed)) {
      recordJournalCorruption(
        result,
        record.offset,
        parsed.reason,
        parsed.error,
      );
      continue;
    }
    try {
      if (!parsed.entry || typeof parsed.entry !== 'object') {
        throw new TypeError('Invalid remote write queue journal entry');
      }
      if (parsed.entry.type === 'enqueue' && enqueued.has(parsed.entry.id)) {
        throw new TypeError('Duplicate remote write queue request ID');
      }
      applyEntry(
        parsed.entry,
        record.offset,
        record.bytes.length + (record.terminated ? 1 : 0),
      );
      result.validRecordCount += 1;
      result.needsTerminator = !record.terminated;
    } catch (error) {
      const cause =
        error instanceof Error
          ? error
          : new TypeError('Invalid remote write queue journal record');
      recordJournalCorruption(
        result,
        record.offset,
        cause.message || 'Invalid journal record',
        cause,
      );
    }
  }
  return result;
}
