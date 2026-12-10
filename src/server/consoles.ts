import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  createEngine,
  include,
  type ArgType,
  type Defines,
  type TemplateFunc,
} from '@promptctl/go-template-js';
import type { PromQLQueryEngine, PromQLQueryEvaluationOptions } from '../promql/engine.js';
import { compileConsoleTemplate } from './console-template-compiler.js';
import type { ConsoleContext } from './console-template-lexer.js';
import {
  createPrometheusTemplateFunctions,
  missingTemplateQueryFrom,
  prometheusVectorSamples,
  zeroValueStringMap,
  type PrometheusTemplateSample,
} from '../rules/templates.js';

export type WebFile = Readonly<{
  path: string;
  bytes: Buffer;
}>;

export type PrometheusConsoleData = Readonly<{
  Path: string;
  Params: Readonly<Record<string, string>>;
  RawParams: Readonly<Record<string, readonly string[]>>;
  ExternalLabels: Readonly<Record<string, string>>;
  ExternalURL: string;
}>;

type ConsoleFragment = Readonly<{
  kind: 'prometheus-console-fragment';
  value: string;
}>;




















const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.avif': 'image/avif', '.css': 'text/css; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.gif': 'image/gif', '.html': 'text/html; charset=utf-8', '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.otf': 'font/otf', '.pdf': 'application/pdf',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8',
});

function fragment(value: string): ConsoleFragment {
  return { kind: 'prometheus-console-fragment', value };
}

function isFragment(value: unknown): value is ConsoleFragment {
  return typeof value === 'object' && value !== null
    && 'kind' in value && value.kind === 'prometheus-console-fragment'
    && 'value' in value && typeof value.value === 'string';
}

function templateFunc(
  argTypes: readonly ArgType[],
  fn: (...args: unknown[]) => unknown,
  returnType?: ArgType,
): TemplateFunc {
  return {
    fn,
    argTypes,
    arity: { kind: 'exact' },
    ...(returnType === undefined ? {} : { returnType }),
  };
}

