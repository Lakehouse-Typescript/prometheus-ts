import { resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const configModule = '../src/config/index.js';
const cliPath = resolve('src/cli.ts');
const originalArgv = process.argv[1];

afterEach(() => {
  process.argv[1] = originalArgv ?? '';
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.doUnmock(configModule);
});

async function runEntrypointWithConfigError(error: unknown): Promise<string> {
  vi.resetModules();
  vi.doMock(configModule, async (importOriginal) => {
    const original = await importOriginal<typeof import('../src/config/index.js')>();
    return {
      ...original,
      loadPrometheusConfig: async () => { throw error; },
    };
  });
  process.argv[1] = cliPath;
  let output = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  });

  await import('../src/cli.js');
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  return output;
}

describe('CLI module entrypoint', () => {
  test('prints the stack for an error with one', async () => {
    const output = await runEntrypointWithConfigError(new Error('entry failure'));
    expect(output).toContain('Error: entry failure');
    expect(process.exitCode).toBe(1);
  });

  test('prints the message when an error has no stack', async () => {
    const error = new Error('entry without stack');
    error.stack = undefined;
    const output = await runEntrypointWithConfigError(error);
    expect(output).toBe('ERROR: entry without stack\n');
    expect(process.exitCode).toBe(1);
  });

  test('prints non-error failures as text', async () => {
    const output = await runEntrypointWithConfigError('entry string failure');
    expect(output).toBe('ERROR: entry string failure\n');
    expect(process.exitCode).toBe(1);
  });

  test('does not start when the module has no process entry path', async () => {
    vi.resetModules();
    process.argv[1] = '';
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await import('../src/cli.js');
    expect(stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
});
