import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { decompressSnappyBlock, decompressSnappyBlockAsync, RemoteWritePayloadTooLargeError } from './write-v1-snappy.js';
import { createSample, type FloatSample } from '../model/sample.js';
import { createExemplar, type Exemplar } from '../model/exemplar.js';
import { normalizeLabels, validateMetricName, type Label } from '../model/labels.js';
import { createMetricMetadata, metricTypeFromNumber, type MetricMetadata } from '../model/metadata.js';
import {
  readField,
  readLengthDelimited,
  readSafeInt64,
  readString,
  readVarint,
  requireWireType,
  skipField,
  type ProtobufCursor,
} from '../util/protobuf.js';

export {
  readField,
  readLengthDelimited,
  readSafeInt64,
  readString,
  readVarint,
  requireWireType,
  skipField,
} from '../util/protobuf.js';
export type { ProtobufCursor as RemoteWriteCursor } from '../util/protobuf.js';
export { decompressSnappyBlock, decompressSnappyBlockAsync, RemoteWritePayloadTooLargeError, snappyBlockDecompressedLength } from './write-v1-snappy.js';

export const MAX_REMOTE_WRITE_REQUEST_BYTES = 32 * 1024 * 1024;
const maxSeriesPerRequest = 100_000;
const maxSamplesPerRequest = 1_000_000;
const maxExemplarsPerRequest = 1_000_000;
const maxMetadataPerRequest = 100_000;
const staleNaNBits = 0x7ff0000000000002n;


type Cursor = ProtobufCursor;
type RemoteSample = Readonly<{ timestamp: number; value: number; stale: boolean }>;
type RemoteExemplar = Readonly<{ labels: readonly Label[]; timestamp: number; value: number }>;
type RemoteTimeSeries = Readonly<{
  labels: readonly Label[];
  samples: readonly RemoteSample[];
  exemplars: readonly RemoteExemplar[];
}>;
type RemoteMetricMetadata = MetricMetadata;


function readSample(bytes: Buffer): RemoteSample {
  const cursor: Cursor = { offset: 0 };
  let value = 0;
  let timestamp = 0;
  let stale = false;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 1);
      if (cursor.offset + 8 > bytes.length) {throw new TypeError('Truncated remote write sample value');}
      stale = bytes.readBigUInt64LE(cursor.offset) === staleNaNBits;
      value = bytes.readDoubleLE(cursor.offset);
      cursor.offset += 8;
    } else if (field.number === 2) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(bytes, cursor, 'Remote write timestamp');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ timestamp, value, stale });
}

function readExemplar(bytes: Buffer): RemoteExemplar {
  const cursor: Cursor = { offset: 0 };
  const labels: Label[] = [];
  let timestamp = 0;
  let value = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      labels.push(readLabel(readLengthDelimited(bytes, cursor, 'Remote write exemplar label')));
      if (labels.length > 128) {throw new RemoteWritePayloadTooLargeError('Remote write exemplar exceeds 128 labels');}
    } else if (field.number === 2) {
      requireWireType(field, 1);
      if (cursor.offset + 8 > bytes.length) {throw new TypeError('Truncated remote write exemplar value');}
      value = bytes.readDoubleLE(cursor.offset);
      cursor.offset += 8;
    } else if (field.number === 3) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(bytes, cursor, 'Remote write exemplar timestamp');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ labels: normalizeLabels(labels), timestamp, value });
}

function readMetricMetadata(bytes: Buffer): RemoteMetricMetadata {
  const cursor: Cursor = { offset: 0 };
  let type = 0;
  let metricFamilyName = '';
  let help = '';
  let unit = '';
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      const value = readVarint(bytes, cursor, 'Remote write metric metadata type');
      if (value > 7n) {throw new TypeError('Unsupported remote write metric metadata type');}
      type = Number(value);
    } else if (field.number === 2) {
      requireWireType(field, 2);
      metricFamilyName = readString(bytes, cursor, 'Remote write metric family name');
    } else if (field.number === 4) {
      requireWireType(field, 2);
      help = readString(bytes, cursor, 'Remote write metric help');
    } else if (field.number === 5) {
      requireWireType(field, 2);
      unit = readString(bytes, cursor, 'Remote write metric unit');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return createMetricMetadata({ metricFamilyName, type: metricTypeFromNumber(type), help, unit });
}

