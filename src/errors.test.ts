/**
 * The Google → typed-error taxonomy is the piece a Graph-shaped port gets
 * wrong (see findings:gmail-tool-event-plane-invariants), so it is pinned
 * here reason by reason.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ConnectionUnauthorizedError,
  FileTooLargeError,
  NotFoundError,
  ProviderRateLimitedError,
  ProviderUnavailableError,
  ValidationError,
  mapGoogleError,
  retryAfterSeconds,
  toDriveToolError,
} from './errors.js';

/** Build a fake Headers-like carrier for Retry-After. */
function headersWith(retryAfter?: string) {
  return { get: (name: string) => (name === 'Retry-After' ? (retryAfter ?? null) : null) };
}

describe('mapGoogleError', () => {
  it('maps 429 to provider_rate_limited with the Retry-After delay', () => {
    const err = mapGoogleError({ statusCode: 429, headers: headersWith('30') });
    expect(err).toBeInstanceOf(ProviderRateLimitedError);
    expect((err as ProviderRateLimitedError).retryAfterSeconds).toBe(30);
  });

  it('maps quota-reason 403s to provider_rate_limited, not a dead grant', () => {
    for (const reason of ['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded', 'quotaExceeded']) {
      expect(mapGoogleError({ statusCode: 403, reason })).toBeInstanceOf(ProviderRateLimitedError);
    }
  });

  it('maps auth-class 401/403 to connection_unauthorized', () => {
    expect(mapGoogleError({ statusCode: 401 })).toBeInstanceOf(ConnectionUnauthorizedError);
    for (const reason of ['authError', 'insufficientPermissions', 'accountDeleted', 'accountDisabled', 'domainPolicy']) {
      expect(mapGoogleError({ statusCode: 403, reason })).toBeInstanceOf(ConnectionUnauthorizedError);
    }
  });

  it('keeps other 403s transient — a per-file ACL denial must never brick the connection', () => {
    expect(mapGoogleError({ statusCode: 403, reason: 'exportSizeLimitExceeded' })).toBeInstanceOf(ProviderUnavailableError);
    expect(mapGoogleError({ statusCode: 403 })).toBeInstanceOf(ProviderUnavailableError);
  });

  it('maps 404 and 410 to not_found with the resource hint', () => {
    for (const statusCode of [404, 410]) {
      const err = mapGoogleError({ statusCode }, { resource: 'file', id: 'f-9' });
      expect(err).toBeInstanceOf(NotFoundError);
      expect((err as NotFoundError).resource).toBe('file');
      expect((err as NotFoundError).id).toBe('f-9');
    }
  });

  it('maps 400 to validation_error carrying the provider message', () => {
    const err = mapGoogleError({ statusCode: 400, message: 'Invalid query' });
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain('Invalid query');
  });

  it('defaults unknown failures to provider_unavailable — transient, never fake success', () => {
    expect(mapGoogleError(new Error('socket hang up'))).toBeInstanceOf(ProviderUnavailableError);
    expect(mapGoogleError(undefined)).toBeInstanceOf(ProviderUnavailableError);
  });

  it('passes an already-typed error through unchanged', () => {
    const original = new FileTooLargeError(1000, 2000);
    expect(mapGoogleError(original)).toBe(original);
  });
});

describe('retryAfterSeconds', () => {
  it('parses delta-seconds', () => {
    expect(retryAfterSeconds(headersWith('12'), 5)).toBe(12);
  });

  it('parses an HTTP-date in the future', () => {
    const date = new Date(Date.now() + 90_000).toUTCString();
    const parsed = retryAfterSeconds(headersWith(date), 5);
    expect(parsed).toBeGreaterThan(80);
    expect(parsed).toBeLessThanOrEqual(91);
  });

  it('falls back on absent or garbage values', () => {
    expect(retryAfterSeconds(headersWith(), 5)).toBe(5);
    expect(retryAfterSeconds(headersWith('soon'), 5)).toBe(5);
    expect(retryAfterSeconds(undefined, 7)).toBe(7);
  });
});

describe('toDriveToolError', () => {
  it('flattens a zod failure to the field/reason contract', () => {
    const schema = z.object({ title: z.string().min(1) });
    let zodErr: unknown;
    try {
      schema.parse({ title: 42 });
    } catch (err) {
      zodErr = err;
    }
    const mapped = toDriveToolError(zodErr);
    expect(mapped).toBeInstanceOf(ValidationError);
    expect((mapped as ValidationError).field).toBe('title');
  });

  it('serializes file_too_large with both byte counts', () => {
    const body = new FileTooLargeError(2_000_000, 3_141_592).toBody();
    expect(body).toMatchObject({ error: 'file_too_large', limitBytes: 2_000_000, actualBytes: 3_141_592 });
  });
});
