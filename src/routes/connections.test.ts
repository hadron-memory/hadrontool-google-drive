/**
 * Connection-plane tests: the real Express app + real test DB over a fake
 * Google provider. Covers the OAuth handoff contract (identity derivation,
 * the missing-refresh-token guard), encryption at rest, and the bearer gate.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { decryptToken } from '../crypto.js';
import { db } from '../db.js';
import { fakeProvider } from '../test/fakes.js';
import { resetDb } from '../test/fakes.js';

const AUTH = { Authorization: 'Bearer test-tool-token' };

beforeEach(async () => {
  await resetDb(db);
});

describe('POST /connections', () => {
  it('exchanges the code, stores the ENCRYPTED refresh token, and returns the identity', async () => {
    const provider = fakeProvider();
    const app = createApp(db, provider);

    const res = await request(app)
      .post('/connections')
      .set(AUTH)
      .send({ code: 'auth-code', redirectUri: 'https://core.example/auth/google-drive/callback' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      provider: 'google-drive',
      mailboxEmail: 'user@gdrive.example',
      displayName: 'Drive User',
      status: 'ACTIVE',
    });
    expect(provider.calls[0]).toEqual(['exchangeCode', ['auth-code', 'https://core.example/auth/google-drive/callback']]);

    const row = await db.connection.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.refreshTokenEnc).not.toContain('rt-fresh');
    expect(decryptToken(row.refreshTokenEnc)).toBe('rt-fresh');
  });

  it('falls back to the userinfo endpoint when the ID token lacks claims', async () => {
    const app = createApp(db, fakeProvider({ omitIdToken: true }));
    const res = await request(app).post('/connections').set(AUTH).send({ code: 'c', redirectUri: 'https://r' });
    expect(res.status).toBe(201);
    expect(res.body.mailboxEmail).toBe('userinfo@gdrive.example');
  });

  it('surfaces a missing refresh token as a typed validation_error, not a crash', async () => {
    const app = createApp(db, fakeProvider({ omitRefreshToken: true }));
    const res = await request(app).post('/connections').set(AUTH).send({ code: 'c', redirectUri: 'https://r' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
    expect(res.body.reason).toContain('access_type=offline');
  });

  it('rejects a request without the bearer token', async () => {
    const app = createApp(db, fakeProvider());
    const res = await request(app).post('/connections').send({ code: 'c', redirectUri: 'https://r' });
    expect(res.status).toBe(401);
  });
});

describe('GET/DELETE /connections/:id', () => {
  it('returns the identity, then soft-deletes on disconnect', async () => {
    const app = createApp(db, fakeProvider());
    const created = await request(app).post('/connections').set(AUTH).send({ code: 'c', redirectUri: 'https://r' });
    const id = created.body.id as string;

    const got = await request(app).get(`/connections/${id}`).set(AUTH);
    expect(got.status).toBe(200);
    expect(got.body.mailboxEmail).toBe('user@gdrive.example');

    const deleted = await request(app).delete(`/connections/${id}`).set(AUTH);
    expect(deleted.status).toBe(200);

    const gone = await request(app).get(`/connections/${id}`).set(AUTH);
    expect(gone.status).toBe(404);
    expect(gone.body.error).toBe('connection_not_found');
  });

  it('answers 404 for an unknown id', async () => {
    const app = createApp(db, fakeProvider());
    const res = await request(app).get('/connections/nope').set(AUTH);
    expect(res.status).toBe(404);
  });
});
