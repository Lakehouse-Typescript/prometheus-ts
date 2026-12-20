import { OtlpRequestError } from '../error-definitions.js';
export { OtlpRequestError } from '../error-definitions.js';

export function parseOtlpInput<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof OtlpRequestError) {throw error;}
    if (
      error instanceof SyntaxError
      || error instanceof TypeError
      || error instanceof RangeError
    ) {
      throw new OtlpRequestError(error.message, { cause: error });
    }
    throw error;
  }
}
