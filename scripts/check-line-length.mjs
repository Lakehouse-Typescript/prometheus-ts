import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-compiler-api';

const maxLength = 80;
const verbatim = new Set([
  'package-lock.json',
  'benchmarks/go/go.sum',
  'benchmarks/rust/Cargo.lock',
]);
const root = fileURLToPath(new URL('../', import.meta.url));
const decoder = new TextDecoder('utf-8', { fatal: true });
const { ignorePatterns } = JSON.parse(
  readFileSync(join(root, '.oxlintrc.json'), 'utf8'),
);
const pathspec = [
  '.',
  ...ignorePatterns.map((pattern) => `:(exclude,glob)${pattern}`),
];
const baseSha = process.env.LINE_LENGTH_BASE_SHA;
let diffRange = process.env.GITHUB_ACTIONS === 'true' ? 'HEAD^..HEAD' : 'HEAD';
if (baseSha && !/^0+$/u.test(baseSha)) {
  diffRange = `${baseSha}...HEAD`;
}
const diff = execFileSync(
  'git',
  ['diff', diffRange, '--unified=0', '--no-color', '--', ...pathspec],
  {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  },
);
const untracked = execFileSync(
  'git',
  ['ls-files', '--others', '--exclude-standard', '-z', '--', ...pathspec],
  { cwd: root, encoding: 'utf8' },
);
const changedLines = new Map();
let currentFile;
let currentLine = 0;

for (const line of diff.split('\n')) {
  if (line.startsWith('+++ b/')) {
    currentFile = line.slice(6);
  } else if (line.startsWith('@@')) {
    const match = / \+(\d+)(?:,\d+)? @@/u.exec(line);
    currentLine = match ? Number(match[1]) : 0;
  } else if (line.startsWith('+') && !line.startsWith('+++')) {
    const indices = changedLines.get(currentFile) ?? new Set();
    indices.add(currentLine - 1);
    changedLines.set(currentFile, indices);
    currentLine += 1;
  } else if (line.startsWith(' ')) {
    currentLine += 1;
  }
}

function readText(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile()) {
    return undefined;
  }

  const bytes = readFileSync(path);
  if (bytes.includes(0)) {
    return undefined;
  }

  try {
    return decoder.decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    return undefined;
  }
}

function testTitles(name, text) {
  const spans = new Map();
  if (!/^(?:test|interop)\/.*\.[cm]?[jt]s$/u.test(name)) {
    return spans;
  }
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const runner =
    /^(?:test|it|describe|suite|t\.test)(?:\.(?:skip|todo|only))?$/u;
  function visit(node) {
    if (ts.isCallExpression(node) && runner.test(node.expression.getText())) {
      const [title] = node.arguments;
      if (title && ts.isStringLiteralLike(title)) {
        const start = source.getLineAndCharacterOfPosition(title.getStart());
        const end = source.getLineAndCharacterOfPosition(title.getEnd());
        if (start.line === end.line) {
          const titles = spans.get(start.line) ?? [];
          titles.push([start.character + 1, end.character - 1]);
          spans.set(start.line, titles);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return spans;
}

function withoutTitles(line, titles = []) {
  for (const [start, end] of titles.toReversed()) {
    line = line.slice(0, start) + line.slice(end);
  }
  return line;
}

function checkFile(name, selectedLines) {
  const text = readText(join(root, name));
  if (text === undefined) {
    return;
  }

  const lines = text.split(/\r?\n/u);
  const titles = testTitles(name, text);
  const indices = selectedLines ?? lines.keys();
  for (const index of indices) {
    const line = lines[index];
    if (line === undefined) {
      continue;
    }
    const length = Array.from(line).length;
    if (length > maxLength) {
      const code = withoutTitles(line, titles.get(index));
      if (Array.from(code).length <= maxLength) {
        continue;
      }
      console.error(
        `${name}:${index + 1}: ${length} characters (maximum ${maxLength})`,
      );
      process.exitCode = 1;
    }
  }
}

for (const [name, indices] of changedLines) {
  if (!verbatim.has(name)) {
    checkFile(name, indices);
  }
}
for (const name of untracked.split('\0').filter(Boolean).sort()) {
  if (!changedLines.has(name) && !verbatim.has(name)) {
    checkFile(name);
  }
}
