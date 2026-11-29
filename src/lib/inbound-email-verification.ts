// SPDX-License-Identifier: Apache-2.0
import PostalMime, { addressParser, type Email } from 'postal-mime';
import { randomOAuthValue } from './external-auth.ts';
import { EmailVerificationError, EMAIL_VERIFICATION_TTL, hashAuthValue, isEmailVerified, normalizeEmail,
  rateLimit, refundReservations } from './email-verification.ts';

type InboundEnv = { DB: D1Database; EMAIL_VERIFY_INBOX?: string };
const MAX_EMAIL_BYTES = 256 * 1024;
const SUBJECT_PREFIX = 'SEKAI-PASS-VERIFY ';

async function account(db: D1Database, userId: string) {
  const user = await db.prepare('SELECT email, email_verified FROM users WHERE id = ?')
    .bind(userId).first<{ email: string; email_verified: number }>();
  if (!user) throw new EmailVerificationError('账号不存在。', 400);
  return user;
}

export async function startInboundVerification(env: InboundEnv, userId: string, sessionId: string, ip: string) {
  const recipient = normalizeEmail(env.EMAIL_VERIFY_INBOX);
  if (!recipient) throw new EmailVerificationError('通过发信验证暂不可用，请稍后重试。', 503);
  const user = await account(env.DB, userId);
  if (isEmailVerified(user.email_verified)) return { verified: true as const };
  const email = normalizeEmail(user.email);
  const duplicates = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE lower(trim(email)) = ?')
    .bind(email).first<{ n: number }>();
  if (!email || duplicates?.n !== 1) throw new EmailVerificationError('该邮箱无法用于验证，请联系管理员处理。', 409);
  const now = Date.now();
  const token = randomOAuthValue();
  const tokenHash = await hashAuthValue(token);
  const sessionHash = await hashAuthValue(sessionId);
  const reservations: Awaited<ReturnType<typeof rateLimit>>[] = [];
  try {
    reservations.push(await rateLimit(env.DB, `inbound:minute:${userId}`, 1, 60_000, now));
    reservations.push(await rateLimit(env.DB, `inbound:hour:${userId}`, 5, 3_600_000, now));
    reservations.push(await rateLimit(env.DB, `inbound:ip:${await hashAuthValue(ip)}`, 20, 3_600_000, now));
    await env.DB.prepare(`INSERT INTO inbound_email_verifications (user_id, email, session_hash, token_hash, expires_at, received_at)
      VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT(user_id) DO UPDATE SET email = excluded.email,
      session_hash = excluded.session_hash, token_hash = excluded.token_hash, expires_at = excluded.expires_at, received_at = NULL`)
      .bind(userId, user.email, sessionHash, tokenHash, now + EMAIL_VERIFICATION_TTL).run();
  } catch (error) {
    if (reservations.length) await env.DB.batch(refundReservations(env.DB, reservations));
    throw error;
  }
  return { verified: false as const, token, recipient, subject: SUBJECT_PREFIX + token,
    body: '这封邮件由我主动发送，用于验证我的 SEKAI Pass 账号邮箱。', expires_at: now + EMAIL_VERIFICATION_TTL };
}

export async function inboundVerificationStatus(env: InboundEnv, userId: string, sessionId: string) {
  const user = await account(env.DB, userId);
  if (isEmailVerified(user.email_verified)) return { available: !!normalizeEmail(env.EMAIL_VERIFY_INBOX), state: 'verified' };
  if (!normalizeEmail(env.EMAIL_VERIFY_INBOX)) return { available: false, state: 'unavailable' };
  const row = await env.DB.prepare(`SELECT expires_at, received_at FROM inbound_email_verifications
    WHERE user_id = ? AND email = ? AND session_hash = ?`)
    .bind(userId, user.email, await hashAuthValue(sessionId)).first<{ expires_at: number; received_at: number | null }>();
  if (!row) return { available: true, state: 'none' };
  return { available: true, state: row.expires_at <= Date.now() ? 'expired' : row.received_at === null ? 'pending' : 'received', expires_at: row.expires_at };
}

