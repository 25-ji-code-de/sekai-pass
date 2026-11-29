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
import { sendVerificationEmail, type VerificationEmail } from '../src/lib/mailjet.ts';
import { verificationEmailContent } from '../src/lib/verification-email-template.ts';
import { hashPassword } from '../src/lib/password.ts';
import { verifyLinkedExternalEmail } from '../src/lib/external-accounts.ts';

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
  const mails: VerificationEmail[] = [];
  const mailRequests: RequestInit[] = [];
  const emailTransport = {
    async send(message: VerificationEmail): Promise<Response> {
      mails.push(message);
      return Response.json({ Messages: [{ Status: 'success', To: [{ Email: message.to, MessageID: 123, MessageHref: 'https://api.mailjet.com/v3/message/123' }] }] }, { status: 201 });
    },
  };
  function mockFetch(handler: typeof fetch = async () => { throw new Error('Unexpected external request'); }) {
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === 'https://api.mailjet.com/v3.1/send') {
        mailRequests.push(init!);
        const body = JSON.parse(String(init?.body));
        const message = body.Messages[0];
        return emailTransport.send({ from: { name: message.From.Name, email: message.From.Email }, to: message.To[0].Email, subject: message.Subject, text: message.TextPart });
      }
      return handler(input, init);
    });
  }
  mockFetch();
  const kv = new Map<string, string>();
  const env = {
    DB: db, EMAIL_FROM: 'pass@sekai.cc.cd', PUBLIC_ORIGIN: origin,
    MAILJET_API_KEY: 'mailjet_test_public', MAILJET_SECRET_KEY: 'mailjet_test_secret',
    GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret',
    HCAPTCHA_SECRET_KEY: 'test-secret',
    TURNSTILE_SECRET_KEY: 'test-secret',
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
    mockFetch(async (input: string | URL | Request) => {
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
  return { sqlite, db, env, mails, mailRequests, emailTransport, mockFetch, kv, addUser, request, token, identity, mockGitHub, start };
}

test('email verification uses stored proof, current account and a single-use token', async t => {
  const { request, mails, mailRequests, sqlite, token } = setup(t);
  assert.equal((await request('/api/auth/email/send', {}, null)).status, 401);
  const sent = await request('/api/auth/email/send', {});
  assert.equal(sent.status, 200);
  assert.equal(sent.headers.get('cache-control'), 'no-store');
  assert.equal(mails[0].to, 'alice@example.com');
  assert.deepEqual(mails[0].from, { name: 'SEKAI Pass', email: 'pass@sekai.cc.cd' });
  const secret = token();
  const row = sqlite.prepare('SELECT * FROM email_verifications').get()!;
  assert.equal(row.token_hash, await hashAuthValue(secret));
  const headers = new Headers(mailRequests[0].headers);
  assert.equal(headers.get('Authorization'), `Basic ${btoa('mailjet_test_public:mailjet_test_secret')}`);
  const payload = JSON.parse(String(mailRequests[0].body));
  assert.equal(payload.Messages.length, 1);
  assert.deepEqual(payload.Messages[0].To, [{ Email: 'alice@example.com' }]);
  assert.equal(payload.Messages[0].TextPart, mails[0].text);
  assert.ok(payload.Messages[0].HTMLPart.includes('验证电子邮箱地址</a>'));
  assert.ok(payload.Messages[0].HTMLPart.includes(`/verify-email#token=${secret}`));
  assert.equal(payload.Messages[0].TrackClicks, 'disabled');
  assert.equal(payload.Messages[0].TrackOpens, 'disabled');
  assert.notEqual(payload.SandboxMode, true);
  assert.equal(mailRequests[0].redirect, 'manual');
  assert.ok(mailRequests[0].signal instanceof AbortSignal);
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

const inbox = 'verify@sekai.cc.cd';
const trustedAuth = 'mx.cloudflare.net; dkim=pass header.d=example.com header.s=mail header.b=abcdefgh; spf=pass smtp.mailfrom=alice@example.com; dmarc=pass header.from=example.com';
function inboundFixture(subject: string, options: { auth?: string; from?: string; envelopeFrom?: string;
  extra?: string[]; signature?: string; size?: number; to?: string; rawSubject?: string } = {}) {
  const from = options.from ?? 'alice@example.com';
  const raw = [
    `From: Alice <${from}>`, `To: ${options.to ?? inbox}`, `Subject: ${options.rawSubject ?? subject}`,
    `DKIM-Signature: ${options.signature ?? 'v=1; a=rsa-sha256; d=example.com; s=mail; h=from:to:subject; b=abcdefgh12345678; bh=test'}`,
    ...(options.extra ?? []), 'Content-Type: text/plain; charset=utf-8', '', 'I requested this verification.',
  ].join('\r\n');
  let rejected = false;
  const message = {
    from: options.envelopeFrom ?? from, to: inbox, raw: new Response(raw).body,
    rawSize: options.size ?? new TextEncoder().encode(raw).byteLength,
    headers: new Headers({ 'Authentication-Results': options.auth ?? trustedAuth }),
    setReject() { rejected = true; },
    async forward() { throw new Error('Must not forward verification mail'); },
    async reply() { throw new Error('Must not reply to verification mail'); },
  } as unknown as ForwardableEmailMessage;
  return { message, rejected: () => rejected };
}

test('inbound verification needs authenticated receipt and confirmation in the originating session', async t => {
  const { request, env, sqlite } = setup(t);
  env.EMAIL_VERIFY_INBOX = inbox;
  const blocked = await request('/api/apps');
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'email_verification_required');
  assert.equal((await request('/api/auth/email/inbound/start', {}, null)).status, 401);
  const response = await request('/api/auth/email/inbound/start', {});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const challenge = await response.json();
  const row = sqlite.prepare('SELECT * FROM inbound_email_verifications').get()!;
  assert.equal(row.token_hash, await hashAuthValue(challenge.token));
  assert.equal(row.session_hash, await hashAuthValue('alice-session'));
  assert.ok(!JSON.stringify(row).includes(challenge.token));
  assert.equal((await request('/api/auth/email/inbound/confirm', { token: challenge.token })).status, 400);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM inbound_email_verifications').get()!.n, 1);
  const fixture = inboundFixture(challenge.subject);
  await worker.email(fixture.message, env);
  assert.equal(fixture.rejected(), false);
  assert.equal(sqlite.prepare("SELECT email_verified FROM users WHERE id = 'alice'").get()!.email_verified, 0, 'receipt alone must not verify');
  assert.equal((await (await request('/api/auth/email/inbound')).json()).state, 'received');
  assert.equal((await (await request('/api/auth/email/inbound', undefined, 'bob')).json()).state, 'none');
  assert.equal((await request('/api/auth/email/inbound/confirm', { token: challenge.token }, 'bob')).status, 400);
  sqlite.prepare('UPDATE sessions SET id = ? WHERE id = ?').run('other-session', 'alice-session');
  const other = await worker.fetch(new Request(origin + '/api/auth/email/inbound/confirm', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer other-session' },
    body: JSON.stringify({ token: challenge.token }),
  }), env);
  assert.equal(other.status, 400, 'same user in a different session cannot confirm');
  sqlite.prepare('UPDATE sessions SET id = ? WHERE id = ?').run('alice-session', 'other-session');
  assert.equal((await request('/api/auth/email/inbound/confirm', { token: challenge.token })).status, 200);
  assert.equal((await (await request('/api/auth/me')).json()).email_verified, true);
  assert.equal((await request('/api/apps')).status, 200, 'inbound confirmation unlocks application access');
  assert.equal((await request('/api/auth/email/inbound/confirm', { token: challenge.token })).status, 400);
  assert.equal((await (await request('/api/auth/email/inbound')).json()).state, 'verified');
  const replay = inboundFixture(challenge.subject);
  await worker.email(replay.message, env);
  assert.equal(replay.rejected(), true);
});

for (const [name, options] of Object.entries({
  'SPF-only authentication': { auth: 'mx.cloudflare.net; spf=pass; dmarc=pass header.from=example.com' },
  'DMARC failure': { auth: trustedAuth.replace('dmarc=pass', 'dmarc=fail') },
  'untrusted authentication service': { auth: trustedAuth.replace('mx.cloudflare.net', 'attacker.example') },
  'forged second authentication result': { auth: 'mx.cloudflare.net; dkim=fail; dmarc=fail, ' + trustedAuth },
  'pass embedded in comment': { auth: 'mx.cloudflare.net (pretend; dkim=pass header.d=example.com header.s=mail header.b=abcdefgh; dmarc=pass header.from=example.com); dmarc=fail' },
  'pass embedded in quoted reason': { auth: 'mx.cloudflare.net; dkim=fail reason="bad; dkim=pass header.d=example.com header.s=mail header.b=abcdefgh"; dmarc=fail reason="bad; dmarc=pass header.from=example.com"' },
  'ambiguous DMARC verdict': { auth: trustedAuth + '; dmarc=fail header.from=example.com' },
  'wrong DKIM signer': { auth: trustedAuth.replace('header.d=example.com', 'header.d=attacker.example') },
  'wrong DKIM signature reference': { auth: trustedAuth.replace('header.b=abcdefgh', 'header.b=zzzzzzzz') },
  'wrong DKIM selector': { auth: trustedAuth.replace('header.s=mail', 'header.s=unverified') },
  'wrong authenticated From domain': { auth: trustedAuth.replace('header.from=example.com', 'header.from=other.example') },
  'unsigned subject': { signature: 'v=1; d=example.com; s=mail; h=from:to; b=abcdefgh12345678' },
  'unsigned recipient': { signature: 'v=1; d=example.com; s=mail; h=from:subject; b=abcdefgh12345678' },
  'duplicate DKIM tags': { signature: 'v=1; d=attacker.example; d=example.com; s=mail; h=from:to:subject; b=abcdefgh12345678' },
  'forged signature copying a passing signature prefix': { signature: 'v=1; d=example.com; s=mail; h=from:to; b=abcdefgh12345678', extra: ['DKIM-Signature: v=1; d=example.com; s=mail; h=from:to:subject; b=abcdefghFORGED'] },
  'properties hidden in quoted reason': { auth: 'mx.cloudflare.net; dkim=pass reason="ok header.d=example.com header.s=mail header.b=abcdefgh"; dmarc=pass header.from=example.com' },
  'empty envelope used for bounces': { envelopeFrom: '' },
  'envelope matching without authenticated From': { envelopeFrom: 'alice@example.com', auth: 'mx.cloudflare.net; spf=pass; dmarc=fail' },
  'wrong account email': { from: 'bob@example.com' },
  'multiple From mailboxes': { from: 'alice@example.com>, Bob <bob@example.com' },
  'duplicate From header': { extra: ['From: bob@example.com'] },
  'duplicate Subject header': { extra: ['Subject: unrelated'] },
  'duplicate To header': { extra: ['To: attacker@example.com'] },
  'different sender': { extra: ['Sender: attacker@example.com'] },
  'wrong signed recipient': { to: 'attacker@example.com' },
  'automatic response': { extra: ['Auto-Submitted: auto-replied'] },
  'mailing list': { extra: ['List-Id: list.example.com'] },
  'bulk mail': { extra: ['Precedence: bulk'] },
  'reply': { extra: ['In-Reply-To: <old@example.com>'] },
  'reply subject': { rawSubject: 'Re: SEKAI-PASS-VERIFY ' + 'a'.repeat(43) },
  'oversize message': { size: 256 * 1024 + 1 },
})) {
  test(`inbound rejects ${name} without consuming the pending challenge`, async t => {
    const { request, env, sqlite } = setup(t);
    env.EMAIL_VERIFY_INBOX = inbox;
    const challenge = await (await request('/api/auth/email/inbound/start', {})).json();
    const fixture = inboundFixture(challenge.subject, options);
    await worker.email(fixture.message, env);
    assert.equal(fixture.rejected(), true);
    assert.equal(sqlite.prepare('SELECT received_at FROM inbound_email_verifications').get()!.received_at, null);
    assert.equal(sqlite.prepare("SELECT email_verified FROM users WHERE id = 'alice'").get()!.email_verified, 0);
  });
}

test('inbound accepts only the first trusted authentication result and a MIME-encoded subject', async t => {
  const { request, env } = setup(t); env.EMAIL_VERIFY_INBOX = inbox;
  const challenge = await (await request('/api/auth/email/inbound/start', {})).json();
  const fixture = inboundFixture(challenge.subject, {
    auth: trustedAuth.replace('dkim=pass', 'dkim=pass (comment, with; punctuation)') + ', attacker.example; dmarc=fail',
    envelopeFrom: 'bounce@provider.example',
    rawSubject: '=?UTF-8?B?' + Buffer.from(challenge.subject).toString('base64') + '?=',
  });
  await worker.email(fixture.message, env); assert.equal(fixture.rejected(), false);
});

for (const condition of ['expired', 'email changed', 'duplicate email', 'deleted account', 'replaced token']) {
  test(`inbound proof fails after ${condition}`, async t => {
    const { request, env, sqlite, addUser } = setup(t); env.EMAIL_VERIFY_INBOX = inbox;
    const challenge = await (await request('/api/auth/email/inbound/start', {})).json();
    if (condition === 'expired') sqlite.exec('UPDATE inbound_email_verifications SET expires_at = 0');
    if (condition === 'email changed') sqlite.exec("UPDATE users SET email = 'new@example.com' WHERE id = 'alice'");
    if (condition === 'duplicate email') addUser('duplicate', 'ALICE@example.com');
    if (condition === 'deleted account') sqlite.exec("DELETE FROM users WHERE id = 'alice'");
    if (condition === 'replaced token') {
      sqlite.exec('DELETE FROM auth_rate_limits');
      await request('/api/auth/email/inbound/start', {});
    }
    const fixture = inboundFixture(challenge.subject); await worker.email(fixture.message, env);
    assert.equal(fixture.rejected(), true);
    assert.notEqual((await request('/api/auth/email/inbound/confirm', { token: challenge.token })).status, 200);
  });
}

test('inbound confirmation rechecks expiry and account email after receipt', async t => {
  const { request, env, sqlite } = setup(t); env.EMAIL_VERIFY_INBOX = inbox;
  const challenge = await (await request('/api/auth/email/inbound/start', {})).json();
  await worker.email(inboundFixture(challenge.subject).message, env);
  sqlite.exec('UPDATE inbound_email_verifications SET expires_at = 0');
  assert.equal((await request('/api/auth/email/inbound/confirm', { token: challenge.token })).status, 400);
  sqlite.prepare('UPDATE inbound_email_verifications SET expires_at = ?').run(Date.now() + 60000);
  sqlite.exec("UPDATE users SET email = 'new@example.com' WHERE id = 'alice'");
  assert.equal((await request('/api/auth/email/inbound/confirm', { token: challenge.token })).status, 400);
});

test('inbound rate limits do not block outbound mail and disabled routing creates no challenge', async t => {
  const { request, env, sqlite } = setup(t);
  assert.equal((await (await request('/api/auth/email/inbound')).json()).available, false);
  assert.equal((await request('/api/auth/email/inbound/start', {})).status, 503);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get()!.n, 0);
  env.EMAIL_VERIFY_INBOX = inbox;
  assert.equal((await request('/api/auth/email/inbound/start', {})).status, 200);
  const limited = await request('/api/auth/email/inbound/start', {});
  assert.equal(limited.status, 429); assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await request('/api/auth/email/send', {})).status, 200);
  sqlite.exec("DELETE FROM auth_rate_limits WHERE key LIKE 'inbound:minute:%'; UPDATE auth_rate_limits SET count = 5 WHERE key LIKE 'inbound:hour:%'");
  assert.equal((await request('/api/auth/email/inbound/start', {})).status, 429);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM auth_rate_limits WHERE key LIKE 'inbound:minute:%'").get()!.n, 0);
});

