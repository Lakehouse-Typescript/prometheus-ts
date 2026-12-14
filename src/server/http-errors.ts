import { parseDuration, parseTimestamp } from '../util/duration.js';

export class HttpBadRequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HttpBadRequestError';
  }
}

export function badRequest(message: string): HttpBadRequestError {
  return new HttpBadRequestError(message);
}

export function parseHttpInput<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof HttpBadRequestError) {throw error;}
    if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) {
      throw new HttpBadRequestError(error.message, { cause: error });
    }
    throw error;
  }
}

export function parseHttpTimestamp(input: string, fallback?: number): number {
  return parseHttpInput(() => (
    fallback === undefined ? parseTimestamp(input) : parseTimestamp(input, fallback)
  ));
}

export function parseHttpDuration(input: string): number {
  return parseHttpInput(() => parseDuration(input));
}
