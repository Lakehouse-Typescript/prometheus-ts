export class RemoteWriteHttpError extends Error {
  constructor(readonly statusCode: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RemoteWriteHttpError';
  }
}

export class RemoteReadHttpError extends Error {
  constructor(readonly statusCode: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RemoteReadHttpError';
  }
}

export class OtlpHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'OtlpHttpError';
  }
}

export class OtlpPayloadTooLargeError extends OtlpHttpError {
  constructor(message: string) {
    super(413, message);
    this.name = 'OtlpPayloadTooLargeError';
  }
}
