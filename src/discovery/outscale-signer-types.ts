export type OutscaleSigningRequest = Readonly<{
  protocol: string;
  hostname: string;
  port?: number;
  method: string;
  path: string;
  headers: Readonly<Record<string, string>>;
  body: string;
}>;

export type OutscaleSignatureV4 = Readonly<{
  sign(request: OutscaleSigningRequest): Promise<Readonly<{
    headers: Readonly<Record<string, string | undefined>>;
  }>>;
}>;

export type Sha256 = Readonly<{
  update(data: Uint8Array): void;
  digest(): Promise<Uint8Array>;
}>;

export type OutscaleHashSdk = Readonly<{ Hash: new (algorithm: string) => Sha256 }>;
export type OutscaleSignatureSdk = Readonly<{
  SignatureV4: new (options: Readonly<{
    service: string;
    region: string;
    credentials: Readonly<{ accessKeyId: string; secretAccessKey: string }>;
    sha256: new () => Sha256;
  }>) => OutscaleSignatureV4;
}>;
