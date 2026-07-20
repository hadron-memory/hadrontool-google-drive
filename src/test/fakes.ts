/**
 * Test doubles: an in-memory GoogleDriveProvider fake with call recording,
 * and a fixture GoogleDriveFile builder. Route tests run the real Express
 * app + real test DB over these fakes — only Google is simulated.
 */
import type { Db } from '../db.js';
import type {
  DriveCallResult,
  GoogleDriveFile,
  GoogleDriveProvider,
} from '../providers/googledrive/types.js';
import { GOOGLE_DOC_MIME } from '../providers/googledrive/types.js';

/** Wipe every table in FK-safe order — the one cleanup list all test files share. */
export async function resetDb(db: Db): Promise<void> {
  await db.idempotencyRecord.deleteMany();
  await db.connection.deleteMany();
}

/** Build a plausible parsed Google Drive file fixture (a native Doc). */
export function driveFile(overrides: Partial<GoogleDriveFile> = {}): GoogleDriveFile {
  return {
    id: 'file-1',
    name: 'Quarterly notes',
    mimeType: GOOGLE_DOC_MIME,
    size: null,
    webViewLink: 'https://docs.google.com/document/d/file-1/edit',
    parents: ['root'],
    createdAt: '2026-07-01T00:00:00.000Z',
    modifiedAt: '2026-07-02T00:00:00.000Z',
    ...overrides,
  };
}

/** Wrap data in a DriveCallResult. */
function ok<T>(data: T, newRefreshToken?: string): DriveCallResult<T> {
  return { data, newRefreshToken };
}

export interface FakeProviderOptions {
  /** When set, every drive call reports this rotated refresh token once. */
  rotateTo?: string;
  /** When set, the named methods throw this error. */
  failWith?: { methods: string[]; error: unknown };
  /** Simulate a grant without offline access: exchangeCode omits refresh_token. */
  omitRefreshToken?: boolean;
  /** Simulate an ID token without claims: identity must come from userinfo. */
  omitIdToken?: boolean;
  /** What getFile / listFiles / searchFiles return. */
  file?: GoogleDriveFile;
  /** What exportFile returns as content. */
  exportContent?: string;
}

/**
 * A recording fake provider. `calls` collects [method, args] tuples so tests
 * assert both HTTP behavior and what reached "Google".
 */
export function fakeProvider(options: FakeProviderOptions = {}): GoogleDriveProvider & { calls: [string, unknown[]][] } {
  const calls: [string, unknown[]][] = [];
  let rotation = options.rotateTo;

  /** Record a call; throw if configured to fail; consume one rotation. */
  function record<T>(method: string, args: unknown[], data: T): DriveCallResult<T> {
    calls.push([method, args]);
    if (options.failWith?.methods.includes(method)) throw options.failWith.error;
    const result = ok(data, rotation);
    rotation = undefined;
    return result;
  }

  const fixture = () => options.file ?? driveFile();

  return {
    calls,
    async exchangeCode(code, redirectUri) {
      calls.push(['exchangeCode', [code, redirectUri]]);
      if (options.failWith?.methods.includes('exchangeCode')) throw options.failWith.error;
      return {
        access_token: 'at-1',
        ...(options.omitRefreshToken ? {} : { refresh_token: 'rt-fresh' }),
        // header.payload.signature — payload carries the OpenID claims
        ...(options.omitIdToken
          ? {}
          : {
              id_token: `x.${Buffer.from(
                JSON.stringify({ email: 'user@gdrive.example', name: 'Drive User' }),
              ).toString('base64url')}.y`,
            }),
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/drive.readonly',
        token_type: 'Bearer',
      };
    },
    async fetchProfile() {
      calls.push(['fetchProfile', []]);
      return { email: 'userinfo@gdrive.example', name: 'Userinfo User' };
    },
    async listFiles(token, folderId, pageSize, pageToken) {
      return record('listFiles', [token, folderId, pageSize, pageToken], {
        files: [fixture()],
        nextPageToken: null,
      });
    },
    async searchFiles(token, search) {
      return record('searchFiles', [token, search], { files: [fixture()], nextPageToken: null });
    },
    async getFile(token, fileId) {
      return record('getFile', [token, fileId], { ...fixture(), id: fileId });
    },
    async exportFile(token, file, exportMime, maxBytes) {
      return record('exportFile', [token, file, exportMime, maxBytes], {
        content: options.exportContent ?? '# Hello\n\nExported content.',
        mimeType: exportMime,
      });
    },
    async downloadFile(token, file, maxBytes) {
      return record('downloadFile', [token, file, maxBytes], {
        contentBase64: Buffer.from('binary-bytes').toString('base64'),
        mimeType: file.mimeType,
        size: 12,
      });
    },
    async createDoc(token, input) {
      return record('createDoc', [token, input], {
        ...fixture(),
        id: 'doc-new',
        name: input.title,
        mimeType: GOOGLE_DOC_MIME,
        webViewLink: 'https://docs.google.com/document/d/doc-new/edit',
      });
    },
  };
}
