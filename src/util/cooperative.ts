import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

export type CooperativeSteps<Result> = Generator<boolean, Result, void>;

export type CooperativeTextInput = string | readonly string[];

export async function* scanTextLinesAsync(
  input: AsyncIterable<string | Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let pending = '';
  let lines = 0;
  const checkCancelled = (): void => { signal?.throwIfAborted(); };
  const processChunk = function* (chunk: string): Generator<string> {
    let start = 0;
    for (let index = chunk.indexOf('\n'); index !== -1;
      index = chunk.indexOf('\n', start)) {
      yield pending + chunk.slice(start, index);
      pending = '';
      start = index + 1;
    }
    pending += chunk.slice(start);
  };
  checkCancelled();
  for await (const chunk of input) {
    checkCancelled();
    const decoded = typeof chunk === 'string'
      ? decoder.decode() + chunk
      : decoder.decode(chunk, { stream: true });
    for (const line of processChunk(decoded)) {
      yield line;
      if (++lines % 1_024 === 0) { await yieldToEventLoop(); checkCancelled(); }
    }
  }
  for (const line of processChunk(decoder.decode())) {
    yield line;
    if (++lines % 1_024 === 0) { await yieldToEventLoop(); checkCancelled(); }
  }
  checkCancelled();
  yield pending;
}

export function* scanTextLines(text: CooperativeTextInput): Generator<string | undefined, number, void> {
  const chunks = typeof text === 'string' ? [text] : text;
  let pending = '';
  let processedCharacters = 0;
  let processedLines = 0;
  let nextCharacterCheckpoint = 65_536;
  let lastCharacter = -1;
  for (const chunk of chunks) {
    let start = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      if (processedCharacters === nextCharacterCheckpoint) {
        yield undefined;
        nextCharacterCheckpoint += 65_536;
      }
      const character = chunk.charCodeAt(index);
      processedCharacters += 1;
      lastCharacter = character;
      if (character !== 0x0a) {continue;}
      yield pending + chunk.slice(start, index);
      pending = '';
      start = index + 1;
      processedLines += 1;
      if (processedLines % 1_024 === 0) {yield undefined;}
    }
    pending += chunk.slice(start);
  }
  if (pending.length > 0 || processedCharacters === 0 || lastCharacter === 0x0a) {
    yield pending;
    processedLines += 1;
    if (processedLines % 1_024 === 0) {yield undefined;}
  }
  return processedLines;
}

export async function decodeUtf8Cooperatively(bytes: Uint8Array, signal?: AbortSignal): Promise<readonly string[]> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks: string[] = [];
  const chunkSize = 64 * 1_024;
  const yieldInterval = 1_024 * 1_024;
  let lastYieldedByteOffset = 0;
  const checkCancelled = (): void => {
    if (signal?.aborted) {throw signal.reason ?? new DOMException('UTF-8 decoding was cancelled', 'AbortError');}
  };
  checkCancelled();
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.byteLength);
    chunks.push(decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.byteLength }));
    if (end - lastYieldedByteOffset >= yieldInterval) {
      checkCancelled();
      await yieldToEventLoop();
      checkCancelled();
      lastYieldedByteOffset = end;
    }
  }
  if (bytes.byteLength === 0) {chunks.push(decoder.decode());}
  checkCancelled();
  return Object.freeze(chunks);
}

export function consumeCooperativeStepsSync<Result>(steps: CooperativeSteps<Result>): Result {
  let current = steps.next();
  while (!current.done) {current = steps.next();}
  return current.value;
}

export async function consumeCooperativeStepsAsync<Result>(
  steps: CooperativeSteps<Result>,
  signal?: AbortSignal,
  cancellationMessage = 'Operation was cancelled',
): Promise<Result> {
  const checkCancelled = (): void => {
    if (signal?.aborted) {throw signal.reason ?? new DOMException(cancellationMessage, 'AbortError');}
  };
  checkCancelled();
  let current = steps.next();
  while (!current.done) {
    if (current.value) {
      checkCancelled();
      await yieldToEventLoop();
      checkCancelled();
    }
    current = steps.next();
  }
  checkCancelled();
  return current.value;
}
