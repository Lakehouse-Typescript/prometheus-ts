import { describe, expect, test } from 'vitest';
import {
  consumeCooperativeStepsAsync,
  consumeCooperativeStepsSync,
  decodeUtf8Cooperatively,
  scanTextLines,
} from '../src/util/cooperative.js';
import { compareUtf8Strings } from '../src/util/utf8.js';

function collectLines(input: string | readonly string[]): {
  lines: (string | undefined)[];
  count: number;
} {
  const steps = scanTextLines(input);
  const lines: (string | undefined)[] = [];
  let current = steps.next();
  while (!current.done) {
    lines.push(current.value);
    current = steps.next();
  }
  return { lines, count: current.value };
}

describe('cooperative utility coverage', () => {
  test('scans strings and chunks, including empty lines and checkpoints', () => {
    expect(collectLines('first\nsecond')).toEqual({
      lines: ['first', 'second'],
      count: 2,
    });
    expect(collectLines(['first', '', '\nsecond\n'])).toEqual({
      lines: ['first', 'second', ''],
      count: 3,
    });
    expect(collectLines('')).toEqual({ lines: [''], count: 1 });
    expect(collectLines([])).toEqual({ lines: [''], count: 1 });

    const lineCheckpoint = collectLines('\n'.repeat(1_024));
    expect(
      lineCheckpoint.lines.filter((line) => line === undefined),
    ).toHaveLength(1);
    expect(lineCheckpoint.count).toBe(1_025);
    const finalLineCheckpoint = collectLines(`${'\n'.repeat(1_023)}last`);
    expect(
      finalLineCheckpoint.lines.filter((line) => line === undefined),
    ).toHaveLength(1);
    expect(finalLineCheckpoint.count).toBe(1_024);

    const characterCheckpoint = collectLines('x'.repeat(131_073));
    expect(
      characterCheckpoint.lines.filter((line) => line === undefined),
    ).toHaveLength(2);
    expect(characterCheckpoint.count).toBe(1);
  });

  test('decodes UTF-8 across chunk boundaries, yields for large inputs, and handles cancellation', async () => {
    const empty = await decodeUtf8Cooperatively(new Uint8Array());
    expect(empty).toEqual(['']);
    expect(Object.isFrozen(empty)).toBe(true);

    const boundaryText = `${'x'.repeat(65_535)}éy`;
    expect(
      (
        await decodeUtf8Cooperatively(new TextEncoder().encode(boundaryText))
      ).join(''),
    ).toBe(boundaryText);

    const largeText = 'z'.repeat(1_100_000);
    const largeChunks = await decodeUtf8Cooperatively(
      new TextEncoder().encode(largeText),
    );
    expect(largeChunks.join('')).toBe(largeText);
    expect(largeChunks.length).toBeGreaterThan(1);

    const reason = new Error('stop now');
    await expect(
      decodeUtf8Cooperatively(new Uint8Array(), {
        aborted: true,
        reason,
      } as AbortSignal),
    ).rejects.toBe(reason);
    await expect(
      decodeUtf8Cooperatively(new Uint8Array(), {
        aborted: true,
      } as AbortSignal),
    ).rejects.toMatchObject({ name: 'AbortError' });

    let checks = 0;
    const abortAfterYield = {
      get aborted() {
        checks += 1;
        return checks >= 3;
      },
    } as AbortSignal;
    await expect(
      decodeUtf8Cooperatively(
        new TextEncoder().encode(largeText),
        abortAfterYield,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('consumes synchronous and asynchronous cooperative steps with cancellation checks', async () => {
    function* steps(): Generator<boolean, string, void> {
      yield false;
      yield true;
      return 'done';
    }
    expect(consumeCooperativeStepsSync(steps())).toBe('done');
    await expect(consumeCooperativeStepsAsync(steps())).resolves.toBe('done');

    const reason = new Error('cancelled');
    await expect(
      consumeCooperativeStepsAsync(steps(), {
        aborted: true,
        reason,
      } as AbortSignal),
    ).rejects.toBe(reason);
    await expect(
      consumeCooperativeStepsAsync(
        steps(),
        { aborted: true } as AbortSignal,
        'custom message',
      ),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'custom message' });

    let checks = 0;
    const abortAfterYield = {
      get aborted() {
        checks += 1;
        return checks >= 3;
      },
    } as AbortSignal;
    function* yieldingSteps(): Generator<boolean, number, void> {
      yield true;
      return 7;
    }
    await expect(consumeCooperativeStepsAsync(yieldingSteps(), abortAfterYield))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('UTF-8 string comparison coverage', () => {
  test('compares ASCII, multibyte code points, prefixes, and malformed surrogates', () => {
    expect(compareUtf8Strings('same', 'same')).toBe(0);
    expect(compareUtf8Strings('a', 'b')).toBe(-1);
    expect(compareUtf8Strings('b', 'a')).toBe(1);
    expect(compareUtf8Strings('a', 'ab')).toBe(-1);
    expect(compareUtf8Strings('ab', 'a')).toBe(1);
    expect(compareUtf8Strings('aé', 'aê')).toBe(-1);
    expect(compareUtf8Strings('aê', 'aé')).toBe(1);
    expect(compareUtf8Strings('é', 'z')).toBe(1);
    expect(compareUtf8Strings('z', 'é')).toBe(-1);
    expect(compareUtf8Strings('💩', '💩')).toBe(0);
    expect(compareUtf8Strings('😀', '\uE000')).toBe(1);
    expect(compareUtf8Strings('\uE000', '😀')).toBe(-1);
    expect(compareUtf8Strings('😀x', '😀')).toBe(1);
    expect(compareUtf8Strings('😀', '😀x')).toBe(-1);
    expect(compareUtf8Strings('\uD800', '\uFFFD')).toBe(0);
    expect(compareUtf8Strings('\uDC00', '\uFFFD')).toBe(0);
  });
});
