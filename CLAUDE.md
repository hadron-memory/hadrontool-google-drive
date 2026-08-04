# Agent dev guide — hadrontool-google-drive

Google Drive capability tool on the `hadrontool-google-cal` template: stateful,
internal-only, no event plane. Plan + decisions: hadron-server#749; pattern:
`hrn:node:hadronmemory.com:dev:capability-tool-pattern`.

## Invariants (do not break)

- **Hadron-blind boundary** (`cor:int:030:01`): no platform data, no platform
  API calls, no agent names in `src/`. hadron-server authorizes BEFORE calling
  here; this tool never re-implements authorization.
- **Operation names are the platform drive contract** — `list-files`,
  `search-files`, `get-file`, `export-file`, `download-file`, `create-doc`.
  A future ms-drive sibling implements the same names; renaming one is a
  cross-repo contract change (core `emailOperationScopes.ts` maps the reads).
- **`create-doc` creates NEW files only** (product decision 2026-07-20, and
  `drive.file` enforces it) — never add an edit/update operation without a
  deliberate product decision in core first.
- **Size ceilings answer typed `file_too_large`** — never truncate silently.
- **Error codes are public API** (passed verbatim to GraphQL/MCP): never change
  an existing code's meaning; extend the catalog instead.
- **Refresh-token rotation persists on success AND failure** (withToken tags
  thrown errors with `newRefreshToken`; `withConnection` persists both paths).
- The 403 taxonomy in `src/errors.ts` follows the gmail findings: quota
  reasons → `provider_rate_limited`, auth reasons → `connection_unauthorized`,
  anything else stays TRANSIENT (a per-file ACL denial must never mark the
  connection ERROR).

## Commands

```bash
npm run typecheck          # prisma generate + tsc --noEmit
npm test                   # vitest against hadrontool_google_drive_test
npm run db:test-setup      # prisma db push to the test DB (after schema edits)
npm run dev                # tsx watch, .env-configured
```

Prisma 7 (engine-less, pg driver adapter): the CLI reads the DB URL from
`prisma.config.ts`; the runtime client from `src/db.ts`. Generated client
lands in `src/generated/` (gitignored) — run `npm run generate` after pulling
schema changes.

## Env

`GOOGLE_DRIVE_TOOL_TOKEN`, `DATABASE_URL`, `TOKEN_ENCRYPTION_KEY` (64 hex) are
required in production (fail-loud boot). `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`
are optional — the tool boots STAGED and answers `provider_not_configured`
until they're set. `EXPORT_MAX_BYTES` (2 MB) / `DOWNLOAD_MAX_BYTES` (10 MB)
tune the size ceilings. See `.env.example`.

The Google OAuth client is the dedicated DRIVE client (restricted scope
`drive.readonly` ⇒ CASA verification; Testing status = 100-user cap + 7-day
refresh tokens). Its id is mirrored in core as `GOOGLE_DRIVE_CLIENT_ID`; the
secret exists ONLY here.