function readLabel(bytes: Buffer): Label {
  const cursor: Cursor = { offset: 0 };
  let name = '';
  let value = '';
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      name = readString(bytes, cursor, 'Remote write label name');
    } else if (field.number === 2) {
      requireWireType(field, 2);
      value = readString(bytes, cursor, 'Remote write label value');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ name, value });
}

function readTimeSeries(bytes: Buffer): RemoteTimeSeries {
  const cursor: Cursor = { offset: 0 };
  const labels: Label[] = [];
  const samples: RemoteSample[] = [];
  const exemplars: RemoteExemplar[] = [];
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      labels.push(readLabel(readLengthDelimited(bytes, cursor, 'Remote write label')));
    } else if (field.number === 2) {
      requireWireType(field, 2);
      samples.push(readSample(readLengthDelimited(bytes, cursor, 'Remote write sample')));
      if (samples.length > maxSamplesPerRequest) {
        throw new RemoteWritePayloadTooLargeError(`Remote write request exceeds ${maxSamplesPerRequest} samples`);
      }
    } else if (field.number === 3) {
      requireWireType(field, 2);
      exemplars.push(readExemplar(readLengthDelimited(bytes, cursor, 'Remote write exemplar')));
      if (exemplars.length > maxExemplarsPerRequest) {
        throw new RemoteWritePayloadTooLargeError(`Remote write request exceeds ${maxExemplarsPerRequest} exemplars`);
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ labels: Object.freeze(labels), samples: Object.freeze(samples), exemplars: Object.freeze(exemplars) });
}

async function readTimeSeriesAsync(bytes: Buffer, checkTimeout?: () => void): Promise<RemoteTimeSeries> {
  const cursor: Cursor = { offset: 0 };
  const labels: Label[] = [];
  const samples: RemoteSample[] = [];
  const exemplars: RemoteExemplar[] = [];
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      labels.push(readLabel(readLengthDelimited(bytes, cursor, 'Remote write label')));
    } else if (field.number === 2) {
      requireWireType(field, 2);
      samples.push(readSample(readLengthDelimited(bytes, cursor, 'Remote write sample')));
      if (samples.length > maxSamplesPerRequest) {
        throw new RemoteWritePayloadTooLargeError(`Remote write request exceeds ${maxSamplesPerRequest} samples`);
      }
    } else if (field.number === 3) {
      requireWireType(field, 2);
      exemplars.push(readExemplar(readLengthDelimited(bytes, cursor, 'Remote write exemplar')));
      if (exemplars.length > maxExemplarsPerRequest) {
        throw new RemoteWritePayloadTooLargeError(`Remote write request exceeds ${maxExemplarsPerRequest} exemplars`);
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
  return Object.freeze({ labels: Object.freeze(labels), samples: Object.freeze(samples), exemplars: Object.freeze(exemplars) });
}

function readWriteRequest(bytes: Buffer): Readonly<{ series: readonly RemoteTimeSeries[]; metadata: readonly RemoteMetricMetadata[] }> {
  const cursor: Cursor = { offset: 0 };
  const series: RemoteTimeSeries[] = [];
  const metadata: RemoteMetricMetadata[] = [];
  let sampleCount = 0;
  let exemplarCount = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      const timeSeries = readTimeSeries(readLengthDelimited(bytes, cursor, 'Remote write time series'));
      series.push(timeSeries);
      sampleCount += timeSeries.samples.length;
      exemplarCount += timeSeries.exemplars.length;
      if (series.length > maxSeriesPerRequest || sampleCount > maxSamplesPerRequest || exemplarCount > maxExemplarsPerRequest) {
        throw new RemoteWritePayloadTooLargeError('Remote write request exceeds the series or sample limit');
      }
    } else if (field.number === 3) {
      requireWireType(field, 2);
      metadata.push(readMetricMetadata(readLengthDelimited(bytes, cursor, 'Remote write metric metadata')));
      if (metadata.length > maxMetadataPerRequest) {
        throw new RemoteWritePayloadTooLargeError(`Remote write request exceeds ${maxMetadataPerRequest} metadata entries`);
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ series: Object.freeze(series), metadata: Object.freeze(metadata) });
}

