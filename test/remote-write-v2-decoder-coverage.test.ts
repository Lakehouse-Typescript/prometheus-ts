import { expect, test, vi } from 'vitest';
import {
  decodeRemoteWriteV2, decodeRemoteWriteV2Async,
} from '../src/remote/write-v2.js';

function varint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) {byte |= 0x80;}
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function key(field: number, wire: number): Buffer {
  return varint((field << 3) | wire);
}

function protobufBytes(field: number, bytes: Buffer): Buffer {
  return Buffer.concat([key(field, 2), varint(bytes.length), bytes]);
}

function protobufString(field: number, value: string): Buffer {
  return protobufBytes(field, Buffer.from(value));
}

function protobufInteger(field: number, value: number): Buffer {
  return Buffer.concat([key(field, 0), varint(value)]);
}

function protobufDouble(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return Buffer.concat([key(field, 1), bytes]);
}

function snappyLiteral(input: Buffer): Buffer {
  const length = input.length;
  const adjustedLength = length - 1;
  let literal: Buffer;
  if (adjustedLength < 60) {
    literal = Buffer.from([adjustedLength << 2]);
  } else {
    let byteCount = 1;
    while (adjustedLength >= 2 ** (byteCount * 8)) {byteCount += 1;}
    const prefix = Buffer.alloc(1 + byteCount);
    prefix[0] = (59 + byteCount) << 2;
    for (let index = 0; index < byteCount; index += 1) {
      prefix[index + 1] = (adjustedLength >>> (index * 8)) & 0xff;
    }
    literal = prefix;
  }
  return Buffer.concat([varint(length), literal, input]);
}

function sample(timestamp: number): Buffer {
  return Buffer.concat([
    protobufDouble(1, timestamp),
    protobufInteger(2, timestamp),
  ]);
}

function staleSample(timestamp: number): Buffer {
  const staleValue = Buffer.alloc(8);
  staleValue.writeBigUInt64LE(0x7ff0000000000002n);
  return Buffer.concat([key(1, 1), staleValue, protobufInteger(2, timestamp)]);
}

function staleHistogram(timestamp: number, startTimestamp: number): Buffer {
  const staleSum = Buffer.alloc(8);
  staleSum.writeBigUInt64LE(0x7ff0000000000002n);
  return Buffer.concat([
    key(3, 1), staleSum,
    protobufInteger(15, timestamp),
    protobufInteger(17, startTimestamp),
  ]);
}

function series(
  labelRefs: readonly number[],
  samples: readonly Buffer[] = [sample(1)],
  metadata?: Buffer,
  histograms: readonly Buffer[] = [],
): Buffer {
  const packedRefs = Buffer.concat(labelRefs.map(varint));
  const fields = [
    protobufBytes(1, packedRefs),
    ...samples.map((entry) => protobufBytes(2, entry)),
  ];
  for (const histogram of histograms) {
    fields.push(protobufBytes(3, histogram));
  }
  if (metadata) {
    fields.push(protobufBytes(5, metadata));
  }
  return Buffer.concat(fields);
}

function request(
  symbols: readonly string[],
  seriesList: readonly Buffer[],
): Buffer {
  return snappyLiteral(
    Buffer.concat([
      ...symbols.map((symbol) => protobufString(4, symbol)),
      ...seriesList.map((entry) => protobufBytes(5, entry)),
    ]),
  );
}

function metadata(type: number): Buffer {
  return Buffer.concat([
    protobufInteger(1, type),
    protobufInteger(2, 3),
    protobufInteger(3, 0),
  ]);
}

test('decodes large async label and float batches with cooperative checkpoints', async () => {
  const symbols = ['', '__name__', 'large_remote_metric'];
  const labelRefs = [1, 2];
  for (let index = 0; index < 1_023; index += 1) {
    const nameRef = symbols.length;
    symbols.push(`label_${String(index).padStart(4, '0')}`);
    const valueRef = symbols.length;
    symbols.push(`value_${index}`);
    labelRefs.push(nameRef, valueRef);
  }
  const samples = Array.from({ length: 4_096 }, (_, index) => sample(index));
  const checkTimeout = vi.fn();
  const decoded = await decodeRemoteWriteV2Async(
    request(symbols, [series(labelRefs, samples)]),
    'none',
    false,
    checkTimeout,
  );
  expect(decoded.samples).toHaveLength(samples.length);
  expect(decoded.samples[0]?.timestamp).toBe(0);
  expect(decoded.samples.at(-1)?.timestamp).toBe(4_095);
  expect(checkTimeout).toHaveBeenCalled();
});

test('checkpoints after the async decoder processes 512 series', async () => {
  const checkTimeout = vi.fn();
  const batch = Array.from({ length: 512 }, (_, index) =>
    series([1, 2], [sample(index)]),
  );
  const decoded = await decodeRemoteWriteV2Async(
    request(['', '__name__', 'batched_metric'], batch),
    'none',
    false,
    checkTimeout,
  );
  expect(decoded.samples).toHaveLength(512);
  expect(checkTimeout).toHaveBeenCalled();
});

