import type { Headers, Response } from 'undici';

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export function redirectLocation(status: number, headers: Headers, followRedirects: boolean): string | undefined {
  if (!followRedirects || !redirectStatuses.has(status)) {
    return undefined;
  }
  return headers.get('location') ?? undefined;
}

export function redirectChangesToGet(status: number, method: string): boolean {
  return (status === 301 || status === 302 || status === 303) && method !== 'GET' && method !== 'HEAD';
}

export async function resolveRedirectTarget(response: Response, currentUrl: URL, location: string): Promise<URL> {
  const next = new URL(location, currentUrl);
  if ((next.protocol !== 'http:' && next.protocol !== 'https:') || next.username || next.password) {
    await response.body?.cancel().catch(() => undefined);
    throw new TypeError('HTTP redirects must use HTTP or HTTPS without URL credentials');
  }
  await response.body?.cancel().catch(() => undefined);
  return next;
}