test('branded mail retains the same one-time link in HTML and text without click tracking', () => {
  const token = randomOAuthValue();
  const content = verificationEmailContent(origin, token);
  assert.ok(content.text.includes(`${origin}/verify-email#token=${token}`));
  assert.equal(content.html.match(new RegExp(`#token=${token}`, 'g'))?.length, 3);
  assert.ok(content.html.includes('alt="SEKAI Pass"'));
  assert.ok(content.html.includes('/images/email/sekai-pass-light.png'));
  assert.ok(content.html.includes('font-family:Inter,Arial'));
  assert.ok(!content.html.includes('<script'));
  assert.throws(() => verificationEmailContent('https://user:pass@example.com', token));
  assert.throws(() => verificationEmailContent(origin, '<script>'));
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
  const { env, db, sqlite, emailTransport } = setup(t);
  await assert.rejects(requestEmailVerification({ DB: db }, 'alice', 'ip'), /暂时不可用/);
  emailTransport.send = async () => { throw new Error('private upstream detail'); };
  await assert.rejects(requestEmailVerification(env, 'alice', 'ip'), /发送失败/);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM email_verifications').get()!.n, 0);
  assert.equal(sqlite.prepare('SELECT email_verified FROM users WHERE id = ?').get('alice')!.email_verified, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get()!.n, 0);
});

