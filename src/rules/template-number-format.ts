import { createEngine } from '@promptctl/go-template-js';

const engine = createEngine<string>({ fromString: (value) => value });
const printfTemplates = new Map<number, ReturnType<typeof engine.parse>>();
const valueTemplate = engine.parse('{{.}}');

function defaultPrintf(format: string, args: readonly unknown[]): string {
  let template = printfTemplates.get(args.length);
  if (template === undefined) {
    const argumentsSource = args.map(
      (_, index) => ' (index .Args ' + index + ')',
    ).join('');
    template = engine.parse('{{printf .Format' + argumentsSource + '}}');
    if (args.length <= 16) {printfTemplates.set(args.length, template);}
  }
  return template.evaluate({ Format: format, Args: args }).join('');
}

// Round the exact binary value to a decimal scale, using ties to even.
function roundedDecimal(value: number, scale: number): bigint {
  if (value === 0) {return 0n;}
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeDoubleBE(value);
  const bits = bytes.readBigUInt64BE();
  const exponentBits = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const mantissa = exponentBits === 0 ? fraction : fraction | (1n << 52n);
  const binaryExponent = exponentBits === 0 ? -1074 : exponentBits - 1075;
  let numerator = mantissa;
  let denominator = 1n;
  if (binaryExponent >= 0) {numerator <<= BigInt(binaryExponent);}
  else {denominator <<= BigInt(-binaryExponent);}
  if (scale >= 0) {numerator *= 10n ** BigInt(scale);}
  else {denominator *= 10n ** BigInt(-scale);}
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const twice = remainder * 2n;
  return twice > denominator || (twice === denominator && quotient % 2n !== 0n)
    ? quotient + 1n : quotient;
}

function checkFormatBounds(precision: number | undefined, width: number): void {
  if (precision !== undefined &&
      (!Number.isSafeInteger(precision) || precision > 1000 || precision < 0)) {
    throw new RangeError(
      'Template number precision must be between 0 and 1000',
    );
  }
  if (!Number.isSafeInteger(width) || width < 0 || width > 100_000) {
    throw new RangeError('Template number width must be between 0 and 100000');
  }
}

function padNumber(
  value: number, body: string, flags: string, width: number,
): string {
  const negative = value < 0 || Object.is(value, -0);
  let sign = '';
  if (negative) {sign = '-';}
  else if (flags.includes('+')) {sign = '+';}
  else if (flags.includes(' ')) {sign = ' ';}
  else if (!Number.isFinite(value) && !Number.isNaN(value)) {sign = '+';}
  const padding = Math.max(0, width - sign.length - body.length);
  if (flags.includes('-')) {return sign + body + ' '.repeat(padding);}
  if (flags.includes('0') && Number.isFinite(value)) {
    return sign + '0'.repeat(padding) + body;
  }
  return ' '.repeat(padding) + sign + body;
}

export function formatGoGeneral(
  value: number, flags = '', precision?: number, upper = false, width = 0,
): string {
  checkFormatBounds(precision, width);
  const magnitude = Math.abs(value);
  let body: string;
  if (Number.isNaN(value)) {
    body = 'NaN';
  } else if (!Number.isFinite(value)) {
    body = 'Inf';
  } else {
    const [mantissa, exponentText] = magnitude.toExponential().split('e');
    let exponent = Number(exponentText);
    const alternate = flags.includes('#');
    const digitsRequested = precision === undefined
      ? undefined : Math.max(1, precision);
    let digits: string;
    if (digitsRequested === undefined) {
      digits = mantissa!.replace('.', '');
      if (alternate) {digits = digits.padEnd(6, '0');}
    } else {
      digits = roundedDecimal(magnitude, digitsRequested - 1 - exponent)
        .toString().padStart(digitsRequested, '0');
      if (digits.length > digitsRequested) {
        exponent += 1;
        digits = digits.slice(0, digitsRequested);
      }
    }
    if (!alternate) {digits = digits.replace(/0+$/u, '') || '0';}
    const scientificLimit = digitsRequested ?? 6;
    if (exponent < -4 || exponent >= scientificLimit) {
      const fraction = digits.slice(1);
      body = digits[0]! + (fraction || alternate ? '.' + fraction : '') +
        (upper ? 'E' : 'e') + (exponent < 0 ? '-' : '+') +
        String(Math.abs(exponent)).padStart(2, '0');
    } else {
      const point = exponent + 1;
      if (point <= 0) {body = '0.' + '0'.repeat(-point) + digits;}
      else if (point >= digits.length) {
        body = digits + '0'.repeat(point - digits.length) +
          (alternate ? '.' : '');
      } else {body = digits.slice(0, point) + '.' + digits.slice(point);}
    }
  }
  return padNumber(value, body, flags, width);
}

