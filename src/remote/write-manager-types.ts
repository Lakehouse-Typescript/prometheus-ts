import type { RemoteWriteConfig } from '../config/index.js';
import type { Exemplar } from '../model/exemplar.js';
import type { MetricMetadata } from '../model/metadata.js';
import type { Sample } from '../model/sample.js';
import type { HttpClient } from '../util/http-client.js';

export type RemoteWriteMetrics = Readonly<{
  endpoints: number;
  pendingSamples: number;
  pendingRequests: number;
  pendingMemoryItems: number;
  pendingMemorySamples: number;
  pendingMemoryBytes: number;
  inFlightRequestBytes: number;
  inFlightRequestBytesLimit: number;
  memoryBytesLimit: number;
  queueCapacity: number;
  metadataCatalogFamilies: number;
  metadataCatalogEntries: number;
  pendingJournalBytes: number;
  journalBytes: number;
  journalBytesLimit: number;
  sentSamples: number;
  failedSamples: number;
  droppedSamples: number;
  droppedExemplars: number;
  droppedRequests: number;
  enqueueFailures: number;
  enqueueBatches: number;
  enqueuedRequests: number;
  enqueueWriteDurationSecondsSum: number;
  enqueueWriteDurationCount: number;
  journalRecoveries: number;
  journalRecoveredRecords: number;
  journalCorruptRecords: number;
  retriedRequests: number;
}>;

export type AppendData = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
}>;

export type QueuedRequest = Readonly<{
  id: string;
  shard?: number;
  body: Buffer;
  samples: number;
  histograms: number;
  exemplars: number;
  minTimestamp?: number;
  maxTimestamp?: number;
  protobufMessage: RemoteWriteConfig['protobufMessage'];
  mode: RemoteWriteConfig['mode'];
}>;

export type PendingRequest = Omit<QueuedRequest, 'body'> & Readonly<{
  body?: Buffer;
  decompressedBytes: number;
  journalOffset: number;
  journalLength: number;
}>;

export type JournalEntry =
  | Readonly<{ type: 'bootstrap'; fingerprint: string }>
  | Readonly<{ type: 'sent'; timestamp: number }>
  | Readonly<{ type: 'ack'; id: string; sentTimestamp?: number }>
  | Readonly<{
    type: 'enqueue';
    id: string;
    shard?: number;
    body: string;
    samples: number;
    histograms: number;
    exemplars: number;
    minTimestamp?: number;
    maxTimestamp?: number;
    protobufMessage?: RemoteWriteConfig['protobufMessage'];
    mode?: RemoteWriteConfig['mode'];
  }>;

export type PendingEnqueue = Readonly<{
  queued: QueuedRequest;
  line: Buffer;
  decompressedBytes: number;
}>;

export type JournalCorruption = Readonly<{ offset: number; reason: string }>;

export type JournalLine = Readonly<{
  offset: number;
  bytes: Buffer;
  terminated: boolean;
  oversized: boolean;
}>;

export const maxJournalEnqueueBatchRecords = 64;
export const maxJournalEnqueueBatchBytes = 1024 * 1024;

export type RemoteResponse = Readonly<{
  statusCode: number;
  headers: Readonly<Record<string, string | undefined>>;
  body: string;
}>;

export type ResponseResult =
  | Readonly<{
      success: true;
      permanent: false;
      droppedSamples?: number;
      droppedExemplars?: number;
    }>
  | Readonly<{ success: false; permanent: false; error: Error; retryAfterMs?: number }>
  | Readonly<{ success: false; permanent: true; error: Error }>;

export type RequestSettings = Readonly<{
  client: HttpClient;
}>;
