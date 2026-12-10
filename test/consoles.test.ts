import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const fsFaults = vi.hoisted(() => ({
  readdirError: undefined as Error | undefined,
  readFileError: undefined as Error | undefined,
  realpathFault: undefined as { call: number; error: Error } | undefined,
  realpathCalls: 0,
  afterReaddir: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      if (fsFaults.readdirError) {throw fsFaults.readdirError;}
      const entries = await actual.readdir(...args);
      await fsFaults.afterReaddir?.();
      return entries;
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (fsFaults.readFileError) {throw fsFaults.readFileError;}
      return actual.readFile(...args);
    },
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      fsFaults.realpathCalls += 1;
      if (fsFaults.realpathFault?.call === fsFaults.realpathCalls) {throw fsFaults.realpathFault.error;}
      return actual.realpath(...args);
    },
  };
});

import {
  readConsoleLibraries,
  readWebFile,
  renderPrometheusConsole,
  webFileContentType,
  type PrometheusConsoleData,
} from '../src/server/consoles.js';
import type { PromQLQueryEngine } from '../src/promql/engine.js';

const temporaryDirectories: string[] = [];
const timestamp = 1_700_000_000_000;

afterEach(async () => {
  fsFaults.readdirError = undefined;
  fsFaults.readFileError = undefined;
  fsFaults.realpathFault = undefined;
  fsFaults.afterReaddir = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-consoles-'));
  temporaryDirectories.push(directory);
  return directory;
}

const data: PrometheusConsoleData = {
  Path: '<main>',
  Params: { message: 'a&b', color: 'tomato', url: 'javascript:alert(1)', show: 'yes', unsafeAttribute: 'a`=b', handler: 'alert(1)' },
  RawParams: { tag: ['api', 'web'] },
  ExternalLabels: { cluster: 'prod' },
  ExternalURL: 'https://prom.example/prefix/',
};

function queryEngine(evaluateAsync = vi.fn(async () => ({ kind: 'vector', samples: [] }))): PromQLQueryEngine {
  return { evaluateAsync } as unknown as PromQLQueryEngine;
}

describe('web file access', () => {
  test('resolves files under a root, defaults indexes, and rejects traversal or symlink escapes', async () => {
    const parent = await temporaryDirectory();
    const root = join(parent, 'public');
    const outside = join(parent, 'private.txt');
    await mkdir(join(root, 'nested'), { recursive: true });
    await writeFile(join(root, 'index.html'), 'home');
    await writeFile(join(root, 'nested', 'index.html'), 'nested');
    await writeFile(join(root, 'metrics.json'), '{"ok":true}');
    await writeFile(outside, 'private');
    await symlink(outside, join(root, 'secret.txt'));

    await expect(readWebFile(root, '', true)).resolves.toMatchObject({ bytes: Buffer.from('home') });
    await expect(readWebFile(root, 'nested', true)).resolves.toMatchObject({ bytes: Buffer.from('nested') });
    await expect(readWebFile(root, 'metrics.json')).resolves.toMatchObject({ path: join(root, 'metrics.json') });
    await expect(readWebFile(root, 'nested')).resolves.toBeUndefined();
    await expect(readWebFile(root, 'missing.txt')).resolves.toBeUndefined();
    await expect(readWebFile(root, 'secret.txt')).resolves.toBeUndefined();
    await expect(readWebFile(join(parent, 'not-a-directory'), 'index.html', true)).resolves.toBeUndefined();
    await expect(readWebFile(root, '%2e%2e/private.txt')).rejects.toThrow('dot segments');
    await expect(readWebFile(root, 'nested%2f..%2fmetrics.json')).rejects.toThrow('dot segments');
    await expect(readWebFile(root, '%2fetc%2fpasswd')).resolves.toBeUndefined();
    await expect(readWebFile(root, '%5cwindows')).rejects.toThrow('invalid character');
    await expect(readWebFile(root, 'bad%00path')).rejects.toThrow('invalid character');
    await expect(readWebFile(root, 'bad%xx')).rejects.toThrow('invalid URL encoding');
  });

  test('loads sorted library files and maps supported extensions to content types', async () => {
    const directory = await temporaryDirectory();
    await writeFile(join(directory, 'z.lib'), 'z');
    await writeFile(join(directory, 'a.lib'), 'a');
    await writeFile(join(directory, 'ignore.txt'), 'no');
    await mkdir(join(directory, 'nested.lib'));
    await expect(readConsoleLibraries(directory)).resolves.toEqual(['a', 'z']);
    await expect(readConsoleLibraries(join(directory, 'missing'))).resolves.toEqual([]);
    expect(webFileContentType('/static/APP.SVG')).toBe('image/svg+xml');
    expect(webFileContentType('/static/app.Js')).toBe('text/javascript; charset=utf-8');
    expect(webFileContentType('/static/archive.unknown')).toBe('application/octet-stream');
    expect(await readFile(join(directory, 'a.lib'), 'utf8')).toBe('a');
  });

  test('handles missing roots and recoverable file-system failures', async () => {
    const directory = await temporaryDirectory();
    const ordinaryFile = join(directory, 'ordinary.txt');
    await writeFile(ordinaryFile, 'contents');
    await expect(readWebFile(ordinaryFile, 'child.txt')).resolves.toBeUndefined();
    await expect(readWebFile(join(ordinaryFile, 'child'), 'file.txt')).resolves.toBeUndefined();
    await expect(readWebFile(directory, '')).resolves.toBeUndefined();

    const accessDenied = Object.assign(new Error('access denied'), { code: 'EACCES' });
    fsFaults.realpathFault = { call: fsFaults.realpathCalls + 1, error: accessDenied };
    await expect(readWebFile(directory, 'ordinary.txt')).rejects.toBe(accessDenied);

    fsFaults.realpathFault = undefined;
    fsFaults.readFileError = accessDenied;
    await expect(readWebFile(directory, 'ordinary.txt')).resolves.toBeUndefined();

    const ioError = Object.assign(new Error('disk failure'), { code: 'EIO' });
    fsFaults.readFileError = ioError;
    await expect(readWebFile(directory, 'ordinary.txt')).rejects.toBe(ioError);
  });

  test('returns no libraries when listing is denied and propagates other listing errors', async () => {
    const directory = await temporaryDirectory();
    fsFaults.readdirError = Object.assign(new Error('access denied'), { code: 'EACCES' });
    await expect(readConsoleLibraries(directory)).resolves.toEqual([]);

    const ioError = Object.assign(new Error('disk failure'), { code: 'EIO' });
    fsFaults.readdirError = ioError;
    await expect(readConsoleLibraries(directory)).rejects.toBe(ioError);
  });

  test('skips a library that disappears after directory listing', async () => {
    const directory = await temporaryDirectory();
    const disappearing = join(directory, 'gone.lib');
    await writeFile(disappearing, 'temporary');
    fsFaults.afterReaddir = async () => {
      fsFaults.afterReaddir = undefined;
      await rm(disappearing, { force: true });
    };
    await expect(readConsoleLibraries(directory)).resolves.toEqual([]);
  });
});

describe('console template rendering', () => {
  test('formats arbitrary values and escapes JavaScript, CSS, and unquoted attributes', async () => {
    const unusual = {
      undefined: undefined,
      nil: null,
      bigint: 42n,
      nan: Number.NaN,
      positive: Number.POSITIVE_INFINITY,
      negative: Number.NEGATIVE_INFINITY,
      boolean: true,
      array: ['first', undefined, 3],
      object: { z: 2, a: 'one' },
      custom: { toString: () => '<custom>' },
      callable: () => 'callable',
      symbol: Symbol('marker'),
      payload: '<tag>&\u2028\u2029',
      quoted: "\\'\"`${value}\n\r\t\b\f\u0001",
    };
    const unusualData = { ...data, Params: unusual as unknown as Readonly<Record<string, string>> };
    const rendered = await renderPrometheusConsole([
      '{{.Params.undefined}}|{{.Params.nil}}|{{.Params.bigint}}|{{.Params.nan}}|{{.Params.positive}}|{{.Params.negative}}|',
      '{{.Params.boolean}}|{{.Params.array}}|{{.Params.object}}|{{.Params.custom}}|{{.Params.symbol}}|',
      '<div data-value={{.Params.payload}}></div>',
      '<script>const payload = {{.Params.payload}}; const callable = {{.Params.callable}}; const nan = {{.Params.nan}};</script>',
      '<script>const quoted = "{{.Params.quoted}}"; const single = \'{{.Params.quoted}}\'; const template = `{{.Params.quoted}}`;</script>',
      '<style>.box{content:"{{.Params.quoted}}";color:{{.Params.boolean}}}</style>',
      '<button style={{.Params.boolean}} data-flag={{.Params.boolean}}>go</button>',
    ].join(''), [], unusualData, timestamp, queryEngine());

    expect(rendered).toContain('&lt;no value&gt;|&lt;nil&gt;|42|NaN|+Inf|-Inf|');
    expect(rendered).toContain('true|first &lt;no value&gt; 3|map[a:one z:2]|&lt;custom&gt;|Symbol(marker)|');
    expect(rendered).toContain('data-value=&lt;tag&gt;&amp;\u2028\u2029');
    expect(rendered).toContain('const payload = "\\u003ctag\\u003e\\u0026\\u2028\\u2029"');
    expect(rendered).toContain('const nan = null');
    expect(rendered).toContain('content:"');
    expect(rendered).toContain("\\'");
    expect(rendered).toContain('\\"');
    expect(rendered).toContain('\\a ');
    expect(rendered).toContain('\\d ');
    expect(rendered).toContain('\\9 ');
    expect(rendered).toContain('\\8 ');
    expect(rendered).toContain('\\c ');
    expect(rendered).toContain('\\1 ');
    expect(rendered).toContain('style=true data-flag=true');
  });

  test('escapes HTML and attributes while rejecting unsafe URL schemes', async () => {
    const rendered = await renderPrometheusConsole([
      '<p>{{.Path}} {{.Params.message}}</p>',
      '<div title="{{.Path}}" data-value={{.Params.message}}></div>',
      '<a href="{{.Params.url}}">open</a>',
    ].join('\n'), [], data, timestamp, queryEngine());
    expect(rendered).toContain('<p>&lt;main&gt; a&amp;b</p>');
    expect(rendered).toContain('title="&lt;main&gt;"');
    expect(rendered).toContain('data-value=a&amp;b');
    expect(rendered).toContain('href="#ZgotmplZ"');
  });

  test('supports trusted HTML, helpers, included libraries, and missing map values', async () => {
    const rendered = await renderPrometheusConsole([
      '{{safeHtml "<b>trusted</b>"}}|{{html "<i>escaped</i>"}}|',
      '{{graphLink "up + 1"}}|{{tableLink "up"}}|{{pathPrefix}}|{{externalURL}}|',
      '{{.Params.missing}}|{{index .RawParams "missing"}}|{{.ExternalLabels.missing}}|{{template "badge" .}}',
    ].join(''), ['{{define "badge"}}<em>{{.ExternalLabels.cluster}}</em>{{end}}'], data, timestamp, queryEngine());
    expect(rendered).toContain('<b>trusted</b>|&lt;i&gt;escaped&lt;/i&gt;|');
    expect(rendered).toContain('/prefix/graph?g0.expr=up+%2B+1&amp;g0.tab=0');
    expect(rendered).toContain('/prefix/graph?g0.expr=up&amp;g0.tab=1');
    expect(rendered).toContain('https://prom.example/prefix/');
    expect(rendered).toContain('<em>prod</em>');
  });

  test('escapes interpolation in JavaScript, CSS, URL, and event-handler contexts', async () => {
    const html = await renderPrometheusConsole([
      '<script>const text="{{.Path}}"; const value={{.Params.message}};</script>',
      '<button onclick="const value={{.Params.message}}">click</button>',
      '<style>.box{color:{{.Params.color}};content:"{{.Params.message}}"}</style>',
      '<div style="color:{{.Params.color}}"></div>',
    ].join(''), [], data, timestamp, queryEngine());
    expect(html).toContain('const text="\\u003cmain\\u003e"');
    expect(html).toContain('const value="a\\u0026b"');
    expect(html).toContain('color:tomato');
    expect(html).toContain('content:"a\\26 b"');
    expect(html).toContain('style="color:tomato"');

    await expect(renderPrometheusConsole('<style>.box{color:{{.Params.url}}}</style>', [], data, timestamp, queryEngine()))
      .rejects.toThrow('CSS interpolation must be a simple value');
    await expect(renderPrometheusConsole('<script>const text={{.Path}}</script>', [], data, timestamp, queryEngine()))
      .resolves.toContain('const text="\\u003cmain\\u003e"');
  });

  test('escapes all quoted attribute contexts and falls back when JavaScript JSON encoding fails', async () => {
    const throwingJson = {
      toJSON: () => { throw new Error('cannot serialize'); },
      toString: () => '<fallback>',
    };
    const contextData = {
      ...data,
      Params: { ...data.Params, safeUrl: 'https://docs.example/path', throwingJson },
    } as unknown as PrometheusConsoleData;
    const html = await renderPrometheusConsole([
      '<a href="{{.Params.safeUrl}}">docs</a>',
      '<button onclick="const value=\'{{.Params.message}}\'" onfocus=\'const value="{{.Params.message}}"\' onblur="const value=`{{.Params.message}}`">open</button>',
      '<div style={{.Params.color}}></div>',
      '<div data-single=\'{{.Params.message}}\' data-double="{{.Params.message}}"></div>',
      '<script>const fallback={{.Params.throwingJson}};</script>',
    ].join(''), [], contextData, timestamp, queryEngine());
    expect(html).toContain('href="https://docs.example/path"');
    expect(html).toContain('onclick="const value=\'a\\u0026b\'"');
    expect(html).toContain('onfocus=\'const value="a\\u0026b"\'');
    expect(html).toContain('onblur="const value=`a\\u0026b`"');
    expect(html).toContain('style=tomato');
    expect(html).toContain('data-single=\'a&amp;b\' data-double="a&amp;b"');
    expect(html).toContain('const fallback="\\u003cfallback\\u003e"');

    await expect(renderPrometheusConsole('<style>.box{opacity:{{.Params.nan}}}</style>', [], {
      ...data, Params: { ...data.Params, nan: Number.NaN },
    }, timestamp, queryEngine())).rejects.toThrow('Non-finite numbers cannot be inserted into CSS');
  });

  test('tracks nested JavaScript, CSS, raw-text HTML, and balanced template branches', async () => {
    const html = await renderPrometheusConsole([
      '<!doctype html><!-- static comment --><title>{{.Path}}</title><textarea>{{.Params.message}}</textarea>',
      '<script>',
      'const pattern = /[/]/g; // a line comment\n',
      '/* a block comment */ const ratio = 8 / 2;',
      'const template = `prefix ${({outer: {value: 1}}).outer.value} {{.Params.message}}`;',
      'const quoted = \'{{.Params.message}}\'; const doubleQuoted = "{{.Path}}";',
      'window.payload = {{.Params.message}};',
      '</script>',
      '<style>/* declarations */ .box { color: {{.Params.color}}; content: \'{{.Params.message}}\'; background: url(icon.svg) }</style>',
      '<button onclick="const label = \'{{.Path}}\'; const value = `{{.Params.message}}`;">go</button>',
      '{{if .Params.show}}<b>{{.Params.message}}</b>{{else if .Params.color}}<i>{{.Params.color}}</i>{{else}}empty{{end}}',
      '{{range .RawParams.tag}}<span>{{.}}</span>{{else}}empty{{end}}',
      '{{with .ExternalLabels}}<strong>{{.cluster}}</strong>{{else}}none{{end}}',
      '{{block "card" .}}<em>{{.Path}}</em>{{end}}',
    ].join(''), [], data, timestamp, queryEngine());

    expect(html).toContain('<title>&lt;main&gt;</title><textarea>a&amp;b</textarea>');
    expect(html).toContain('const template = `prefix ${({outer: {value: 1}}).outer.value} a\\u0026b`;');
    expect(html).toContain('const quoted = \'a\\u0026b\';');
    expect(html).toContain('const doubleQuoted = "\\u003cmain\\u003e";');
    expect(html).toContain('content: \'a\\26 b\'');
    expect(html).toContain('onclick="const label = \'\\u003cmain\\u003e\'; const value = `a\\u0026b`;"');
    expect(html).toContain('<b>a&amp;b</b>');
    expect(html).toContain('<span>api</span><span>web</span>');
    expect(html).toContain('<strong>prod</strong>');
    expect(html).toContain('<em>&lt;main&gt;</em>');
  });

  test('covers remaining HTML, JavaScript, CSS, and template literal states', async () => {
    const staticText = "\\\"\r\t\b\f\u0001\u007f";
    const specialData = {
      ...data,
      Params: { ...data.Params, undefinedJson: { toJSON: () => undefined } },
    } as unknown as PrometheusConsoleData;
    const html = await renderPrometheusConsole([
      staticText,
      '<div data-flag >plain</div><div/ >self closing</div>< >',
      '<div style="content:\'{{.Params.message}}\'"></div>',
      '<script>',
      'class Example { #secret = 1; }',
      "const single = 'escaped\\' {{.Path}}';",
      'const template = `escaped\\` {{.Path}}`;',
      'const trusted = {{safeHtml "<b>trusted</b>"}};',
      'const undefinedJson = {{.Params.undefinedJson}};',
      '</script>',
      '<style>.x{content:\'escaped\\\' {{.Path}}\'}</style>',
      '<div data-unquoted={{.Params.unsafeAttribute}}></div>',
      '<style>.state{color:{{if true}}red;{{else}}blue;{{end}}}</style>',
      '<button onclick="{{if true}}const value=1;{{else}}const value=2;{{end}}">event</button>',
      '<button onclick={{.Params.handler}}>unquoted event</button>',
      '<div generic="{{if true}}one{{else}}two{{end}}"></div>',
      '<div first   second="{{.Path}}">attribute transition</div>',
      '<div / >self closing with whitespace</div>',
      '<di{{if true}}v{{else}}v{{end}}>{{.Path}}</div>',
      '<style>.nested{background:url(foo(bar).svg)}</style>',
      '{{printf "escaped \\"}}"}}|{{printf `raw\\ value`}}',
      '<plaintext>{{if true}}{{.Path}}{{else}}{{.Path}}{{end}}tail',
    ].join('\n'), [], specialData, timestamp, queryEngine());

    expect(html).toContain(staticText);
    expect(html).toContain('<div data-flag >plain</div>');
    expect(html).toContain('data-unquoted=a&#96;&#61;b');
    expect(html).toContain('style="content:\'a\\26&#32;b\'"');
    expect(html).toContain("const single = 'escaped\\' \\u003cmain\\u003e';");
    expect(html).toContain('const template = `escaped\\` \\u003cmain\\u003e`;');
    expect(html).toContain('const trusted = "\\u003cb\\u003etrusted\\u003c/b\\u003e";');
    expect(html).toContain('const undefinedJson = null;');
    expect(html).toContain("content:'escaped\\' \\3c main\\3e '");
    expect(html).toContain('&lt;main&gt;');
    expect(html).toContain('<div first   second="&lt;main&gt;">attribute transition</div>');
    expect(html).toContain('<div>&lt;main&gt;</div>');
    expect(html).toContain('onclick=&quot;alert(1)&quot;');
    expect(html).toContain('escaped &quot;}}|raw\\ value');

    await expect(renderPrometheusConsole('<script>const pattern = /escaped\\{{.Path}}/;</script>', [], data, timestamp, queryEngine()))
      .rejects.toThrow('inside JavaScript comments or regular expressions');
  });

  test('handles raw-text closing boundaries and template trimming edges', async () => {
    const html = await renderPrometheusConsole([
      '<script>const text = "</scriptx>";</script/>',
      '<div title=plain   >{{.Path}}</div>',
      '{{- .Path}}tail{{.Path -}}',
      '{{if true}}<style>.x{color:red}</style>{{end}}',
      '<div style="color:{{if true}}red;{{else}}blue;{{end}}"></div>',
      '<script>const text = `prefix ${\n{{if true}}1 {{else}}2 {{end}}\n}`;</script>',
    ].join(''), [], data, timestamp, queryEngine());
    expect(html).toContain('</scriptx>');
    expect(html).toContain('<div title=plain   >&lt;main&gt;</div>');
    expect(html).toContain('&lt;main&gt;tail&lt;main&gt;');
    expect(html).toContain('<style>.x{color:red}</style>');
    expect(html).toContain('style="color:red;"');
    expect(html).toContain('prefix ${');
    await expect(renderPrometheusConsole('<script>const pattern = /escaped\\.{{.Path}}/;</script>', [], data, timestamp, queryEngine()))
      .rejects.toThrow('inside JavaScript comments or regular expressions');
    await expect(renderPrometheusConsole('{{- .Path}}', [], data, timestamp, queryEngine())).resolves.toBe('&lt;main&gt;');
    await expect(renderPrometheusConsole('{{.Path}}', [], data, timestamp, queryEngine())).resolves.toBe('&lt;main&gt;');
    await expect(renderPrometheusConsole('{{printf "escaped \\"}}"}}', [], data, timestamp, queryEngine()))
      .resolves.toContain('escaped &quot;}}');
    await expect(renderPrometheusConsole('{{-}}', [], data, timestamp, queryEngine())).rejects.toThrow();
    await expect(renderPrometheusConsole('{{.RawParams.missing}}', [], data, timestamp, queryEngine())).resolves.toBe('');
    await expect(renderPrometheusConsole('<script>const value = 1;</script', [], data, timestamp, queryEngine()))
      .resolves.toBe('<script>const value = 1;</script');
  });

  test('rejects interpolation inside JavaScript lexical tokens and unbalanced named templates', async () => {
    const invalidTemplates = [
      ['<script>const value = /{{.Path}}/;</script>', 'inside JavaScript comments or regular expressions'],
      ['<script>// {{.Path}}\n</script>', 'inside JavaScript comments or regular expressions'],
      ['<script>const value{{.Path}} = 1;</script>', 'splits a JavaScript identifier'],
      ['<style>.box{{.Path}} { color: red }</style>', 'splits a CSS identifier'],
      ['{{define "broken"}}<script>{{end}}{{template "broken" .}}', 'must finish in HTML text context'],
      ['{{else}}text', 'outside an if, range, or with action'],
      ['{{end}}text', 'unexpected']
    ] as const;
    for (const [source, message] of invalidTemplates) {
      await expect(renderPrometheusConsole(source, [], data, timestamp, queryEngine()), source).rejects.toThrow(message);
    }
  });

  test('validates HTML contexts and balanced template control flow', async () => {
    const invalidTemplates = [
      ['<!-- {{.Path}} -->', 'inside HTML comments'],
      ['<script>const fo{{.Path}}o=1</script>', 'splits a JavaScript identifier'],
      ['<script>/* {{.Path}} */</script>', 'inside JavaScript comments or regular expressions'],
      ['<style>/* {{.Path}} */</style>', 'inside CSS comments and url() values'],
      ['<style>.x{background:url({{.Path}})}</style>', 'inside CSS comments and url() values'],
      ['<iframe srcdoc="{{.Path}}"></iframe>', 'inside srcdoc'],
      ['<img srcset="{{.Path}}">', 'requires explicit URL construction'],
      ['<{{.Path}}>', 'tag names, attribute names, or incomplete HTML tags'],
      ['{{if .Params.show}}<a href="{{else}}<b>{{end}}', 'branches leave different HTML contexts'],
      ['{{if true}}<b>', 'unclosed control action'],
      ['<a href="{{template "missing" .}}">x</a>', 'Named console templates can be invoked only in HTML text context'],
    ] as const;
    for (const [source, message] of invalidTemplates) {
      await expect(renderPrometheusConsole(source, [], data, timestamp, queryEngine()), source).rejects.toThrow(message);
    }
    await expect(renderPrometheusConsole('{{if .Params.show}}<b>{{else}}<i>{{end}}', [], data, timestamp, queryEngine()))
      .resolves.toContain('<b>');
    await expect(renderPrometheusConsole('{{define "item"}}<b>{{.Path}}</b>{{end}}{{template "item" .}}', [], data, timestamp, queryEngine()))
      .resolves.toContain('<b>&lt;main&gt;</b>');
    await expect(renderPrometheusConsole('{{printf "}}"}}', [], data, timestamp, queryEngine())).resolves.toContain('}}');
    await expect(renderPrometheusConsole('{{.Path', [], data, timestamp, queryEngine())).rejects.toThrow('unterminated');
  });

  test('handles declaration, attribute, trim, comment, and block rendering paths', async () => {
    const html = await renderPrometheusConsole([
      '<~custom declaration>\n',
      '<div data-plain=value data-space   = "{{.Params.message}}" disabled>',
      '<span>{{- .Path -}}</span>',
      '<button onclick=\'const label="{{.Params.message}}"\'>go</button>',
      '<div style=\'content:"{{.Params.message}}"\'></div>',
      '<style>.numeric{opacity:{{.Params.opacity}}}</style>',
      '{{/* the closing braces }} remain in this template comment */}}',
      '{{ $label := .ExternalLabels.cluster }}<strong>{{$label}}</strong>',
      '{{range .RawParams.tag}}{{if eq . "api"}}{{continue}}{{end}}{{break}}{{end}}',
      '{{block "balanced" .}}<em>{{.Path}}</em>{{end}}',
    ].join(''), [], {
      ...data,
      Params: { ...data.Params, opacity: 0.5 },
    }, timestamp, queryEngine());
    expect(html).toContain('data-plain=value data-space   = "a&amp;b" disabled');
    expect(html).toContain('<span>&lt;main&gt;</span>');
    expect(html).toContain('onclick=\'const label="a\\u0026b"\'');
    expect(html).toContain('style=\'content:"a\\26&#32;b"\'');
    expect(html).toContain('opacity:0.5');
    expect(html).toContain('<strong>prod</strong>');
    expect(html).toContain('<em>&lt;main&gt;</em>');

    await expect(renderPrometheusConsole('<div title="{{block "invalid" .}}content{{end}}">x</div>', [], data, timestamp, queryEngine()))
      .rejects.toThrow('must render in HTML text context');
    await expect(renderPrometheusConsole('{{block "unbalanced" .}}<a href="{{end}}', [], data, timestamp, queryEngine()))
      .rejects.toThrow('must return to its starting HTML context');
  });

  test('evaluates cached PromQL query results and propagates query and cancellation errors', async () => {
    const evaluateAsync = vi.fn(async () => ({ kind: 'vector', samples: [] }));
    const engine = queryEngine(evaluateAsync);
    const result = await renderPrometheusConsole('{{range query "up"}}{{.Labels.instance}}{{else}}empty{{end}}', [], data, timestamp, engine);
    expect(result).toContain('empty');
    expect(evaluateAsync).toHaveBeenCalledTimes(1);
    expect(evaluateAsync).toHaveBeenCalledWith('up', timestamp, {
      logQuery: false,
      onInstantResultLease: expect.any(Function),
    });

    const errorEngine = queryEngine(vi.fn(async () => { throw new Error('query failed'); }));
    await expect(renderPrometheusConsole('{{query "up"}}', [], data, timestamp, errorEngine)).rejects.toThrow('query failed');
    const nonVectorEngine = queryEngine(vi.fn(async () => ({ kind: 'scalar', value: 1 })));
    await expect(renderPrometheusConsole('{{query "up"}}', [], data, timestamp, nonVectorEngine))
      .rejects.toThrow('instant vector');

    const controller = new AbortController();
    const signalEngine = queryEngine(vi.fn(async (_query: string, _time: number, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBe(controller.signal);
      return { kind: 'vector', samples: [] };
    }));
    await renderPrometheusConsole('{{query "up"}}', [], data, timestamp, signalEngine, controller.signal);
  });

  test('covers include composition, stringifiable fragments, invalid contexts, and query limits', async () => {
    const included = await renderPrometheusConsole(
      '{{html (safeHtml "<b>trusted</b>")}}|{{tmpl "badge" .}}',
      ['{{define "badge"}}<em>included</em>{{end}}'], data, timestamp, queryEngine(),
    );
    expect(included).toContain('&lt;b&gt;trusted&lt;/b&gt;|<em>included</em>');

    await expect(renderPrometheusConsole('{{__prom_emit "unknown" "value"}}', [], data, timestamp, queryEngine()))
      .rejects.toThrow('Invalid console output context');

    const invalidUrlData = { ...data, ExternalURL: 'not an absolute URL' };
    await expect(renderPrometheusConsole('{{pathPrefix}}|{{graphLink "up"}}', [], invalidUrlData, timestamp, queryEngine()))
      .resolves.toContain('|/graph?g0.expr=up&amp;g0.tab=0');

    const queries = Array.from({ length: 101 }, (_unused, index) => `metric_${index}`);
    const evaluateAsync = vi.fn(async () => ({ kind: 'vector', samples: [] }));
    const queryData = { ...data, RawParams: { queries } } as unknown as PrometheusConsoleData;
    await expect(renderPrometheusConsole('{{range .RawParams.queries}}{{query .}}{{end}}', [], queryData, timestamp, queryEngine(evaluateAsync)))
      .rejects.toThrow('exceeded the limit of 100 distinct PromQL queries');
    expect(evaluateAsync).toHaveBeenCalledTimes(100);
  });
});