test('rejects malformed label references on the asynchronous path', async () => {
  const symbols = [
    '',
    '__name__',
    'metric',
    'z_label',
    'value',
    'a_label',
    'other',
  ];
  const paddedRefs = (prefix: readonly number[]) => [
    ...prefix,
    ...Array.from({ length: 514 - prefix.length }, () => 2),
  ];
  const oddRefs = [1, ...Array.from({ length: 512 }, () => 2)];
  await expect(decodeRemoteWriteV2Async(request(symbols, [series(oddRefs)])))
    .rejects.toThrow('label references must contain name-value pairs');
  await expect(
    decodeRemoteWriteV2Async(
      request(symbols, [series(paddedRefs([1, 2, 99, 4]))]),
    ),
  ).rejects.toThrow('label reference is outside the symbol table');
  await expect(
    decodeRemoteWriteV2Async(request(symbols, [series(paddedRefs([0, 2]))])),
  ).rejects.toThrow('labels must have non-empty names and values');
  await expect(
    decodeRemoteWriteV2Async(
      request(symbols, [series(paddedRefs([1, 2, 3, 4, 5, 6]))]),
    ),
  ).rejects.toThrow('labels must be unique and sorted by name');

  const noMetricSymbols = ['', 'label_000', 'value_000'];
  const noMetricRefs: number[] = [];
  for (let index = 0; index < 257; index += 1) {
    const nameRef = noMetricSymbols.length;
    noMetricSymbols.push(`label_${String(index + 1).padStart(3, '0')}`);
    const valueRef = noMetricSymbols.length;
    noMetricSymbols.push(`value_${index + 1}`);
    noMetricRefs.push(nameRef, valueRef);
  }
  noMetricRefs.unshift(1, 2);
  await expect(
    decodeRemoteWriteV2Async(request(noMetricSymbols, [series(noMetricRefs)])),
  ).rejects.toThrow('must include a non-empty __name__ label');
});

test('validates large exemplar labels in both decoder paths', async () => {
  const symbols = ['', '__name__', 'metric', 'value'];
  const references: number[] = [];
  for (let index = 0; index < 257; index += 1) {
    references.push(symbols.length, 3);
    symbols.push(`trace_${String(index).padStart(3, '0')}`);
  }
  for (const [tail, message] of [
    [[4], 'name-value pairs'],
    [[9_999, 3], 'outside the symbol table'],
    [[0, 3], 'non-empty names'],
    [[4, 3], 'unique and sorted'],
  ] as const) {
    const exemplar = Buffer.concat([
      protobufBytes(1, Buffer.concat([...references, ...tail].map(varint))),
      protobufDouble(2, 1), protobufInteger(3, 10),
    ]);
    const encoded = request(symbols, [Buffer.concat([
      series([1, 2]), protobufBytes(4, exemplar),
    ])]);
    expect(() => decodeRemoteWriteV2(encoded)).toThrow(message);
    await expect(decodeRemoteWriteV2Async(encoded)).rejects.toThrow(message);
  }
});

test('enforces async modes, payload contents, and timestamp order', async () => {
  const symbols = ['', '__name__', 'requests_total', 'help'];
  await expect(
    decodeRemoteWriteV2Async(request(symbols, [series([1, 2])]), 'stateless'),
  ).rejects.toThrow('requires a metric metadata type');
  await expect(
    decodeRemoteWriteV2Async(
      request(symbols, [series([1, 2], [sample(1)], metadata(1))]),
      'stateless-st',
    ),
  ).rejects.toThrow('non-zero start timestamps');
  await expect(decodeRemoteWriteV2Async(request(symbols, [series([1, 2], [])])))
    .rejects.toThrow('must contain samples, histograms, or exemplars');
  await expect(
    decodeRemoteWriteV2Async(
      request(symbols, [series([1, 2], [sample(2), sample(1)])]),
    ),
  ).rejects.toThrow('timestamps must be strictly increasing');
  await expect(
    decodeRemoteWriteV2Async(
      request(symbols, [
        series([1, 2], [sample(1)], undefined, [Buffer.alloc(0)]),
      ]),
    ),
  ).rejects.toThrow('cannot mix float and histogram samples');

  const staleValues = await decodeRemoteWriteV2Async(request(symbols, [
    series([1, 2], [staleSample(2)]),
    series([1, 2], [], undefined, [staleHistogram(3, 1)]),
    series([1, 2], [], undefined, [staleHistogram(4, 0)]),
  ]));
  expect(staleValues.samples.map((entry) => entry.stale)).toEqual([
    true,
    true,
    true,
  ]);
  expect(staleValues.samples[1]).toMatchObject({
    timestamp: 3,
    startTimestamp: 1,
  });
  expect(staleValues.samples[2]).not.toHaveProperty('startTimestamp');
});
