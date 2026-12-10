export type GoogleApiClient = Readonly<{
  request<T>(options: Readonly<{
    url: string;
    method: string;
    timeout: number;
    signal: AbortSignal;
    headers: Readonly<Record<string, string>>;
  }>): Promise<Readonly<{ status: number; data: T }>>;
}>;

export type GoogleAuth = Readonly<{ getClient(): Promise<GoogleApiClient> }>;
export type GoogleAuthSdk = Readonly<{
  GoogleAuth: new (options: Readonly<{ scopes: readonly string[] }>) => GoogleAuth;
}>;