function templateString(value: unknown): string {
  if (isFragment(value)) {return value.value;}
  if (value === undefined) {return '<no value>';}
  if (value === null) {return '<nil>';}
  if (typeof value === 'string') {return value;}
  if (typeof value === 'bigint') {return value.toString();}
  if (typeof value === 'number') {
    if (Number.isNaN(value)) {return 'NaN';}
    if (value === Number.POSITIVE_INFINITY) {return '+Inf';}
    if (value === Number.NEGATIVE_INFINITY) {return '-Inf';}
    return String(value);
  }
  if (typeof value === 'boolean') {return String(value);}
  if (Array.isArray(value)) {return value.map(templateString).join(' ');}
  if (typeof value === 'object') {
    if ('toString' in value && typeof value.toString === 'function'
      && value.toString !== Object.prototype.toString) {return value.toString();}
    return `map[${Object.keys(value).sort().map((key) => `${key}:${templateString((value as Record<string, unknown>)[key])}`).join(' ')}]`;
  }
  return String(value);
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function escapeAttribute(value: string, quote: 'double' | 'single' | 'unquoted'): string {
  let escaped = escapeHtml(value);
  // oxlint-disable-next-line no-control-regex -- HTML attributes escape controls as numeric entities.
  escaped = escaped.replace(/[\u0000-\u0020]/gu, (character) => `&#${character.codePointAt(0)};`);
  if (quote === 'unquoted') {escaped = escaped.replace(/[`=]/gu, (character) => `&#${character.codePointAt(0)};`);}
  return escaped;
}

function htmlAttributeValue(value: string, context: ConsoleContext): string {
  if (context.endsWith('double')) {return escapeAttribute(value, 'double');}
  if (context.endsWith('single')) {return escapeAttribute(value, 'single');}
  return escapeAttribute(value, 'unquoted');
}

function sanitizeUrl(value: string): string {
  // oxlint-disable-next-line no-control-regex -- URL sanitization removes controls before parsing schemes.
  const compact = value.trim().replace(/[\u0000-\u0020\u007f]/gu, '');
  const scheme = compact.match(/^([a-z][a-z0-9+.-]*):/iu)?.[1]?.toLowerCase();
  if (scheme !== undefined && !['http', 'https', 'mailto', 'ftp', 'tel'].includes(scheme)) {
    return '#ZgotmplZ';
  }
  return value;
}

function encodeJavascriptValue(value: unknown): string {
  let serialized: string | undefined;
  if (isFragment(value)) {serialized = JSON.stringify(value.value);}
  else if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    serialized = JSON.stringify(templateString(value));
  } else if (typeof value === 'number' && !Number.isFinite(value)) {
    serialized = 'null';
  } else {
    try {
      serialized = JSON.stringify(value);
    } catch {
      serialized = JSON.stringify(templateString(value));
    }
  }
  return (serialized ?? 'null').replace(/[<>&\u2028\u2029]/gu, (character) => {
    const code = character.codePointAt(0)!;
    return `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

function encodeJavascriptString(value: string, quote: 'single' | 'double' | 'template'): string {
  let output = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    const code = character.charCodeAt(0);
    if (character === '\\') {output += '\\\\';}
    else if (quote === 'single' && character === "'") {output += "\\'";}
    else if (quote === 'double' && character === '"') {output += '\\"';}
    else if (quote === 'template' && character === '`') {output += '\\`';}
    else if (quote === 'template' && character === '$' && value[index + 1] === '{') {output += '\\$';}
    else if (character === '\n') {output += '\\n';}
    else if (character === '\r') {output += '\\r';}
    else if (character === '\t') {output += '\\t';}
    else if (character === '\b') {output += '\\b';}
    else if (character === '\f') {output += '\\f';}
    else if (code < 0x20 || code === 0x7f || character === '<' || character === '>' || character === '&'
      || code === 0x2028 || code === 0x2029) {
      output += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {output += character;}
  }
  return output;
}

function encodeCssValue(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {throw new TypeError('Non-finite numbers cannot be inserted into CSS');}
    return String(value);
  }
  const text = templateString(value).trim();
  if (!/^[\p{L}\p{N}_ .,#%+-]+$/u.test(text) || /(?:url|expression|javascript)/iu.test(text)) {
    throw new TypeError('CSS interpolation must be a simple value such as a number, color, or identifier');
  }
  return text;
}

function encodeCssString(value: string): string {
  let output = '';
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (character === '\\') {output += '\\\\';}
    else if (character === "'") {output += "\\'";}
    else if (character === '"') {output += '\\"';}
    else if (character === '\n') {output += '\\a ';}
    else if (character === '\r') {output += '\\d ';}
    else if (character === '<' || character === '>' || character === '&' || code < 0x20 || code === 0x7f) {
      output += `\\${code.toString(16)} `;
    } else {output += character;}
  }
  return output;
}

function emitCssConsoleValue(context: ConsoleContext, value: unknown, text: string): ConsoleFragment {
  switch (context) {
    case 'css': return fragment(encodeCssValue(value));
    case 'css-attribute-double': return fragment(escapeAttribute(encodeCssValue(value), 'double'));
    case 'css-attribute-unquoted': return fragment(escapeAttribute(encodeCssValue(value), 'unquoted'));
    case 'css-string-double': case 'css-string-single': return fragment(encodeCssString(text));
    case 'css-attribute-string-double': return fragment(escapeAttribute(encodeCssString(text), 'double'));
    case 'css-attribute-string-single': return fragment(escapeAttribute(encodeCssString(text), 'single'));
    default: throw new TypeError('Invalid CSS output context');
  }
}

function emitConsoleValue(context: ConsoleContext, value: unknown): ConsoleFragment {
  const text = templateString(value);
  if (context.startsWith('css')) {return emitCssConsoleValue(context, value, text);}
  switch (context) {
    case 'html': return isFragment(value) ? value : fragment(escapeHtml(text));
    case 'attribute-double': case 'attribute-single': case 'attribute-unquoted':
      return fragment(htmlAttributeValue(text, context));
    case 'url-double': case 'url-single': case 'url-unquoted':
      return fragment(htmlAttributeValue(sanitizeUrl(text), context));
    case 'javascript': return fragment(encodeJavascriptValue(value));
    case 'javascript-attribute-double': case 'javascript-attribute-single': case 'javascript-attribute-unquoted':
      return fragment(htmlAttributeValue(encodeJavascriptValue(value), context.replace('javascript-', 'attribute-') as ConsoleContext));
    case 'javascript-string-double': return fragment(encodeJavascriptString(text, 'double'));
    case 'javascript-string-single': return fragment(encodeJavascriptString(text, 'single'));
    case 'javascript-string-template': return fragment(encodeJavascriptString(text, 'template'));
    case 'javascript-attribute-string-double':
      return fragment(escapeAttribute(encodeJavascriptString(text, 'double'), 'double'));
    case 'javascript-attribute-string-single':
      return fragment(escapeAttribute(encodeJavascriptString(text, 'single'), 'single'));
    case 'javascript-attribute-string-template':
      return fragment(escapeAttribute(encodeJavascriptString(text, 'template'), 'double'));
    default: return fragment(escapeHtml(text));
  }
}












































function inside(rootPath: string, targetPath: string): boolean {
  const pathFromRoot = relative(rootPath, targetPath);
  return pathFromRoot === '' || (!isAbsolute(pathFromRoot) && pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`));
}

function decodeRelativePath(pathname: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new TypeError('Request path has invalid URL encoding');
  }
  if (decoded.includes('\\') || decoded.includes('\0')) {throw new TypeError('Request path contains an invalid character');}
  const segments = decoded.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '.' || segment === '..')) {throw new TypeError('Request path cannot contain dot segments');}
  return segments.join('/');
}

