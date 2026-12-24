import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { resolveRuleFiles } from '../src/rules/parser.js';

test('warns when a runtime rule pattern matches no files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-rules-'));
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    expect(await resolveRuleFiles(directory, ['missing.yml'], { allowMissing: true })).toEqual([]);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('missing.yml'));
    await expect(resolveRuleFiles(directory, ['missing.yml'])).rejects.toThrow('does not exist');
  } finally {
    write.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});
