import { expect, test } from 'vitest';
import {
  concatBuffersCooperatively,
  crc32c,
  crc32cAsync,
  encodeBytesField,
  encodeBytesFieldAsync,
  encodeSnappyLiteralBlock,
  encodeSnappyLiteralBlockAsync,
} from '../src/remote/read-wire.js';

test('copies and checksums large remote read payloads cooperatively', async () => {
  const bytes = Buffer.alloc(2 * 1_048_576 + 17);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = index & 0xff;
  }
  let checks = 0;
  const context = { checkTimeout: () => {checks += 1;} };

  expect(crc32c(Buffer.from('123456789'))).toBe(0xe3069283);
  expect(await crc32cAsync(bytes, context)).toBe(crc32c(bytes));
  expect(await concatBuffersCooperatively([
    Buffer.alloc(0), bytes.subarray(0, 100), bytes.subarray(100),
  ], context)).toEqual(bytes);
  expect(await encodeBytesFieldAsync(4, bytes, context))
    .toEqual(encodeBytesField(4, bytes));
  expect(await encodeSnappyLiteralBlockAsync(bytes, context))
    .toEqual(encodeSnappyLiteralBlock(bytes));
  expect(checks).toBeGreaterThan(6);
});

test('checks for timeouts after yielding during remote wire operations', async () => {
  const bytes = Buffer.alloc(1_048_577, 7);
  for (const operation of [
    (checkTimeout: () => void) => crc32cAsync(bytes, { checkTimeout }),
    (checkTimeout: () => void) =>
      concatBuffersCooperatively([bytes], { checkTimeout }),
    (checkTimeout: () => void) =>
      encodeBytesFieldAsync(1, bytes, { checkTimeout }),
    (checkTimeout: () => void) =>
      encodeSnappyLiteralBlockAsync(bytes, { checkTimeout }),
  ]) {
    const timeout = new Error('Query timed out');
    let expired = false;
    setImmediate(() => {expired = true;});
    await expect(operation(() => {if (expired) {throw timeout;}}))
      .rejects.toBe(timeout);
  }
});
