import { type RemoteWriteCursor } from './write-v1.js';
import { RemoteWritePayloadTooLargeError, readField, readLengthDelimited, readSafeInt64, readString, readVarint, requireWireType, skipField } from './write-v1.js';
import type { RawExemplar, RawMetadata, RawSample, RawTimeSeries } from './write-v2-types.js';
import { checkpointRemoteWriteDecode, readDoubleField, readPackedVarints, readPackedVarintsAsync } from './write-v2-wire-utils.js';
import { maxLabelsPerSeries, maxSamplesPerRequest, maxSeriesPerRequest, maxSymbolsPerRequest, staleNaNBits, uint32Max } from './write-v2-types.js';

function appendLabelReference(
  refs: number[],
  reference: bigint,
  label: string,
): void {
  if (reference > uint32Max) {throw new RangeError(`${label} exceeds uint32`);}
  refs.push(Number(reference));
}

function appendLabelReferenceField(
  bytes: Buffer,
  cursor: RemoteWriteCursor,
  field: Readonly<{ number: number; wireType: number }>,
  refs: number[],
  label: string,
  maximumPackedValues: number,
): void {
  if (field.wireType === 0) {
    appendLabelReference(refs, readVarint(bytes, cursor, label), label);
    return;
  }
  requireWireType(field, 2);
  const packed = readPackedVarints(
    readLengthDelimited(bytes, cursor, `${label}s`),
    label,
    (reference) => reference,
    maximumPackedValues,
  );
  for (const reference of packed) {appendLabelReference(refs, reference, label);}
}

async function appendLabelReferenceFieldAsync(
  bytes: Buffer,
  cursor: RemoteWriteCursor,
  field: Readonly<{ number: number; wireType: number }>,
  refs: number[],
  label: string,
  maximumPackedValues: number,
  checkTimeout?: () => void,
): Promise<void> {
  if (field.wireType === 0) {
    appendLabelReference(refs, readVarint(bytes, cursor, label), label);
    return;
  }
  requireWireType(field, 2);
  const packed = await readPackedVarintsAsync(
    readLengthDelimited(bytes, cursor, `${label}s`),
    label,
    (reference) => reference,
    maximumPackedValues,
    checkTimeout,
  );
  for (let index = 0; index < packed.length; index += 1) {
    appendLabelReference(refs, packed[index]!, label);
    if ((index + 1) % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
}

export function readSample(bytes: Buffer): RawSample {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let value = 0;
  let valueIsStale = false;
  let timestamp = 0;
  let startTimestamp = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      valueIsStale = field.wireType === 1
        && cursor.offset + 8 <= bytes.length
        && bytes.readBigUInt64LE(cursor.offset) === staleNaNBits;
      value = readDoubleField(bytes, cursor, field, 'Remote write v2 sample value');
    } else if (field.number === 2) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(bytes, cursor, 'Remote write v2 sample timestamp');
    } else if (field.number === 3) {
      requireWireType(field, 0);
      startTimestamp = readSafeInt64(bytes, cursor, 'Remote write v2 sample start timestamp');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ timestamp, startTimestamp, value, stale: valueIsStale });
}

export async function readSampleAsync(bytes: Buffer, checkTimeout?: () => void): Promise<RawSample> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let value = 0;
  let valueIsStale = false;
  let timestamp = 0;
  let startTimestamp = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      valueIsStale = field.wireType === 1
        && cursor.offset + 8 <= bytes.length
        && bytes.readBigUInt64LE(cursor.offset) === staleNaNBits;
      value = readDoubleField(bytes, cursor, field, 'Remote write v2 sample value');
    } else if (field.number === 2) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(bytes, cursor, 'Remote write v2 sample timestamp');
    } else if (field.number === 3) {
      requireWireType(field, 0);
      startTimestamp = readSafeInt64(bytes, cursor, 'Remote write v2 sample start timestamp');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return Object.freeze({ timestamp, startTimestamp, value, stale: valueIsStale });
}

export function readExemplar(bytes: Buffer): RawExemplar {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labelRefs: number[] = [];
  let timestamp = 0;
  let value = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      appendLabelReferenceField(bytes, cursor, field, labelRefs, 'Remote write v2 exemplar label reference', maxLabelsPerSeries * 2);
      if (labelRefs.length > maxLabelsPerSeries * 2) {
        throw new RemoteWritePayloadTooLargeError(`A remote write exemplar cannot contain more than ${maxLabelsPerSeries} labels`);
      }
    } else if (field.number === 2) {
      value = readDoubleField(bytes, cursor, field, 'Remote write v2 exemplar value');
    } else if (field.number === 3) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(bytes, cursor, 'Remote write v2 exemplar timestamp');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ labelRefs: Object.freeze(labelRefs), timestamp, value });
}

