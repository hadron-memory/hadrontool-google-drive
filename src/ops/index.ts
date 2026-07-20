/**
 * Provider-neutral operations — the drive operations contract.
 *
 * Operation names follow the spec 002 style the email/calendar tools use.
 * These names ARE the platform's drive contract: a future ms-drive sibling
 * (OneDrive/SharePoint over Microsoft Graph) must implement the same names
 * byte-for-byte, and hadron-server's ConnectionGrant scope table
 * (src/lib/emailOperationScopes.ts) maps the read operations to `drive.read`.
 * hadron-server calls POST /ops/<name>; nothing Google-specific leaks out of
 * this layer — `format` is a neutral vocabulary (markdown/text/html) the
 * provider satisfies however it can (Google: native markdown export; a
 * Graph sibling would convert docx tool-side).
 *
 * Every operation's input is validated ONCE against its single schema
 * (defineOp parses before the handler runs), then executed through
 * withConnection (src/connectionCall.ts) — the shared load/decrypt/rotate/
 * error-map lifecycle.
 */
import { createHash } from 'crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { withConnection } from '../connectionCall.js';
import { isUniqueViolation, type Db } from '../db.js';
import { ValidationError, toDriveToolError } from '../errors.js';
import { logError } from '../logger.js';
import type { GoogleDriveFile, GoogleDriveProvider } from '../providers/googledrive/types.js';
import { GOOGLE_DOC_MIME, GOOGLE_FOLDER_MIME, GOOGLE_SHEET_MIME, GOOGLE_SLIDES_MIME } from '../providers/googledrive/types.js';

/** Provider-neutral file kind, derived from the MIME type. */
export type DriveFileKind = 'folder' | 'document' | 'spreadsheet' | 'presentation' | 'file';

/** Provider-neutral file shape returned by every read surface. */
export interface DriveFile {
  id: string;
  name: string;
  kind: DriveFileKind;
  /** The provider MIME type — informational; `kind` is the neutral field. */
  mimeType: string;
  /** Byte size; null for provider-native documents and folders. */
  size: number | null;
  webLink: string | null;
  /** Parent folder ids. */
  parents: string[];
  createdAt: string | null;
  modifiedAt: string | null;
}

/** Derive the neutral kind from a Google MIME type. */
function kindOf(mimeType: string): DriveFileKind {
  switch (mimeType) {
    case GOOGLE_FOLDER_MIME:
      return 'folder';
    case GOOGLE_DOC_MIME:
      return 'document';
    case GOOGLE_SHEET_MIME:
      return 'spreadsheet';
    case GOOGLE_SLIDES_MIME:
      return 'presentation';
    default:
      return 'file';
  }
}

/** Normalize a parsed Google file to the neutral shape. */
export function normalizeFile(f: GoogleDriveFile): DriveFile {
  return {
    id: f.id,
    name: f.name,
    kind: kindOf(f.mimeType),
    mimeType: f.mimeType,
    size: f.size,
    webLink: f.webViewLink,
    parents: f.parents,
    createdAt: f.createdAt,
    modifiedAt: f.modifiedAt,
  };
}

/** The neutral export format vocabulary. */
export type ExportFormat = 'markdown' | 'text' | 'html';

/** Per-native-type export MIME table. A (type, format) pair absent here is a
 *  typed validation_error — the contract is honest about what each source
 *  kind can become rather than silently substituting. */
const NATIVE_EXPORT_MIMES: Record<string, Partial<Record<ExportFormat, string>>> = {
  [GOOGLE_DOC_MIME]: { markdown: 'text/markdown', text: 'text/plain', html: 'text/html' },
  [GOOGLE_SHEET_MIME]: { text: 'text/csv' },
  [GOOGLE_SLIDES_MIME]: { text: 'text/plain' },
};

/** Non-native MIME types whose bytes are safe to return as text verbatim. */
const TEXT_MIME_RE = /^text\/|^application\/(json|xml|x-yaml|yaml|toml|javascript|typescript)\b/;

/**
 * Resolve how to export a file: the export MIME for native files, `raw` for
 * text files (returned verbatim regardless of the requested format), or a
 * typed error for shapes this operation cannot honestly deliver.
 */
export function resolveExport(file: GoogleDriveFile, format: ExportFormat): { exportMime: string } {
  if (file.mimeType.startsWith('application/vnd.google-apps.')) {
    const exportMime = NATIVE_EXPORT_MIMES[file.mimeType]?.[format];
    if (!exportMime) {
      const kind = kindOf(file.mimeType);
      const supported = Object.keys(NATIVE_EXPORT_MIMES[file.mimeType] ?? {});
      throw new ValidationError(
        'format',
        supported.length > 0
          ? `a ${kind} exports as: ${supported.join(', ')}`
          : `${kind} files cannot be exported as text — use download-file`,
      );
    }
    return { exportMime };
  }
  if (TEXT_MIME_RE.test(file.mimeType)) {
    // A text file's own bytes ARE its text representation; the requested
    // format is satisfied verbatim (alt=media path in the provider).
    return { exportMime: file.mimeType };
  }
  throw new ValidationError('fileId', `binary file (${file.mimeType}) — use download-file`);
}

