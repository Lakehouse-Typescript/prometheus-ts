import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';

function expandBraces(pattern: string): string[] {
  const match = pattern.match(/\{([^{}]+)\}/u);
  if (!match || match.index === undefined) {return [pattern];}
  const start = match.index;
  const alternatives = match[1]!.split(',');
  return alternatives.flatMap((alternative) => expandBraces(
    `${pattern.slice(0, start)}${alternative}${pattern.slice(start + match[0].length)}`,
  ));
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function escapeClassCharacter(text: string): string {
  return text.replace(/[\\\][^-]/gu, '\\$&');
}

// Translates one path segment using Go filepath.Match syntax: `*`, `?`, `[...]`
// character classes (with `^` negation and ranges) and backslash escapes.
function globSegmentRegex(segment: string): RegExp {
  let source = '';
  for (let index = 0; index < segment.length; index += 1) {
    const character = segment[index]!;
    if (character === '*') {
      source += '.*';
    } else if (character === '?') {
      source += '.';
    } else if (character === '\\' && index + 1 < segment.length) {
      index += 1;
      source += escapeRegex(segment[index]!);
    } else if (character === '[') {
      const characterClass = globCharacterClass(segment, index);
      if (characterClass === undefined) {
        source += '\\[';
      } else {
        source += characterClass.source;
        index = characterClass.end;
      }
    } else {
      source += escapeRegex(character);
    }
  }
  return new RegExp(`^${source}$`, 'u');
}

function globCharacterClass(segment: string, start: number): { source: string; end: number } | undefined {
  let index = start + 1;
  let source = '[';
  if (segment[index] === '^') {
    source += '^';
    index += 1;
  }
  let empty = true;
  for (; index < segment.length; index += 1) {
    const character = segment[index]!;
    if (character === ']' && !empty) {return { source: source + ']', end: index };}
    empty = false;
    if (character === '\\' && index + 1 < segment.length) {
      index += 1;
      source += escapeClassCharacter(segment[index]!);
    } else if (character === '-') {
      source += '-';
    } else {
      source += escapeClassCharacter(character);
    }
  }
  return undefined;
}

// Same set as Go filepath.Glob's hasMeta on Unix: a backslash escape also needs matching.
function hasGlobMetacharacters(segment: string): boolean {
  return /[*?[\\]/u.test(segment);
}

// Dirent reports symlinks as neither files nor directories, so resolve them to
// their targets. Kubernetes ConfigMap volumes, for example, mount every file as a symlink.
async function resolveEntryKind(directory: string, entry: Dirent): Promise<'file' | 'directory' | 'other'> {
  if (entry.isFile()) {return 'file';}
  if (entry.isDirectory()) {return 'directory';}
  if (!entry.isSymbolicLink()) {return 'other';}
  try {
    const target = await stat(join(directory, entry.name));
    if (target.isFile()) {return 'file';}
    return target.isDirectory() ? 'directory' : 'other';
  } catch {
    return 'other';
  }
}

async function walkPattern(root: string, segments: readonly string[], index = 0): Promise<string[]> {
  if (index >= segments.length) {
    try {
      return (await stat(root)).isFile() ? [root] : [];
    } catch {
      return [];
    }
  }
  const segment = segments[index]!;
  if (segment === '**') {
    const matches = await walkPattern(root, segments, index + 1);
    let children;
    try {
      children = await readdir(root, { withFileTypes: true });
    } catch {
      return matches;
    }
    // Symlinked directories are not followed here, so `**` cannot loop.
    for (const child of children) {
      if (child.isDirectory()) {
        const directory = join(root, child.name);
        const nested = await walkPattern(directory, segments, index);
        for (const match of nested) {matches.push(match);}
      }
    }
    return matches;
  }
  if (hasGlobMetacharacters(segment)) {
    let children;
    try {
      children = await readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const expression = globSegmentRegex(segment);
    const results: string[] = [];
    for (const child of children) {
      if (!expression.test(child.name)) {continue;}
      const candidate = join(root, child.name);
      const kind = await resolveEntryKind(root, child);
      if (index === segments.length - 1) {
        if (kind === 'file') {results.push(candidate);}
      } else if (kind === 'directory') {
        for (const match of await walkPattern(candidate, segments, index + 1)) {
          results.push(match);
        }
      }
    }
    return results;
  }
  return walkPattern(join(root, segment), segments, index + 1);
}

export async function resolveFilePatterns(baseDirectory: string, patterns: readonly string[]): Promise<readonly string[]> {
  const files = new Set<string>();
  for (const pattern of patterns) {
    for (const candidate of expandBraces(pattern)) {
      const absolute = resolve(baseDirectory, candidate);
      const root = parse(absolute).root;
      const segments = absolute.slice(root.length).split(sep).filter(Boolean);
      for (const file of await walkPattern(root, segments)) {files.add(file);}
    }
  }
  return [...files].sort();
}