export async function readExemplarAsync(bytes: Buffer, checkTimeout?: () => void): Promise<RawExemplar> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labelRefs: number[] = [];
  let timestamp = 0;
  let value = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      await appendLabelReferenceFieldAsync(
        bytes,
        cursor,
        field,
        labelRefs,
        'Remote write v2 exemplar label reference',
        maxLabelsPerSeries * 2 - labelRefs.length,
        checkTimeout,
      );
      if (labelRefs.length > maxLabelsPerSeries * 2) {
        throw new RemoteWritePayloadTooLargeError(`A remote write exemplar cannot contain more than ${maxLabelsPerSeries} labels`);
      }
    } else if (field.number === 2) {
      value = readDoubleField(bytes, cursor, field, 'Remote write v2 exemplar value');
    } else if (field.number === 3) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(bytes, cursor, 'Remote write v2 exemplar timestamp');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return Object.freeze({ labelRefs: Object.freeze(labelRefs), timestamp, value });
}

export function readMetadata(bytes: Buffer): RawMetadata {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let type: number | undefined;
  let helpRef = 0;
  let unitRef = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      type = Number(readVarint(bytes, cursor, 'Metric metadata type'));
      if (!Number.isInteger(type) || type < 0 || type > 7) {throw new TypeError(`Unsupported metric metadata type ${type}`);}
    } else if (field.number === 3 || field.number === 4) {
      requireWireType(field, 0);
      const reference = readVarint(bytes, cursor, 'Metric metadata symbol reference');
      if (reference > uint32Max) {throw new RangeError('Metric metadata symbol reference exceeds uint32');}
      if (field.number === 3) {helpRef = Number(reference);}
      else {unitRef = Number(reference);}
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ ...(type === undefined ? {} : { type }), helpRef, unitRef });
}

export async function readMetadataAsync(bytes: Buffer, checkTimeout?: () => void): Promise<RawMetadata> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let type: number | undefined;
  let helpRef = 0;
  let unitRef = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      type = Number(readVarint(bytes, cursor, 'Metric metadata type'));
      if (!Number.isInteger(type) || type < 0 || type > 7) {throw new TypeError(`Unsupported metric metadata type ${type}`);}
    } else if (field.number === 3 || field.number === 4) {
      requireWireType(field, 0);
      const reference = readVarint(bytes, cursor, 'Metric metadata symbol reference');
      if (reference > uint32Max) {throw new RangeError('Metric metadata symbol reference exceeds uint32');}
      if (field.number === 3) {helpRef = Number(reference);}
      else {unitRef = Number(reference);}
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return Object.freeze({ ...(type === undefined ? {} : { type }), helpRef, unitRef });
}

export function readTimeSeries(bytes: Buffer, remainingLimit: number): RawTimeSeries {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labelRefs: number[] = [];
  const samples: Buffer[] = [];
  const histograms: Buffer[] = [];
  const exemplars: Buffer[] = [];
  let metadata: RawMetadata | undefined;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      appendLabelReferenceField(bytes, cursor, field, labelRefs, 'Remote write v2 label reference', maxLabelsPerSeries * 2 - labelRefs.length);
      if (labelRefs.length > maxLabelsPerSeries * 2) {throw new RemoteWritePayloadTooLargeError(`A time series cannot contain more than ${maxLabelsPerSeries} labels`);}
    } else if (field.number === 2) {
      requireWireType(field, 2);
      samples.push(readLengthDelimited(bytes, cursor, 'Remote write v2 sample'));
      if (samples.length + histograms.length + exemplars.length > remainingLimit) {throw new RemoteWritePayloadTooLargeError('Remote write v2 request exceeds the sample and exemplar limit');}
    } else if (field.number === 3) {
      requireWireType(field, 2);
      histograms.push(readLengthDelimited(bytes, cursor, 'Remote write v2 histogram'));
      if (samples.length + histograms.length + exemplars.length > remainingLimit) {throw new RemoteWritePayloadTooLargeError('Remote write v2 request exceeds the sample and exemplar limit');}
    } else if (field.number === 4) {
      requireWireType(field, 2);
      exemplars.push(readLengthDelimited(bytes, cursor, 'Remote write v2 exemplar'));
      if (samples.length + histograms.length + exemplars.length > remainingLimit) {throw new RemoteWritePayloadTooLargeError('Remote write v2 request exceeds the sample and exemplar limit');}
    } else if (field.number === 5) {
      requireWireType(field, 2);
      metadata = readMetadata(readLengthDelimited(bytes, cursor, 'Remote write v2 metadata'));
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({
    labelRefs: Object.freeze(labelRefs),
    samples: Object.freeze(samples),
    histograms: Object.freeze(histograms),
    exemplars: Object.freeze(exemplars),
    ...(metadata === undefined ? {} : { metadata }),
  });
}