/** One operation: the single input schema + the handler over parsed input. */
export interface OperationDef {
  mutating: boolean;
  schema: z.ZodType;
  run(db: Db, provider: GoogleDriveProvider, input: Record<string, unknown>): Promise<unknown>;
}

/**
 * Define an operation with ONE schema: defineOp parses the raw input against
 * it and hands the handler the typed result — there is no second, shadow
 * schema inside the handler to drift from the declared contract.
 */
function defineOp<S extends z.ZodType>(
  mutating: boolean,
  schema: S,
  handler: (db: Db, provider: GoogleDriveProvider, input: z.infer<S>) => Promise<unknown>,
): OperationDef {
  return {
    mutating,
    schema,
    run: (db, provider, raw) => handler(db, provider, schema.parse(raw)),
  };
}

const connectionIdSchema = z.object({ connectionId: z.string().min(1) });

const listFilesSchema = connectionIdSchema.extend({
  folderId: z.string().min(1).optional(),
  top: z.number().int().min(1).max(100).default(50),
  pageToken: z.string().min(1).optional(),
});

const searchFilesSchema = connectionIdSchema.extend({
  /** Full-text search over file content. */
  query: z.string().min(1).optional(),
  nameContains: z.string().min(1).optional(),
  mimeType: z.string().min(1).optional(),
  /** RFC 3339 lower bound on last modification. */
  modifiedAfter: z.string().min(1).optional(),
  folderId: z.string().min(1).optional(),
  top: z.number().int().min(1).max(100).default(25),
  pageToken: z.string().min(1).optional(),
});

const fileRefSchema = connectionIdSchema.extend({ fileId: z.string().min(1) });

const exportFileSchema = fileRefSchema.extend({
  format: z.enum(['markdown', 'text', 'html']).default('markdown'),
});

const createDocSchema = connectionIdSchema.extend({
  title: z.string().min(1).max(400),
  /** Markdown source for the NEW Google Doc. */
  markdown: z.string().min(1),
  folderId: z.string().min(1).optional(),
});

/** The v1 operation registry, keyed by neutral operation name. */
export const OPERATIONS: Record<string, OperationDef> = {
  'list-files': defineOp(false, listFilesSchema, async (db, provider, input) => {
    const page = await withConnection(
      db,
      input.connectionId,
      input.folderId ? { resource: 'folder', id: input.folderId } : undefined,
      (token) => provider.listFiles(token, input.folderId, input.top, input.pageToken),
    );
    return { files: page.files.map(normalizeFile), nextPageToken: page.nextPageToken };
  }),

  'search-files': defineOp(false, searchFilesSchema, async (db, provider, input) => {
    const page = await withConnection(
      db,
      input.connectionId,
      input.folderId ? { resource: 'folder', id: input.folderId } : undefined,
      (token) =>
        provider.searchFiles(token, {
          query: input.query,
          nameContains: input.nameContains,
          mimeType: input.mimeType,
          modifiedAfter: input.modifiedAfter,
          folderId: input.folderId,
          pageSize: input.top,
          pageToken: input.pageToken,
        }),
    );
    return { files: page.files.map(normalizeFile), nextPageToken: page.nextPageToken };
  }),

  'get-file': defineOp(false, fileRefSchema, async (db, provider, input) => {
    const file = await withConnection(db, input.connectionId, { resource: 'file', id: input.fileId }, (token) =>
      provider.getFile(token, input.fileId),
    );
    return { file: normalizeFile(file) };
  }),

  'export-file': defineOp(false, exportFileSchema, async (db, provider, input) => {
    const hint = { resource: 'file' as const, id: input.fileId };
    const file = await withConnection(db, input.connectionId, hint, (token) => provider.getFile(token, input.fileId));
    const { exportMime } = resolveExport(file, input.format);
    const exported = await withConnection(db, input.connectionId, hint, (token) =>
      provider.exportFile(token, file, exportMime, config.exportMaxBytes),
    );
    return {
      export: { content: exported.content, mimeType: exported.mimeType, format: input.format },
      file: normalizeFile(file),
    };
  }),

  'download-file': defineOp(false, fileRefSchema, async (db, provider, input) => {
    const hint = { resource: 'file' as const, id: input.fileId };
    const file = await withConnection(db, input.connectionId, hint, (token) => provider.getFile(token, input.fileId));
    if (file.mimeType.startsWith('application/vnd.google-apps.')) {
      throw new ValidationError('fileId', `a ${kindOf(file.mimeType)} has no raw bytes — use export-file`);
    }
    const download = await withConnection(db, input.connectionId, hint, (token) =>
      provider.downloadFile(token, file, config.downloadMaxBytes),
    );
    return { download, file: normalizeFile(file) };
  }),

  'create-doc': defineOp(true, createDocSchema, async (db, provider, input) => {
    const file = await withConnection(
      db,
      input.connectionId,
      input.folderId ? { resource: 'folder', id: input.folderId } : undefined,
      (token) => provider.createDoc(token, { title: input.title, markdown: input.markdown, folderId: input.folderId }),
    );
    return { file: normalizeFile(file) };
  }),
};

