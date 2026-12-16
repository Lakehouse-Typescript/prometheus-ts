import { isPrometheusUnicodeLetter } from './unicode-names.js';

export type TokenKind =
  | 'identifier'
  | 'number'
  | 'duration'
  | 'string'
  | 'operator'
  | 'punctuation'
  | 'eof';

export type Token = Readonly<{
  kind: TokenKind;
  value: string;
  offset: number;
}>;

export type PromQLLexerOptions = Readonly<{
  allowUnquotedUTF8Names?: boolean;
}>;

const rawStringDelimiter = String.fromCharCode(96);
const utf8Encoder = new TextEncoder();

function decodeEscape(
  source: string,
  offset: number,
  quote: '"' | "'",
): { bytes: Uint8Array; next: number } {
  const escape = source[offset + 1];
  const simpleEscapes: Readonly<Record<string, string>> = {
    a: String.fromCharCode(7),
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: String.fromCharCode(11),
    '\\': '\\',
  };
  if (escape === quote) {
    return { bytes: utf8Encoder.encode(quote), next: offset + 2 };
  }
  if (escape !== undefined && Object.hasOwn(simpleEscapes, escape)) {
    return {
      bytes: utf8Encoder.encode(simpleEscapes[escape]!),
      next: offset + 2,
    };
  }
  if (escape !== undefined && /^[0-7]$/u.test(escape)) {
    const digits = source.slice(offset + 1, offset + 4);
    if (!/^[0-7]{3}$/u.test(digits)) {
      throw new SyntaxError('Invalid octal escape at offset ' + offset);
    }
    const codePoint = Number.parseInt(digits, 8);
    if (codePoint > 0xff) {
      throw new SyntaxError(
        'Octal escape exceeds one byte at offset ' + offset,
      );
    }
    return { bytes: Uint8Array.of(codePoint), next: offset + 4 };
  }
  let width = 0;
  if (escape === 'x') {
    width = 2;
  } else if (escape === 'u') {
    width = 4;
  } else if (escape === 'U') {
    width = 8;
  }
  if (width > 0) {
    const digits = source.slice(offset + 2, offset + 2 + width);
    if (!new RegExp('^[0-9a-fA-F]{' + width + '}$', 'u').test(digits)) {
      throw new SyntaxError('Invalid escape at offset ' + offset);
    }
    const codePoint = Number.parseInt(digits, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new SyntaxError('Invalid Unicode code point at offset ' + offset);
    }
    const value = String.fromCodePoint(codePoint);
    return {
      bytes:
        escape === 'x' ? Uint8Array.of(codePoint) : utf8Encoder.encode(value),
      next: offset + 2 + width,
    };
  }
  throw new SyntaxError('Unsupported escape at offset ' + offset);
}

function decodeUtf8CodePoint(
  bytes: readonly number[],
  index: number,
): Readonly<{ codePoint: number; length: number }> | undefined {
  const first = bytes[index]!;
  let length = 0;
  let codePointMask = 0x07;
  if (first >= 0xc2 && first <= 0xdf) {
    length = 2;
    codePointMask = 0x1f;
  } else if (first >= 0xe0 && first <= 0xef) {
    length = 3;
    codePointMask = 0x0f;
  } else if (first >= 0xf0 && first <= 0xf4) {
    length = 4;
  }
  if (length === 0 || index + length > bytes.length) {
    return undefined;
  }
  let codePoint = first & codePointMask;
  for (let offset = 1; offset < length; offset += 1) {
    const continuation = bytes[index + offset]!;
    if (continuation < 0x80 || continuation > 0xbf) {
      return undefined;
    }
    codePoint = (codePoint << 6) | (continuation & 0x3f);
  }
  let minimumCodePoint = 0x1_0000;
  if (length === 2) {
    minimumCodePoint = 0x80;
  } else if (length === 3) {
    minimumCodePoint = 0x800;
  }
  if (
    codePoint < minimumCodePoint ||
    codePoint > 0x10_ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return undefined;
  }
  return { codePoint, length };
}

function decodeUtf8PreservingInvalidBytes(bytes: readonly number[]): string {
  let value = '';
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index]!;
    if (first <= 0x7f) {
      value += String.fromCharCode(first);
      index += 1;
      continue;
    }

    const decoded = decodeUtf8CodePoint(bytes, index);
    if (!decoded) {
      value += String.fromCharCode(0xdc00 + first);
      index += 1;
      continue;
    }
    value += String.fromCodePoint(decoded.codePoint);
    index += decoded.length;
  }
  return value;
}

function readString(
  source: string,
  start: number,
): { value: string; next: number } {
  const quote = source[start];
  const raw = quote === rawStringDelimiter;
  let rawValue = '';
  const bytes: number[] = [];
  let index = start + 1;
  while (index < source.length) {
    const character = source[index];
    if (character === quote) {
      return {
        value: raw ? rawValue : decodeUtf8PreservingInvalidBytes(bytes),
        next: index + 1,
      };
    }
    if (!raw && character === '\\') {
      const decoded = decodeEscape(source, index, quote as '"' | "'");
      for (const byte of decoded.bytes) {
        bytes.push(byte);
      }
      index = decoded.next;
      continue;
    }
    if (!raw && character === '\n') {
      throw new SyntaxError(
        'Unescaped line break in string at offset ' + index,
      );
    }
    if (raw) {
      rawValue += character;
      index += 1;
      continue;
    }
    const codePoint = source.codePointAt(index)!;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      bytes.push(0xff);
    } else {
      for (const byte of utf8Encoder.encode(String.fromCodePoint(codePoint))) {
        bytes.push(byte);
      }
    }
    index += codePoint > 0xffff ? 2 : 1;
  }
  throw new SyntaxError(
    'Unterminated ' + (raw ? 'raw ' : '') + 'string at offset ' + start,
  );
}

