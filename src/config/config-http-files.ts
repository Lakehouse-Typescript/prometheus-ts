import { resolve } from 'node:path';
import type {
  HttpClientConfig,
  HttpTlsConfig,
} from './config-runtime-types.js';

function resolveTlsFiles(
  config: HttpTlsConfig,
  directory: string,
): HttpTlsConfig {
  return Object.freeze({
    ...config,
    ...(config.caFile === undefined
      ? {}
      : { caFile: resolve(directory, config.caFile) }),
    ...(config.certFile === undefined
      ? {}
      : { certFile: resolve(directory, config.certFile) }),
    ...(config.keyFile === undefined
      ? {}
      : { keyFile: resolve(directory, config.keyFile) }),
  });
}

export function resolveHttpClientFiles(
  config: HttpClientConfig,
  directory: string,
): HttpClientConfig {
  const basic = config.basicAuth;
  const authorization = config.authorization;
  const oauth = config.oauth2;
  return Object.freeze({
    ...config,
    ...(basic === undefined
      ? {}
      : {
          basicAuth: Object.freeze({
            ...basic,
            ...(basic.usernameFile === undefined
              ? {}
              : { usernameFile: resolve(directory, basic.usernameFile) }),
            ...(basic.passwordFile === undefined
              ? {}
              : { passwordFile: resolve(directory, basic.passwordFile) }),
          }),
        }),
    ...(authorization === undefined
      ? {}
      : {
          authorization: Object.freeze({
            ...authorization,
            ...(authorization.credentialsFile === undefined
              ? {}
              : {
                  credentialsFile: resolve(
                    directory,
                    authorization.credentialsFile,
                  ),
                }),
          }),
        }),
    ...(config.bearerTokenFile === undefined
      ? {}
      : { bearerTokenFile: resolve(directory, config.bearerTokenFile) }),
    ...(config.tlsConfig === undefined
      ? {}
      : { tlsConfig: resolveTlsFiles(config.tlsConfig, directory) }),
    ...(oauth === undefined
      ? {}
      : {
          oauth2: Object.freeze({
            ...oauth,
            ...(oauth.clientSecretFile === undefined
              ? {}
              : {
                  clientSecretFile: resolve(directory, oauth.clientSecretFile),
                }),
            ...(oauth.clientCertificateKeyFile === undefined
              ? {}
              : {
                  clientCertificateKeyFile: resolve(
                    directory,
                    oauth.clientCertificateKeyFile,
                  ),
                }),
            ...(oauth.tlsConfig === undefined
              ? {}
              : { tlsConfig: resolveTlsFiles(oauth.tlsConfig, directory) }),
          }),
        }),
    httpHeaders: Object.freeze(
      Object.fromEntries(
        Object.entries(config.httpHeaders).map(([name, header]) => [
          name,
          Object.freeze({
            ...header,
            files: Object.freeze(
              header.files.map((file) => resolve(directory, file)),
            ),
          }),
        ]),
      ),
    ),
  });
}
