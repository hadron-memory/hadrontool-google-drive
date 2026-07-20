/**
 * Provider-layer types + the injectable GoogleDriveProvider interface.
 *
 * The ops layer (src/ops) and routes depend only on this interface; tests
 * inject a fake, and src/providers/googledrive/client.ts is the production
 * implementation over the Google Drive REST API (v3).
 *
 * The provider returns lightly-parsed Google shapes (GoogleDriveFile etc.);
 * the ops layer owns the final provider-neutral normalization, mirroring the
 * hadrontool-gmail/google-cal split.
 */

export interface TokenResponse {
  access_token: string;
  /** Google returns this only when the authorize URL carried
   *  `access_type=offline&prompt=consent`; refresh responses normally omit it. */
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  scope: string;
  token_type: string;
}

/** Identity from the ID token / OpenID userinfo endpoint. */
export interface GoogleProfile {
  email: string | null;
  name: string | null;
}

/** Google Workspace native MIME types this tool knows how to export. */
export const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
export const GOOGLE_SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
export const GOOGLE_SLIDES_MIME = 'application/vnd.google-apps.presentation';
export const GOOGLE_FOLDER_MIME = 'application/vnd.google-apps.folder';

/** A Google Drive file/folder, lightly parsed. */
export interface GoogleDriveFile {
  id: string;
  name: string;
  mimeType: string;
  /** Byte size; null for Google-native files (Docs/Sheets/Slides/folders). */
  size: number | null;
  webViewLink: string | null;
  /** Parent folder ids (Drive v3 returns at most one). */
  parents: string[];
  createdAt: string | null;
  modifiedAt: string | null;
}

/** One page of a file listing/search. */
export interface DriveFilePage {
  files: GoogleDriveFile[];
  nextPageToken: string | null;
}

/** Structured search criteria the provider compiles into a Drive `q` query.
 *  All criteria AND together; trashed files are always excluded. */
export interface DriveSearch {
  /** Full-text search over file content. */
  query?: string;
  /** Substring match on the file name. */
  nameContains?: string;
  /** Exact MIME type filter. */
  mimeType?: string;
  /** RFC 3339 lower bound on modifiedTime. */
  modifiedAfter?: string;
  /** Restrict to children of this folder. */
  folderId?: string;
  pageSize?: number;
  pageToken?: string;
}

/** Exported text content of a Google-native (or text) file. */
export interface DriveExport {
  /** The text content. */
  content: string;
  /** MIME type of the exported representation (e.g. text/markdown). */
  mimeType: string;
}

/** Downloaded raw content of a non-native file. */
export interface DriveDownload {
  contentBase64: string;
  mimeType: string;
  size: number;
}

/** Fields for creating a new Google Doc from markdown. */
export interface CreateDocInput {
  title: string;
  /** Markdown source; Google converts it at upload (uploadType=multipart,
   *  media part text/markdown → target application/vnd.google-apps.document). */
  markdown: string;
  folderId?: string;
}

/**
 * Result of a token-refreshing Google call. Google normally does NOT rotate
 * refresh tokens, but the plumbing is kept (per the platform-wide
 * oauth-rotation-persist-on-failure finding): if a rotated token ever
 * appears, `newRefreshToken` is set and the caller MUST persist it.
 */
export interface DriveCallResult<T> {
  data: T;
  newRefreshToken?: string;
}

/**
 * Everything the tool needs from Google. One method per interaction; every
 * drive method takes the connection's refresh token and reports rotation
 * via DriveCallResult.
 */
export interface GoogleDriveProvider {
  // ── OAuth ────────────────────────────────────────────────────────────
  exchangeCode(code: string, redirectUri: string): Promise<TokenResponse>;
  fetchProfile(accessToken: string): Promise<GoogleProfile>;

  // ── Drive operations (delegated — acts as the signed-in user) ────────
  /** List children of a folder (default: the Drive root), folders first. */
  listFiles(refreshToken: string, folderId: string | undefined, pageSize: number, pageToken?: string): Promise<DriveCallResult<DriveFilePage>>;
  /** Search by structured criteria, most recently modified first. */
  searchFiles(refreshToken: string, search: DriveSearch): Promise<DriveCallResult<DriveFilePage>>;
  /** File metadata. */
  getFile(refreshToken: string, fileId: string): Promise<DriveCallResult<GoogleDriveFile>>;
  /** Export a Google-native file to the given text representation
   *  (files.export), or read a text-MIME file's bytes as text (alt=media).
   *  Throws FileTooLargeError above maxBytes. */
  exportFile(refreshToken: string, file: GoogleDriveFile, exportMime: string, maxBytes: number): Promise<DriveCallResult<DriveExport>>;
  /** Download a non-native file's raw bytes (alt=media), base64-encoded.
   *  Throws FileTooLargeError above maxBytes (checked against metadata size
   *  BEFORE the transfer when known). */
  downloadFile(refreshToken: string, file: GoogleDriveFile, maxBytes: number): Promise<DriveCallResult<DriveDownload>>;
  /** Create a NEW Google Doc from markdown (Drive multipart upload with
   *  conversion). Never touches an existing file. */
  createDoc(refreshToken: string, input: CreateDocInput): Promise<DriveCallResult<GoogleDriveFile>>;
}
