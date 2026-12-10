export class ExpositionParseError extends Error {
  constructor(message: string, readonly line: number) {
    super(`Line ${line}: ${message}`);
    this.name = 'ExpositionParseError';
  }
}
