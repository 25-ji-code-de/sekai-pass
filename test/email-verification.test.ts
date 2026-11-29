// SPDX-License-Identifier: Apache-2.0
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/index.ts';
import { randomOAuthValue, type ExternalIdentity } from '../src/lib/external-auth.ts';
import { autoLinkExternalAccount, trustedExternalEmail, recoverExternalAccount } from '../src/lib/external-accounts.ts';
import { requestEmailVerification, hashAuthValue } from '../src/lib/email-verification.ts';
import { readAuthTicket, saveAuthTicket, ticketCookieName } from '../src/lib/auth-tickets.ts';
import { buildIDTokenClaims } from '../src/lib/id-token.ts';
import { createChallengeState } from '../src/lib/pow.ts';

const origin = 'https://pass.example';
function setup(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  const db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let values: SQLInputValue[] = [];
      return {
        bind(...bindings: SQLInputValue[]) { values = bindings; return this; },
        async first() { return statement.get(...values) ?? null; },
        async all() { return { results: statement.all(...values), success: true }; },
        async run() { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
      };
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      sqlite.exec('BEGIN');
      try {
        const result = [];
        for (const statement of statements) result.push(await statement.run());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  } as unknown as D1Database;
  const mails: { to: string; text: string; html: string; from: { email: string } }[] = [];
  const kv = new Map<string, string>();
  const env = {
    DB: db, EMAIL_FROM: 'pass@sekai.cc.cd', PUBLIC_ORIGIN: origin,
    EMAIL: { async send(message: any) { mails.push(message); return { messageId: 'test' }; } },
    GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret',
    HCAPTCHA_SECRET_KEY: 'test-secret',
    KV: { get: async (key: string) => kv.get(key) ?? null, put: async (key: string, value: string) => { kv.set(key, value); }, delete: async (key: string) => { kv.delete(key); } },
    ASSETS: { fetch: async () => new Response('<html>shell</html>') },
  } as unknown as Parameters<typeof worker.fetch>[1];
  function addUser(id = 'alice', email = `${id}@example.com`, verified = 0) {
    sqlite.prepare(`INSERT INTO users (id, username, email, email_verified, hashed_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'test-hash', ?, ?)`).run(id, id, email, verified, Date.now(), Date.now());
    sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(`${id}-session`, id, Date.now() + 86400000);
  }
  addUser();
  addUser('bob');
  async function request(path: string, body?: unknown, user: string | null = 'alice', cookie = '') {
    const headers = new Headers({ 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1' });
    if (user) headers.set('Authorization', `Bearer ${user}-session`);
    if (cookie) headers.set('Cookie', cookie);
    return worker.fetch(new Request(origin + path, { headers, method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body) }), env);
  }
  function token(index = mails.length - 1) { return new URLSearchParams(mails[index].text.match(/#([^\s]+)/)![1]).get('token')!; }
  function identity(overrides: Partial<ExternalIdentity> = {}): ExternalIdentity {
    return { provider: 'github', subject: '123', email: 'alice@example.com', emailVerified: true, emailAuthority: true, displayName: 'Alice', avatarUrl: null, ...overrides };
  }
  function mockGitHub(email = 'alice@example.com', verified = true, id = 123) {
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/login/oauth/access_token')) return Response.json({ access_token: 'upstream' });
      if (url.endsWith('/user/emails')) return Response.json([{ email, primary: true, verified }]);
      if (url.endsWith('/user')) return Response.json({ id, name: 'Alice' });
      throw new Error(`Unexpected fetch ${url}`);
    });
  }
  async function start() {
    const response = await request('/api/auth/external/github/start', { redirect: '/settings' }, null);
    assert.equal(response.status, 200);
    const state = new URL((await response.json()).authorization_url).searchParams.get('state')!;
    return { state, cookie: response.headers.get('set-cookie')!.split(';')[0] };
  }
  return { sqlite, db, env, mails, kv, addUser, request, token, identity, mockGitHub, start };
}

test('email verification uses stored proof, current account and a single-use token', async t => {
  const { request, mails, sqlite, token } = setup(t);
  assert.equal((await request('/api/auth/email/send', {}, null)).status, 401);
  const sent = await request('/api/auth/email/send', {});
  assert.equal(sent.status, 200);
  assert.equal(sent.headers.get('cache-control'), 'no-store');
  assert.equal(mails[0].to, 'alice@example.com');
  assert.equal(mails[0].from.email, 'pass@sekai.cc.cd');
  const secret = token();
  const row = sqlite.prepare('SELECT * FROM email_verifications').get()!;
  assert.equal(row.token_hash, await hashAuthValue(secret));
  assert.ok(!JSON.stringify(row).includes(secret));
  assert.equal((await request('/api/auth/email/verify', { token: secret }, null)).status, 401);
  assert.equal((await request('/api/auth/email/verify', { token: secret }, 'bob')).status, 400);
  await request('/verify-email#token=' + secret, undefined, null);
  assert.equal(sqlite.prepare('SELECT email_verified FROM users WHERE id = ?').get('alice')!.email_verified, 0);
  assert.equal((await request('/api/auth/email/verify', { token: secret })).status, 200);
  assert.equal((await request('/api/auth/email/verify', { token: secret })).status, 400);
  const user = await (await request('/api/auth/me')).json();
  assert.equal(user.email_verified, true);
  assert.equal(buildIDTokenClaims(user, 'client', origin, null, Date.now(), 'openid email').email_verified, true);
  assert.equal(buildIDTokenClaims(user, 'client', origin, null, Date.now(), 'openid').email_verified, undefined);
  assert.equal((await (await request('/api/auth/email/send', {})).json()).verified, true);
  assert.equal(mails.length, 1);
});

test('expiry, email changes, wrong tokens and duplicate historical addresses fail closed', async t => {
  const { request, token, sqlite, addUser } = setup(t);
  await request('/api/auth/email/send', {});
  assert.equal((await request('/api/auth/email/verify', { token: randomOAuthValue() })).status, 400);
  sqlite.prepare('UPDATE email_verifications SET expires_at = ?').run(Date.now() - 1);
  assert.equal((await request('/api/auth/email/verify', { token: token() })).status, 400);
  sqlite.exec('DELETE FROM auth_rate_limits');
  await request('/api/auth/email/send', {});
  sqlite.exec("UPDATE users SET email = 'changed@example.com' WHERE id = 'alice'");
  assert.equal((await request('/api/auth/email/verify', { token: token() })).status, 400);
  sqlite.exec("UPDATE users SET email = 'alice@example.com' WHERE id = 'alice'");
  addUser('duplicate', 'ALICE@example.com');
  assert.equal((await request('/api/auth/email/send', {})).status, 409);
});

test('resend supersedes old tokens and concurrent sends obey per-account throttling', async t => {
  const { request, token, sqlite, mails } = setup(t);
  await request('/api/auth/email/send', {});
  const old = token();
  const responses = await Promise.all([request('/api/auth/email/send', {}), request('/api/auth/email/send', {})]);
  assert.deepEqual(responses.map(r => r.status), [429, 429]);
  assert.equal(mails.length, 1);
  sqlite.exec('DELETE FROM auth_rate_limits');
  await request('/api/auth/email/send', {});
  assert.equal((await request('/api/auth/email/verify', { token: old })).status, 400);
  assert.equal((await request('/api/auth/email/verify', { token: token() })).status, 200);
});

test('failed or missing email transport never marks an address verified', async t => {
  const { env, db, sqlite } = setup(t);
  await assert.rejects(requestEmailVerification({ DB: db }, 'alice', 'ip'), /暂不可用/);
  env.EMAIL!.send = async () => { throw new Error('private upstream detail'); };
  await assert.rejects(requestEmailVerification(env, 'alice', 'ip'), /发送失败/);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM email_verifications').get()!.n, 0);
  assert.equal(sqlite.prepare('SELECT email_verified FROM users WHERE id = ?').get('alice')!.email_verified, 0);
});

test('auto-link requires a trusted proof, verified local email, and exactly one account', async t => {
  const { db, sqlite, identity, addUser } = setup(t);
  assert.equal(await autoLinkExternalAccount(db, identity()), null);
  sqlite.exec("UPDATE users SET email_verified = 1 WHERE id = 'alice'");
  for (const overrides of [{ emailVerified: false }, { emailAuthority: false }, { email: null }, { email: 'bob@example.com' }]) {
    assert.equal(await autoLinkExternalAccount(db, identity(overrides)), null);
  }
  assert.equal(trustedExternalEmail(identity(), 'changed@example.com'), false);
  assert.equal(await autoLinkExternalAccount(db, identity({ email: ' Alice@Example.Com ' })), 'alice');
  assert.equal(await autoLinkExternalAccount(db, identity()), 'alice');
  assert.equal(await autoLinkExternalAccount(db, identity({ subject: 'different-subject' })), null);
  addUser('duplicate', 'ALICE@EXAMPLE.COM', 1);
  assert.equal(await autoLinkExternalAccount(db, identity()), null);
});

test('a subject already linked elsewhere is never reassigned by matching email', async t => {
  const { db, sqlite, identity } = setup(t);
  sqlite.exec("UPDATE users SET email_verified = 1 WHERE id = 'alice'");
  sqlite.exec("INSERT INTO oauth_accounts VALUES ('github', '123', 'bob', 1)");
  assert.equal(await autoLinkExternalAccount(db, identity()), null);
  assert.equal(sqlite.prepare('SELECT user_id FROM oauth_accounts').get()!.user_id, 'bob');
});

test('administrator recovery consumes one grant, retains user ID and retires old credentials', async t => {
  const { db, sqlite, identity } = setup(t);
  sqlite.exec("UPDATE users SET email = 'alice@gmail.com' WHERE id = 'alice'");
  const google = identity({ provider: 'google', email: 'alice@gmail.com', subject: 'google-sub' });
  assert.equal(await recoverExternalAccount(db, google), null, 'no implicit recovery grant');
  sqlite.prepare(`INSERT INTO external_account_recoveries
    (user_id, provider, email, approved_at, expires_at, approved_by, reason)
    VALUES ('alice', 'google', 'alice@gmail.com', ?, ?, 'administrator', 'reported lost account')`)
    .run(Date.now() - 1000, Date.now() + 60000);
  sqlite.exec(`INSERT INTO applications (id,name,client_id,client_secret,redirect_uris,created_at) VALUES ('app','app','client','','[]',1);
    INSERT INTO access_tokens VALUES ('old-access','alice','client','profile',9999999999999,1);
    INSERT INTO refresh_tokens (token,user_id,client_id,scope,expires_at,created_at) VALUES ('old-refresh','alice','client','profile',9999999999999,1);
    INSERT INTO auth_codes (code,user_id,client_id,redirect_uri,expires_at,created_at) VALUES ('old-code','alice','client','https://example.com',9999999999999,1);`);
  assert.equal(await recoverExternalAccount(db, { ...google, emailVerified: false }), null);
  assert.equal(await recoverExternalAccount(db, { ...google, emailAuthority: false }), null);
  assert.equal(await recoverExternalAccount(db, { ...google, provider: 'github' }), null);
  assert.equal(await recoverExternalAccount(db, google), 'alice');
  const user = sqlite.prepare("SELECT * FROM users WHERE id = 'alice'").get()!;
  assert.equal(user.username, 'alice');
  assert.equal(user.email_verified, 1);
  assert.match(String(user.hashed_password), /^!external:/);
  assert.equal(sqlite.prepare("SELECT user_id FROM oauth_accounts WHERE provider = 'google'").get()!.user_id, 'alice');
  for (const table of ['sessions', 'auth_codes', 'access_tokens', 'refresh_tokens']) {
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = 'alice'`).get()!.n, 0);
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'bob'").get()!.n, 1);
  const audit = sqlite.prepare('SELECT * FROM external_account_recoveries').get()!;
  assert.equal(audit.consumed_subject, 'google-sub');
  assert.ok(audit.consumed_at);
  sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('new-session', 'alice', Date.now() + 60000);
  assert.equal(await recoverExternalAccount(db, google), null);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = 'new-session'").get()!.n, 1);
});

test('administrator recovery rejects changed emails, expired grants and conflicting bindings', async t => {
  const { db, sqlite, identity, addUser } = setup(t);
  const google = identity({ provider: 'google', email: 'alice@example.com' });
  sqlite.exec(`INSERT INTO external_account_recoveries
    (user_id,provider,email,approved_at,expires_at,approved_by,reason)
    VALUES ('alice','google','alice@example.com',1,2,'administrator','recovery')`);
  assert.equal(await recoverExternalAccount(db, google), null);
  sqlite.prepare('UPDATE external_account_recoveries SET expires_at = ?').run(Date.now() + 60000);
  sqlite.exec("UPDATE users SET email = 'changed@example.com' WHERE id = 'alice'");
  assert.equal(await recoverExternalAccount(db, google), null);
  sqlite.exec("UPDATE users SET email = 'alice@example.com' WHERE id = 'alice'");
  sqlite.exec("INSERT INTO oauth_accounts VALUES ('google','123','bob',1)");
  assert.equal(await recoverExternalAccount(db, google), null);
  sqlite.exec("DELETE FROM oauth_accounts; INSERT INTO oauth_accounts VALUES ('google','other-sub','alice',1)");
  assert.equal(await recoverExternalAccount(db, google), null);
  sqlite.exec('DELETE FROM oauth_accounts');
  addUser('duplicate', 'ALICE@example.com');
  assert.equal(await recoverExternalAccount(db, google), null);
  assert.equal(sqlite.prepare('SELECT consumed_at FROM external_account_recoveries').get()!.consumed_at, null);
  assert.equal(sqlite.prepare("SELECT hashed_password FROM users WHERE id = 'alice'").get()!.hashed_password, 'test-hash');
});

test('failed recovery transaction rolls back grant consumption and credential changes', async t => {
  const { db, sqlite, identity } = setup(t);
  sqlite.prepare(`INSERT INTO external_account_recoveries
    (user_id,provider,email,approved_at,expires_at,approved_by,reason)
    VALUES ('alice','google','alice@example.com',1,?,'administrator','recovery')`).run(Date.now() + 60000);
  sqlite.exec("CREATE TRIGGER reject_recovery BEFORE INSERT ON oauth_accounts BEGIN SELECT RAISE(ABORT, 'test rollback'); END;");
  await assert.rejects(recoverExternalAccount(db, identity({ provider: 'google' })), /test rollback/);
  assert.equal(sqlite.prepare('SELECT consumed_at FROM external_account_recoveries').get()!.consumed_at, null);
  assert.equal(sqlite.prepare("SELECT hashed_password FROM users WHERE id = 'alice'").get()!.hashed_password, 'test-hash');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'alice'").get()!.n, 1);
});

test('OAuth callback binds the browser, links verified email and preserves the existing sub', async t => {
  const { request, start, mockGitHub, sqlite } = setup(t);
  mockGitHub();
  sqlite.exec("UPDATE users SET email_verified = 1 WHERE id = 'alice'");
  const { state, cookie } = await start();
  const callback = '/api/auth/external/github/callback?state=' + state + '&code=code';
  const wrongBrowser = await request(callback, undefined, null);
  assert.match(wrongBrowser.headers.get('location')!, /^\/login\?/);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM oauth_accounts').get()!.n, 0);
  const response = await request(callback, undefined, null, cookie);
  const ticket = new URL(response.headers.get('location')!, origin).searchParams.get('ticket')!;
  const ticketCookie = response.headers.get('set-cookie')!.split(', ').find(c => c.startsWith('sekai_flow_'))!.split(';')[0];
  assert.equal((await request('/api/auth/external/handoff', { ticket }, null)).status, 410);
  const handoff = await request('/api/auth/external/handoff', { ticket }, null, ticketCookie);
  assert.equal(handoff.status, 200);
  assert.equal((await handoff.json()).redirect, '/settings');
  assert.equal((await request('/api/auth/external/handoff', { ticket }, null, ticketCookie)).status, 410);
  assert.match((await request(callback, undefined, null, cookie)).headers.get('location')!, /^\/login\?/);
  assert.equal(sqlite.prepare('SELECT user_id FROM oauth_accounts').get()!.user_id, 'alice');
});

test('legacy unverified accounts receive an explicit authenticated linking path', async t => {
  const { request, start, mockGitHub, sqlite } = setup(t);
  mockGitHub();
  const { state, cookie } = await start();
  const response = await request('/api/auth/external/github/callback?state=' + state + '&code=code', undefined, null, cookie);
  const ticket = new URL(response.headers.get('location')!, origin).searchParams.get('ticket')!;
  const pendingCookie = response.headers.get('set-cookie')!.split(';')[0];
  const pending = await (await request('/api/auth/external/pending?ticket=' + ticket, undefined, null, pendingCookie)).json();
  assert.equal(pending.account_exists, true);
  const payload = { ticket, confirm: true };
  assert.equal((await request('/api/auth/external/link-pending', payload, null, pendingCookie)).status, 401);
  assert.equal((await request('/api/auth/external/link-pending', payload, 'bob', pendingCookie)).status, 409);
  assert.equal((await request('/api/auth/external/link-pending', payload, 'alice', pendingCookie)).status, 200);
  assert.equal(sqlite.prepare('SELECT user_id FROM oauth_accounts').get()!.user_id, 'alice');
  assert.equal(sqlite.prepare('SELECT email_verified FROM users WHERE id = ?').get('alice')!.email_verified, 0);
  assert.equal((await request('/api/auth/external/link-pending', payload, 'alice', pendingCookie)).status, 410);
});

test('existing subject bindings take precedence over changed provider email', async t => {
  const { request, start, mockGitHub, sqlite } = setup(t);
  mockGitHub('alice@example.com');
  sqlite.exec("INSERT INTO oauth_accounts VALUES ('github', '123', 'bob', 1)");
  const { state, cookie } = await start();
  const response = await request('/api/auth/external/github/callback?state=' + state + '&code=code', undefined, null, cookie);
  const ticket = new URL(response.headers.get('location')!, origin).searchParams.get('ticket')!;
  const browser = response.headers.get('set-cookie')!.match(new RegExp(ticketCookieName(ticket) + '=([^;]+)'))![1];
  const handoff = await (await request('/api/auth/external/handoff', { ticket }, null, `${ticketCookieName(ticket)}=${browser}`)).json();
  assert.equal(sqlite.prepare('SELECT user_id FROM sessions WHERE id = ?').get(handoff.token)!.user_id, 'bob');
});

test('tickets are bound to purpose and browser, expire, and consume atomically', async t => {
  const { db, sqlite } = setup(t);
  const token = randomOAuthValue(), browser = randomOAuthValue();
  await saveAuthTicket(db, 'purpose', token, browser, { value: 1 }, 60000);
  assert.equal(await readAuthTicket(db, 'other', token, browser, true), null);
  assert.equal(await readAuthTicket(db, 'purpose', token, randomOAuthValue(), true), null);
  const results = await Promise.all([readAuthTicket(db, 'purpose', token, browser, true), readAuthTicket(db, 'purpose', token, browser, true)]);
  assert.equal(results.filter(Boolean).length, 1);
  await saveAuthTicket(db, 'purpose', token, browser, {}, 60000);
  sqlite.exec('UPDATE auth_tickets SET expires_at = 0');
  assert.equal(await readAuthTicket(db, 'purpose', token, browser, true), null);
});

test('userinfo returns the actual verified claim and never discloses it without email scope', async t => {
  const { request, sqlite } = setup(t);
  sqlite.exec(`INSERT INTO applications (id,name,client_id,client_secret,redirect_uris,created_at) VALUES ('app','app','client','','[]',1)`);
  sqlite.prepare('INSERT INTO access_tokens VALUES (?, ?, ?, ?, ?, ?)').run('alice-session', 'alice', 'client', 'openid email', Date.now() + 60000, Date.now());
  assert.equal((await (await request('/oauth/userinfo')).json()).email_verified, false);
  sqlite.exec("UPDATE users SET email_verified = 1 WHERE id = 'alice'");
  assert.equal((await (await request('/oauth/userinfo')).json()).email_verified, true);
  sqlite.exec("UPDATE access_tokens SET scope = 'openid profile'");
  const result = await (await request('/oauth/userinfo')).json();
  assert.equal(result.email, undefined);
  assert.equal(result.email_verified, undefined);
});

test('password signup normalizes email, sends verification and remains unverified', async t => {
  const { request, kv, sqlite, mails } = setup(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true }));
  const state = { ...createChallengeState('192.0.2.1'), captchaProvider: 'hcaptcha' };
  kv.set('challenge:signup', JSON.stringify(state));
  const response = await request('/api/auth/register', {
    username: 'newuser', email: ' NEW@Example.Com ',
    p: btoa(`test-password|${'a'.repeat(32)}|${Date.now()}`),
    nonce: 'b'.repeat(32), fp: 'fingerprint', ts: Date.now(),
    challengeId: 'signup', captchaType: 'hcaptcha', 'h-captcha-response': 'proof',
  }, null);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.user.email, 'new@example.com');
  assert.equal(result.user.email_verified, false);
  assert.equal(result.email_verification_sent, true);
  assert.equal(mails[0].to, 'new@example.com');
  assert.equal(sqlite.prepare('SELECT email_verified FROM users WHERE id = ?').get(result.user.id)!.email_verified, 0);
  assert.equal(sqlite.prepare('SELECT user_id FROM sessions WHERE id = ?').get(result.token)!.user_id, result.user.id);
});

for (const changedEmail of [false, true]) {
  test(`social signup ${changedEmail ? 'does not transfer proof to an edited email' : 'stores trusted email verification'}`, async t => {
    const { request, kv, db, identity, sqlite, mails } = setup(t);
    t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true }));
    kv.set('challenge:social', JSON.stringify({ ...createChallengeState('192.0.2.1'), captchaProvider: 'hcaptcha' }));
    const ticket = randomOAuthValue(), browser = randomOAuthValue();
    await saveAuthTicket(db, 'external:pending', ticket, browser,
      { identity: identity({ email: 'new@example.com' }), redirect: '/settings', createdAt: Date.now() }, 60000);
    const response = await request('/api/auth/external/complete', {
      ticket, username: 'newuser', email: changedEmail ? 'edited@example.com' : 'new@example.com', agree_terms: true,
      challengeId: 'social', captchaType: 'hcaptcha', 'h-captcha-response': 'proof',
    }, null, `${ticketCookieName(ticket)}=${browser}`);
    assert.equal(response.status, 201);
    const row = sqlite.prepare("SELECT * FROM users WHERE username = 'newuser'").get()!;
    assert.equal(row.email_verified, changedEmail ? 0 : 1);
    assert.equal(mails.length, changedEmail ? 1 : 0);
    assert.equal(sqlite.prepare('SELECT user_id FROM oauth_accounts').get()!.user_id, row.id);
  });
}