export async function confirmInboundVerification(env: InboundEnv, userId: string, sessionId: string, token: unknown) {
  if (!normalizeEmail(env.EMAIL_VERIFY_INBOX)) throw new EmailVerificationError('通过发信验证暂不可用。', 503);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new EmailVerificationError('验证请求无效，请重新生成。', 400);
  const tokenHash = await hashAuthValue(token);
  const sessionHash = await hashAuthValue(sessionId);
  const now = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE users SET email_verified = 1, email_verified_at = ?, updated_at = ?
      WHERE id = ? AND email_verified = 0 AND EXISTS (
        SELECT 1 FROM inbound_email_verifications v WHERE v.user_id = users.id AND v.email = users.email
        AND v.session_hash = ? AND v.token_hash = ? AND v.received_at IS NOT NULL AND v.expires_at > ?)
      AND (SELECT COUNT(*) FROM users other WHERE lower(trim(other.email)) = lower(trim(users.email))) = 1`)
      .bind(now, now, userId, sessionHash, tokenHash, now),
    env.DB.prepare(`DELETE FROM inbound_email_verifications WHERE user_id = ? AND session_hash = ? AND token_hash = ?
      AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email_verified = 1)`)
      .bind(userId, sessionHash, tokenHash, userId),
    env.DB.prepare('DELETE FROM email_verifications WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email_verified = 1)')
      .bind(userId, userId),
  ]);
  if (results[0].meta.changes !== 1) throw new EmailVerificationError('尚未收到符合要求的邮件，或验证请求已失效。请确认发件邮箱，并在发起验证的浏览器中重试。', 400);
}

// Cloudflare prepends its own Authentication-Results. Headers may concatenate
// duplicates with commas: never search a later, sender-supplied result for pass.
// Respect quoted strings and nested comments so neither can introduce a clause.
function firstAuthFields(header: string | null): string[] {
  if (!header || header.length > 16384) return [];
  const fields: string[] = [];
  let field = '', comments = 0, quoted = false, escaped = false;
  for (const char of header) {
    if (escaped) { if (!comments) field += char; escaped = false; continue; }
    if (char === '\\' && (comments || quoted)) { if (!comments) field += char; escaped = true; continue; }
    if (comments) { if (char === '(') comments++; if (char === ')') comments--; if (comments > 8) return []; continue; }
    if (char === '"') { quoted = !quoted; field += char; continue; }
    if (!quoted && char === '(') { comments = 1; field += ' '; continue; }
    if (!quoted && char === ')') return [];
    if (!quoted && char === ',') break;
    if (!quoted && char === ';') { fields.push(field.trim()); field = ''; } else field += char;
  }
  if (comments || quoted || escaped) return [];
  fields.push(field.trim());
  return /^mx\.cloudflare\.net(?:\s+1)?$/i.test(fields[0]) ? fields.slice(1) : [];
}

function properties(field: string) {
  const values = new Map<string, string>();
  let remaining = field;
  while (remaining) {
    const match = /^\s*([a-z][a-z0-9_.-]*)=(?:"([^"\\]*)"|([^\s"]+))(?:\s+|$)/i.exec(remaining);
    if (!match) return new Map<string, string>();
    const name = match[1].toLowerCase();
    if (values.has(name)) return new Map<string, string>();
    values.set(name, match[2] ?? match[3]);
    remaining = remaining.slice(match[0].length);
  }
  return values;
}

function authenticatedMessage(headers: Headers, email: Email, domain: string): boolean {
  const fields = firstAuthFields(headers.get('authentication-results'));
  const dmarc = fields.filter(field => /^dmarc(?:\/\d+)?=/i.test(field));
  if (dmarc.length !== 1 || !/^dmarc=pass(?:\s|$)/i.test(dmarc[0])
    || properties(dmarc[0]).get('header.from')?.toLowerCase() !== domain) return false;
  const passing = fields.filter(field => /^dkim=pass(?:\s|$)/i.test(field)).map(properties);
  const signatures = email.headers.filter(header => header.key === 'dkim-signature').map(header => {
    const tags = new Map<string, string>();
    for (const part of header.value.split(';')) {
      const match = /^\s*([a-z]+)\s*=\s*([\s\S]*)$/i.exec(part);
      if (!match) continue;
      const name = match[1].toLowerCase();
      if (tags.has(name)) return null;
      tags.set(name, match[2].replace(/\s/g, ''));
    }
    return tags;
  });
  return passing.some(result => {
    const prefix = result.get('header.b');
    if (result.get('header.d')?.toLowerCase() !== domain || !prefix || !/^[A-Za-z0-9+/]{8,}={0,2}$/.test(prefix)) return false;
    // Never pair a passing result with a second, forged signature that happens
    // to copy its b= prefix but claims a different set of signed headers.
    const matching = signatures.filter(tags => tags?.get('b')?.startsWith(prefix));
    if (matching.length !== 1) return false;
    const tags = matching[0]!;
    if (tags.get('d')?.toLowerCase() !== domain || result.get('header.s') !== tags.get('s')) return false;
    const signed = tags.get('h')?.toLowerCase().split(':') ?? [];
    // A valid signature over an unrelated message must not be reusable by
    // inserting our challenge into an unsigned Subject or changing To.
    return ['from', 'to', 'subject'].every(name => signed.includes(name));
  });
}

async function boundedRaw(message: ForwardableEmailMessage) {
  if (message.rawSize > MAX_EMAIL_BYTES) throw new Error('size');
  const reader = message.raw.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_EMAIL_BYTES) { await reader.cancel(); throw new Error('size'); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const raw = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { raw.set(chunk, offset); offset += chunk.byteLength; }
  return raw;
}

/** Only called by the Cloudflare email event, never by a public HTTP endpoint. */
export async function receiveVerificationEmail(message: ForwardableEmailMessage, env: InboundEnv): Promise<void> {
  const reject = (reason: string) => {
    console.warn(JSON.stringify({ event: 'inbound_verification_rejected', reason }));
    message.setReject('Unable to accept this verification email. Please use the instructions on the SEKAI Pass verification page.');
  };
  const inbox = normalizeEmail(env.EMAIL_VERIFY_INBOX);
  if (!inbox || normalizeEmail(message.to) !== inbox) { reject('recipient'); return; }
  let email: Email;
  try {
    email = await PostalMime.parse(await boundedRaw(message), { maxNestingDepth: 8, maxPartCount: 30,
      maxHeadersSize: 32768, maxRfc822NestingDepth: 0, forceRfc822Attachments: true });
  } catch { reject('format_or_size'); return; }
  const headers = (name: string) => email.headers.filter(header => header.key === name);
  if (['from', 'to', 'subject'].some(name => headers(name).length !== 1)) { reject('ambiguous_headers'); return; }
  const from = addressParser(headers('from')[0].value, { flatten: true });
  const sender = from.length === 1 ? normalizeEmail(from[0].address) : null;
  // MAIL FROM may be a provider's bounce address. Identity comes from the
  // authenticated, signed From header; null reverse paths are never accepted.
  if (!sender || !normalizeEmail(message.from) || email.sender && normalizeEmail(email.sender.address) !== sender) {
    reject('sender'); return;
  }
  if (email.to?.length !== 1 || normalizeEmail(email.to[0].address) !== inbox || email.cc?.length || email.bcc?.length) {
    reject('recipient'); return;
  }
  if (headers('auto-submitted').some(header => header.value.trim().toLowerCase() !== 'no')
    || ['in-reply-to', 'references', 'list-id', 'list-unsubscribe', 'x-autoreply', 'x-autorespond'].some(name => headers(name).length)
    || headers('precedence').some(header => /\b(bulk|list|junk|auto_reply)\b/i.test(header.value))) {
    reject('automated_or_reply'); return;
  }
  if (!authenticatedMessage(message.headers, email, sender.split('@')[1])) { reject('authentication'); return; }
  const match = /^SEKAI-PASS-VERIFY ([A-Za-z0-9_-]{43})$/.exec(email.subject ?? '');
  if (!match) { reject('subject'); return; }
  const now = Date.now();
  // Receipt is evidence only. The originating authenticated session must still
  // POST the token to confirm. Invalid messages cannot consume a valid token.
  const result = await env.DB.prepare(`UPDATE inbound_email_verifications SET received_at = ?
    WHERE token_hash = ? AND lower(trim(email)) = ? AND expires_at > ? AND received_at IS NULL
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_id AND u.email = inbound_email_verifications.email AND u.email_verified = 0)
    AND (SELECT COUNT(*) FROM users WHERE lower(trim(email)) = ?) = 1`)
    .bind(now, await hashAuthValue(match[1]), sender, now, sender).run();
  if (result.meta.changes !== 1) { reject('unmatched_or_used'); return; }
  console.log(JSON.stringify({ event: 'inbound_verification_received' }));
}
