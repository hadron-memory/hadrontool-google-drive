/**
 * Production GoogleDriveProvider — plain REST over fetch (no SDK; the
 * surface this tool needs is small and the error mapping stays fully in our
 * hands).
 *
 * All calls use delegated scopes (the tool acts as the signed-in user),
 * acquire an access token from the connection's refresh token per call
 * (cached until near expiry), and surface refresh-token rotation via
 * DriveCallResult (Google normally doesn't rotate, but the plumbing is the
 * platform-wide invariant — see findings:oauth-rotation-persist-on-failure).
 */
import { randomUUID } from 'crypto';
import { FileTooLargeError, retryAfterSeconds } from '../../errors.js';
import { refreshAccessToken, exchangeGoogleCode, fetchGoogleProfile } from './auth.js';
import type {
  CreateDocInput,
  DriveCallResult,
  DriveFilePage,
  DriveSearch,
  GoogleDriveFile,
  GoogleDriveProvider,
} from './types.js';
import { GOOGLE_DOC_MIME } from './types.js';

const BASE = 'https://www.googleapis.com/drive/v3';
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const REQUEST_TIMEOUT_MS = 30000;
/** Inline 429 retry budget: beyond this the typed provider_rate_limited
 *  propagates — the caller (hadron-server) times out around 30s, so sleeping
 *  longer here would answer nobody and can double mutations. */
const MAX_INLINE_RETRY_AFTER_S = 10;

/** The file metadata projection every read returns. */
const FILE_FIELDS = 'id,name,mimeType,size,webViewLink,parents,createdTime,modifiedTime';

/** Shape of a failed Google API call — what mapGoogleError consumes. */
interface ApiError extends Error {
  statusCode: number;
  reason?: string;
  headers: Headers;
}

/** Parse a failed response body into the typed ApiError shape. */
function buildApiError(method: string, path: string, status: number, headers: Headers, text: string): ApiError {
  let reason: string | undefined;
  let message = `Google Drive API ${method} ${path} failed with ${status}`;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string; errors?: { reason?: string }[]; status?: string } };
    reason = parsed.error?.errors?.[0]?.reason ?? parsed.error?.status;
    if (parsed.error?.message) message = parsed.error.message;
  } catch {
    // non-JSON error body — keep the generic message
  }
  const err = new Error(message) as ApiError;
  err.statusCode = status;
  err.reason = reason;
  err.headers = headers;
  return err;
}

/**
 * Fetch a Google API endpoint with a bearer token, returning the raw body
 * bytes. The timeout signal covers the response BODY read, not just the
 * headers. A 429 with a small Retry-After is retried ONCE at this
 * per-request level (never re-running a whole multi-call operation).
 * Failures throw an ApiError carrying status + Google's error reason for
 * the typed mapper.
 */
async function rawFetch(
  accessToken: string,
  method: string,
  url: URL,
  options: { body?: string; contentType?: string } = {},
  attempt = 0,
): Promise<Buffer> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(options.contentType ? { 'Content-Type': options.contentType } : {}),
    },
    body: options.body,
    signal,
  });
  const bytes = Buffer.from(await res.arrayBuffer()); // still under the same timeout signal
  if (!res.ok) {
    if (res.status === 429 && attempt === 0) {
      const wait = retryAfterSeconds(res.headers, 5);
      if (wait <= MAX_INLINE_RETRY_AFTER_S) {
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
        return rawFetch(accessToken, method, url, options, attempt + 1);
      }
    }
    throw buildApiError(method, url.pathname, res.status, res.headers, bytes.toString('utf8'));
  }
  return bytes;
}

