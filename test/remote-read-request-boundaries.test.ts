import { expect, test } from 'vitest';
import {
  decodeRemoteReadRequest,
  encodeQuery,
  encodeRemoteReadRequest,
  readQuery,
} from '../src/remote/read-request.js';
import {
  encodeBytesField,
  encodeSnappyLiteralBlock,
  encodeVarintField,
} from '../src/remote/read-wire.js';
import {
  maxAcceptedResponseTypesPerRequest,
  maxMatchersPerQuery,
  maxMatchersPerRequest,
} from '../src/remote/read-types.js';

const query = { start: 0, end: 1, matchers: [] } as const;

test('enforces the request limit before and after compression', () => {
  const body = encodeBytesField(1, encodeQuery(query));
  const compressed = encodeRemoteReadRequest([query], []);
  expect(compressed.length).toBeGreaterThan(body.length);
  expect(() => encodeRemoteReadRequest([query], [], 0))
    .toThrow('positive safe integer');
  expect(() => encodeRemoteReadRequest([query], [], body.length - 1))
    .toThrow('bytes');
  expect(() => encodeRemoteReadRequest([query], [], body.length))
    .toThrow('bytes');
  expect(encodeRemoteReadRequest([query], [], compressed.length))
    .toEqual(compressed);
});

test('enforces per-query and total matcher budgets', () => {
  const matcher = { name: 'job', operator: '=', value: 'api' } as const;
  const oneMatcher = encodeQuery({ ...query, matchers: [matcher] });
  expect(() => readQuery(oneMatcher, 0)).toThrow('matcher limit');
  const half = Array.from(
    { length: Math.floor(maxMatchersPerRequest / 2) + 1 }, () => matcher,
  );
  expect(() => encodeRemoteReadRequest([
    { ...query, matchers: half }, { ...query, matchers: half },
  ])).toThrow('request exceeds the matcher limit');
  const tooMany = Array.from(
    { length: maxMatchersPerQuery + 1 }, () => matcher,
  );
  expect(() => encodeRemoteReadRequest([{ ...query, matchers: tooMany }]))
    .toThrow('matcher limit');
});

test('limits packed and unpacked response types when decoding', () => {
  const values = Array.from(
    { length: maxAcceptedResponseTypesPerRequest + 1 }, () => 0,
  );
  const packed = encodeBytesField(2, Buffer.from(values));
  const unpacked = Buffer.concat(values.map((value) =>
    encodeVarintField(2, value)));
  for (const body of [packed, unpacked]) {
    expect(() => decodeRemoteReadRequest(encodeSnappyLiteralBlock(body)))
      .toThrow('response type limit');
  }
  expect(() => encodeRemoteReadRequest([], values))
    .toThrow('response type limit');
});
