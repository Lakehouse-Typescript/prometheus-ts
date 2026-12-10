export type OciRegion = Readonly<{
  regionId: string;
  realm: Readonly<{ secondLevelDomain: string }>;
}>;

export type OciAuthenticationProvider = Readonly<{
  getRegion(): OciRegion;
  getTenantId?(): string;
  closeProvider?(): void;
}>;

export type OciSigningRequest = Readonly<{
  method: string;
  uri: string;
  headers: object;
}>;

export type OciRequestSigner = Readonly<{
  signHttpRequest(request: OciSigningRequest): Promise<void>;
}>;

export type OciCommonSdk = Readonly<{
  Region: Readonly<{ fromRegionId(regionId: string): OciRegion }>;
  InstancePrincipalsAuthenticationDetailsProviderBuilder: new () => Readonly<{
    tenancyId: string;
    build(): Promise<OciAuthenticationProvider>;
  }>;
  SimpleAuthenticationDetailsProvider: new (
    tenancy: string,
    user: string,
    fingerprint: string,
    privateKey: string,
    passphrase: string | null,
    region: OciRegion,
  ) => OciAuthenticationProvider;
  DefaultRequestSigner: new (provider: OciAuthenticationProvider) => OciRequestSigner;
}>;