export async function readTimeSeriesAsync(
  bytes: Buffer,
  remainingLimit: number,
  checkTimeout?: () => void,
): Promise<RawTimeSeries> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labelRefs: number[] = [];
  const samples: Buffer[] = [];
  const histograms: Buffer[] = [];
  const exemplars: Buffer[] = [];
  let metadata: RawMetadata | undefined;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      await appendLabelReferenceFieldAsync(
        bytes,
        cursor,
        field,
        labelRefs,
        'Remote write v2 label reference',
        maxLabelsPerSeries * 2 - labelRefs.length,
        checkTimeout,
      );
      if (labelRefs.length > maxLabelsPerSeries * 2) {
        throw new RemoteWritePayloadTooLargeError(`A time series cannot contain more than ${maxLabelsPerSeries} labels`);
      }
    } else if (field.number === 2) {
      requireWireType(field, 2);
      samples.push(readLengthDelimited(bytes, cursor, 'Remote write v2 sample'));
      if (samples.length + histograms.length + exemplars.length > remainingLimit) {throw new RemoteWritePayloadTooLargeError('Remote write v2 request exceeds the sample and exemplar limit');}
    } else if (field.number === 3) {
      requireWireType(field, 2);
      histograms.push(readLengthDelimited(bytes, cursor, 'Remote write v2 histogram'));
      if (samples.length + histograms.length + exemplars.length > remainingLimit) {throw new RemoteWritePayloadTooLargeError('Remote write v2 request exceeds the sample and exemplar limit');}
    } else if (field.number === 4) {
      requireWireType(field, 2);
      exemplars.push(readLengthDelimited(bytes, cursor, 'Remote write v2 exemplar'));
      if (samples.length + histograms.length + exemplars.length > remainingLimit) {throw new RemoteWritePayloadTooLargeError('Remote write v2 request exceeds the sample and exemplar limit');}
    } else if (field.number === 5) {
      requireWireType(field, 2);
      metadata = await readMetadataAsync(readLengthDelimited(bytes, cursor, 'Remote write v2 metadata'), checkTimeout);
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return Object.freeze({
    labelRefs: Object.freeze(labelRefs),
    samples: Object.freeze(samples),
    histograms: Object.freeze(histograms),
    exemplars: Object.freeze(exemplars),
    ...(metadata === undefined ? {} : { metadata }),
  });
}

export function readRequest(bytes: Buffer): Readonly<{ symbols: readonly string[]; series: readonly RawTimeSeries[] }> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const symbols: string[] = [];
  const series: RawTimeSeries[] = [];
  let itemCount = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 4) {
      requireWireType(field, 2);
      symbols.push(readString(bytes, cursor, 'Remote write v2 symbol'));
      if (symbols.length > maxSymbolsPerRequest) {throw new RemoteWritePayloadTooLargeError(`Remote write v2 request exceeds ${maxSymbolsPerRequest} symbols`);}
    } else if (field.number === 5) {
      requireWireType(field, 2);
      if (series.length >= maxSeriesPerRequest) {throw new RemoteWritePayloadTooLargeError(`Remote write v2 request exceeds ${maxSeriesPerRequest} series`);}
      const rawSeries = readTimeSeries(readLengthDelimited(bytes, cursor, 'Remote write v2 time series'), maxSamplesPerRequest - itemCount);
      itemCount += rawSeries.samples.length + rawSeries.histograms.length + rawSeries.exemplars.length;
      series.push(rawSeries);
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  if (symbols.length === 0 || symbols[0] !== '') {throw new TypeError('Remote write v2 symbols must start with the empty string');}
  if (new Set(symbols).size !== symbols.length) {throw new TypeError('Remote write v2 symbols must be unique');}
  return Object.freeze({ symbols: Object.freeze(symbols), series: Object.freeze(series) });
}

export async function readRequestAsync(
  bytes: Buffer,
  checkTimeout?: () => void,
): Promise<Readonly<{ symbols: readonly string[]; series: readonly RawTimeSeries[] }>> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const symbols: string[] = [];
  const series: RawTimeSeries[] = [];
  let itemCount = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 4) {
      requireWireType(field, 2);
      symbols.push(readString(bytes, cursor, 'Remote write v2 symbol'));
      if (symbols.length > maxSymbolsPerRequest) {throw new RemoteWritePayloadTooLargeError(`Remote write v2 request exceeds ${maxSymbolsPerRequest} symbols`);}
    } else if (field.number === 5) {
      requireWireType(field, 2);
      if (series.length >= maxSeriesPerRequest) {throw new RemoteWritePayloadTooLargeError(`Remote write v2 request exceeds ${maxSeriesPerRequest} series`);}
      const rawSeries = await readTimeSeriesAsync(
        readLengthDelimited(bytes, cursor, 'Remote write v2 time series'),
        maxSamplesPerRequest - itemCount,
        checkTimeout,
      );
      itemCount += rawSeries.samples.length + rawSeries.histograms.length + rawSeries.exemplars.length;
      series.push(rawSeries);
      if (series.length % 512 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  if (symbols.length === 0 || symbols[0] !== '') {throw new TypeError('Remote write v2 symbols must start with the empty string');}
  const seenSymbols = new Set<string>();
  for (let index = 0; index < symbols.length; index += 1) {
    const symbol = symbols[index]!;
    if (seenSymbols.has(symbol)) {throw new TypeError('Remote write v2 symbols must be unique');}
    seenSymbols.add(symbol);
    if ((index + 1) % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return Object.freeze({ symbols: Object.freeze(symbols), series: Object.freeze(series) });
}
