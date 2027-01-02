import { badRequest } from './http-errors.js';

export type SearchFuzzAlgorithm = 'subsequence' | 'jarowinkler' | 'substring' | 'substring_left';
export type SearchBooleanExpression = SearchBooleanTerm | SearchBooleanGroup | SearchBooleanNot;

type SearchBooleanTerm = Readonly<{ kind: 'term'; value: string }>;
type SearchBooleanGroup = Readonly<{ kind: 'and' | 'or'; left: SearchBooleanExpression; right: SearchBooleanExpression }>;
type SearchBooleanNot = Readonly<{ kind: 'not'; expression: SearchBooleanExpression }>;

export type SearchMatchOptions = Readonly<{
  searches: readonly string[];
  fuzzThreshold: number;
  fuzzAlgorithm: SearchFuzzAlgorithm;
  caseSensitive: boolean;
}>;

type ExpressionMatch = Readonly<{ accepted: boolean; totalsByTermCount: ReadonlyMap<number, number> }>;
type SearchExpressionToken = Readonly<{
  kind: 'word' | 'quoted' | 'and' | 'or' | 'not' | '(' | ')' | 'end';
  value: string;
}>;

function readQuotedSearchTerm(input: string, start: number): Readonly<{ token: SearchExpressionToken; next: number }> {
  let index = start + 1;
  let value = '';
  let closed = false;
  while (index < input.length) {
    const character = input[index]!;
    index += 1;
    if (character === '"') {
      closed = true;
      break;
    }
    if (character === '\\') {
      const escaped = input[index] ?? '';
      if (escaped !== '"' && escaped !== '\\') {throw badRequest('search_expr only supports \\" and \\\\ escapes inside quotes');}
      value += escaped;
      index += 1;
      continue;
    }
    value += character;
  }
  if (!closed) {throw badRequest('search_expr contains an unterminated quoted term');}
  if (value === '') {throw badRequest('search_expr terms must not be empty');}
  return { token: { kind: 'quoted', value }, next: index };
}

function compareCharacters(value: string, search: string, caseSensitive: boolean): Readonly<{ value: string; search: string }> {
  return caseSensitive ? { value, search } : { value: value.toLowerCase(), search: search.toLowerCase() };
}

function substringScore(value: string, search: string): number | undefined {
  const index = value.indexOf(search);
  if (index < 0) {return undefined;}
  if (index === 0) {return 1;}
  const position = Array.from(value.slice(0, index)).length;
  const maximumPosition = Array.from(value).length - Array.from(search).length;
  return 1 - 0.9 * position / maximumPosition;
}

function subsequenceScore(search: string, value: string): number {
  const searchRunes = [...search];
  const valueRunes = [...value];
  if (searchRunes.length > valueRunes.length) {return 0;}

  let bestScore = -1;
  const maxStart = valueRunes.length - searchRunes.length;
  for (let start = 0; start <= maxStart; start += 1) {
    if (valueRunes[start] !== searchRunes[0]) {continue;}
    let searchIndex = 0;
    let index = start;
    let previousEnd = -1;
    let score = 0;
    while (index < valueRunes.length && searchIndex < searchRunes.length) {
      if (valueRunes[index] !== searchRunes[searchIndex]) {
        index += 1;
        continue;
      }
      const from = index;
      let to = index;
      searchIndex += 1;
      index += 1;
      while (index < valueRunes.length && searchIndex < searchRunes.length
        && valueRunes[index] === searchRunes[searchIndex]) {
        to = index;
        searchIndex += 1;
        index += 1;
      }
      const gap = previousEnd < 0 ? from : from - previousEnd - 1;
      if (gap > 0) {score -= gap / valueRunes.length;}
      const runLength = to - from + 1;
      score += runLength * runLength;
      previousEnd = to;
    }
    // Greedy matching used the earliest possible positions. No later start can finish either.
    if (searchIndex !== searchRunes.length) {break;}
    const trailing = valueRunes.length - 1 - previousEnd;
    if (trailing > 0) {score -= trailing / valueRunes.length / 2;}
    bestScore = Math.max(bestScore, score);
  }
  if (bestScore < 0) {return 0;}
  return bestScore / (searchRunes.length * searchRunes.length) * 0.999;
}