test('provider rejection refunds all limits, reports a useful error and permits immediate retry', async t => {
  const { emailTransport, request, sqlite, mails } = setup(t);
  const send = emailTransport.send;
  const logs: string[] = [];
  t.mock.method(console, 'error', (entry: string) => logs.push(entry));
  emailTransport.send = async () => Response.json({ ErrorCode: 'send-0008', ErrorMessage: 'private alice@example.com token=secret' }, { status: 403 });
  for (let i = 0; i < 6; i++) {
    const response = await request('/api/auth/email/send', {});
    assert.equal(response.status, 503, 'failed attempts never exhaust the minute or hourly quota');
    const result = await response.json();
    assert.equal(result.code, 'email_delivery_unavailable');
    assert.match(result.error, /不会消耗您的发送配额/);
    assert.equal(response.headers.get('Retry-After'), null);
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get()!.n, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM email_verifications').get()!.n, 0);
  assert.ok(logs.every(entry => JSON.parse(entry).provider_code === 'E_MAILJET_CONFIGURATION'));
  assert.ok(logs.every(entry => !entry.includes('alice@example.com') && !entry.includes('secret')));
  emailTransport.send = send;
  assert.equal((await request('/api/auth/email/send', {})).status, 200);
  assert.equal(mails.length, 1);
  const limited = await request('/api/auth/email/send', {});
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  assert.equal(sqlite.prepare('SELECT count FROM auth_rate_limits WHERE key = ?').get('verify:hour:alice')!.count, 1);
});

for (const scenario of [
  { name: 'sending quota exhausted', status: 402, body: {}, code: 'email_service_limited' },
  { name: 'suspended account', status: 401, body: { ErrorCode: 'mj-0001' }, code: 'email_delivery_unavailable' },
  { name: 'domain not authenticated', status: 403, body: { ErrorCode: 'send-0008' }, code: 'email_delivery_unavailable' },
  { name: 'provider throttling', status: 429, body: {}, code: 'email_service_limited' },
  { name: 'invalid key', status: 401, body: { ErrorCode: 'mj-0015' }, code: 'email_delivery_unavailable' },
  { name: 'provider outage', status: 503, body: {}, code: 'email_send_failed' },
  { name: 'redirect instead of provider response', status: 302, body: {}, code: 'email_send_failed' },
  { name: 'successful HTTP response without an email ID', status: 201, body: { success: true }, code: 'email_send_failed' },
  { name: 'sandbox success without delivery', status: 200, body: { Messages: [{ Status: 'success', To: [{ Email: 'alice@example.com' }] }] }, code: 'email_send_failed' },
  { name: 'nested error despite HTTP success', status: 200, body: { Messages: [{ Status: 'error', Errors: [{ StatusCode: 403, ErrorCode: 'send-0008', ErrorMessage: 'private alice@example.com token=secret' }] }] }, code: 'email_delivery_unavailable' },
  { name: 'nested rate limit despite HTTP success', status: 201, body: { Messages: [{ Status: 'error', Errors: [{ StatusCode: 429 }] }] }, code: 'email_service_limited' },
  { name: 'success for the wrong recipient', status: 201, body: { Messages: [{ Status: 'success', To: [{ Email: 'bob@example.com', MessageID: 123 }] }] }, code: 'email_send_failed' },
  { name: 'success contradicting an error', status: 201, body: { Messages: [{ Status: 'success', Errors: [{ StatusCode: 403 }], To: [{ Email: 'alice@example.com', MessageID: 123 }] }] }, code: 'email_send_failed' },
  { name: 'scheduled instead of accepted', status: 202, body: { Messages: [{ Status: 'success', To: [{ Email: 'alice@example.com', MessageID: 123 }] }] }, code: 'email_send_failed' },
]) {
  test(`Mailjet ${scenario.name} never reports sent or spends user quota`, async t => {
    const { request, sqlite, emailTransport } = setup(t);
    emailTransport.send = async () => Response.json(scenario.body, { status: scenario.status });
    const response = await request('/api/auth/email/send', {});
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.code, scenario.code);
    assert.equal(body.sent, undefined);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get()!.n, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM email_verifications').get()!.n, 0);
  });
}