/** An in-flight reservation older than this is considered orphaned (the
 *  process died between the INSERT and the response update) and may be
 *  reclaimed by a retry — otherwise a crash blocks the key until the 7-day
 *  ledger prune. Well above any real request duration. */
const STALE_RESERVATION_MS = 5 * 60 * 1000;

/** Recursively key-sort a value so semantically equal inputs hash equal. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, val]) => [k, canonical(val)]),
    );
  }
  return v;
}

/** Stable SHA-256 of an operation input for idempotency-payload matching.
 *  Exported for tests that need to seed matching reservation rows. */
export function hashInput(input: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}

/**
 * Execute an operation by name with reservation-based idempotency: a
 * mutating call carrying an `idempotencyKey` first INSERTS an in-flight
 * reservation (unique key), so a concurrent duplicate cannot also execute
 * the provider mutation — it sees the reservation and is told to retry. A
 * completed key replays the stored response; a key reused with a different
 * operation or payload is rejected instead of leaking the stored response.
 * An in-flight reservation past the staleness cutoff (crashed process) is
 * reclaimed atomically so a retry can execute instead of waiting for the
 * ledger prune.
 */
export async function runOperation(
  db: Db,
  provider: GoogleDriveProvider,
  name: string,
  input: Record<string, unknown>,
  idempotencyKey?: string,
): Promise<{ result: unknown; replayed: boolean }> {
  const op = OPERATIONS[name];
  if (!op) throw new ValidationError('operation', `unknown operation "${name}"`);

  const useIdempotency = Boolean(idempotencyKey) && op.mutating;
  const requestHash = useIdempotency ? hashInput(input) : '';

  if (useIdempotency) {
    try {
      await db.idempotencyRecord.create({
        data: { key: idempotencyKey!, operation: name, requestHash, responseJson: null },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const existing = await db.idempotencyRecord.findUnique({ where: { key: idempotencyKey! } });
      if (!existing) throw new ValidationError('idempotencyKey', 'key state changed concurrently — retry');
      if (existing.operation !== name || existing.requestHash !== requestHash) {
        throw new ValidationError('idempotencyKey', 'key was already used for a different request');
      }
      if (existing.responseJson == null) {
        // Reclaim an orphaned reservation (process died mid-request): the
        // conditional deleteMany is atomic, so of two concurrent retries only
        // one proceeds; the other still sees in-flight.
        const cutoff = new Date(Date.now() - STALE_RESERVATION_MS);
        const reclaimed = await db.idempotencyRecord.deleteMany({
          where: { key: idempotencyKey!, responseJson: null, createdAt: { lt: cutoff } },
        });
        if (reclaimed.count === 1) {
          return runOperation(db, provider, name, input, idempotencyKey);
        }
        throw new ValidationError('idempotencyKey', 'a request with this key is still in flight — retry shortly');
      }
      return { result: JSON.parse(existing.responseJson), replayed: true };
    }
  }

  let result: unknown;
  try {
    result = await op.run(db, provider, input);
  } catch (err) {
    // Release the reservation so the caller's retry can execute.
    if (useIdempotency) {
      await db.idempotencyRecord.delete({ where: { key: idempotencyKey! } }).catch(() => {});
    }
    throw toDriveToolError(err);
  }

  if (useIdempotency) {
    // The mutation already SUCCEEDED; persist its response so a retry replays
    // instead of re-executing. A silent failure here is dangerous: the
    // reservation stays in-flight and, past the staleness cutoff, a retry
    // reclaims it and re-runs the mutation (duplicate document). We cannot
    // throw — that would tell the caller the (completed) op failed and invite
    // exactly that retry — so surface it loudly instead.
    await db.idempotencyRecord
      .update({ where: { key: idempotencyKey! }, data: { responseJson: JSON.stringify(result) } })
      .catch((err) =>
        logError(
          `idempotency completion write failed for key ${idempotencyKey} (${name}) — the mutation succeeded but is not recorded; a retry after the ${STALE_RESERVATION_MS}ms staleness window could re-execute it`,
          err,
        ),
      );
  }
  return { result, replayed: false };
}
