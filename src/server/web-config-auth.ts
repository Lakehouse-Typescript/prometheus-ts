import { createHash } from 'node:crypto';
import { compare, truncates } from 'bcryptjs';
import type { PrometheusWebConfig } from './web-config-types.js';

const dummyBcryptHash =
  '$2y$10$QOauhQNbBCuQDKes6eFzPeMqBSjb7Mr5DUmpZ/VcEd00UAV/LDeSi';

export type WebBasicAuthCredentials = Readonly<{
  username: string;
  password: string;
}>;

const authCache = new Map<
  string,
  Readonly<{ authorized: boolean; expiresAt: number }>
>();
const pendingAuth = new Map<string, Promise<boolean>>();
let bcryptQueue: Promise<void> = Promise.resolve();

function basicAuthCacheKey(
  credentials: WebBasicAuthCredentials,
  hash: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([credentials.username, hash, credentials.password]))
    .digest('hex');
}

export function hasCachedBasicAuthorization(
  credentials: WebBasicAuthCredentials | undefined,
  users: Readonly<Record<string, string>>,
): boolean {
  if (!credentials || !Object.hasOwn(users, credentials.username)) {
    return false;
  }
  const cached = authCache.get(
    basicAuthCacheKey(credentials, users[credentials.username]!),
  );
  return cached?.authorized === true && cached.expiresAt > Date.now();
}

export function hasPendingBasicAuthorization(
  credentials: WebBasicAuthCredentials | undefined,
  users: Readonly<Record<string, string>>,
): boolean {
  return credentials !== undefined && Object.hasOwn(users, credentials.username)
    && pendingAuth.has(basicAuthCacheKey(credentials,
      users[credentials.username]!));
}

async function compareBcrypt(password: string, hash: string): Promise<boolean> {
  const previous = bcryptQueue;
  let release!: () => void;
  bcryptQueue = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  await previous;
  try {
    return await compare(password, hash);
  } finally {
    release();
  }
}

export async function authorizeBasicCredentials(
  credentials: WebBasicAuthCredentials | undefined,
  users: Readonly<Record<string, string>>,
): Promise<boolean> {
  if (Object.keys(users).length === 0) {
    return true;
  }
  if (!credentials) {
    return false;
  }
  const hash = users[credentials.username] ?? dummyBcryptHash;
  const cacheKey = basicAuthCacheKey(credentials, hash);
  const now = Date.now();
  const cached = authCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    authCache.delete(cacheKey);
    authCache.set(cacheKey, cached);
    return cached.authorized && Object.hasOwn(users, credentials.username);
  }
  if (cached) {
    authCache.delete(cacheKey);
  }
  const pending = pendingAuth.get(cacheKey);
  if (pending) {return pending;}
  const check = (async (): Promise<boolean> => {
    const matches = await compareBcrypt(credentials.password, hash).catch(
      () => false,
    );
    const authorized = matches && !truncates(credentials.password)
      && Object.hasOwn(users, credentials.username);
    authCache.set(cacheKey, Object.freeze({ authorized,
      expiresAt: Date.now() + 30_000 }));
    while (authCache.size > 2_048) {
      const oldest = authCache.keys().next().value;
      authCache.delete(oldest!);
    }
    return authorized;
  })();
  pendingAuth.set(cacheKey, check);
  try {
    return await check;
  } finally {
    pendingAuth.delete(cacheKey);
  }
}

export function clientCertificateAllowed(
  config: PrometheusWebConfig,
  certificate:
    | Readonly<{
        raw?: Buffer;
        subjectaltname?: string;
      }>
    | null
    | undefined,
  authorized: boolean,
): boolean {
  const hasCertificate = certificate?.raw !== undefined;
  switch (config.clientAuthType) {
    case 'NoClientCert':
      if (config.clientAllowedSans.length === 0) {
        return true;
      }
      break;
    case 'RequestClientCert':
      if (!hasCertificate) {
        return true;
      }
      break;
    case 'RequireAnyClientCert':
      if (!hasCertificate) {
        return false;
      }
      break;
    case 'VerifyClientCertIfGiven':
      if (!hasCertificate) {
        return true;
      }
      if (!authorized) {
        return false;
      }
      break;
    case 'RequireAndVerifyClientCert':
      if (!hasCertificate || !authorized) {
        return false;
      }
      break;
  }
  if (!hasCertificate && config.clientAllowedSans.length > 0) {
    return false;
  }
  if (config.clientAllowedSans.length === 0) {
    return true;
  }
  const sans = new Set(
    (certificate?.subjectaltname ?? '')
      .split(/,\s*/u)
      .map((value) => value.replace(/^[^:]+:/u, '').trim())
      .filter(Boolean),
  );
  return config.clientAllowedSans.some((allowed) => sans.has(allowed));
}