async function readWriteRequestAsync(
  bytes: Buffer,
  checkTimeout?: () => void,
): Promise<Readonly<{ series: readonly RemoteTimeSeries[]; metadata: readonly RemoteMetricMetadata[] }>> {
  const cursor: Cursor = { offset: 0 };
  const series: RemoteTimeSeries[] = [];
  const metadata: RemoteMetricMetadata[] = [];
  let sampleCount = 0;
  let exemplarCount = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      const timeSeries = await readTimeSeriesAsync(
        readLengthDelimited(bytes, cursor, 'Remote write time series'),
        checkTimeout,
      );
      series.push(timeSeries);
      sampleCount += timeSeries.samples.length;
      exemplarCount += timeSeries.exemplars.length;
      if (series.length > maxSeriesPerRequest || sampleCount > maxSamplesPerRequest || exemplarCount > maxExemplarsPerRequest) {
        throw new RemoteWritePayloadTooLargeError('Remote write request exceeds the series or sample limit');
      }
      if (series.length % 512 === 0) {
        checkTimeout?.();
        await yieldToEventLoop();
        checkTimeout?.();
      }
    } else if (field.number === 3) {
      requireWireType(field, 2);
      metadata.push(readMetricMetadata(readLengthDelimited(bytes, cursor, 'Remote write metric metadata')));
      if (metadata.length > maxMetadataPerRequest) {
        throw new RemoteWritePayloadTooLargeError(`Remote write request exceeds ${maxMetadataPerRequest} metadata entries`);
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
  return Object.freeze({ series: Object.freeze(series), metadata: Object.freeze(metadata) });
}


export type DecodedRemoteWriteV1 = Readonly<{
  samples: readonly FloatSample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
}>;

export function decodeRemoteWriteV1Request(compressed: Buffer): DecodedRemoteWriteV1 {
  const request = readWriteRequest(decompressSnappyBlock(compressed));
  const samples: FloatSample[] = [];
  const exemplars: Exemplar[] = [];
  for (const timeSeries of request.series) {
    const labels = normalizeLabels(timeSeries.labels);
    const metricName = labels.find((label) => label.name === '__name__')?.value;
    if (!metricName) {throw new TypeError('Remote write time series must include a non-empty __name__ label');}
    validateMetricName(metricName);
    for (const sample of timeSeries.samples) {
      samples.push(createSample({
        labels,
        timestamp: sample.timestamp,
        value: sample.value,
        ...(sample.stale ? { stale: true as const } : {}),
      }));
    }
    for (const exemplar of timeSeries.exemplars) {
      exemplars.push(createExemplar({
        seriesLabels: labels,
        labels: exemplar.labels,
        timestamp: exemplar.timestamp,
        value: exemplar.value,
      }));
    }
  }
  return Object.freeze({
    samples: Object.freeze(samples),
    exemplars: Object.freeze(exemplars),
    metadata: request.metadata,
  });
}

export async function decodeRemoteWriteV1RequestAsync(
  compressed: Buffer,
  checkTimeout?: () => void,
): Promise<DecodedRemoteWriteV1> {
  const request = await readWriteRequestAsync(await decompressSnappyBlockAsync(compressed, checkTimeout), checkTimeout);
  const samples: FloatSample[] = [];
  const exemplars: Exemplar[] = [];
  let processedItems = 0;
  let processedSeries = 0;
  for (const timeSeries of request.series) {
    checkTimeout?.();
    const labels = normalizeLabels(timeSeries.labels);
    const metricName = labels.find((label) => label.name === '__name__')?.value;
    if (!metricName) {throw new TypeError('Remote write time series must include a non-empty __name__ label');}
    validateMetricName(metricName);
    for (const sample of timeSeries.samples) {
      samples.push(createSample({
        labels,
        timestamp: sample.timestamp,
        value: sample.value,
        ...(sample.stale ? { stale: true as const } : {}),
      }));
      processedItems += 1;
      if (processedItems % 4_096 === 0) {
        checkTimeout?.();
        await yieldToEventLoop();
        checkTimeout?.();
      }
    }
    for (const exemplar of timeSeries.exemplars) {
      exemplars.push(createExemplar({
        seriesLabels: labels,
        labels: exemplar.labels,
        timestamp: exemplar.timestamp,
        value: exemplar.value,
      }));
      processedItems += 1;
      if (processedItems % 4_096 === 0) {
        checkTimeout?.();
        await yieldToEventLoop();
        checkTimeout?.();
      }
    }
    processedSeries += 1;
    if (processedSeries % 512 === 0) {
      checkTimeout?.();
      await yieldToEventLoop();
      checkTimeout?.();
    }
  }
  checkTimeout?.();
  return Object.freeze({
    samples: Object.freeze(samples),
    exemplars: Object.freeze(exemplars),
    metadata: request.metadata,
  });
}

export function decodeRemoteWriteV1(compressed: Buffer): readonly FloatSample[] {
  return decodeRemoteWriteV1Request(compressed).samples;
}
