import { PromQLQueryEngine } from '../../src/promql/engine.js';
import { compareResult } from './upstream-compare.js';
import { loadSamples, milliseconds } from './upstream-fixture.js';
import { UpstreamStorage } from './upstream-storage.js';

function commands(source: string) {
  const lines = source.split('\n');
  const result: { line: number; command: string; body: string[] }[] = [];
  let current: (typeof result)[number] | undefined;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.startsWith('#')) {
      current = undefined;
      continue;
    }
    if (!line) {
      current = undefined;
      continue;
    }
    if (/^(?:clear$|load(?:_with_nhcb)?\s|eval(?:_|\s))/u.test(raw)) {
      current = { line: index + 1, command: line, body: [] };
      result.push(current);
      continue;
    }
    if (!current) {
      current = { line: index + 1, command: line, body: [] };
      result.push(current);
    } else {
      current.body.push(line);
    }
  }
  return result;
}

export async function runFile(
  name: string, source: string, execution: 'sync' | 'async' = 'sync',
) {
  let storage = new UpstreamStorage();
  let engine = createEngine(storage);
  let passed = 0;
  const failures: string[] = [];
  for (const { line, command, body } of commands(source)) {
    try {
      if (command === 'clear') {
        storage = new UpstreamStorage();
        engine = createEngine(storage);
        continue;
      }
      const load = /^load(_with_nhcb)?\s+(\S+)$/u.exec(command);
      if (load) {
        for (const sample of loadSamples(
          body,
          milliseconds(load[2]!),
          load[1] !== undefined,
        )) {
          storage.add(sample);
        }
        storage.finishLoad();
        continue;
      }
      const instantPattern =
        /^eval(?:_(fail|warn|ordered|info))? instant at (\S+) (.+)$/u;
      const instant = instantPattern.exec(command);
      const rangePattern = new RegExp(
        String.raw`^eval(?:_(fail|warn|info))? range from (\S+)` +
          String.raw` to (\S+) step (\S+) (.+)$`,
        'u',
      );
      const range = rangePattern.exec(command);
      if (!instant && !range) {
        throw new Error('Unknown command');
      }
      const mode = instant?.[1] ?? range?.[1];
      const annotations: { level: string; message: string }[] = [];
      const options = {
        useStartTimestamps: true,
        onAnnotation: (annotation: { level: string; message: string }) => {
          annotations.push(annotation);
        },
      };
      const expectFailure =
        mode === 'fail' ||
        body.some((line) => /^expect fail(?:\s|$)/u.test(line));
      if (expectFailure) {
        let failure: unknown;
        try {
          if (instant) {
            const args = [
              instant[3]!, milliseconds(instant[2]!), options,
            ] as const;
            await (execution === 'async'
              ? engine.evaluateAsync(...args) : engine.evaluate(...args));
          } else if (range) {
            const args = [
              range[5]!,
              milliseconds(range[2]!),
              milliseconds(range[3]!),
              milliseconds(range[4]!),
              options,
            ] as const;
            await (execution === 'async'
              ? engine.evaluateRangeAsync(...args)
              : engine.evaluateRange(...args));
          }
        } catch (error) {
          failure = error;
        }
        if (!failure) {
          throw new Error('Expected query to fail');
        }
        const message = String(
          failure instanceof Error ? failure.message : failure,
        );
        for (const line of body) {
          const pattern = new RegExp(
            String.raw`^(?:expect fail (msg|regex):` +
              String.raw`|expected_fail_(message|regexp)\s+)(.+)$`,
            'u',
          );
          const expected = pattern.exec(line);
          if (!expected) {
            continue;
          }
          const regex = expected[1] === 'regex' || expected[2] === 'regexp';
          const target = expected[3]!.trim();
          if (
            regex ? !new RegExp(target, 'u').test(message) : target !== message
          ) {
            throw new Error(`Unexpected failure: ${message}`);
          }
        }
      } else {
        const start = milliseconds(instant?.[2] ?? range![2]!);
        const step = range ? milliseconds(range[4]!) : 1;
        const result = instant
          ? await (execution === 'async'
            ? engine.evaluateAsync(instant[3]!, start, options)
            : engine.evaluate(instant[3]!, start, options))
          : await (execution === 'async' ? engine.evaluateRangeAsync(
              range![5]!,
              start,
              milliseconds(range![3]!),
              step,
              options,
            ) : engine.evaluateRange(
              range![5]!, start, milliseconds(range![3]!), step, options,
            ));
        const levels = annotations.map((annotation) => annotation.level);
        if (mode === 'warn' && !levels.includes('warning')) {
          throw new Error(`Expected ${mode} annotation`);
        }
        if (mode === 'info' && !levels.includes('info')) {
          throw new Error(`Expected ${mode} annotation`);
        }
        for (const [name, level] of [
          ['warn', 'warning'],
          ['info', 'info'],
        ]) {
          if (body.includes(`expect no_${name}`) && levels.includes(level!)) {
            throw new Error(`Unexpected ${name} annotation`);
          }
          const expectations = body.filter((line) =>
            new RegExp(`^expect ${name}(?:\\s|$)`, 'u').test(line),
          );
          if (expectations.length && !levels.includes(level!)) {
            throw new Error(`Expected ${name} annotation`);
          }
          for (const expectation of expectations) {
            const match = / (msg|regex):\s*(.+)$/u.exec(expectation);
            if (!match) {
              continue;
            }
            const messages = annotations.filter((item) => item.level === level);
            const found = messages.some(({ message }) => {
              if (match[1] === 'regex') {
                return new RegExp(match[2]!, 'u').test(message);
              }
              return message === match[2];
            });
            if (!found) {
              throw new Error(`Expected ${name} message`);
            }
          }
        }
        compareResult(result, body, start, step, mode === 'ordered');
      }
      passed += 1;
    } catch (error) {
      if (command.startsWith('load')) {
        throw error;
      }
      const query = command.slice(0, 100);
      failures.push(`${name}:${line} ${query} — ${String(error)}`);
    }
  }
  return { passed, failures };
}

// Match the engine options of the upstream promqltest harness, which leaves
// the type-and-unit labels feature disabled for every fixture.
function createEngine(storage: UpstreamStorage): PromQLQueryEngine {
  return new PromQLQueryEngine(storage, {
    enableExperimentalFunctions: true,
    enableUnquotedUTF8Names: true,
    enablePromQLBinopFillModifiers: true,
    enableDelayedNameRemoval: true,
  });
}