async function existingRoot(path: string): Promise<string | undefined> {
  try {
    const rootPath = await realpath(resolve(path));
    const rootStats = await stat(rootPath);
    return rootStats.isDirectory() ? rootPath : undefined;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error
      && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {return undefined;}
    throw error;
  }
}

export async function readWebFile(root: string, requestedPath: string, defaultIndex = false): Promise<WebFile | undefined> {
  const safePath = decodeRelativePath(requestedPath);
  const relativePath = safePath || (defaultIndex ? 'index.html' : '');
  if (!relativePath) {return undefined;}
  const rootPath = await existingRoot(root);
  if (!rootPath) {return undefined;}
  const candidate = resolve(rootPath, relativePath);
  try {
    const resolvedPath = await realpath(candidate);
    if (!inside(rootPath, resolvedPath)) {return undefined;}
    const fileStats = await stat(resolvedPath);
    if (fileStats.isDirectory() && defaultIndex) {return readWebFile(rootPath, `${relativePath}/index.html`);}
    if (!fileStats.isFile()) {return undefined;}
    return { path: resolvedPath, bytes: await readFile(resolvedPath) };
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error
      && (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES')) {return undefined;}
    throw error;
  }
}

export async function readConsoleLibraries(directory: string): Promise<readonly string[]> {
  const rootPath = await existingRoot(directory);
  if (!rootPath) {return [];}
  let entries;
  try {
    entries = await readdir(rootPath, { withFileTypes: true });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EACCES') {return [];}
    throw error;
  }
  const libraries: string[] = [];
  for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith('.lib')).sort((left, right) => left.name.localeCompare(right.name))) {
    const file = await readWebFile(rootPath, entry.name);
    if (file) {libraries.push(file.bytes.toString('utf8'));}
  }
  return libraries;
}

