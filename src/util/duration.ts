// Matches Prometheus model.ParseDuration: integer amounts, units from largest to
// smallest, each unit at most once, plus a bare "0".
const durationPattern = /^(?:(\d+)y)?(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?:(\d+)ms)?$/u;
// Largest whole milliseconds in Go's signed 64-bit time.Duration (nanoseconds).
const maxDurationMs = 9_223_372_036_854;
const durationUnitMilliseconds = [
  31_536_000_000,
  604_800_000,
  86_400_000,
  3_600_000,
  60_000,
  1_000,
  1,
] as const;

export function parseDuration(input: string): number {
  if (input === '0') {return 0;}
  const match = durationPattern.exec(input);
  if (input === '' || !match) {throw new TypeError(`Invalid duration: ${JSON.stringify(input)}`);}
  let total = 0;
  for (let index = 0; index < durationUnitMilliseconds.length; index++) {
    const amount = match[index + 1];
    if (amount !== undefined) {total += Number(amount) * durationUnitMilliseconds[index]!;}
  }
  if (total > maxDurationMs) {
    throw new TypeError(`Invalid duration: ${JSON.stringify(input)}`);
  }
  return total;
}

const durationUnits = ['y', 'w', 'd', 'h', 'm', 's', 'ms'] as const;

export function formatDuration(value: number): string {
  if (value === 0) {return '0s';}
  if (!Number.isSafeInteger(value)) {return String(value) + 'ms';}
  let remaining = Math.abs(value);
  let result = value < 0 ? '-' : '';
  for (let index = 0; index < durationUnitMilliseconds.length; index++) {
    const factor = durationUnitMilliseconds[index]!;
    if (remaining < factor) {continue;}
    // Prometheus uses years and weeks only for exact multiples (90d, not 12w6d).
    if (index < 2 && remaining % factor !== 0) {continue;}
    const amount = Math.floor(remaining / factor);
    result += String(amount) + durationUnits[index]!;
    remaining -= amount * factor;
    if (remaining === 0) {break;}
  }
  return result;
}

const floatTimestampPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
const rfc3339Pattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u;
// The fixed strings Prometheus clients send for the minimum and maximum query times
// (RFC3339 cannot represent them with four-digit years).
const minTimeFormatted = '-292273086-05-16T16:47:06Z';
const maxTimeFormatted = '292277025-08-18T07:12:54.999999999Z';

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function parseRfc3339(input: string): number | undefined {
  const match = rfc3339Pattern.exec(input);
  if (!match) {return undefined;}
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction, zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)
    || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  let offsetMs = 0;
  if (zone !== 'Z') {
    const offsetHours = Number(zone!.slice(1, 3));
    const offsetMinutes = Number(zone!.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) {return undefined;}
    offsetMs = (zone!.startsWith('-') ? -1 : 1) * (offsetHours * 3_600_000 + offsetMinutes * 60_000);
  }
  // Date.UTC maps years 0 through 99 to 1900 through 1999.
  const utc = year >= 100
    ? Date.UTC(year, month - 1, day, hour, minute, second)
    : Date.parse(`${yearText}-${monthText}-${dayText}T${hourText}:${minuteText}:${secondText}Z`);
  if (!Number.isSafeInteger(utc)) {return undefined;}
  const fractionMs = fraction === undefined ? 0 : Number(fraction.padEnd(3, '0').slice(0, 3));
  return utc + fractionMs - offsetMs;
}

// Mirrors the Prometheus HTTP API parseTime: a float number of Unix seconds, an
// RFC3339 timestamp with an explicit offset, or the fixed min/max time strings.
export function parseTimestamp(input: string, fallback?: number): number {
  if (input === '') {return fallback ?? Date.now();}
  if (floatTimestampPattern.test(input)) {
    // Prometheus splits seconds before rounding, with ties away from zero.
    const seconds = Number(input);
    const whole = Math.trunc(seconds);
    const fraction = Math.round(Math.abs(seconds - whole) * 1_000);
    const timestamp = whole * 1_000 + (seconds < 0 ? -fraction : fraction);
    if (Number.isSafeInteger(timestamp)) {return timestamp || 0;}
  }
  const timestamp = parseRfc3339(input);
  if (timestamp !== undefined) {return timestamp;}
  if (input === minTimeFormatted) {return Number.MIN_SAFE_INTEGER;}
  if (input === maxTimeFormatted) {return Number.MAX_SAFE_INTEGER;}
  throw new TypeError(`Invalid timestamp: ${JSON.stringify(input)}`);
}
