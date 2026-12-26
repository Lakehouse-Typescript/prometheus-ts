import { afterEach, describe, expect, test, vi } from 'vitest';

const originalArgv = process.argv;
const originalExitCode = process.exitCode;

async function runMain(args: string[], runCli = vi.fn(async () => undefined)) {
  vi.resetModules();
  const printCliHelp = vi.fn();
  const printCliVersion = vi.fn();
  vi.doMock('../src/cli-info.js', () => ({ printCliHelp, printCliVersion }));
  vi.doMock('../src/cli.js', () => ({ runCli }));
  process.argv = [process.execPath, 'prometheus-ts', ...args];
  await import('../src/main.js');
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { printCliHelp, printCliVersion, runCli };
}

afterEach(() => {
  vi.doUnmock('../src/cli-info.js');
  vi.doUnmock('../src/cli.js');
  vi.restoreAllMocks();
  vi.resetModules();
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
});

describe('CLI entrypoint', () => {
  test('prints help and version or forwards regular arguments', async () => {
    const version = await runMain(['--version']);
    expect(version.printCliVersion).toHaveBeenCalledOnce();
    expect(version.printCliHelp).not.toHaveBeenCalled();
    expect(version.runCli).not.toHaveBeenCalled();

    const help = await runMain(['--help']);
    expect(help.printCliHelp).toHaveBeenCalledOnce();
    expect(help.printCliVersion).not.toHaveBeenCalled();
    expect(help.runCli).not.toHaveBeenCalled();

    const shortHelp = await runMain(['-h']);
    expect(shortHelp.printCliHelp).toHaveBeenCalledOnce();
    expect(shortHelp.runCli).not.toHaveBeenCalled();

    const regular = await runMain(['check', 'config', 'prometheus.yml']);
    expect(regular.runCli).toHaveBeenCalledOnce();
    expect(regular.runCli).toHaveBeenCalledWith(['check', 'config', 'prometheus.yml']);
  });

  test('writes an error stack and sets a failing exit code', async () => {
    const error = new Error('startup failed');
    error.stack = 'startup failure stack';
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const runCli = vi.fn().mockRejectedValue(error);

    await runMain(['serve'], runCli);

    expect(stderrWrite).toHaveBeenCalledWith('ERROR: startup failure stack\n');
    expect(process.exitCode).toBe(1);
  });

  test('falls back to the error message when no stack exists', async () => {
    const error = new Error('startup message');
    error.stack = undefined;
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const runCli = vi.fn().mockRejectedValue(error);

    await runMain(['serve'], runCli);

    expect(stderrWrite).toHaveBeenCalledWith('ERROR: startup message\n');
    expect(process.exitCode).toBe(1);
  });

  test('formats non-Error startup failures', async () => {
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const runCli = vi.fn().mockRejectedValue('startup rejected');

    await runMain(['serve'], runCli);

    expect(stderrWrite).toHaveBeenCalledWith('ERROR: startup rejected\n');
    expect(process.exitCode).toBe(1);
  });
});
