export type AuthInput = Readonly<{
  identityEndpoint: string;
  username?: string;
  userId?: string;
  password?: string;
  projectName?: string;
  projectId?: string;
  domainName?: string;
  domainId?: string;
  applicationCredentialName?: string;
  applicationCredentialId?: string;
  applicationCredentialSecret?: string;
}>;
