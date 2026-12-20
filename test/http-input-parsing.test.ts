import { describe, expect, test } from 'vitest';
import {
  badRequest,
  HttpBadRequestError,
  parseHttpDuration,
  parseHttpInput,
  parseHttpTimestamp,
} from '../src/server/http-errors.js';

describe('HTTP input parsing', () => {
  test('preserves explicit bad requests and unexpected failures', () => {
    const invalid = badRequest('missing parameter');
    const unexpected = new Error('unexpected failure');
    expect(() => parseHttpInput(() => {throw invalid;})).toThrow(invalid);
    expect(() => parseHttpInput(() => {throw unexpected;})).toThrow(unexpected);
  });

  test.each([TypeError, RangeError, SyntaxError])(
    'preserves the cause when converting %s to a bad request', (errorType) => {
      const cause = new errorType('invalid input');
      try {
        parseHttpInput(() => {throw cause;});
        throw new Error('Expected input parsing to fail');
      } catch (error) {
        expect(error).toBeInstanceOf(HttpBadRequestError);
        expect(error).toMatchObject({ message: 'invalid input', cause });
      }
    },
  );

  test('parses timestamps and durations with consistent error types', () => {
    expect(parseHttpTimestamp('', 123)).toBe(123);
    expect(parseHttpTimestamp('1.25')).toBe(1_250);
    expect(parseHttpDuration('1m30s')).toBe(90_000);
    expect(() => parseHttpTimestamp('invalid')).toThrow(HttpBadRequestError);
    expect(() => parseHttpDuration('invalid')).toThrow(HttpBadRequestError);
  });
});
