/**
 * Environment configuration, validated once at import time.
 *
 * Posture (mirrors the other capability tools): fail LOUD at boot in
 * production for anything the service cannot safely run without; degrade
 * gracefully in development. Google OAuth credentials are the one deliberate
 * exception — without them the HTTP surface still boots and every
 * provider-touching call returns a typed error, so a half-configured deploy
 * is observable instead of dead.
 */
import 'dotenv/config';

/** True when NODE_ENV is production. */
export const isProduction = process.env.NODE_ENV === 'production';

/** True under vitest (NODE_ENV=test pinned by vitest.config.ts). */
export const isTest = process.env.NODE_ENV === 'test';

/** Read an env var, trimmed; empty string counts as unset. */
function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v === '' ? undefined : v;
}

/** Read a required-in-production env var; throws at boot when missing there. */
function required(name: string): string | undefined {
  const v = env(name);
  if (!v && isProduction) {
    throw new Error(`${name} is required in production — refusing to start`);
  }
  return v;
}

/** Read a positive-integer env var with a default. */
function intEnv(name: string, fallback: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer — refusing to start`);
  }
  return n;
}

export const config = {
  port: Number(env('PORT') ?? 8080),

  /** The tool's OWN Postgres URL (encrypted tokens, idempotency ledger).
   *  Required in production — a DB-less boot would pass /healthz while every
   *  token/idempotency path fails at runtime. */
  databaseUrl: required('DATABASE_URL'),

  /** Bearer token gating /ops/* and /connections*. Required in production. */
  toolToken: required('GOOGLE_DRIVE_TOOL_TOKEN'),

  /** 32-byte hex key for AES-256-GCM refresh-token encryption at rest. */
  tokenEncryptionKey: required('TOKEN_ENCRYPTION_KEY'),

  /** Google OAuth client credentials. Optional at boot — see module JSDoc. */
  googleClientId: env('GOOGLE_CLIENT_ID'),
  googleClientSecret: env('GOOGLE_CLIENT_SECRET'),

  /** Byte ceiling for export-file responses (text leaving as JSON). Provider
   *  output above this answers a typed file_too_large — never truncated. */
  exportMaxBytes: intEnv('EXPORT_MAX_BYTES', 2_000_000),

  /** Byte ceiling for download-file responses (base64-delivered binaries). */
  downloadMaxBytes: intEnv('DOWNLOAD_MAX_BYTES', 10_000_000),

  maxBodySize: env('MAX_BODY_SIZE') ?? '2mb',
} as const;

// Key-shape check runs at boot, not first use — a bad key must not surface
// as a decrypt failure mid-request.
if (config.tokenEncryptionKey && !/^[0-9a-fA-F]{64}$/.test(config.tokenEncryptionKey)) {
  throw new Error('TOKEN_ENCRYPTION_KEY must be 64 hex chars (32 bytes) — refusing to start');
}
