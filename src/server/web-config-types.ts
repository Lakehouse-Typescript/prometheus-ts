export type ClientAuthType =
  | 'NoClientCert'
  | 'RequestClientCert'
  | 'RequireAnyClientCert'
  | 'VerifyClientCertIfGiven'
  | 'RequireAndVerifyClientCert';

export type PrometheusWebConfig = Readonly<{
  tlsEnabled: boolean;
  clientAuthType: ClientAuthType;
  clientAllowedSans: readonly string[];
  http2: boolean;
  headers: Readonly<Record<string, string>>;
  basicAuthUsers: Readonly<Record<string, string>>;
  rateLimit: Readonly<{ intervalMs: number; burst: number }>;
}>;
