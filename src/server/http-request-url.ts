import { HttpBadRequestError } from './http-errors.js';

export function parseRequestUrl(target: string | undefined): URL {
  const value = target ?? '/';
  try {
    const address = value.startsWith('/') ? `http://localhost${value}` : value;
    return new URL(address, 'http://localhost');
  } catch (error) {
    throw new HttpBadRequestError('Invalid request URL', { cause: error });
  }
}
