import { expect, test } from 'vitest';
import {
  parsePrometheusTextWithMetadata,
  parsePrometheusTextWithMetadataAsync,
} from '../src/exposition/prometheus-text.js';
import {
  parsePrometheusProto,
  parsePrometheusProtoAsync,
} from '../src/exposition/prometheus-protobuf.js';

function varint(value: number): Buffer {
  const bytes: number[] = [];
  do {
    const low = value & 0x7f;
    value >>>= 7;
    bytes.push(value ? low | 0x80 : low);
  } while (value);
  return Buffer.from(bytes);
}

function message(field: number, content: Buffer): Buffer {
  return Buffer.concat([
    varint(field * 8 + 2), varint(content.length), content,
  ]);
}

function integer(field: number, value: number): Buffer {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function string(field: number, value: string): Buffer {
  return message(field, Buffer.from(value));
}

function double(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return Buffer.concat([varint(field * 8 + 1), bytes]);
}

function counterMetric(instance: number): Buffer {
  const label = Buffer.concat([
    string(1, 'instance'), string(2, String(instance)),
  ]);
  const trace = Buffer.concat([string(1, 'trace_id'), string(2, 'abc')]);
  const exemplar = Buffer.concat([message(1, trace), double(2, 2)]);
  const counter = Buffer.concat([
    double(1, 3), message(2, exemplar), message(3, integer(1, 1)),
  ]);
  return Buffer.concat([
    message(1, label), message(3, counter), integer(6, 2_000),
  ]);
}

function family(name: string, metrics: readonly Buffer[]): Buffer {
  return Buffer.concat([
    string(1, name), integer(3, 0),
    ...metrics.map((metric) => message(4, metric)),
  ]);
}

function frame(content: Buffer): Buffer {
  return Buffer.concat([varint(content.length), content]);
}

test('parses large text scrapes with created timestamps and exemplars', async () => {
  const count = 1_100;
  const text = Array.from({ length: count }, (_, index) => [
    `# TYPE requests_${index} counter`,
    `requests_${index}_total 3 2 # {trace_id="abc"} 2 2`,
    `requests_${index}_created 1`,
  ].join('\n')).join('\n');
  const options = { timestamp: 0, parseStartTimestamps: true } as const;
  const parsed = await parsePrometheusTextWithMetadataAsync(
    Buffer.from(text), options,
  );
  expect(JSON.stringify(parsed))
    .toBe(JSON.stringify(parsePrometheusTextWithMetadata(text, options)));
  expect(parsed.samples).toHaveLength(count);
  expect(parsed.exemplars).toHaveLength(count);
  expect(parsed.metadata).toHaveLength(count);
  expect(parsed.explicitTimestampSeries).toHaveLength(count);
  expect(parsed.samples.every((sample) => sample.startTimestamp === 1_000))
    .toBe(true);

  const controller = new AbortController();
  const reason = new Error('Scrape stopped');
  setImmediate(() => controller.abort(reason));
  await expect(parsePrometheusTextWithMetadataAsync(
    text, options, controller.signal,
  )).rejects.toBe(reason);
});

test('parses large protobuf families and metrics cooperatively', async () => {
  const count = 1_100;
  const metrics = Array.from({ length: count }, (_, index) =>
    counterMetric(index));
  const scrapes = [
    Buffer.concat(metrics.map((metric, index) =>
      frame(family(`requests_${index}`, [metric])))),
    frame(family('requests', metrics)),
  ];
  const options = { timestamp: 0, parseStartTimestamps: true } as const;
  for (const scrape of scrapes) {
    const parsed = await parsePrometheusProtoAsync(scrape, options);
    expect(JSON.stringify(parsed))
      .toBe(JSON.stringify(parsePrometheusProto(scrape, options)));
    expect(parsed.samples).toHaveLength(count);
    expect(parsed.exemplars).toHaveLength(count);
    expect(parsed.explicitTimestampSeries).toHaveLength(count);
    expect(parsed.samples.every((sample) => sample.startTimestamp === 1_000))
      .toBe(true);
  }

  const controller = new AbortController();
  const reason = new Error('Scrape stopped');
  setImmediate(() => controller.abort(reason));
  await expect(parsePrometheusProtoAsync(
    scrapes[1]!, options, controller.signal,
  )).rejects.toBe(reason);
});