test('either missing Mailjet credential fails before reserving quota or attempting a network call', async t => {
  const { env, request, sqlite, mailRequests } = setup(t);
  for (const key of ['MAILJET_API_KEY', 'MAILJET_SECRET_KEY'] as const) {
    const value = env[key];
    delete env[key];
    assert.equal((await request('/api/auth/email/send', {})).status, 503);
    assert.equal(mailRequests.length, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get()!.n, 0);
    env[key] = value;
  }
});

test('Mailjet request timeout refunds quota and never logs the transport error details', async t => {
  const { request, sqlite } = setup(t);
  const logs: string[] = [];
  t.mock.method(console, 'error', (entry: string) => logs.push(entry));
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 15000);
    return AbortSignal.abort(new DOMException('secret payload', 'TimeoutError'));
  });
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init: RequestInit) => {
    init.signal!.throwIfAborted();
    throw new Error('expected abort');
  });
  assert.equal((await request('/api/auth/email/send', {})).status, 503);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get()!.n, 0);
  assert.ok(logs.every(entry => !entry.includes('secret')));
  assert.equal(JSON.parse(logs[0]).provider_code, 'E_MAILJET_TIMEOUT');
});

test('Mailjet preserves 64-bit message IDs without following provider URLs', async t => {
  const message = { from: { name: 'SEKAI Pass', email: 'pass@sekai.cc.cd' }, to: 'alice@example.com', subject: 'test', text: 'test' };
  let href = 'https://api.mailjet.com/v3/message/576460757329889862';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(`{"Messages":[{"Status":"success","To":[{"Email":"alice@example.com","MessageID":576460757329889862,"MessageHref":"${href}"}]}]}`, { status: 201 });
  });
  assert.equal(await sendVerificationEmail('public', 'secret', message), '576460757329889862');
  href = 'https://other.example/collect';
  await assert.rejects(sendVerificationEmail('public', 'secret', message), /E_MAILJET_INVALID_RESPONSE/);
  assert.equal(requests, 2, 'the only requests are the two send attempts');
});

