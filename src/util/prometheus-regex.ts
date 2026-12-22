import { RE2JS, type Matcher } from 're2js';

const compiledPatterns = new Map<string, RE2JS>();
const patternCacheLimit = 256;

export function compilePrometheusRegex(pattern: string): RE2JS {
  const cached = compiledPatterns.get(pattern);
  if (cached) {
    compiledPatterns.delete(pattern);
    compiledPatterns.set(pattern, cached);
    return cached;
  }

  const compiled = RE2JS.compile(pattern, RE2JS.DOTALL);
  if (compiledPatterns.size >= patternCacheLimit) {
    const oldest = compiledPatterns.keys().next().value;
    compiledPatterns.delete(oldest!);
  }
  compiledPatterns.set(pattern, compiled);
  return compiled;
}

export function matchesPrometheusRegex(pattern: string, value: string): boolean {
  return compilePrometheusRegex(pattern).testExact(value);
}

function capture(matcher: Matcher, name: string): string {
  if (/^\d+$/u.test(name)) {
    const index = Number(name);
    return Number.isSafeInteger(index) && index <= matcher.groupCount()
      ? matcher.group(index) ?? ''
      : '';
  }
  return Object.hasOwn(matcher.getNamedGroups(), name) ? matcher.group(name) ?? '' : '';
}

export function replacePrometheusRegex(
  value: string,
  pattern: string,
  replacement: string,
  maxLength = Number.POSITIVE_INFINITY,
): string | undefined {
  const matcher = compilePrometheusRegex(pattern).matcher(value);
  if (!matcher.matches()) {return undefined;}

  const parts: string[] = [];
  let length = 0;
  const append = (part: string): void => {
    length += part.length;
    if (length > maxLength) {
      throw new RangeError('PromQL label value exceeds the size limit');
    }
    if (part.length > 0) {parts.push(part);}
  };
  for (let index = 0; index < replacement.length;) {
    if (replacement[index] !== '$') {
      const next = replacement.indexOf('$', index);
      const end = next < 0 ? replacement.length : next;
      append(replacement.slice(index, end));
      index = end;
      continue;
    }

    if (replacement[index + 1] === '$') {
      append('$');
      index += 2;
      continue;
    }

    let name: string | undefined;
    let nextIndex = index + 1;
    if (replacement[nextIndex] === '{') {
      const end = replacement.indexOf('}', nextIndex + 1);
      if (end >= 0) {
        name = replacement.slice(nextIndex + 1, end);
        nextIndex = end + 1;
      }
    } else {
      const nameMatch = replacement.slice(nextIndex).match(/^[A-Za-z0-9_]+/u)?.[0];
      if (nameMatch) {
        name = nameMatch;
        nextIndex += nameMatch.length;
      }
    }

    if (name === undefined || name.length === 0) {
      append('$');
      index += 1;
      continue;
    }
    append(capture(matcher, name));
    index = nextIndex;
  }
  return parts.join('');
}
