import { type NativeHistogramInput, type NativeHistogram, createNativeHistogram } from './histogram-types.js';
import { nativeHistogramBuckets, nativeHistogramBucketsAsync } from './histogram-buckets.js';
import { createNativeHistogramAsync, histogramCheckpoint } from './histogram-async.js';

export function formatGoGeneralFloat(value: number): string {
  if (Number.isNaN(value)) {return 'NaN';}
  if (value === Infinity) {return '+Inf';}
  if (value === -Infinity) {return '-Inf';}
  if (Object.is(value, -0)) {return '-0';}
  if (value === 0) {return '0';}

  const sign = value < 0 ? '-' : '';
  const [coefficient = '', exponentText] = Math.abs(value).toString().split('e');
  const [integerPart = '', fractionalPart = ''] = coefficient.split('.');
  const digits = `${integerPart}${fractionalPart}`;
  const firstNonZero = digits.search(/[1-9]/);
  const decimalExponent = integerPart.length - firstNonZero - 1 + Number(exponentText ?? 0);
  const significantDigits = digits.slice(firstNonZero).replace(/0+$/, '');

  if (decimalExponent < -4 || decimalExponent >= 6) {
    const mantissa = significantDigits.length === 1
      ? significantDigits
      : `${significantDigits[0]}.${significantDigits.slice(1)}`;
    const exponentSign = decimalExponent < 0 ? '-' : '+';
    const exponentDigits = String(Math.abs(decimalExponent)).padStart(2, '0');
    return `${sign}${mantissa}e${exponentSign}${exponentDigits}`;
  }

  const decimalPosition = decimalExponent + 1;
  if (decimalPosition <= 0) {return `${sign}0.${'0'.repeat(-decimalPosition)}${significantDigits}`;}
  if (decimalPosition >= significantDigits.length) {
    return `${sign}${significantDigits}${'0'.repeat(decimalPosition - significantDigits.length)}`;
  }
  return `${sign}${significantDigits.slice(0, decimalPosition)}.${significantDigits.slice(decimalPosition)}`;
}

export function formatPromQLNativeHistogram(histogramInput: NativeHistogramInput | NativeHistogram): string {
  const histogram = createNativeHistogram(histogramInput);
  const count = histogram.representation === 'integer' ? Number(histogram.count) : histogram.count;
  const buckets = nativeHistogramBuckets(histogram)
    .filter(({ count: bucketCount }) => bucketCount !== 0 && bucketCount !== 0n)
    .map((bucket) => {
      const left = bucket.lowerInclusive ? '[' : '(';
      const right = bucket.upperInclusive ? ']' : ')';
      const bucketCount = typeof bucket.count === 'bigint' ? Number(bucket.count) : bucket.count;
      return `${left}${formatGoGeneralFloat(bucket.lower)},${formatGoGeneralFloat(bucket.upper)}${right}:${formatGoGeneralFloat(bucketCount)}`;
    });
  return `{count:${formatGoGeneralFloat(count)}, sum:${formatGoGeneralFloat(histogram.sum)}${buckets.map((bucket) => `, ${bucket}`).join('')}}`;
}

export async function formatPromQLNativeHistogramAsync(
  histogramInput: NativeHistogramInput | NativeHistogram,
  checkTimeout?: () => void,
): Promise<string> {
  const histogram = await createNativeHistogramAsync(histogramInput, checkTimeout);
  const count = histogram.representation === 'integer' ? Number(histogram.count) : histogram.count;
  const buckets = await nativeHistogramBucketsAsync(histogram, checkTimeout);
  const chunks: string[] = [];
  const parts: string[] = [];
  for (let index = 0; index < buckets.length; index += 1) {
    const bucket = buckets[index]!;
    if (bucket.count !== 0 && bucket.count !== 0n) {
      const left = bucket.lowerInclusive ? '[' : '(';
      const right = bucket.upperInclusive ? ']' : ')';
      const bucketCount = typeof bucket.count === 'bigint' ? Number(bucket.count) : bucket.count;
      parts.push(`, ${left}${formatGoGeneralFloat(bucket.lower)},${formatGoGeneralFloat(bucket.upper)}${right}:${formatGoGeneralFloat(bucketCount)}`);
    }
    if ((index + 1) % 1_024 === 0) {
      if (parts.length > 0) {
        chunks.push(parts.join(''));
        parts.length = 0;
      }
      await histogramCheckpoint(checkTimeout);
    }
  }
  if (parts.length > 0) {chunks.push(parts.join(''));}
  return `{count:${formatGoGeneralFloat(count)}, sum:${formatGoGeneralFloat(histogram.sum)}${chunks.join('')}}`;
}

export function formatOpenMetricsFloat(value: number): string {
  if (Object.is(value, -0)) {return '-0.0';}
  if (value === 0) {return '0.0';}
  if (value === 1) {return '1.0';}
  if (value === -1) {return '-1.0';}
  if (Number.isNaN(value)) {return 'NaN';}
  if (value === Infinity) {return '+Inf';}
  if (value === -Infinity) {return '-Inf';}
  const formatted = formatGoGeneralFloat(value);
  return formatted.includes('.') || formatted.includes('e') ? formatted : formatted + '.0';
}