function validDurationOrder(value: string): boolean {
  const unitOrder: Readonly<Record<string, number>> = {
    y: 6,
    w: 5,
    d: 4,
    h: 3,
    m: 2,
    s: 1,
    ms: 0,
  };
  let offset = 0;
  let previousOrder = Number.POSITIVE_INFINITY;
  while (offset < value.length) {
    const part = value
      .slice(offset)
      .match(/^([0-9](?:_?[0-9])*)(ms|s|m|h|d|w|y)/u)!;
    const order = unitOrder[part[2]!]!;
    if (order >= previousOrder) {
      return false;
    }
    previousOrder = order;
    offset += part[0].length;
  }
  return offset > 0;
}

function isIdentifierCodePoint(
  codePoint: number,
  first: boolean,
  allowUnquotedUTF8Names: boolean,
): boolean {
  const isLetter = allowUnquotedUTF8Names
    ? isPrometheusUnicodeLetter(codePoint)
    : (codePoint >= 0x41 && codePoint <= 0x5a) ||
      (codePoint >= 0x61 && codePoint <= 0x7a);
  return (
    isLetter ||
    codePoint === 0x5f ||
    codePoint === 0x3a ||
    (!first && ((codePoint >= 0x30 && codePoint <= 0x39) || codePoint === 0x2e))
  );
}

function readIdentifier(
  source: string,
  start: number,
  allowUnquotedUTF8Names: boolean,
): string | undefined {
  let index = start;
  let first = true;
  while (index < source.length) {
    const codePoint = source.codePointAt(index)!;
    if (!isIdentifierCodePoint(codePoint, first, allowUnquotedUTF8Names)) {
      break;
    }
    index += codePoint > 0xffff ? 2 : 1;
    first = false;
  }
  return index === start ? undefined : source.slice(start, index);
}

export function tokenizePromQL(
  source: string,
  options: PromQLLexerOptions = {},
): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let bracketDepth = 0;
  while (index < source.length) {
    const character = source[index]!;
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    if (character === '#') {
      while (index < source.length && source[index] !== '\n') {
        index += 1;
      }
      continue;
    }
    if (
      character === '"' ||
      character === "'" ||
      character === rawStringDelimiter
    ) {
      const result = readString(source, index);
      tokens.push({ kind: 'string', value: result.value, offset: index });
      index = result.next;
      continue;
    }

    const duration = source
      .slice(index)
      .match(/^(?:[0-9](?:_?[0-9])*(?:ms|s|m|h|d|w|y))+/u)?.[0];
    if (duration) {
      if (!validDurationOrder(duration)) {
        throw new SyntaxError('Invalid duration unit order at offset ' + index);
      }
      tokens.push({ kind: 'duration', value: duration, offset: index });
      index += duration.length;
      continue;
    }

    if (character === ':' && bracketDepth > 0) {
      tokens.push({ kind: 'punctuation', value: character, offset: index });
      index += 1;
      continue;
    }

    const decimalDigits = '[0-9](?:_?[0-9])*';
    const hexDigits = '[0-9a-fA-F](?:_?[0-9a-fA-F])*';
    const numberPattern = new RegExp(
      '^(?:0[xX]_?' +
        hexDigits +
        '|(?:' +
        decimalDigits +
        '(?:\\.(?:' +
        decimalDigits +
        ')?)?|\\.' +
        decimalDigits +
        ')(?:[eE][+-]?' +
        decimalDigits +
        ')?)',
      'u',
    );
    const number = source.slice(index).match(numberPattern)?.[0];
    if (number) {
      tokens.push({ kind: 'number', value: number, offset: index });
      index += number.length;
      continue;
    }

    const identifier = readIdentifier(
      source,
      index,
      options.allowUnquotedUTF8Names ?? true,
    );
    if (identifier) {
      tokens.push({ kind: 'identifier', value: identifier, offset: index });
      index += identifier.length;
      continue;
    }

    const operator = ['</', '>/', '==', '!=', '=~', '!~', '>=', '<='].find(
      (candidate) => source.startsWith(candidate, index),
    );
    if (operator) {
      tokens.push({ kind: 'operator', value: operator, offset: index });
      index += operator.length;
      continue;
    }
    if ('+-*/%^><='.includes(character)) {
      tokens.push({ kind: 'operator', value: character, offset: index });
      index += 1;
      continue;
    }
    if ('{}()[],:@'.includes(character)) {
      tokens.push({ kind: 'punctuation', value: character, offset: index });
      if (character === '[') {
        bracketDepth += 1;
      } else if (character === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
      }
      index += 1;
      continue;
    }
    throw new SyntaxError(
      'Unexpected character ' +
        JSON.stringify(character) +
        ' at offset ' +
        index,
    );
  }
  tokens.push({ kind: 'eof', value: '', offset: source.length });
  return tokens;
}
