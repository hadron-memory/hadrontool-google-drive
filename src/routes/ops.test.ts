/**
 * Operations-plane tests: the real Express app + real test DB over a fake
 * Google provider. Covers the drive contract shapes, the export-format
 * honesty table, idempotent create-doc, and the connection lifecycle
 * (ERROR short-circuit, unauthorized marking).
 */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../app.js';
import { db } from '../db.js';
import { resolveExport } from '../ops/index.js';
import { GOOGLE_DOC_MIME, GOOGLE_SHEET_MIME, GOOGLE_SLIDES_MIME } from '../providers/googledrive/types.js';
import { driveFile, fakeProvider, resetDb, type FakeProviderOptions } from '../test/fakes.js';

const AUTH = { Authorization: 'Bearer test-tool-token' };

beforeEach(async () => {
  await resetDb(db);
});

/** App + seeded connection over a recording fake. */
async function appWithConnection(options: FakeProviderOptions = {}) {
  const provider = fakeProvider(options);
  const app = createApp(db, provider);
  const created = await request(app).post('/connections').set(AUTH).send({ code: 'c', redirectUri: 'https://r' });
  return { app, provider, connectionId: created.body.id as string };
}

/** POST an operation. */
function op(app: Express, name: string, body: Record<string, unknown>) {
  return request(app).post(`/ops/${name}`).set(AUTH).send(body);
}

describe('operations plane basics', () => {
  it('lists the operation catalog on an unknown operation', async () => {
    const { app } = await appWithConnection();
    const res = await op(app, 'no-such-op', {});
    expect(res.status).toBe(404);
    expect(res.body.operations).toContain('list-files');
    expect(res.body.operations).toContain('create-doc');
  });

  it('answers connection_not_found for an unknown connectionId', async () => {
    const { app } = await appWithConnection();
    const res = await op(app, 'list-files', { connectionId: 'nope' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('connection_not_found');
  });

  it('short-circuits a connection already marked ERROR', async () => {
    const { app, provider, connectionId } = await appWithConnection();
    await db.connection.update({ where: { id: connectionId }, data: { status: 'ERROR' } });
    const res = await op(app, 'list-files', { connectionId });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('connection_unauthorized');
    expect(provider.calls.filter(([m]) => m === 'listFiles')).toHaveLength(0);
  });

  it('marks the connection ERROR when the provider reports a dead grant', async () => {
    const { app, connectionId } = await appWithConnection({
      failWith: { methods: ['listFiles'], error: { statusCode: 401 } },
    });
    const res = await op(app, 'list-files', { connectionId });
    expect(res.status).toBe(403);
    const row = await db.connection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(row.status).toBe('ERROR');
  });
});

describe('read operations', () => {
  it('list-files returns normalized files and defaults to 50 per page', async () => {
    const { app, provider, connectionId } = await appWithConnection();
    const res = await op(app, 'list-files', { connectionId, folderId: 'folder-7' });
    expect(res.status).toBe(200);
    expect(res.body.files[0]).toMatchObject({ id: 'file-1', kind: 'document', name: 'Quarterly notes' });
    const [, args] = provider.calls.find(([m]) => m === 'listFiles')!;
    expect(args[1]).toBe('folder-7');
    expect(args[2]).toBe(50);
  });

  it('search-files forwards the structured criteria', async () => {
    const { app, provider, connectionId } = await appWithConnection();
    const res = await op(app, 'search-files', {
      connectionId,
      query: 'roadmap',
      mimeType: GOOGLE_DOC_MIME,
      modifiedAfter: '2026-01-01T00:00:00Z',
      top: 10,
    });
    expect(res.status).toBe(200);
    const [, args] = provider.calls.find(([m]) => m === 'searchFiles')!;
    expect(args[1]).toMatchObject({ query: 'roadmap', mimeType: GOOGLE_DOC_MIME, pageSize: 10 });
  });

  it('get-file returns the normalized file', async () => {
    const { app, connectionId } = await appWithConnection();
    const res = await op(app, 'get-file', { connectionId, fileId: 'abc' });
    expect(res.status).toBe(200);
    expect(res.body.file.id).toBe('abc');
  });
});

describe('export-file', () => {
  it('exports a Google Doc as native markdown by default', async () => {
    const { app, provider, connectionId } = await appWithConnection();
    const res = await op(app, 'export-file', { connectionId, fileId: 'doc-1' });
    expect(res.status).toBe(200);
    expect(res.body.export).toMatchObject({ format: 'markdown', mimeType: 'text/markdown' });
    expect(res.body.export.content).toContain('# Hello');
    const [, args] = provider.calls.find(([m]) => m === 'exportFile')!;
    expect(args[2]).toBe('text/markdown');
  });

  it('refuses markdown for a spreadsheet but allows text (CSV)', async () => {
    const sheet = driveFile({ mimeType: GOOGLE_SHEET_MIME });
    const { app, connectionId } = await appWithConnection({ file: sheet });
    const refused = await op(app, 'export-file', { connectionId, fileId: 'sheet-1', format: 'markdown' });
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toContain('text');
    const csv = await op(app, 'export-file', { connectionId, fileId: 'sheet-1', format: 'text' });
    expect(csv.status).toBe(200);
    expect(csv.body.export.mimeType).toBe('text/csv');
  });

  it('returns a text file verbatim regardless of requested format', async () => {
    const md = driveFile({ mimeType: 'text/markdown', size: 120 });
    const { app, provider, connectionId } = await appWithConnection({ file: md });
    const res = await op(app, 'export-file', { connectionId, fileId: 'notes-md', format: 'text' });
    expect(res.status).toBe(200);
    const [, args] = provider.calls.find(([m]) => m === 'exportFile')!;
    expect(args[2]).toBe('text/markdown'); // the file's own MIME — raw read
  });

  it('refuses a binary file with a pointer to download-file', async () => {
    const png = driveFile({ mimeType: 'image/png', size: 4096 });
    const { app, connectionId } = await appWithConnection({ file: png });
    const res = await op(app, 'export-file', { connectionId, fileId: 'img-1' });
    expect(res.status).toBe(400);
    expect(res.body.reason).toContain('download-file');
  });

  it('passes through a typed file_too_large from the provider', async () => {
    const { FileTooLargeError } = await import('../errors.js');
    const { app, connectionId } = await appWithConnection({
      failWith: { methods: ['exportFile'], error: new FileTooLargeError(2_000_000, 5_000_000) },
    });
    const res = await op(app, 'export-file', { connectionId, fileId: 'big-doc' });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ error: 'file_too_large', limitBytes: 2_000_000 });
  });
});

