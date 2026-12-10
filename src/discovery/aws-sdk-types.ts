import type { AwsRequestHandler, AwsCredentialValue } from './aws.js';

export type AwsSdkClientOptions = Readonly<{
  region: string;
  credentials: AwsCredentialValue;
  requestHandler: AwsRequestHandler;
  endpoint?: string;
}>;

export type AwsSdkClient = Readonly<{
  send<T>(command: object, options?: Readonly<{ abortSignal?: AbortSignal }>): Promise<T>;
  destroy(): void;
}>;

export type AwsSdkCommandConstructor = new (input: object) => object;

export type AwsSdkServiceModule<ClientName extends string, Commands extends string> =
  Readonly<Record<ClientName, (new (options: AwsSdkClientOptions) => AwsSdkClient)>>
  & Readonly<Record<Commands, AwsSdkCommandConstructor>>;
