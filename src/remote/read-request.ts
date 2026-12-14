import { validateLabelName, type LabelMatcher } from '../model/labels.js';
import {
  decompressSnappyBlock,
  readField,
  readLengthDelimited,
  readSafeInt64,
  readString,
  readVarint,
  requireWireType,
  skipField,
  type RemoteWriteCursor,
} from './write-v1.js';
import {
  MAX_REMOTE_READ_REQUEST_BYTES,
  maxAcceptedResponseTypesPerRequest,
  maxMatchersPerQuery,
  maxMatchersPerRequest,
  maxQueriesPerRequest,
  selectResponseType,
  type RemoteReadQuery,
  type RemoteReadRequest,
  type RemoteReadResponseType,
} from './read-types.js';
import {
  encodeVarint,
  encodeBytesField,
  encodeVarintField,
  encodeStringField,
  encodeSnappyLiteralBlock,
} from './read-wire.js';

export function readMatcher(bytes: Buffer): LabelMatcher {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let type = 0;
  let name = '';
  let value = '';
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      type = Number(readVarint(bytes, cursor, 'Remote read matcher type'));
    } else if (field.number === 2) {
      requireWireType(field, 2);
      name = readString(bytes, cursor, 'Remote read matcher name');
    } else if (field.number === 3) {
      requireWireType(field, 2);
      value = readString(bytes, cursor, 'Remote read matcher value');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  const operators: readonly LabelMatcher['operator'][] = ['=', '!=', '=~', '!~'];
  const operator = operators[type];
  if (!operator) {throw new TypeError(`Unsupported remote read matcher type ${type}`);}
  if (name.length === 0) {throw new TypeError('Remote read matcher name must not be empty');}
  validateLabelName(name);
  return Object.freeze({ name, operator, value });
}

export function readQuery(
  bytes: Buffer,
  matcherLimit = maxMatchersPerQuery,
): RemoteReadQuery {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const matchers: LabelMatcher[] = [];
  let start = 0;
  let end = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      start = readSafeInt64(bytes, cursor, 'Remote read start timestamp');
    } else if (field.number === 2) {
      requireWireType(field, 0);
      end = readSafeInt64(bytes, cursor, 'Remote read end timestamp');
    } else if (field.number === 3) {
      requireWireType(field, 2);
      matchers.push(readMatcher(readLengthDelimited(bytes, cursor, 'Remote read matcher')));
      if (matchers.length > matcherLimit) {
        throw new TypeError('Remote read query exceeds the matcher limit');
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  if (start > end) {throw new RangeError('Remote read query start timestamp must not be later than its end timestamp');}
  return Object.freeze({ start, end, matchers: Object.freeze(matchers) });
}

export function decodeRemoteReadRequest(
  compressed: Buffer,
  maxDecompressedBytes = MAX_REMOTE_READ_REQUEST_BYTES,
): RemoteReadRequest {
  const bytes = decompressSnappyBlock(compressed, maxDecompressedBytes);
  const cursor: RemoteWriteCursor = { offset: 0 };
  const queries: RemoteReadQuery[] = [];
  const acceptedResponseTypes: number[] = [];
  let totalMatchers = 0;
  const appendResponseType = (value: number): void => {
    if (acceptedResponseTypes.length >= maxAcceptedResponseTypesPerRequest) {
      throw new TypeError(
        'Remote read request exceeds the response type limit',
      );
    }
    acceptedResponseTypes.push(value);
  };
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      const matcherBudget = Math.max(0, maxMatchersPerRequest - totalMatchers);
      const query = readQuery(
        readLengthDelimited(bytes, cursor, 'Remote read query'),
        Math.min(maxMatchersPerQuery, matcherBudget),
      );
      totalMatchers += query.matchers.length;
      queries.push(query);
      if (queries.length > maxQueriesPerRequest) {throw new TypeError('Remote read request exceeds the query limit');}
    } else if (field.number === 2) {
      if (field.wireType === 0) {
        appendResponseType(Number(readVarint(
          bytes, cursor, 'Remote read response type',
        )));
      } else {
        requireWireType(field, 2);
        const packedBytes = readLengthDelimited(bytes, cursor, 'Remote read response types');
        const packedCursor: RemoteWriteCursor = { offset: 0 };
        while (packedCursor.offset < packedBytes.length) {
          appendResponseType(Number(readVarint(
            packedBytes, packedCursor, 'Remote read response type',
          )));
        }
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({
    queries: Object.freeze(queries),
    acceptedResponseTypes: Object.freeze(acceptedResponseTypes),
  });
}

export function encodeMatcher(matcher: LabelMatcher): Buffer {
  let type = 3;
  if (matcher.operator === '=') {
    type = 0;
  } else if (matcher.operator === '!=') {
    type = 1;
  } else if (matcher.operator === '=~') {
    type = 2;
  }
  return Buffer.concat([
    encodeVarintField(1, type),
    encodeStringField(2, matcher.name),
    encodeStringField(3, matcher.value),
  ]);
}

export function encodeQuery(query: RemoteReadQuery): Buffer {
  return Buffer.concat([
    encodeVarintField(1, query.start),
    encodeVarintField(2, query.end),
    ...query.matchers.map((matcher) => encodeBytesField(3, encodeMatcher(matcher))),
  ]);
}

export function encodeRemoteReadRequest(
  queries: readonly RemoteReadQuery[],
  acceptedResponseTypes: readonly number[] = [1, 0],
  maxRequestBytes = MAX_REMOTE_READ_REQUEST_BYTES,
): Buffer {
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0) {
    throw new RangeError(
      'Remote read request limit must be a positive safe integer',
    );
  }
  if (queries.length > maxQueriesPerRequest) {throw new RangeError('Remote read request exceeds the query limit');}
  const matcherCount = queries.reduce(
    (total, query) => total + query.matchers.length,
    0,
  );
  if (matcherCount > maxMatchersPerRequest) {
    throw new RangeError('Remote read request exceeds the matcher limit');
  }
  if (queries.some((query) => query.matchers.length > maxMatchersPerQuery)) {
    throw new RangeError('Remote read query exceeds the matcher limit');
  }
  if (acceptedResponseTypes.length > maxAcceptedResponseTypesPerRequest) {
    throw new RangeError('Remote read request exceeds the response type limit');
  }
  if (acceptedResponseTypes.some((type) => type !== 0 && type !== 1)) {
    throw new TypeError('Remote read response types must be SAMPLES (0) or STREAMED_XOR_CHUNKS (1)');
  }
  const request = Buffer.concat([
    ...queries.map((query) => encodeBytesField(1, encodeQuery(query))),
    ...(acceptedResponseTypes.length === 0
      ? []
      : [encodeBytesField(2, Buffer.concat(acceptedResponseTypes.map(encodeVarint))) ]),
  ]);
  if (request.length > maxRequestBytes) {
    throw new RangeError(
      `Remote read request exceeds ${maxRequestBytes} bytes`,
    );
  }
  const compressed = encodeSnappyLiteralBlock(request);
  if (compressed.length > maxRequestBytes) {
    throw new RangeError(
      `Remote read request exceeds ${maxRequestBytes} bytes`,
    );
  }
  return compressed;
}

export function selectRemoteReadResponseType(request: RemoteReadRequest): RemoteReadResponseType {
  return selectResponseType(request);
}
