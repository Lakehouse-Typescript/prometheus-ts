import { type HistogramSpan } from '../../model/histogram.js';
import { readField, readLengthDelimited, readVarint, requireWireType, skipField, type ProtobufCursor } from '../../util/protobuf.js';
import { type RawTimestamp, type RawClassicBucket, type RawExemplar, maxBucketsPerSide, type RawHistogram } from './types.js';
import { readDoubleField, readClassicBucket, readSInt32, readBucketSpan, appendVarints, decodeZigZag, appendDoubles, readTimestamp, readExemplar } from './primitives.js';

export type RawHistogramBuilder = {
  count: bigint;
  countFloat: number;
  sum: number;
  schema: number;
  zeroThreshold: number;
  zeroCount: bigint;
  zeroCountFloat: number;
  createdTimestamp: RawTimestamp | undefined;
  native: boolean;
  buckets: RawClassicBucket[];
  negativeSpans: HistogramSpan[];
  negativeDeltas: bigint[];
  negativeCounts: number[];
  positiveSpans: HistogramSpan[];
  positiveDeltas: bigint[];
  positiveCounts: number[];
  exemplars: RawExemplar[];
};

export type HistogramField = ReturnType<typeof readField>;

export type HistogramFieldHandler = (
  state: RawHistogramBuilder,
  bytes: Buffer,
  cursor: ProtobufCursor,
  field: HistogramField,
) => void;

export function newRawHistogramBuilder(): RawHistogramBuilder {
  return {
    count: 0n,
    countFloat: 0,
    sum: 0,
    schema: 0,
    zeroThreshold: 0,
    zeroCount: 0n,
    zeroCountFloat: 0,
    createdTimestamp: undefined,
    native: false,
    buckets: [],
    negativeSpans: [],
    negativeDeltas: [],
    negativeCounts: [],
    positiveSpans: [],
    positiveDeltas: [],
    positiveCounts: [],
    exemplars: [],
  };
}

export const histogramFieldHandlers: Readonly<Record<number, HistogramFieldHandler>> = {
  1: (state, bytes, cursor, field) => {
    requireWireType(field, 0);
    state.count = readVarint(bytes, cursor, 'Prometheus protobuf histogram count');
  },
  2: (state, bytes, cursor, field) => {state.sum = readDoubleField(bytes, cursor, field, 'Prometheus protobuf histogram sum');},
  3: (state, bytes, cursor, field) => {
    requireWireType(field, 2);
    state.buckets.push(readClassicBucket(readLengthDelimited(bytes, cursor, 'Prometheus protobuf histogram bucket')));
    if (state.buckets.length > maxBucketsPerSide) {throw new RangeError('Prometheus protobuf histogram has too many classic buckets');}
  },
  4: (state, bytes, cursor, field) => {state.countFloat = readDoubleField(bytes, cursor, field, 'Prometheus protobuf histogram float count');},
  5: (state, bytes, cursor, field) => {
    requireWireType(field, 0);
    state.schema = readSInt32(bytes, cursor, 'Prometheus protobuf histogram schema');
    state.native = true;
  },
  6: (state, bytes, cursor, field) => {
    state.zeroThreshold = readDoubleField(bytes, cursor, field, 'Prometheus protobuf histogram zero threshold');
    state.native = true;
  },
  7: (state, bytes, cursor, field) => {
    requireWireType(field, 0);
    state.zeroCount = readVarint(bytes, cursor, 'Prometheus protobuf histogram zero count');
    state.native = true;
  },
  8: (state, bytes, cursor, field) => {
    state.zeroCountFloat = readDoubleField(bytes, cursor, field, 'Prometheus protobuf histogram float zero count');
    state.native = true;
  },
  9: (state, bytes, cursor, field) => {
    requireWireType(field, 2);
    state.negativeSpans.push(readBucketSpan(readLengthDelimited(bytes, cursor, 'Prometheus protobuf negative bucket span')));
    state.native = true;
  },
  10: (state, bytes, cursor, field) => {
    appendVarints(bytes, cursor, field, state.negativeDeltas, 'Prometheus protobuf negative bucket delta', decodeZigZag);
    state.native = true;
  },
  11: (state, bytes, cursor, field) => {
    appendDoubles(bytes, cursor, field, state.negativeCounts, 'Prometheus protobuf negative bucket count');
    state.native = true;
  },
  12: (state, bytes, cursor, field) => {
    requireWireType(field, 2);
    state.positiveSpans.push(readBucketSpan(readLengthDelimited(bytes, cursor, 'Prometheus protobuf positive bucket span')));
    state.native = true;
  },
  13: (state, bytes, cursor, field) => {
    appendVarints(bytes, cursor, field, state.positiveDeltas, 'Prometheus protobuf positive bucket delta', decodeZigZag);
    state.native = true;
  },
  14: (state, bytes, cursor, field) => {
    appendDoubles(bytes, cursor, field, state.positiveCounts, 'Prometheus protobuf positive bucket count');
    state.native = true;
  },
  15: (state, bytes, cursor, field) => {
    requireWireType(field, 2);
    state.createdTimestamp = readTimestamp(bytes, cursor, 'Prometheus protobuf histogram created timestamp');
  },
  16: (state, bytes, cursor, field) => {
    requireWireType(field, 2);
    const exemplar = readExemplar(readLengthDelimited(bytes, cursor, 'Prometheus protobuf native histogram exemplar'));
    if (exemplar.timestamp === undefined) {
      throw new TypeError('Prometheus protobuf native histogram exemplar is missing its timestamp');
    }
    state.exemplars.push(exemplar);
    if (state.exemplars.length > maxBucketsPerSide) {throw new RangeError('Prometheus protobuf histogram has too many exemplars');}
    state.native = true;
  },
};

export function validateHistogramBucketSpans(state: RawHistogramBuilder): void {
  if (state.negativeSpans.length > maxBucketsPerSide || state.positiveSpans.length > maxBucketsPerSide) {
    throw new RangeError('Prometheus protobuf histogram has too many bucket spans');
  }
}

export function finishRawHistogram(state: RawHistogramBuilder): RawHistogram {
  if (!Number.isFinite(state.countFloat) || state.countFloat < 0 || !Number.isFinite(state.zeroCountFloat) || state.zeroCountFloat < 0) {
    throw new RangeError('Prometheus protobuf histogram float counts must be finite and non-negative');
  }
  const { createdTimestamp, ...histogram } = state;
  return Object.freeze({
    ...histogram,
    ...(createdTimestamp === undefined ? {} : { createdTimestamp }),
    buckets: Object.freeze(state.buckets),
    negativeSpans: Object.freeze(state.negativeSpans),
    negativeDeltas: Object.freeze(state.negativeDeltas),
    negativeCounts: Object.freeze(state.negativeCounts),
    positiveSpans: Object.freeze(state.positiveSpans),
    positiveDeltas: Object.freeze(state.positiveDeltas),
    positiveCounts: Object.freeze(state.positiveCounts),
    exemplars: Object.freeze(state.exemplars),
  });
}

export function readHistogram(bytes: Buffer): RawHistogram {
  const cursor: ProtobufCursor = { offset: 0 };
  const state = newRawHistogramBuilder();
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    const handler = histogramFieldHandlers[field.number];
    if (handler) {handler(state, bytes, cursor, field);}
    else {skipField(bytes, cursor, field.wireType);}
    validateHistogramBucketSpans(state);
  }
  return finishRawHistogram(state);
}
