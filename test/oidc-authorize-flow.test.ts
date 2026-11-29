/* Copyright 2026 The 25-ji-code-de Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import worker from '../src/index.ts';

const ORIGIN = 'https://pass.example';
const REDIRECT_URIS = [
  'https://app.example/callback',
  'uk.nightcord.mobile://oauth/callback',
  'uk.nightcord.mobile:/callback',
];
const AVATAR = 'https://assets.example/avatar.webp';
const shell = readFileSync(join(import.meta.dirname, '../public/index.html'), 'utf8');

function authorizationParams(redirectUri = REDIRECT_URIS[0]) {
  return new URLSearchParams({
    client_id: 'test-client', redirect_uri: redirectUri, response_type: 'code',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256', state: 'state + & = / ? # 中文',
    scope: 'openid profile email', nonce: 'nonce + & =',
  });
}

// Execute production routes and schema. Only D1's transport and static assets
// are replaced, so assertions observe actual stored grants and OIDC metadata.
function setup(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(join(import.meta.dirname, '../schema.sql'), 'utf8'));
  const now = Date.now();
  sqlite.prepare(`INSERT INTO users
    (id, username, email, hashed_password, avatar_url, created_at, updated_at, email_verified)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)`)
    .run('test-user', 'nako', 'nako@example.com', 'unused', AVATAR, now, now);
  sqlite.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)')
    .run('test-session', 'test-user', now + 30 * 24 * 60 * 60 * 1000);
  sqlite.prepare(`INSERT INTO applications
    (id, name, client_id, client_secret, redirect_uris, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run('test-app', 'Test App', 'test-client', '', JSON.stringify(REDIRECT_URIS), now);
  const stats = { queries: 0, assetUrls: [] as string[] };
  const db = {
    prepare(sql: string) {
      stats.queries++;
      const statement = sqlite.prepare(sql);
      let values: SQLInputValue[] = [];
      return {
        bind(...bindings: SQLInputValue[]) { values = bindings; return this; },
        async first() { return statement.get(...values) ?? null; },
        async run() {
          const result = statement.run(...values);
          return { success: true, meta: { changes: Number(result.changes) } };
        },
      };
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      sqlite.exec('BEGIN');
      try {
        const result = [];
        for (const statement of statements) result.push(await statement.run());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  async function request(path: string, init: RequestInit = {}, auth: 'bearer' | 'cookie' | 'none' = 'bearer') {
    const headers = new Headers(init.headers);
    if (auth === 'bearer' && !headers.has('Authorization')) headers.set('Authorization', 'Bearer test-session');
    if (auth === 'cookie' && !headers.has('Cookie')) headers.set('Cookie', 'auth_session=test-session');
    const env = {
      DB: db,
      ASSETS: { fetch(request: Request) {
        stats.assetUrls.push(request.url);
        return Promise.resolve(new Response(shell, {
          headers: { 'Content-Type': 'text/html', 'Cache-Control': 'public, max-age=0, must-revalidate', ETag: '"shell"' },
        }));
      } },
    } as unknown as Parameters<typeof worker.fetch>[1];
    return worker.fetch(new Request(new URL(path, ORIGIN), { ...init, headers }), env);
  }
  function submit(body: unknown, auth: 'bearer' | 'cookie' | 'none' = 'bearer') {
    return request('/api/oauth/authorize', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, auth);
  }
  return { sqlite, request, submit, stats };
}

function noStore(response: Response) {
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('CDN-Cache-Control'), 'no-store');
}

function noCodes(sqlite: DatabaseSync) {
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM auth_codes').get()!.n, 0);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM oidc_auth_data').get()!.n, 0);
}

describe('one SPA consent flow with shared backend validation', () => {
  test('unverified legacy sessions cannot preview or authorize using Bearer or cookies', async t => {
    const { request, submit, sqlite } = setup(t);
    sqlite.exec('UPDATE users SET email_verified = 0');
    const params = authorizationParams(REDIRECT_URIS[1]);
    for (const response of [await request('/api/oauth/authorize?' + params),
      await submit({ ...Object.fromEntries(params), action: 'allow' })]) {
      assert.equal(response.status, 403);
      assert.equal((await response.json() as any).code, 'email_verification_required');
      noStore(response);
    }
    const form = new URLSearchParams(params);
    form.set('action', 'allow');
    const response = await request('/oauth/authorize', { method: 'POST', body: form }, 'cookie');
    const verification = new URL(response.headers.get('Location')!, ORIGIN);
    assert.equal(verification.pathname, '/verify-email');
    const continuation = new URL(verification.searchParams.get('continue')!, ORIGIN);
    assert.equal(continuation.pathname, '/oauth/authorize');
    assert.deepEqual(Object.fromEntries(continuation.searchParams), Object.fromEntries(params));
    noCodes(sqlite);
    sqlite.exec('UPDATE users SET email_verified = 1');
    assert.equal((await submit({ ...Object.fromEntries(params), action: 'allow' })).status, 200);
  });

  test('direct visits and reloads serve the public shell without database queries', async t => {
    const { request, stats } = setup(t);
    const params = authorizationParams(REDIRECT_URIS[1]);
    for (const auth of ['none', 'cookie', 'bearer'] as const) {
      const response = await request(`/oauth/authorize?${params}`, {}, auth);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), shell);
      assert.match(response.headers.get('Cache-Control')!, /public/);
      assert.equal(response.headers.has('Set-Cookie'), false);
      assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
      const assetUrl = new URL(stats.assetUrls.at(-1)!);
      assert.equal(assetUrl.pathname, '/index.html');
      assert.equal(assetUrl.search, '?' + params);
    }
    assert.equal(stats.queries, 0);
  });

  test('preview returns validated app, user and request in one response without a grant', async t => {
    const { request, sqlite } = setup(t);
    const params = authorizationParams();
    const response = await request(`/api/oauth/authorize?${params}`);
    assert.equal(response.status, 200);
    noStore(response);
    const preview = await response.json() as any;
    assert.deepEqual(preview.app, { id: 'test-app', name: 'Test App', client_id: 'test-client' });
    assert.deepEqual(preview.user, { id: 'test-user', username: 'nako', avatar_url: AVATAR });
    assert.deepEqual(preview.request, Object.fromEntries(params));
    assert.equal(preview.redirect_target, 'app.example');
    noCodes(sqlite);
  });

  for (const redirectUri of REDIRECT_URIS) {
    test(`approval preserves callback and OIDC parameters: ${redirectUri}`, async t => {
      const { request, submit, sqlite } = setup(t);
      const params = authorizationParams(redirectUri);
      const preview = await (await request(`/api/oauth/authorize?${params}`)).json() as any;
      assert.equal(preview.redirect_target, redirectUri.startsWith('https:') ? 'app.example' : 'uk.nightcord.mobile');
      const response = await submit({ ...preview.request, action: 'allow' });
      assert.equal(response.status, 200);
      noStore(response);
      const result = await response.json() as any;
      const callback = new URL(result.redirect_url);
      const original = new URL(redirectUri);
      for (const key of ['protocol', 'host', 'pathname'] as const) assert.equal(callback[key], original[key]);
      assert.equal(callback.searchParams.get('state'), params.get('state'));
      assert.equal(callback.searchParams.get('iss'), ORIGIN);
      assert.equal(callback.searchParams.get('code'), result.code);
      assert.equal(result.iss, ORIGIN);
      assert.equal(result.state, params.get('state'));
      const saved = sqlite.prepare('SELECT * FROM auth_codes WHERE code = ?').get(result.code)!;
      assert.equal(saved.user_id, 'test-user');
      for (const key of ['client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope']) {
        assert.equal(saved[key], params.get(key), key);
      }
      const oidc = sqlite.prepare('SELECT * FROM oidc_auth_data WHERE code = ?').get(result.code)!;
      assert.equal(oidc.nonce, params.get('nonce'));
      assert.ok(Number(oidc.auth_time) > 0);
    });
  }

  test('deny returns validated callback, state and issuer without creating a code', async t => {
    const { submit, sqlite } = setup(t);
    const params = authorizationParams(REDIRECT_URIS[1]);
    const response = await submit({ ...Object.fromEntries(params), action: 'deny' });
    assert.equal(response.status, 200);
    noStore(response);
    const callback = new URL((await response.json() as any).redirect_url);
    assert.equal(callback.protocol, 'uk.nightcord.mobile:');
    assert.equal(callback.searchParams.get('error'), 'access_denied');
    assert.equal(callback.searchParams.get('state'), params.get('state'));
    assert.equal(callback.searchParams.get('iss'), ORIGIN);
    assert.equal(callback.searchParams.has('code'), false);
    noCodes(sqlite);
  });

  test('preview and decisions require Bearer auth, with no-store on 401 responses', async t => {
    const { request, submit, sqlite } = setup(t);
    for (const auth of ['none', 'cookie'] as const) {
      const responses = [
        await request(`/api/oauth/authorize?${authorizationParams()}`, {}, auth),
        await submit({ ...Object.fromEntries(authorizationParams()), action: 'allow' }, auth),
      ];
      for (const response of responses) {
        assert.equal(response.status, 401);
        noStore(response);
      }
    }
    noCodes(sqlite);
  });

  for (const [field, value] of [
    ['client_id', 'unknown'], ['response_type', 'token'],
    ['redirect_uri', 'https://attacker.example/callback'],
    ['code_challenge', ''], ['code_challenge', 'invalid'],
    ['code_challenge_method', 'plain'], ['scope', 'openid unknown-scope'],
  ]) {
    test(`preview, allow, deny and legacy form reject invalid ${field}: ${value}`, async t => {
      const { request, submit, sqlite } = setup(t);
      const params = authorizationParams();
      params.set(field, value);
      const preview = await request(`/api/oauth/authorize?${params}`);
      assert.equal(preview.status, 400);
      noStore(preview);
      for (const action of ['allow', 'deny']) {
        const json = await submit({ ...Object.fromEntries(params), action });
        params.set('action', action);
        const form = await request('/oauth/authorize', { method: 'POST', body: params }, 'cookie');
        for (const response of [json, form]) {
          assert.equal(response.status, 400);
          assert.equal(response.headers.has('Location'), false);
          noStore(response);
        }
      }
      noCodes(sqlite);
    });
  }

  test('malformed JSON, wrong field types and invalid actions return 400 without grants', async t => {
    const { submit, request, sqlite } = setup(t);
    const valid = { ...Object.fromEntries(authorizationParams()), action: 'allow' };
    for (const body of [null, [], 42, {}, { ...valid, action: 'unknown' },
      ...['client_id', 'redirect_uri', 'scope', 'nonce', 'state', 'response_type', 'code_challenge_method']
        .map(key => ({ ...valid, [key]: ['injected'] }))]) {
      const response = await submit(body);
      assert.equal(response.status, 400);
      noStore(response);
    }
    const response = await request('/api/oauth/authorize', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
    });
    assert.equal(response.status, 400);
    noCodes(sqlite);
  });

  test('a callback removed after preview is rejected again on submission', async t => {
    const { request, submit, sqlite } = setup(t);
    const data = await (await request(`/api/oauth/authorize?${authorizationParams()}`)).json() as any;
    sqlite.prepare('UPDATE applications SET redirect_uris = ?').run('[]');
    for (const action of ['allow', 'deny']) {
      const response = await submit({ ...data.request, action });
      assert.equal(response.status, 400);
      assert.equal((await response.json() as any).redirect_url, undefined);
    }
    noCodes(sqlite);
  });

  test('legacy forms share issuance and renew the session cookie using the session ID', async t => {
    const { request, sqlite } = setup(t);
    const previousExpiration = Date.now() + 24 * 60 * 60 * 1000;
    sqlite.prepare('UPDATE sessions SET expires_at = ?').run(previousExpiration);
    const form = authorizationParams(REDIRECT_URIS[2]);
    form.set('action', 'allow');
    const response = await request('/oauth/authorize', { method: 'POST', body: form }, 'cookie');
    assert.equal(response.status, 302);
    noStore(response);
    assert.match(response.headers.get('Set-Cookie')!, /auth_session=test-session;/);
    assert.ok(Number(sqlite.prepare('SELECT expires_at FROM sessions WHERE id = ?').get('test-session')!.expires_at) > previousExpiration);
    const callback = new URL(response.headers.get('Location')!);
    const code = callback.searchParams.get('code')!;
    assert.equal(callback.searchParams.get('state'), form.get('state'));
    assert.equal(callback.searchParams.get('iss'), ORIGIN);
    assert.equal(sqlite.prepare('SELECT nonce FROM oidc_auth_data WHERE code = ?').get(code)!.nonce, form.get('nonce'));
  });

  test('expired legacy sessions are deleted and resume all parameters without replaying approval', async t => {
    const { request, sqlite } = setup(t);
    sqlite.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1);
    const params = authorizationParams(REDIRECT_URIS[1]);
    params.set('action', 'allow');
    const response = await request('/oauth/authorize', { method: 'POST', body: params }, 'cookie');
    assert.equal(response.status, 302);
    const login = new URL(response.headers.get('Location')!, ORIGIN);
    assert.equal(login.pathname, '/login');
    const resume = new URL(login.searchParams.get('redirect')!, ORIGIN);
    assert.equal(resume.pathname, '/oauth/authorize');
    assert.equal(resume.searchParams.has('action'), false);
    for (const [key, value] of authorizationParams(REDIRECT_URIS[1])) assert.equal(resume.searchParams.get(key), value);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM sessions').get()!.n, 0);
    noCodes(sqlite);
  });

  test('older JSON clients may omit response_type, method and scope', async t => {
    const { submit, sqlite } = setup(t);
    const params = authorizationParams();
    for (const key of ['response_type', 'code_challenge_method', 'scope', 'nonce', 'state']) params.delete(key);
    const response = await submit({ ...Object.fromEntries(params), action: 'allow' });
    assert.equal(response.status, 200);
    const result = await response.json() as any;
    const code = sqlite.prepare('SELECT * FROM auth_codes WHERE code = ?').get(result.code)!;
    assert.equal(code.scope, 'profile');
    assert.equal(code.code_challenge_method, 'S256');
    assert.equal(new URL(result.redirect_url).searchParams.has('state'), false);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM oidc_auth_data').get()!.n, 0);
  });

  test('OIDC metadata and authorization code commit atomically', async t => {
    const { submit, sqlite } = setup(t);
    t.mock.method(console, 'error', () => {});
    sqlite.exec("CREATE TRIGGER reject_oidc BEFORE INSERT ON oidc_auth_data BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
    const response = await submit({ ...Object.fromEntries(authorizationParams()), action: 'allow' });
    assert.equal(response.status, 500);
    noStore(response);
    noCodes(sqlite);
  });
});