function jaroWinklerScore(left: string, right: string): number {
  const leftRunes = [...left];
  const rightRunes = [...right];
  if (leftRunes.length === 0 || rightRunes.length === 0) {return 0;}

  const matchDistance = Math.max(0, Math.floor(Math.max(leftRunes.length, rightRunes.length) / 2) - 1);
  const leftMatches = new Array<boolean>(leftRunes.length).fill(false);
  const rightMatches = new Array<boolean>(rightRunes.length).fill(false);
  let matches = 0;
  for (let leftIndex = 0; leftIndex < leftRunes.length; leftIndex += 1) {
    const start = Math.max(0, leftIndex - matchDistance);
    const end = Math.min(leftIndex + matchDistance + 1, rightRunes.length);
    for (let rightIndex = start; rightIndex < end; rightIndex += 1) {
      if (rightMatches[rightIndex] || leftRunes[leftIndex] !== rightRunes[rightIndex]) {continue;}
      leftMatches[leftIndex] = true;
      rightMatches[rightIndex] = true;
      matches += 1;
      break;
    }
  }
  if (matches === 0) {return 0;}

  let transpositions = 0;
  let rightIndex = 0;
  for (let leftIndex = 0; leftIndex < leftRunes.length; leftIndex += 1) {
    if (!leftMatches[leftIndex]) {continue;}
    while (!rightMatches[rightIndex]) {rightIndex += 1;}
    if (leftRunes[leftIndex] !== rightRunes[rightIndex]) {transpositions += 1;}
    rightIndex += 1;
  }
  const matchedCount = matches;
  const jaro = (matchedCount / leftRunes.length
    + matchedCount / rightRunes.length
    + (matchedCount - transpositions / 2) / matchedCount) / 3;
  let prefix = 0;
  while (prefix < Math.min(4, leftRunes.length, rightRunes.length)
    && leftRunes[prefix] === rightRunes[prefix]) {prefix += 1;}
  return jaro + prefix * 0.1 * (1 - jaro);
}

export function scoreSearchValue(value: string, options: SearchMatchOptions): number | undefined {
  const threshold = options.fuzzThreshold / 100;
  let highestScore: number | undefined;
  for (const rawSearch of options.searches) {
    if (rawSearch === '') {continue;}
    const { value: candidate, search } = compareCharacters(value, rawSearch, options.caseSensitive);
    let score: number | undefined;
    if (options.fuzzAlgorithm === 'substring') {
      score = candidate.includes(search) ? 1 : undefined;
    } else if (options.fuzzAlgorithm === 'substring_left') {
      score = substringScore(candidate, search);
    } else if (options.fuzzAlgorithm === 'jarowinkler') {
      score = substringScore(candidate, search);
      if (score === undefined && options.fuzzThreshold > 0) {
        const fuzzy = jaroWinklerScore(search, candidate);
        if (fuzzy >= threshold) {score = fuzzy;}
      }
    } else {
      const fuzzy = candidate.startsWith(search) ? 1 : subsequenceScore(search, candidate);
      if (fuzzy > 0 && fuzzy >= threshold) {score = fuzzy;}
    }
    if (score !== undefined && (highestScore === undefined || score > highestScore)) {highestScore = score;}
  }
  if (highestScore !== undefined) {return highestScore;}
  return options.searches.every((search) => search === '') ? 1 : undefined;
}