export function webFileContentType(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

export async function renderPrometheusConsole(
  source: string,
  libraries: readonly string[],
  data: PrometheusConsoleData,
  timestamp: number,
  queryEngine: PromQLQueryEngine,
  signal?: AbortSignal,
): Promise<string> {
  const queryCache = new Map<string, readonly PrometheusTemplateSample[]>();
  const queryResultLeases: Array<() => void> = [];
  const rawParams = new Proxy({ ...data.RawParams }, {
    has: () => true,
    get: (record, property) => Object.hasOwn(record, property) ? Reflect.get(record, property) : [],
  });
  const templateData: PrometheusConsoleData = {
    ...data,
    Params: zeroValueStringMap(data.Params),
    RawParams: rawParams,
    ExternalLabels: zeroValueStringMap(data.ExternalLabels),
  };
  let publicPathPrefix = '';
  try {
    publicPathPrefix = new URL(data.ExternalURL).pathname.replace(/\/+$/u, '');
  } catch {
    publicPathPrefix = '';
  }
  const funcs = {
    ...createPrometheusTemplateFunctions(queryCache, timestamp, data.ExternalURL),
    graphLink: templateFunc(['string'], (expression) => `${publicPathPrefix}/graph?g0.expr=${escapePrometheusQuery(String(expression))}&g0.tab=0`),
    tableLink: templateFunc(['string'], (expression) => `${publicPathPrefix}/graph?g0.expr=${escapePrometheusQuery(String(expression))}&g0.tab=1`),
    tmpl: include,
    safeHtml: templateFunc(['string'], (value) => fragment(String(value)), 'T'),
    html: templateFunc(['stringifiable'], (value) => fragment(escapeHtml(templateString(value))), 'T'),
    __prom_emit: templateFunc(['string', 'value'], (context, value) => {
      if (typeof context !== 'string' || !isConsoleContext(context)) {throw new TypeError('Invalid console output context');}
      return emitConsoleValue(context, value);
    }, 'T'),
  };
  const engine = createEngine<ConsoleFragment>({
    fromString: (value) => fragment(value),
    toString: (value) => value.value,
    isT: isFragment,
    concat: (parts) => fragment(parts.map((part) => part.value).join('')),
    missingKey: 'zero',
    funcs,
  });
  let inherited: Defines | undefined;
  for (const sourceText of libraries) {
    const library = engine.parse(compileConsoleTemplate(sourceText), inherited);
    inherited = library.defines();
  }
  const template = engine.parse(compileConsoleTemplate(source), inherited);
  const evaluatedQueries = { count: 0 };
  try {
    return await evaluateConsoleTemplate(template, templateData, queryEngine, timestamp, signal, queryCache, queryResultLeases, evaluatedQueries);
  } finally {
    for (const release of queryResultLeases) {release();}
  }
}


type EvaluatedQueryCount = { count: number };

async function evaluateConsoleTemplate(
  template: ReturnType<typeof createEngine<ConsoleFragment>> extends infer _Engine ? ReturnType<ReturnType<typeof createEngine<ConsoleFragment>>['parse']> : never,
  templateData: PrometheusConsoleData,
  queryEngine: PromQLQueryEngine,
  timestamp: number,
  signal: AbortSignal | undefined,
  queryCache: Map<string, readonly PrometheusTemplateSample[]>,
  leases: Array<() => void>,
  evaluatedQueries: EvaluatedQueryCount,
): Promise<string> {
  while (true) {
    try {
      return template.evaluate(templateData).map((part) => part.value).join('');
    } catch (error) {
      await evaluateMissingConsoleQuery(error, queryEngine, timestamp, signal, queryCache, leases, evaluatedQueries);
    }
  }
}

async function evaluateMissingConsoleQuery(
  error: unknown,
  queryEngine: PromQLQueryEngine,
  timestamp: number,
  signal: AbortSignal | undefined,
  queryCache: Map<string, readonly PrometheusTemplateSample[]>,
  leases: Array<() => void>,
  evaluatedQueries: EvaluatedQueryCount,
): Promise<void> {
  const missingQuery = missingTemplateQueryFrom(error);
  if (!missingQuery) {throw error;}
  if (evaluatedQueries.count >= 100) {throw new RangeError('Console template exceeded the limit of 100 distinct PromQL queries');}
  evaluatedQueries.count += 1;
  const options: PromQLQueryEvaluationOptions = { logQuery: false, ...(signal ? { signal } : {}) };
  let releaseResultLease: (() => void) | undefined;
  try {
    const result = await queryEngine.evaluateAsync(missingQuery.query, timestamp, {
      ...options,
      onInstantResultLease: (release) => {releaseResultLease = release;},
    });
    queryCache.set(missingQuery.query, prometheusVectorSamples(result));
    if (releaseResultLease) {
      leases.push(releaseResultLease);
      releaseResultLease = undefined;
    }
  } finally {
    releaseResultLease?.();
  }
}

function isConsoleContext(value: string): value is ConsoleContext {
  return [
    'html', 'attribute-double', 'attribute-single', 'attribute-unquoted', 'url-double', 'url-single', 'url-unquoted',
    'javascript', 'javascript-attribute-double', 'javascript-attribute-single', 'javascript-attribute-unquoted',
    'javascript-string-double', 'javascript-string-single', 'javascript-string-template',
    'javascript-attribute-string-double', 'javascript-attribute-string-single', 'javascript-attribute-string-template',
    'css', 'css-attribute-double', 'css-attribute-unquoted',
    'css-string-double', 'css-string-single', 'css-attribute-string-double', 'css-attribute-string-single',
  ].includes(value);
}

function escapePrometheusQuery(value: string): string {
  return encodeURIComponent(value)
    .replaceAll('%20', '+')
    .replaceAll('!', '%21')
    .replaceAll("'", '%27')
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll('*', '%2A');
}