/** Build a URL under the API base with query parameters. */
function apiUrl(base: string, path: string, query: Record<string, string | number | boolean | undefined> = {}): URL {
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

/** JSON-parsing wrapper over rawFetch. */
async function apiFetch<T>(
  accessToken: string,
  method: string,
  path: string,
  options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
): Promise<T> {
  const bytes = await rawFetch(accessToken, method, apiUrl(BASE, path, options.query), {
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    contentType: options.body !== undefined ? 'application/json' : undefined,
  });
  const text = bytes.toString('utf8');
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Cached access tokens keyed by refresh token — Google access tokens live
 *  ~1h; refreshing per provider call would cost one token-endpoint POST per
 *  operation. Entries expire with a safety margin. */
const accessTokenCache = new Map<string, { accessToken: string; expiresAt: number }>();
const TOKEN_EXPIRY_MARGIN_S = 120;
const TOKEN_CACHE_MAX = 1000;

/**
 * Execute a Google call using a refresh token: acquire an access token
 * (cached across calls until near expiry) and report refresh-token rotation.
 * Failures propagate for mapGoogleError at the ops layer; per-request 429
 * handling lives in rawFetch.
 */
async function withToken<T>(
  refreshToken: string,
  fn: (accessToken: string) => Promise<T>,
): Promise<DriveCallResult<T>> {
  const cached = accessTokenCache.get(refreshToken);
  if (cached && cached.expiresAt > Date.now()) {
    return { data: await fn(cached.accessToken) };
  }

  const tokenRes = await refreshAccessToken(refreshToken);
  const accessToken = tokenRes.access_token;
  const newRefreshToken =
    tokenRes.refresh_token && tokenRes.refresh_token !== refreshToken ? tokenRes.refresh_token : undefined;
  if (accessTokenCache.size >= TOKEN_CACHE_MAX) accessTokenCache.clear();
  accessTokenCache.set(newRefreshToken ?? refreshToken, {
    accessToken,
    expiresAt: Date.now() + Math.max(0, (tokenRes.expires_in ?? 0) - TOKEN_EXPIRY_MARGIN_S) * 1000,
  });

  try {
    const data = await fn(accessToken);
    return { data, newRefreshToken };
  } catch (err) {
    // The refresh SUCCEEDED before fn() failed — a rotated token must still
    // reach the caller or one harmless API error permanently strands the
    // connection. withConnection persists it from the error object.
    if (newRefreshToken && err != null && typeof err === 'object') {
      (err as { newRefreshToken?: string }).newRefreshToken = newRefreshToken;
    }
    throw err;
  }
}

// ── API resource shapes (the subset this tool reads) ─────────────────────

interface FileResource {
  id: string;
  name?: string;
  mimeType?: string;
  /** Drive serializes int64 as a STRING. Absent for native files/folders. */
  size?: string;
  webViewLink?: string;
  parents?: string[];
  createdTime?: string;
  modifiedTime?: string;
}

interface FileListResponse {
  files?: FileResource[];
  nextPageToken?: string;
}

/** Parse a file resource into the provider shape. */
export function parseFile(f: FileResource): GoogleDriveFile {
  const size = f.size !== undefined ? Number(f.size) : null;
  return {
    id: f.id,
    name: f.name ?? f.id,
    mimeType: f.mimeType ?? 'application/octet-stream',
    size: size !== null && Number.isFinite(size) ? size : null,
    webViewLink: f.webViewLink ?? null,
    parents: f.parents ?? [],
    createdAt: f.createdTime ?? null,
    modifiedAt: f.modifiedTime ?? null,
  };
}

/** Escape a value for a Drive `q` string literal. */
function qEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Compile structured search criteria into a Drive `q` query. */
export function buildQuery(search: DriveSearch): string {
  const terms: string[] = ['trashed = false'];
  if (search.folderId) terms.push(`'${qEscape(search.folderId)}' in parents`);
  if (search.nameContains) terms.push(`name contains '${qEscape(search.nameContains)}'`);
  if (search.query) terms.push(`fullText contains '${qEscape(search.query)}'`);
  if (search.mimeType) terms.push(`mimeType = '${qEscape(search.mimeType)}'`);
  if (search.modifiedAfter) terms.push(`modifiedTime > '${qEscape(search.modifiedAfter)}'`);
  return terms.join(' and ');
}

/** Run a files.list call and parse the page. */
async function listPage(
  accessToken: string,
  q: string,
  orderBy: string | undefined,
  pageSize: number,
  pageToken?: string,
): Promise<DriveFilePage> {
  const page = await apiFetch<FileListResponse>(accessToken, 'GET', '/files', {
    query: {
      q,
      orderBy,
      pageSize,
      pageToken,
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    },
  });
  return {
    files: (page.files ?? []).map(parseFile),
    nextPageToken: page.nextPageToken ?? null,
  };
}

export const googleDriveProvider: GoogleDriveProvider = {
  exchangeCode: exchangeGoogleCode,
  fetchProfile: fetchGoogleProfile,

  async listFiles(refreshToken, folderId, pageSize, pageToken) {
    return withToken(refreshToken, (accessToken) =>
      listPage(
        accessToken,
        buildQuery({ folderId: folderId ?? 'root' }),
        // Folders before files, then alphabetical — the way a person reads a
        // directory. (fullText queries reject orderBy; plain listings accept it.)
        'folder,name',
        pageSize,
        pageToken,
      ),
    );
  },

  async searchFiles(refreshToken, search) {
    return withToken(refreshToken, (accessToken) =>
      listPage(
        accessToken,
        buildQuery(search),
        // Drive rejects orderBy alongside fullText queries.
        search.query ? undefined : 'modifiedTime desc',
        search.pageSize ?? 25,
        search.pageToken,
      ),
    );
  },

  async getFile(refreshToken, fileId) {
    return withToken(refreshToken, async (accessToken) => {
      const f = await apiFetch<FileResource>(accessToken, 'GET', `/files/${encodeURIComponent(fileId)}`, {
        query: { fields: FILE_FIELDS, supportsAllDrives: true },
      });
      return parseFile(f);
    });
  },

  async exportFile(refreshToken, file, exportMime, maxBytes) {
    return withToken(refreshToken, async (accessToken) => {
      const native = file.mimeType.startsWith('application/vnd.google-apps.');
      const url = native
        ? apiUrl(BASE, `/files/${encodeURIComponent(file.id)}/export`, { mimeType: exportMime })
        : apiUrl(BASE, `/files/${encodeURIComponent(file.id)}`, { alt: 'media', supportsAllDrives: true });
      const bytes = await rawFetch(accessToken, 'GET', url);
      // files.export has no metadata size to pre-check (native files report
      // none), so the ceiling is enforced on the received bytes — a typed
      // refusal, never silent truncation.
      if (bytes.byteLength > maxBytes) {
        throw new FileTooLargeError(maxBytes, bytes.byteLength);
      }
      return { content: bytes.toString('utf8'), mimeType: native ? exportMime : file.mimeType };
    });
  },

  async downloadFile(refreshToken, file, maxBytes) {
    // Non-native files carry their byte size in metadata — refuse BEFORE the
    // transfer when it already exceeds the ceiling.
    if (file.size !== null && file.size > maxBytes) {
      throw new FileTooLargeError(maxBytes, file.size);
    }
    return withToken(refreshToken, async (accessToken) => {
      const url = apiUrl(BASE, `/files/${encodeURIComponent(file.id)}`, { alt: 'media', supportsAllDrives: true });
      const bytes = await rawFetch(accessToken, 'GET', url);
      if (bytes.byteLength > maxBytes) {
        throw new FileTooLargeError(maxBytes, bytes.byteLength);
      }
      return { contentBase64: bytes.toString('base64'), mimeType: file.mimeType, size: bytes.byteLength };
    });
  },

  async createDoc(refreshToken, input: CreateDocInput) {
    return withToken(refreshToken, async (accessToken) => {
      // Drive multipart upload with conversion: metadata targets the native
      // Doc type, the media part is text/markdown — Google converts at
      // upload (Drive API markdown support, 2024). Creates a NEW file only.
      const metadata = {
        name: input.title,
        mimeType: GOOGLE_DOC_MIME,
        ...(input.folderId ? { parents: [input.folderId] } : {}),
      };
      const boundary = `hadron-${randomUUID()}`;
      const body = [
        `--${boundary}`,
        'Content-Type: application/json; charset=UTF-8',
        '',
        JSON.stringify(metadata),
        `--${boundary}`,
        'Content-Type: text/markdown; charset=UTF-8',
        '',
        input.markdown,
        `--${boundary}--`,
        '',
      ].join('\r\n');
      const url = apiUrl(UPLOAD_BASE, '/files', {
        uploadType: 'multipart',
        fields: FILE_FIELDS,
        supportsAllDrives: true,
      });
      const bytes = await rawFetch(accessToken, 'POST', url, {
        body,
        contentType: `multipart/related; boundary=${boundary}`,
      });
      return parseFile(JSON.parse(bytes.toString('utf8')) as FileResource);
    });
  },
};