test('hour or IP denial refunds earlier reservations without consuming additional allowance', async t => {
  const { request, sqlite, mails } = setup(t);
  const ipKey = 'verify:ip:' + await hashAuthValue('192.0.2.1');
  for (const [key, max] of [['verify:hour:alice', 5], [ipKey, 20]] as const) {
    sqlite.exec('DELETE FROM auth_rate_limits');
    sqlite.prepare('INSERT INTO auth_rate_limits VALUES (?, ?, ?)').run(key, max, Date.now() + 120000);
    const response = await request('/api/auth/email/send', {});
    assert.equal(response.status, 429);
    assert.ok(Number(response.headers.get('Retry-After')) > 60);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get()!.n, 1);
    assert.equal(sqlite.prepare('SELECT count FROM auth_rate_limits WHERE key = ?').get(key)!.count, max);
  }
  assert.equal(mails.length, 0);
});

test('an in-flight send excludes concurrent requests and refunds its reservation if it fails', async t => {
  const { emailTransport, request, sqlite } = setup(t);
  const send = emailTransport.send;
  let entered!: () => void, rejectSend!: (error: Error) => void;
  const enteredSend = new Promise<void>(resolve => { entered = resolve; });
  emailTransport.send = () => { entered(); return new Promise((_, reject) => { rejectSend = reject; }); };
  const pending = request('/api/auth/email/send', {});
  await enteredSend;
  assert.equal((await request('/api/auth/email/send', {})).status, 429);
  rejectSend(new Error('unavailable'));
  assert.equal((await pending).status, 503);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get()!.n, 0);
  emailTransport.send = send;
  assert.equal((await request('/api/auth/email/send', {})).status, 200);
});

