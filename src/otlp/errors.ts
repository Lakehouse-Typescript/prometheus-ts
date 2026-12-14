export class OtlpRequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OtlpRequestError';
  }
}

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