function formatGoDecimal(
  value: number, flags: string, precision: number | undefined,
  verb: string, width: number,
): string {
  checkFormatBounds(precision, width);
  if (!Number.isFinite(value)) {
    return formatGoGeneral(value, flags, precision, false, width);
  }
  const magnitude = Math.abs(value);
  const places = precision ?? 6;
  let body: string;
  if (verb === 'f' || verb === 'F') {
    const digits = roundedDecimal(magnitude, places)
      .toString().padStart(places + 1, '0');
    let fraction = flags.includes('#') ? '.' : '';
    if (places > 0) {fraction = '.' + digits.slice(-places);}
    body = digits.slice(0, digits.length - places) + fraction;
  } else {
    let exponent = Number(magnitude.toExponential().split('e')[1]);
    let digits = roundedDecimal(magnitude, places - exponent)
      .toString().padStart(places + 1, '0');
    if (digits.length > places + 1) {
      exponent += 1;
      digits = digits.slice(0, places + 1);
    }
    body = digits[0]! +
      (places > 0 || flags.includes('#') ? '.' + digits.slice(1) : '') +
      verb + (exponent < 0 ? '-' : '+') +
      String(Math.abs(exponent)).padStart(2, '0');
  }
  return padNumber(value, body, flags, width);
}

export function formatTemplatePrintf(
  format: string, ...args: unknown[]
): string {
  let index = 0;
  let argument = 0;
  let rewritten = '';
  const values = [...args];
  const directive = /%([+#\- 0]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/uy;
  while (index < format.length) {
    const percent = format.indexOf('%', index);
    if (percent < 0) {rewritten += format.slice(index); break;}
    rewritten += format.slice(index, percent);
    directive.lastIndex = percent;
    const match = directive.exec(format);
    if (!match) {return defaultPrintf(format, args);}
    const [, flags = '', width, precision, verb] = match;
    if (verb === '%') {rewritten += match[0];}
    else {
      const value = values[argument];
      if (verb !== undefined && 'gGfFeE'.includes(verb) &&
          typeof value === 'number') {
        const places = precision === undefined ? undefined : Number(precision);
        const columns = width === undefined ? 0 : Number(width);
        values[argument] = verb === 'g' || verb === 'G'
          ? formatGoGeneral(value, flags, places, verb === 'G', columns)
          : formatGoDecimal(value, flags, places, verb, columns);
        rewritten += '%s';
      } else {rewritten += match[0];}
      argument += 1;
    }
    index = directive.lastIndex;
  }
  return defaultPrintf(rewritten, values);
}

export function formatTemplateValue(value: unknown): string {
  return typeof value === 'number'
    ? formatGoGeneral(value) : valueTemplate.evaluate(value).join('');
}

function findActionEnd(source: string, start: number): number {
  const remaining = source.slice(start);
  if (/^\s*(?:-\s+)?\/\*/u.test(remaining)) {
    const commentEnd = source.indexOf('*/', start);
    return commentEnd < 0 ? -1 : source.indexOf('}}', commentEnd + 2);
  }
  let quote = '';
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote) {
      if (char === '\\' && quote !== '`') {index += 1;}
      else if (char === quote) {quote = '';}
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {quote = char;}
    else if (char === '}' && source[index + 1] === '}') {return index;}
  }
  return -1;
}

// Quoted template strings can contain delimiters.
export function formatValueActions(source: string): string {
  let output = '';
  let position = 0;
  while (position < source.length) {
    const start = source.indexOf('{{', position);
    if (start < 0) {return output + source.slice(position);}
    output += source.slice(position, start);
    const end = findActionEnd(source, start + 2);
    if (end < 0 || end >= source.length) {return output + source.slice(start);}
    const action = source.slice(start + 2, end);
    const direct = /^(\s*(?:-\s+)?)(\$value|\.Value)(\s*(?:-\s*)?)$/u
      .exec(action);
    const formatted = direct
      ? direct[1] + 'formatAlertValue ' + direct[2] + direct[3] : action;
    output += '{{' + formatted + '}}';
    position = end + 2;
  }
  return output;
}
