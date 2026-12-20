import { expect, test } from 'vitest';
import {
  formatFloatLabelValue, normalizeFloatLabel, normalizeFloatLabelValue,
} from '../src/exposition/float-label-values.js';
import {
  parseOpenMetrics2, parseOpenMetrics2Async,
} from '../src/exposition/openmetrics2.js';
import { resolveScrapeProtocol } from '../src/exposition/scrape-protocol.js';

test('normalizes float labels and preserves nonnumeric and overflowing values', () => {
  const cases = [
    ['inf', '+Inf'], ['-Infinity', '-Inf'], ['NaN', 'NaN'],
    ['1e0', '1.0'], ['-0', '-0.0'], ['1e999', '1e999'],
    ['+NaN', '+NaN'], ['-NaN', '-NaN'], ['unknown', 'unknown'],
    ['1_000.5_0', '1000.5'], ['0x_1.fp+4', '31.0'],
    ['0x.8p1', '1.0'], ['-0x0p999', '-0.0'],
    ['0x_.1p0', '0x_.1p0'], ['1._0', '1._0'],
    ['0x1p-1075', '0.0'], ['0x1.00000000000008p0', '1.0'],
    ['0x1p1024', '0x1p1024'], ['-0x1p-1076', '-0.0'],
    ['0x1.fffffffffffff8p1023', '0x1.fffffffffffff8p1023'],
  ];
  for (const [input, expected] of cases) {
    expect(normalizeFloatLabelValue(input!)).toBe(expected);
  }
  expect(normalizeFloatLabelValue('0x1.8p-1074'))
    .toBe(formatFloatLabelValue(Number.MIN_VALUE * 2));
  expect(normalizeFloatLabelValue('0x1.fffffffffffffp1023'))
    .toBe(formatFloatLabelValue(Number.MAX_VALUE));
  const labels = [{ name: 'le', value: '1e0' }, { name: 'job', value: 'api' }];
  expect(normalizeFloatLabel(labels, 'le')).toEqual([
    { name: 'le', value: '1.0' }, labels[1],
  ]);
  expect(normalizeFloatLabel(labels, undefined)).toBe(labels);
  expect(normalizeFloatLabel(labels, 'job')).toBe(labels);
  expect(resolveScrapeProtocol('application/json')).toBe('PrometheusText0.0.4');
});

test('normalizes hexadecimal labels across binary64 exponent ranges', () => {
  const bytes = Buffer.alloc(8);
  for (const exponent of [0, 1, 2, 512, 1022, 1023, 1024, 2045, 2046]) {
    for (const fraction of [0n, 1n, 0x1234_5678_9abcdn, 0xffff_ffff_fffffn]) {
      for (const negative of [false, true]) {
        const bits = (negative ? 1n << 63n : 0n)
          | (BigInt(exponent) << 52n) | fraction;
        bytes.writeBigUInt64LE(bits);
        const expected = formatFloatLabelValue(bytes.readDoubleLE());
        const sign = negative ? '-' : '';
        const integer = exponent === 0 ? '0' : '1';
        const power = exponent === 0 ? -1022 : exponent - 1023;
        const hex = fraction.toString(16).padStart(13, '0');
        expect(normalizeFloatLabelValue(`${sign}0x${integer}.${hex}p${power}`))
          .toBe(expected);
      }
    }
  }
});

test('parses large OpenMetrics input cooperatively with matching metadata', async () => {
  const lines = Array.from({ length: 1_100 }, (_, index) =>
    `# TYPE metric_${index} gauge\nmetric_${index} 1 123\n`);
  const input = `${lines.join('')}# EOF`;
  const options = { timestamp: 0 };
  const expected = parseOpenMetrics2(input, options);
  expect(expected.metadata).toHaveLength(1_100);
  expect(expected.explicitTimestampSeries).toHaveLength(1_100);
  const parsed = await parseOpenMetrics2Async(Buffer.from(input), options);
  expect(parsed).toEqual(expected);

  const controller = new AbortController();
  setImmediate(() => controller.abort(new Error('Parsing stopped')));
  await expect(parseOpenMetrics2Async(input, options, controller.signal))
    .rejects.toThrow('Parsing stopped');
});

test('cancels large UTF-8 decoding and rejects overflowing samples', async () => {
  const input = Buffer.from(`metric{label="${'é'.repeat(530_000)}"} 1\n# EOF`);
  const controller = new AbortController();
  setImmediate(() => controller.abort(new Error('Decoding stopped')));
  const parsing = parseOpenMetrics2Async(
    input, { timestamp: 0 }, controller.signal,
  );
  await expect(parsing).rejects.toThrow('Decoding stopped');
  expect(() => parseOpenMetrics2('metric 1e999\n# EOF', { timestamp: 0 }))
    .toThrow('outside the float64 range');
});