export function parseSearchExpression(input: string): SearchBooleanExpression {
  if (new TextEncoder().encode(input).byteLength > 4_096) {throw badRequest('search_expr exceeds the 4096-byte limit');}

  const tokens: SearchExpressionToken[] = [];
  for (let index = 0; index < input.length;) {
    const current = input[index]!;
    if (/\s/u.test(current)) {
      index += 1;
      continue;
    }
    if (current === '(' || current === ')') {
      tokens.push({ kind: current, value: current });
      index += 1;
      continue;
    }
    if (current === '"') {
      const parsed = readQuotedSearchTerm(input, index);
      tokens.push(parsed.token);
      index = parsed.next;
      continue;
    }
    const start = index;
    while (index < input.length && !/[\s()"]/u.test(input[index]!)) {index += 1;}
    const value = input.slice(start, index);
    const operator = value.toUpperCase();
    tokens.push({ kind: operator === 'AND' || operator === 'OR' || operator === 'NOT' ? operator.toLowerCase() as 'and' | 'or' | 'not' : 'word', value });
  }
  tokens.push({ kind: 'end', value: '' });

  let position = 0;
  let terms = 0;
  const current = (): SearchExpressionToken => tokens[position]!;
  const consume = (): SearchExpressionToken => {
    const token = current();
    position += 1;
    return token;
  };
  const parsePrimary = (depth: number): SearchBooleanExpression => {
    if (depth > 16) {throw badRequest('search_expr exceeds the 16-level nesting limit');}
    if (current().kind === 'not') {
      consume();
      return { kind: 'not', expression: parsePrimary(depth + 1) };
    }
    if (current().kind === '(') {
      consume();
      const expression = parseOr(depth + 1);
      if (current().kind !== ')') {throw badRequest('search_expr is missing a closing parenthesis');}
      consume();
      return expression;
    }
    const token = current();
    if (token.kind !== 'word' && token.kind !== 'quoted') {throw badRequest('search_expr expected a search term');}
    consume();
    terms += 1;
    if (terms > 32) {throw badRequest('search_expr exceeds the 32-term limit');}
    return { kind: 'term', value: token.value };
  };
  const parseAnd = (depth: number): SearchBooleanExpression => {
    let expression = parsePrimary(depth);
    while (current().kind === 'and') {
      consume();
      expression = { kind: 'and', left: expression, right: parsePrimary(depth) };
    }
    return expression;
  };
  const parseOr = (depth: number): SearchBooleanExpression => {
    let expression = parseAnd(depth);
    while (current().kind === 'or') {
      consume();
      expression = { kind: 'or', left: expression, right: parseAnd(depth) };
    }
    return expression;
  };

  if (input.trim() === '') {throw badRequest('search_expr must contain a search term');}
  const expression = parseOr(0);
  if (current().kind !== 'end') {throw badRequest(`search_expr has unexpected token ${JSON.stringify(current().value)}`);}
  if (canAcceptWithoutPositiveTerm(expression)) {
    throw badRequest('every accepting search_expr path must contain a positive term');
  }
  return expression;
}

function canAcceptWithoutPositiveTerm(expression: SearchBooleanExpression, negated = false): boolean {
  switch (expression.kind) {
    case 'term':
      return negated;
    case 'not':
      return canAcceptWithoutPositiveTerm(expression.expression, !negated);
    case 'and':
    case 'or': {
      const isAnd = (expression.kind === 'and') !== negated;
      const left = canAcceptWithoutPositiveTerm(expression.left, negated);
      const right = canAcceptWithoutPositiveTerm(expression.right, negated);
      return isAnd ? left && right : left || right;
    }
  }
}

function includesLiteral(value: string, term: string, caseSensitive: boolean): boolean {
  const compared = compareCharacters(value, term, caseSensitive);
  return compared.value.includes(compared.search);
}

function evaluateBooleanExpression(
  expression: SearchBooleanExpression,
  value: string,
  options: SearchMatchOptions,
  negated = false,
): ExpressionMatch {
  switch (expression.kind) {
    case 'term': {
      if (negated) {
        return includesLiteral(value, expression.value, options.caseSensitive)
          ? { accepted: false, totalsByTermCount: new Map() }
          : { accepted: true, totalsByTermCount: new Map([[0, 0]]) };
      }
      const score = scoreSearchValue(value, { ...options, searches: [expression.value] });
      return score === undefined
        ? { accepted: false, totalsByTermCount: new Map() }
        : { accepted: true, totalsByTermCount: new Map([[1, score]]) };
    }
    case 'not':
      return evaluateBooleanExpression(expression.expression, value, options, !negated);
    case 'and':
    case 'or': {
      const isAnd = (expression.kind === 'and') !== negated;
      const left = evaluateBooleanExpression(expression.left, value, options, negated);
      const right = evaluateBooleanExpression(expression.right, value, options, negated);
      if (isAnd) {
        if (!left.accepted || !right.accepted) {return { accepted: false, totalsByTermCount: new Map() };}
        const totalsByTermCount = new Map<number, number>();
        for (const [leftCount, leftTotal] of left.totalsByTermCount) {
          for (const [rightCount, rightTotal] of right.totalsByTermCount) {
            const termCount = leftCount + rightCount;
            const total = leftTotal + rightTotal;
            totalsByTermCount.set(termCount, Math.max(totalsByTermCount.get(termCount) ?? Number.NEGATIVE_INFINITY, total));
          }
        }
        return { accepted: true, totalsByTermCount };
      }
      const totalsByTermCount = new Map(left.totalsByTermCount);
      for (const [termCount, total] of right.totalsByTermCount) {
        totalsByTermCount.set(termCount, Math.max(totalsByTermCount.get(termCount) ?? Number.NEGATIVE_INFINITY, total));
      }
      return { accepted: totalsByTermCount.size > 0, totalsByTermCount };
    }
  }
}

export function scoreSearchExpression(
  value: string,
  expression: SearchBooleanExpression,
  options: SearchMatchOptions,
): number | undefined {
  const result = evaluateBooleanExpression(expression, value, options);
  if (!result.accepted) {return undefined;}
  const scores = [...result.totalsByTermCount]
    .filter(([termCount]) => termCount > 0)
    .map(([termCount, total]) => total / termCount);
  return scores.length === 0 ? undefined : Math.max(...scores);
}
