import { performance } from 'node:perf_hooks';
import type { SecureContextOptions } from 'node:tls';
import type { PrometheusWebServerTlsOptions } from './web-config.js';

export function parseBasicCredentials(header: string | undefined): Readonly<{ username: string; password: string }> | undefined {
  if (!header || header.length > 16_384) {return undefined;}
  const match = header.match(/^Basic\s+([A-Za-z0-9+/]+={0,2})$/iu);
  const token = match?.[1];
  if (!token) {return undefined;}
  const bytes = Buffer.from(token, 'base64');
  if (bytes.toString('base64').replace(/=+$/u, '') !== token.replace(/=+$/u, '')) {return undefined;}
  const separator = bytes.indexOf(0x3a);
  if (separator <= 0) {return undefined;}
  return Object.freeze({
    username: bytes.subarray(0, separator).toString('utf8'),
    password: bytes.subarray(separator + 1).toString('utf8'),
  });
}

export function secureContextOptions(options: PrometheusWebServerTlsOptions): SecureContextOptions {
  const { requestCert: _requestCert, rejectUnauthorized: _rejectUnauthorized, ...secureOptions } = options;
  return secureOptions;
}

export function tlsOptionsEqual(
  previous: PrometheusWebServerTlsOptions | undefined,
  next: PrometheusWebServerTlsOptions | undefined,
): boolean {
  if (previous === next) {return true;}
  if (!previous || !next) {return false;}
  const previousValues = previous as unknown as Readonly<Record<string, unknown>>;
  const nextValues = next as unknown as Readonly<Record<string, unknown>>;
  const keys = new Set([...Object.keys(previousValues), ...Object.keys(nextValues)]);
  return [...keys].every((key) => {
    const previousValue = previousValues[key];
    const nextValue = nextValues[key];
    if (Buffer.isBuffer(previousValue) || Buffer.isBuffer(nextValue)) {
      return Buffer.isBuffer(previousValue) && Buffer.isBuffer(nextValue) && previousValue.equals(nextValue);
    }
    return previousValue === nextValue;
  });
}

export class WebRequestRateLimiter {
  private intervalMs = 0;
  private burst = 0;
  private tokens = 0;
  private lastRefillAt = performance.now();

  update(intervalMs: number, burst: number): void {
    this.refill();
    if (intervalMs === this.intervalMs && burst === this.burst) {return;}
    if (intervalMs > 0) {this.tokens = this.intervalMs === 0 ? burst : Math.min(this.tokens, burst);}
    this.intervalMs = intervalMs;
    this.burst = burst;
    this.tokens = Math.min(this.tokens, burst);
    this.lastRefillAt = performance.now();
  }

  allow(): boolean {
    this.refill();
    if (this.intervalMs === 0) {return true;}
    if (this.tokens < 1) {return false;}
    this.tokens -= 1;
    return true;
  }

  retryAfterSeconds(): number {
    this.refill();
    return Math.max(1, Math.ceil(((1 - this.tokens) * this.intervalMs) / 1_000));
  }

  private refill(): void {
    const now = performance.now();
    if (this.intervalMs > 0) {
      this.tokens = Math.min(this.burst, this.tokens + (now - this.lastRefillAt) / this.intervalMs);
    }
    this.lastRefillAt = now;
  }
}

