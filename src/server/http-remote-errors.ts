import { OtlpHttpError } from '../error-definitions.js';
export { RemoteWriteHttpError } from '../error-definitions.js';

export { RemoteReadHttpError } from '../error-definitions.js';

export { OtlpHttpError } from '../error-definitions.js';

export class OtlpPayloadTooLargeError extends OtlpHttpError {
  constructor(message: string) {
    super(413, message);
    this.name = 'OtlpPayloadTooLargeError';
  }
}
