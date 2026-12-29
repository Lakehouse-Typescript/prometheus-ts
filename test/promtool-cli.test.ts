import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { runPromtool } from '../src/promtool.js';

const directories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  process.exitCode = 0;
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-promtool-cli-'));
  directories.push(path);
  return path;
}

async function file(
  directory: string,
  name: string,
  source: string,
): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, source);
  return path;
}

function capture(stream: NodeJS.WriteStream): {
  output(): string;
  restore(): void;
} {
  let text = '';
  const spy = vi.spyOn(stream, 'write').mockImplementation((chunk) => {
    text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  return { output: () => text, restore: () => spy.mockRestore() };
}

async function listen(status = 200): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        status: 'success',
        data: { resultType: 'vector', result: [] },
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP address');
  }
  return `http://127.0.0.1:${address.port}`;
}

describe('promtool command dispatch', () => {
  test('checks every supplied configuration file', async () => {
    const directory = await temporaryDirectory();
    const valid = await file(directory, 'valid.yml', 'scrape_configs: []\n');
    const invalid = await file(directory, 'invalid.yml', 'scrape_configs: [\n');
    const stdout = capture(process.stdout);
    try {
      await expect(
        runPromtool(['check', 'config', valid, invalid]),
      ).rejects.toThrow(invalid);
      expect(stdout.output()).toContain(valid);
    } finally {
      stdout.restore();
    }
  });

  test('runs the executable entry point and reports rejected commands', async () => {
    const result = spawnSync(
      process.execPath,
      [
        '--no-addons',
        '--import',
        'tsx',
        fileURLToPath(new URL('../src/promtool.ts', import.meta.url)),
        'unknown',
      ],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Unknown command');
    expect(result.stderr).toContain('promtool --help');

    const previousArgv = [...process.argv];
    const previousExitCode = process.exitCode;
    const stderr = capture(process.stderr);
    try {
      process.argv[1] = fileURLToPath(
        new URL('../src/promtool.ts', import.meta.url),
      );
      process.argv.splice(2, process.argv.length - 2, 'unknown');
      vi.resetModules();
      await import('../src/promtool.ts');
      await new Promise((resolve) => setImmediate(resolve));
      expect(stderr.output()).toContain('Unknown command');
      expect(process.exitCode).toBe(1);
    } finally {
      stderr.restore();
      process.argv.splice(0, process.argv.length, ...previousArgv);
      process.exitCode = previousExitCode;
    }

    const fetchArgs = [...process.argv];
    const fetchExitCode = process.exitCode;
    const fetchStderr = capture(process.stderr);
    vi.stubGlobal('fetch', async () =>
      Promise.reject('synthetic fetch failure'),
    );
    try {
      process.argv.splice(
        0,
        process.argv.length,
        process.execPath,
        fileURLToPath(new URL('../src/promtool.ts', import.meta.url)),
        'query',
        'instant',
        'up',
      );
      vi.resetModules();
      await import('../src/promtool.ts');
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchStderr.output()).toContain('synthetic fetch failure');
      expect(process.exitCode).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      fetchStderr.restore();
      process.argv.splice(0, process.argv.length, ...fetchArgs);
      process.exitCode = fetchExitCode;
    }

    const noEntryArgv = [...process.argv];
    try {
      process.argv[1] = '';
      vi.resetModules();
      await import('../src/promtool.ts');
    } finally {
      process.argv.splice(0, process.argv.length, ...noEntryArgv);
    }
  }, 120_000);

  test('prints help and version and rejects unknown commands and feature arguments', async () => {
    const output = capture(process.stdout);
    try {
      await runPromtool(['--help']);
      expect(output.output()).toContain('check service-discovery');
      await runPromtool(['--version']);
      const packageManifest = JSON.parse(
        await readFile(
          fileURLToPath(new URL('../package.json', import.meta.url)),
          'utf8',
        ),
      ) as { version: string };
      expect(output.output()).toContain(`promtool ${packageManifest.version}`);
      await expect(runPromtool(['unknown'])).rejects.toThrow('Unknown command');
      for (const command of ['check', 'test', 'tsdb']) {
        await expect(runPromtool([command, 'unknown']))
          .rejects.toThrow('Unknown command');
      }
      await expect(
        runPromtool(['check', 'metrics', '--enable-feature']),
      ).rejects.toThrow('requires a value');
      await expect(
        runPromtool(['check', 'metrics', '--enable-feature=unsupported']),
      ).rejects.toThrow('supports only');
      await expect(runPromtool(['query', 'unknown', 'up'])).rejects.toThrow(
        'Unknown command',
      );
    } finally {
      output.restore();
    }
  });

  test('validates command option forms before running file or database operations', async () => {
    const directory = await temporaryDirectory();
    const ruleTests = await file(directory, 'tests.yml', 'tests: []');
    const input = await file(
      directory,
      'metrics.om',
      '# TYPE requests gauge\nrequests 1\n# EOF\n',
    );
    const failures: readonly (readonly [readonly string[], string])[] = [
      [['check', 'config', '--enable-feature='], 'requires a value'],
      [['check', 'config', '--enable-feature'], 'requires a value'],
      [['check', 'config', '--enable-feature', '--quiet'], 'requires a value'],
      [['check', 'service-discovery', input], 'requires CONFIG and JOB'],
      [
        ['check', 'service-discovery', input, 'local', '--timeout'],
        'requires a duration',
      ],
      [
        ['check', 'service-discovery', input, 'local', '--timeout=bad'],
        'Invalid duration',
      ],
      [
        ['check', 'service-discovery', input, 'local', '--unknown'],
        'Unknown service-discovery option',
      ],
      [['check', 'web-config'], 'web configuration file is required'],
      [['check', 'rules'], 'At least one rule file is required'],
      [
        ['check', 'rules', input, '--enable-feature=unsupported'],
        'supports only',
      ],
      [['check', 'metrics', input, '--enable-feature'], 'requires a value'],
      [['check', 'metrics', input, '--enable-feature='], 'requires a value'],
      [['test', 'rules'], 'At least one rule test file is required'],
      [['test', 'rules', ruleTests, '--run'], 'requires a regular expression'],
      [
        ['test', 'rules', ruleTests, '--run=['],
        'Invalid --run regular expression',
      ],
      [
        ['test', 'rules', ruleTests, '--run', '['],
        'Invalid --run regular expression',
      ],
      [
        ['test', 'rules', ruleTests, '--enable-feature', 'unsupported'],
        'supports --enable-feature',
      ],
      [
        ['test', 'rules', ruleTests, '--enable-feature', '--debug'],
        'requires a value',
      ],
      [['test', 'rules', ruleTests, '--enable-feature='], 'requires a value'],
      [
        ['test', 'rules', ruleTests, '--enable-feature=unsupported'],
        'supports --enable-feature',
      ],
      [
        ['test', 'rules', ruleTests, '--run', 'missing'],
        'did not match any rule test groups',
      ],
      [['test', 'rules', ruleTests, '--unknown'], 'Unknown test rules option'],
      [['tsdb', 'list', 'one', 'two'], 'accepts one database path'],
      [['tsdb', 'list', '--human-readable', '--json'], 'cannot be combined'],
      [['tsdb', 'list', '--unknown'], 'Unknown tsdb list option'],
      [
        ['tsdb', 'analyze', 'one', 'two', 'three'],
        'accepts a database path and optional block ULID',
      ],
      [['tsdb', 'analyze', '--limit'], 'requires a value'],
      [['tsdb', 'analyze', '--limit=1.5'], 'non-negative integer'],
      [['tsdb', 'analyze', '--limit=9007199254740992'], 'safe integer'],
      [['tsdb', 'analyze', '--limit', '1.5'], 'non-negative integer'],
      [['tsdb', 'analyze', '--limit', '9007199254740992'], 'safe integer'],
      [['tsdb', 'analyze', '--enable-feature'], 'requires a value'],
      [['tsdb', 'analyze', '--enable-feature='], 'requires a value'],
      [['tsdb', 'analyze', '--match='], 'requires a selector'],
      [
        ['tsdb', 'analyze', '--match=a', '--match', 'b'],
        'only be specified once',
      ],
      [['tsdb', 'dump', '--min-time=now'], 'integer timestamp'],
      [
        ['tsdb', 'dump', '--min-time=9007199254740992'],
        'safe integer timestamp',
      ],
      [['tsdb', 'dump', '--min-time', 'now'], 'integer timestamp'],
      [
        ['tsdb', 'dump', '--min-time', '9007199254740992'],
        'safe integer timestamp',
      ],
      [
        ['tsdb', 'dump', '--max-time', '9007199254740992'],
        'safe integer timestamp',
      ],
      [['tsdb', 'dump', '--max-time=now'], 'integer timestamp'],
      [
        ['tsdb', 'dump', '--max-time=9007199254740992'],
        'safe integer timestamp',
      ],
      [['tsdb', 'dump', '--min-time=10', '--max-time=1'], 'less than or equal'],
      [['tsdb', 'dump', '--format'], 'requires a value'],
      [['tsdb', 'dump', '--format', 'unknown'], 'must be prom or seriesjson'],
      [['tsdb', 'dump', '--format=unknown'], 'must be prom or seriesjson'],
      [['tsdb', 'dump', '--format='], 'must be prom or seriesjson'],
      [['tsdb', 'dump', '--match='], 'requires a selector'],
      [['tsdb', 'analyze', '--match=a', '--match=b'], 'only be specified once'],
      [
        ['tsdb', 'dump-openmetrics', '--enable-feature=unsupported'],
        'supports only',
      ],
      [['tsdb', 'dump', '--enable-feature=unsupported'], 'supports only'],
      [['tsdb', 'dump', '--unknown'], 'Unknown tsdb dump option'],
      [['tsdb', 'dump', '--enable-feature'], 'requires a value'],
      [['tsdb', 'dump', '--enable-feature='], 'requires a value'],
      [['tsdb', 'dump', 'one', 'two'], 'accepts one database path'],
      [
        ['tsdb', 'dump-openmetrics', '--enable-feature=unrecognized'],
        'supports only',
      ],
      [['tsdb', 'create-blocks-from', 'openmetrics'], 'requires an input file'],
      [
        ['tsdb', 'create-blocks-from', 'openmetrics', input, '--label=invalid'],
        'must use NAME=VALUE',
      ],
      [
        ['tsdb', 'create-blocks-from', 'openmetrics', input, '--label'],
        'requires NAME=VALUE',
      ],
      [
        ['tsdb', 'create-blocks-from', 'openmetrics', input, '--unknown'],
        'Unknown OpenMetrics import option',
      ],
      [
        ['tsdb', 'create-blocks-from', 'openmetrics', input, 'one', 'two'],
        'accepts INPUT and optional OUTPUT_DIR',
      ],
    ];
    for (const [args, message] of failures) {
      await expect(runPromtool(args), args.join(' ')).rejects.toThrow(message);
    }
  });

  test('checks config, service discovery, rules, metrics, and web configuration', async () => {
    const directory = await temporaryDirectory();
    const output = capture(process.stdout);
    try {
      const config = await file(
        directory,
        'prometheus.yml',
        [
          'global:',
          '  scrape_interval: 1m',
          'scrape_configs:',
          '  - job_name: local',
          '    static_configs:',
          '      - targets: ["127.0.0.1:9090"]',
        ].join('\n'),
      );
      const rules = await file(directory, 'rules.yml', 'groups: []');
      const ruleTests = await file(directory, 'rule-tests.yml', 'tests: []');
      const targets = await file(
        directory,
        'targets.json',
        JSON.stringify([{ targets: ['127.0.0.1:9090'] }]),
      );
      const discoveryConfig = await file(
        directory,
        'discovery.yml',
        [
          'scrape_configs:',
          '  - job_name: local',
          '    file_sd_configs:',
          `      - files: [${JSON.stringify(targets)}]`,
        ].join('\n'),
      );
      const web = await file(directory, 'web.yml', '{}');
      const metrics = await file(
        directory,
        'metrics.txt',
        '# TYPE requests counter\nrequests_total 3\n',
      );
      const openMetrics2 = await file(
        directory,
        'metrics.om',
        '# TYPE requests gauge\nrequests 3\n# EOF\n',
      );

      await runPromtool(['check', 'config', config]);
      await runPromtool([
        'check',
        'config',
        config,
        '--enable-feature',
        'openmetrics2',
      ]);
      await runPromtool([
        'check',
        'service-discovery',
        discoveryConfig,
        'local',
        '--timeout',
        '1s',
      ]);
      await runPromtool(['check', 'rules', rules]);
      await runPromtool(['test', 'rules', ruleTests]);
      await runPromtool(['check', 'metrics', metrics]);
      await runPromtool([
        'check',
        'metrics',
        openMetrics2,
        '--enable-feature',
        'openmetrics2',
      ]);
      await runPromtool(['check', 'web-config', web]);
      expect(output.output()).toContain('contains 1 scrape job');
      expect(output.output()).toContain('SUCCESS: parsed');
      expect(output.output()).toContain('web config is valid');
    } finally {
      output.restore();
    }
  });

  test('imports OpenMetrics and exercises TSDB list, analyze, dump, and dump-openmetrics options', async () => {
    const directory = await temporaryDirectory();
    const output = capture(process.stdout);
    try {
      const input = await file(
        directory,
        'metrics.om',
        [
          '# HELP requests Request count',
          '# TYPE requests counter',
          'requests_total{job="api"} 2 1700000000',
          '# EOF',
        ].join('\n'),
      );
      const database = join(directory, 'data');
      await runPromtool([
        'tsdb',
        'create-blocks-from',
        'openmetrics',
        input,
        database,
        '--label',
        'cluster=west',
      ]);
      const quietDatabase = join(directory, 'quiet-import');
      await runPromtool([
        'tsdb',
        'create-blocks-from',
        'openmetrics',
        input,
        quietDatabase,
        '--human-readable',
        '--quiet',
      ]);
      await runPromtool(['tsdb', 'list', database, '--human-readable']);
      await runPromtool(['tsdb', 'list', database, '--json']);
      await runPromtool([
        'tsdb',
        'analyze',
        database,
        '--extended',
        '--json',
        '--limit',
        '5',
        '--match',
        'requests_total{job="api"}',
      ]);
      await runPromtool(['tsdb', 'analyze', database, '--limit=5']);
      await runPromtool([
        'tsdb',
        'analyze',
        database,
        '--enable-feature',
        'promql-unquoted-utf8-names',
      ]);
      await runPromtool([
        'tsdb',
        'dump',
        database,
        '--format=seriesjson',
        '--match',
        'requests_total',
      ]);
      await runPromtool([
        'tsdb',
        'dump',
        database,
        '--format',
        'prom',
        '--match=requests_total',
        '--enable-feature',
        'promql-unquoted-utf8-names',
      ]);
      await runPromtool([
        'tsdb',
        'dump',
        database,
        '--min-time',
        '1699999999000',
        '--max-time',
        '1700000001000',
        '--match',
        'requests_total',
        '--format',
        'prom',
      ]);
      await runPromtool(['tsdb', 'dump-openmetrics', database]);
      await runPromtool([
        'tsdb',
        'dump-openmetrics',
        database,
        '--enable-feature=openmetrics2',
      ]);
      await expect(
        runPromtool(['tsdb', 'analyze', database, '--unknown']),
      ).rejects.toThrow('Unknown tsdb analyze option');
      await expect(
        runPromtool(['tsdb', 'dump', database, '--format=unknown']),
      ).rejects.toThrow('--format must be prom or seriesjson');
      await expect(
        runPromtool(['tsdb', 'create-blocks-from', 'csv', input, database]),
      ).rejects.toThrow('requires the openmetrics format');
      expect(output.output()).toContain('Created 1 block');
      expect(output.output()).toContain('NUM SAMPLES');
      expect(output.output()).toContain('BLOCK ULID');
      expect(output.output()).toContain('# EOF');
    } finally {
      output.restore();
    }
  });

  test('checks metrics piped through standard input', async () => {
    const output = capture(process.stdout);
    const iterator = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockReturnValue(
        (async function* () {
          yield Buffer.from('stdin_metric 1\n');
        })() as never,
      );
    try {
      await runPromtool(['check', 'metrics', '-']);
      expect(output.output()).toContain('SUCCESS: parsed 1 sample(s).');
    } finally {
      iterator.mockRestore();
      output.restore();
    }
  });

  test('covers default paths, empty imports, and empty dump output', async () => {
    const directory = await temporaryDirectory();
    const previousDirectory = process.cwd();
    const output = capture(process.stdout);
    process.chdir(directory);
    const iterator = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockReturnValue(
        (async function* () {
          yield 'stdin_metric 1\n';
        })() as never,
      );
    try {
      await runPromtool(['check', 'metrics']);
      await expect(runPromtool(['check', 'config'])).rejects.toThrow();
      await expect(runPromtool(['check', 'rules'])).rejects.toThrow(
        'At least one rule file',
      );
      await expect(runPromtool(['tsdb', 'list'])).rejects.toThrow();
      await expect(runPromtool(['tsdb', 'analyze'])).rejects.toThrow();
      await expect(runPromtool(['tsdb', 'dump'])).rejects.toThrow();
      await expect(runPromtool(['tsdb', 'dump-openmetrics'])).rejects.toThrow();

      const input = await file(directory, 'empty.om', '# EOF\n');
      await runPromtool([
        'tsdb',
        'create-blocks-from',
        'openmetrics',
        input,
        'empty-import',
      ]);
      const samples = await file(
        directory,
        'metrics.om',
        '# TYPE requests gauge\nrequests 1 1700000000\n# EOF\n',
      );
      await runPromtool(['tsdb', 'create-blocks-from', 'openmetrics', samples]);
      await runPromtool(['tsdb', 'dump', 'data', '--min-time=1800000000000']);
      await runPromtool(['tsdb', 'list']);
      expect(output.output()).toContain('Created 0 block(s)');
      expect(output.output()).toContain('Created 1 block');
    } finally {
      iterator.mockRestore();
      output.restore();
      process.chdir(previousDirectory);
    }
  });

  test('covers alternate argument forms and absent array slots', async () => {
    const directory = await temporaryDirectory();
    const config = await file(
      directory,
      'prometheus.yml',
      'scrape_configs: []\n',
    );
    const ruleTests = await file(directory, 'rules.yml', 'tests: []\n');

    const absent = undefined as unknown as string;
    await expect(runPromtool(['check', 'config', absent])).rejects.toThrow();
    await expect(runPromtool(['check', 'rules', absent])).rejects.toThrow();
    await expect(runPromtool(['test', 'rules', absent])).rejects.toThrow();
    await expect(runPromtool(['tsdb', 'analyze', absent])).rejects.toThrow();
    await expect(runPromtool(['tsdb', 'dump', absent])).rejects.toThrow();
    await expect(
      runPromtool(['tsdb', 'create-blocks-from', 'openmetrics', absent]),
    ).rejects.toThrow();
    await expect(
      runPromtool(['check', 'service-discovery', '', 'local']),
    ).rejects.toThrow('requires CONFIG and JOB');
    await expect(
      runPromtool(['check', 'service-discovery', config, 'local', absent]),
    ).rejects.toThrow();
    await expect(
      runPromtool([
        'check',
        'service-discovery',
        config,
        'local',
        '--timeout',
        '--help',
      ]),
    ).rejects.toThrow('requires a duration');
    await runPromtool(['test', 'rules', ruleTests, absent]).catch(
      () => undefined,
    );

    const output = capture(process.stdout);
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            status: 'success',
            data: { resultType: 'vector', result: [] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    try {
      await runPromtool(['query', 'instant', 'up']);
      await runPromtool(['query', 'instant', 'up', '--server']);
      await runPromtool(['query', 'instant', 'up', absent]);
      expect(output.output()).toContain('"status": "success"');
    } finally {
      vi.unstubAllGlobals();
      output.restore();
    }
  });

  test('covers non-Error regular-expression failures and enabled web features', async () => {
    const directory = await temporaryDirectory();
    const ruleTests = await file(directory, 'rules.yml', 'tests: []\n');
    const cert = fileURLToPath(
      new URL('./fixtures/web-config-test-cert.pem', import.meta.url),
    );
    const key = fileURLToPath(
      new URL('./fixtures/web-config-test-key.pem', import.meta.url),
    );
    const web = await file(
      directory,
      'web.yml',
      [
        'tls_server_config:',
        `  cert_file: ${JSON.stringify(cert)}`,
        `  key_file: ${JSON.stringify(key)}`,
        'basic_auth_users:',
        '  prometheus: $2y$10$QOauhQNbBCuQDKes6' +
          'eFzPeMqBSjb7Mr5DUmpZ/VcEd00UAV/LDeSi',
        'rate_limit:',
        '  interval: 1m',
        '  burst: 5',
      ].join('\n'),
    );
    const output = capture(process.stdout);
    class NonErrorRegExp {
      constructor() {
        throw 'synthetic regex failure';
      }
    }
    vi.stubGlobal('RegExp', NonErrorRegExp);
    try {
      await expect(
        runPromtool(['test', 'rules', ruleTests, '--run', '[']),
      ).rejects.toThrow('synthetic regex failure');
      await expect(
        runPromtool(['test', 'rules', ruleTests, '--run=[']),
      ).rejects.toThrow('synthetic regex failure');
    } finally {
      vi.unstubAllGlobals();
    }
    await runPromtool(['check', 'web-config', web]);
    expect(output.output()).toContain('(TLS, Basic Auth, rate limiting)');
    output.restore();
  });

  test('passes rule-test feature options through and reports failed expectations', async () => {
    const directory = await temporaryDirectory();
    const tests = await file(
      directory,
      'rules.yml',
      [
        'tests:',
        '  - name: selected group',
        '    promql_expr_test:',
        '      - expr: vector(1)',
        '        eval_time: 0m',
        '        exp_samples:',
        '          - labels: "{}"',
        '            value: 2',
      ].join('\n'),
    );
    const output = capture(process.stdout);
    const errors = capture(process.stderr);
    try {
      await runPromtool([
        'test',
        'rules',
        tests,
        '--enable-feature',
        'promql-unquoted-utf8-names,promql-dela' +
          'yed-name-removal,promql-native-histogr' +
          'ams-as-classic,concurrent-rule-eval',
        '--run',
        'selected',
        '--debug',
        '--ignore-unknown-fields',
      ]);
      expect(process.exitCode).toBe(1);
      expect(output.output()).toContain(
        'FAIL: 1 failure(s) across 1 rule test group(s).',
      );
      expect(errors.output()).toContain('expected {} = 2; got [{} = 1]');
    } finally {
      output.restore();
      errors.restore();
    }
  });

  test('queries instant and range endpoints and validates missing arguments', async () => {
    const server = await listen();
    const output = capture(process.stdout);
    try {
      await runPromtool(['query', 'instant', 'up', `--server=${server}/`]);
      await runPromtool([
        'query',
        'range',
        'up',
        '1',
        '2',
        '1',
        '--server',
        server,
      ]);
      expect(output.output()).toContain('"status": "success"');
      await expect(runPromtool(['query', 'instant'])).rejects.toThrow(
        'PromQL query is required',
      );
      await expect(runPromtool(['query', 'range', 'up', '1'])).rejects.toThrow(
        'Range queries require START END STEP',
      );
    } finally {
      output.restore();
    }
  });

  test('sets a failing process status for unsuccessful query responses', async () => {
    const server = await listen(503);
    const previousExitCode = process.exitCode;
    try {
      await runPromtool(['query', 'instant', 'up', `--server=${server}`]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