test('a failed resend preserves the previously delivered token and successful-send quota', async t => {
  const { emailTransport, request, sqlite, token } = setup(t);
  await request('/api/auth/email/send', {});
  const previous = token();
  sqlite.exec("DELETE FROM auth_rate_limits WHERE key LIKE 'verify:minute:%'");
  emailTransport.send = async () => { throw new Error('unavailable'); };
  assert.equal((await request('/api/auth/email/send', {})).status, 503);
  assert.equal(sqlite.prepare("SELECT count FROM auth_rate_limits WHERE key = 'verify:hour:alice'").get()!.count, 1);
  assert.equal((await request('/api/auth/email/verify', { token: previous })).status, 200);
});

test('rollback does not erase a newer rate-limit window or overwrite a newer verification token', async t => {
  const { emailTransport, request, sqlite } = setup(t);
  let entered!: () => void, rejectSend!: (error: Error) => void;
  const enteredSend = new Promise<void>(resolve => { entered = resolve; });
  emailTransport.send = () => { entered(); return new Promise((_, reject) => { rejectSend = reject; }); };
  const pending = request('/api/auth/email/send', {});
  await enteredSend;
  sqlite.exec('UPDATE auth_rate_limits SET reset_at = reset_at + 3600000');
  sqlite.exec("UPDATE email_verifications SET token_hash = 'newer-token'");
  rejectSend(new Error('unavailable'));
  assert.equal((await pending).status, 503);
  assert.equal(sqlite.prepare('SELECT SUM(count) AS n FROM auth_rate_limits').get()!.n, 3);
  assert.equal(sqlite.prepare('SELECT token_hash FROM email_verifications').get()!.token_hash, 'newer-token');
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

test('legacy accounts must verify before explicit authenticated linking', async t => {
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
  assert.equal((await request('/api/auth/external/link-pending', payload, 'alice', pendingCookie)).status, 403);
  sqlite.exec('UPDATE users SET email_verified = 1');
  assert.equal((await request('/api/auth/external/link-pending', payload, 'bob', pendingCookie)).status, 409);
  assert.equal((await request('/api/auth/external/link-pending', payload, 'alice', pendingCookie)).status, 200);
  assert.equal(sqlite.prepare('SELECT user_id FROM oauth_accounts').get()!.user_id, 'alice');
  assert.equal(sqlite.prepare('SELECT email_verified FROM users WHERE id = ?').get('alice')!.email_verified, 1);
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
  assert.equal(handoff.verification_required, true);
  assert.equal(handoff.redirect, '/verify-email?continue=%2Fsettings');
  assert.equal(sqlite.prepare("SELECT email_verified FROM users WHERE id = 'bob'").get()!.email_verified, 0);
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
  assert.equal((await request('/oauth/userinfo')).status, 401);
  sqlite.exec("UPDATE users SET email_verified = 1 WHERE id = 'alice'");
  assert.equal((await (await request('/oauth/userinfo')).json()).email_verified, true);
  sqlite.exec("UPDATE access_tokens SET scope = 'openid profile'");
  const result = await (await request('/oauth/userinfo')).json();
  assert.equal(result.email, undefined);
  assert.equal(result.email_verified, undefined);
});

test('password signup normalizes email, sends verification and remains unverified', async t => {
  const { request, kv, sqlite, mails, mockFetch } = setup(t);
  mockFetch(async () => Response.json({ success: true }));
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

test('password login issues a restricted session that gains access only after email confirmation', async t => {
  const { request, kv, sqlite, env, mails, token, mockFetch } = setup(t);
  sqlite.prepare("UPDATE users SET hashed_password = ? WHERE id = 'alice'").run(await hashPassword('test-password'));
  mockFetch(async () => Response.json({ success: true }));
  kv.set('challenge:login', JSON.stringify(createChallengeState('192.0.2.1')));
  const response = await request('/api/auth/login', {
    username: 'alice', p: btoa(`test-password|${'a'.repeat(32)}|${Date.now()}`),
    nonce: 'b'.repeat(32), fp: 'fingerprint', ts: Date.now(),
    challengeId: 'login', captchaType: 'turnstile', 'cf-turnstile-response': 'proof',
  }, null);
  assert.equal(response.status, 200);
  const login = await response.json();
  assert.equal(login.verification_required, true);
  assert.equal(login.user.email_verified, false);
  const authenticated = (path: string, method = 'GET', body?: unknown) => worker.fetch(new Request(origin + path, {
    method, headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  for (const [method, path] of [
    ['GET', '/api/apps'], ['POST', '/api/apps'], ['PUT', '/api/auth/profile'],
    ['GET', '/api/auth/passkeys'], ['POST', '/api/auth/passkeys/register/options'],
    ['POST', '/api/auth/passkeys/register/verify'], ['DELETE', '/api/auth/passkeys/example'],
    ['GET', '/api/auth/external/accounts'], ['DELETE', '/api/auth/external/accounts/github'],
    ['POST', '/api/auth/external/link-pending'], ['GET', '/api/oauth/authorize'],
  ]) {
    const blocked = await authenticated(path, method);
    assert.equal(blocked.status, 403, `${method} ${path}`);
    assert.equal((await blocked.json()).code, 'email_verification_required');
  }
  assert.equal((await authenticated('/api/auth/external/github/start', 'POST', { mode: 'link' })).status, 403);
  assert.equal((await authenticated('/api/auth/me')).status, 200);
  assert.equal((await authenticated('/api/auth/email/send', 'POST', {})).status, 200);
  assert.equal(mails.length, 1);
  assert.equal((await authenticated('/api/auth/email/verify', 'POST', { token: token() })).status, 200);
  assert.equal((await authenticated('/api/apps')).status, 200);
  assert.equal((await authenticated('/api/auth/passkeys')).status, 200);
  assert.equal((await request('/api/auth/logout', {}, 'bob')).status, 200, 'unverified accounts can log out');
});

test('only a bound subject with authoritative, unchanged, unique email can verify a legacy account', async t => {
  const { db, identity, sqlite, addUser } = setup(t);
  await verifyLinkedExternalEmail(db, 'alice', identity());
  assert.equal(sqlite.prepare("SELECT email_verified FROM users WHERE id = 'alice'").get()!.email_verified, 0);
  sqlite.exec("INSERT INTO oauth_accounts VALUES ('github', '123', 'alice', 1)");
  for (const overrides of [{ emailVerified: false }, { emailAuthority: false }, { email: 'bob@example.com' }, { subject: 'other' }]) {
    await verifyLinkedExternalEmail(db, 'alice', identity(overrides));
    assert.equal(sqlite.prepare("SELECT email_verified FROM users WHERE id = 'alice'").get()!.email_verified, 0);
  }
  addUser('duplicate', 'ALICE@EXAMPLE.COM');
  await verifyLinkedExternalEmail(db, 'alice', identity());
  assert.equal(sqlite.prepare("SELECT email_verified FROM users WHERE id = 'alice'").get()!.email_verified, 0);
  sqlite.exec("DELETE FROM users WHERE id = 'duplicate'");
  await verifyLinkedExternalEmail(db, 'alice', identity());
  assert.equal(sqlite.prepare("SELECT email_verified FROM users WHERE id = 'alice'").get()!.email_verified, 1);
});

test('trusted login through an existing subject verifies email and continues directly', async t => {
  const { request, start, mockGitHub, sqlite } = setup(t);
  mockGitHub();
  sqlite.exec("INSERT INTO oauth_accounts VALUES ('github', '123', 'alice', 1)");
  const { state, cookie } = await start();
  const response = await request('/api/auth/external/github/callback?state=' + state + '&code=code', undefined, null, cookie);
  const ticket = new URL(response.headers.get('location')!, origin).searchParams.get('ticket')!;
  const browser = response.headers.get('set-cookie')!.match(new RegExp(ticketCookieName(ticket) + '=([^;]+)'))![1];
  const handoff = await (await request('/api/auth/external/handoff', { ticket }, null, `${ticketCookieName(ticket)}=${browser}`)).json();
  assert.equal(handoff.verification_required, false);
  assert.equal(handoff.redirect, '/settings');
  assert.equal(sqlite.prepare("SELECT email_verified FROM users WHERE id = 'alice'").get()!.email_verified, 1);
});

test('legacy unverified authorization codes and refresh tokens cannot mint application tokens', async t => {
  const { sqlite, env } = setup(t);
  const now = Date.now();
  sqlite.exec(`INSERT INTO applications (id,name,client_id,client_secret,redirect_uris,created_at)
    VALUES ('app','app','client','','["https://app.example/callback"]',1)`);
  sqlite.prepare(`INSERT INTO auth_codes (code,user_id,client_id,redirect_uri,code_challenge,code_challenge_method,scope,expires_at,created_at)
    VALUES ('old-code','alice','client','https://app.example/callback','E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM','S256','profile',?,?)`)
    .run(now + 60000, now);
  sqlite.prepare(`INSERT INTO refresh_tokens (token,user_id,client_id,scope,expires_at,created_at)
    VALUES ('old-refresh','alice','client','profile',?,?)`).run(now + 60000, now);
  const redeem = (grant: string) => worker.fetch(new Request(origin + '/oauth/token', { method: 'POST', body: new URLSearchParams({
    grant_type: grant, client_id: 'client', code: 'old-code', refresh_token: 'old-refresh',
    redirect_uri: 'https://app.example/callback', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
  }) }), env);
  for (const grant of ['authorization_code', 'refresh_token']) {
    const result = await redeem(grant);
    assert.equal(result.status, 400);
    assert.equal((await result.json()).error, 'invalid_grant');
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM access_tokens').get()!.n, 0);
  sqlite.exec("UPDATE users SET email_verified = 1 WHERE id = 'alice'");
  assert.equal((await redeem('authorization_code')).status, 200);
  assert.equal((await redeem('refresh_token')).status, 200);
});

for (const changedEmail of [false, true]) {
  test(`social signup ${changedEmail ? 'does not transfer proof to an edited email' : 'stores trusted email verification'}`, async t => {
    const { request, kv, db, identity, sqlite, mails, mockFetch } = setup(t);
    mockFetch(async () => Response.json({ success: true }));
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