describe('download-file', () => {
  it('downloads a regular file as base64', async () => {
    const pdf = driveFile({ mimeType: 'application/pdf', size: 12 });
    const { app, connectionId } = await appWithConnection({ file: pdf });
    const res = await op(app, 'download-file', { connectionId, fileId: 'pdf-1' });
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body.download.contentBase64, 'base64').toString()).toBe('binary-bytes');
  });

  it('refuses a native document (no raw bytes) with a pointer to export-file', async () => {
    const { app, connectionId } = await appWithConnection();
    const res = await op(app, 'download-file', { connectionId, fileId: 'doc-1' });
    expect(res.status).toBe(400);
    expect(res.body.reason).toContain('export-file');
  });
});

describe('create-doc', () => {
  it('creates a NEW Google Doc from markdown', async () => {
    const { app, provider, connectionId } = await appWithConnection();
    const res = await op(app, 'create-doc', {
      connectionId,
      title: 'Exported node',
      markdown: '# Title\n\nBody.',
      folderId: 'folder-2',
    });
    expect(res.status).toBe(200);
    expect(res.body.file).toMatchObject({ id: 'doc-new', name: 'Exported node', kind: 'document' });
    const [, args] = provider.calls.find(([m]) => m === 'createDoc')!;
    expect(args[1]).toMatchObject({ title: 'Exported node', folderId: 'folder-2' });
  });

  it('replays a completed idempotency key without re-executing the mutation', async () => {
    const { app, provider, connectionId } = await appWithConnection();
    const body = { connectionId, title: 'Once', markdown: 'Body.', idempotencyKey: 'key-1' };
    const first = await op(app, 'create-doc', body);
    expect(first.status).toBe(200);
    expect(first.body.replayed).toBe(false);
    const second = await op(app, 'create-doc', body);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.file.id).toBe('doc-new');
    expect(provider.calls.filter(([m]) => m === 'createDoc')).toHaveLength(1);
  });

  it('rejects an idempotency key replayed with a different payload', async () => {
    const { app, connectionId } = await appWithConnection();
    await op(app, 'create-doc', { connectionId, title: 'One', markdown: 'A', idempotencyKey: 'key-2' });
    const res = await op(app, 'create-doc', { connectionId, title: 'Two', markdown: 'B', idempotencyKey: 'key-2' });
    expect(res.status).toBe(400);
    expect(res.body.reason).toContain('different request');
  });

  it('releases the reservation when the mutation fails so a retry can execute', async () => {
    const failing = await appWithConnection({
      failWith: { methods: ['createDoc'], error: { statusCode: 503 } },
    });
    const body = { connectionId: failing.connectionId, title: 'Flaky', markdown: 'X', idempotencyKey: 'key-3' };
    const first = await op(failing.app, 'create-doc', body);
    expect(first.status).toBe(502);
    expect(await db.idempotencyRecord.findUnique({ where: { key: 'key-3' } })).toBeNull();
  });
});

describe('resolveExport (unit)', () => {
  it('covers the native table exactly', () => {
    expect(resolveExport(driveFile(), 'markdown').exportMime).toBe('text/markdown');
    expect(resolveExport(driveFile(), 'html').exportMime).toBe('text/html');
    expect(resolveExport(driveFile({ mimeType: GOOGLE_SLIDES_MIME }), 'text').exportMime).toBe('text/plain');
    expect(() => resolveExport(driveFile({ mimeType: GOOGLE_SLIDES_MIME }), 'html')).toThrow();
    expect(resolveExport(driveFile({ mimeType: 'application/json', size: 10 }), 'text').exportMime).toBe('application/json');
  });
});
