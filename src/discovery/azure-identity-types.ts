export type AzureToken = Readonly<{ token: string; expiresOnTimestamp: number }>;
export type TokenCredential = Readonly<{
  getToken(scope: string, options?: Readonly<{ abortSignal?: AbortSignal }>): Promise<AzureToken | null>;
}>;

export type AzureIdentitySdk = Readonly<{
  AzureAuthorityHosts: Readonly<{
    AzureChina: string;
    AzurePublicCloud: string;
    AzureGovernment: string;
  }>;
  ClientSecretCredential: new (
    tenantId: string,
    clientId: string,
    clientSecret: string,
    options: Readonly<{ authorityHost: string }>,
  ) => TokenCredential;
  ManagedIdentityCredential: new (options?: Readonly<{ clientId?: string }>) => TokenCredential;
  DefaultAzureCredential: new (options: Readonly<{ authorityHost: string; tenantId?: string }>) => TokenCredential;
  WorkloadIdentityCredential: new (options: Readonly<{ authorityHost: string }>) => TokenCredential;
}>;
