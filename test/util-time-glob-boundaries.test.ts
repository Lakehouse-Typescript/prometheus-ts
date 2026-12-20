import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { expect, test } from 'vitest';
import { parseTimestamp } from '../src/util/duration.js';
import { resolveFilePatterns } from '../src/util/glob.js';

test('parses calendar dates, offsets, and timestamp limits', () => {
  expect(parseTimestamp('2000-02-29T12:00:00.123456789Z'))
    .toBe(Date.parse('2000-02-29T12:00:00.123Z'));
  expect(parseTimestamp('2024-04-30T12:00:00+05:30'))
    .toBe(Date.parse('2024-04-30T06:30:00Z'));
  expect(parseTimestamp('2024-01-31T12:00:00-03:00'))
    .toBe(Date.parse('2024-01-31T15:00:00Z'));
  expect(parseTimestamp('-292273086-05-16T16:47:06Z'))
    .toBe(Number.MIN_SAFE_INTEGER);
  expect(parseTimestamp('292277025-08-18T07:12:54.999999999Z'))
    .toBe(Number.MAX_SAFE_INTEGER);
  for (const invalid of [
    '1900-02-29T00:00:00Z', '2024-04-31T00:00:00Z',
    '2024-01-01T00:00:00+24:00', '2024-01-01T00:00:00+00:60',
  ]) {
    expect(() => parseTimestamp(invalid)).toThrow('Invalid timestamp');
  }
});

test('resolves escaped globs, character classes, and symbolic links', async () => {
  const root = await mkdtemp(join(tmpdir(), 'prometheus-glob-'));
  try {
    await mkdir(join(root, 'directory'));
    for (const name of ['a1.txt', 'a2.txt', 'a*.txt', 'a?.txt', 'a[.txt']) {
      await writeFile(join(root, name), name);
    }
    await writeFile(join(root, 'directory', 'nested.txt'), 'nested');
    await symlink('a1.txt', join(root, 'linked.txt'));
    await symlink('directory', join(root, 'linked-dir'));
    await symlink('missing', join(root, 'broken.txt'));
    const files = async (patterns: readonly string[]) => {
      const resolved = await resolveFilePatterns(root, patterns);
      return resolved.map((path) => relative(root, path));
    };
    expect(await files(['a?.txt']))
      .toEqual(['a*.txt', 'a1.txt', 'a2.txt', 'a?.txt', 'a[.txt']);
    expect(await files(['a[1-2].txt'])).toEqual(['a1.txt', 'a2.txt']);
    expect(await files(['a\\*.txt', 'a\\?.txt', 'a[.txt']))
      .toEqual(['a*.txt', 'a?.txt', 'a[.txt']);
    expect(await files(['linked*/**/*.txt'])).toEqual([
      join('linked-dir', 'nested.txt'),
    ]);
    expect((await files(['*.txt'])).map((path) => basename(path)))
      .toContain('linked.txt');
    expect(await files(['missing/**/*.txt'])).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
