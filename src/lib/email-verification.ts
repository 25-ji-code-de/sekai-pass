// SPDX-License-Identifier: Apache-2.0
import { randomOAuthValue } from './external-auth.ts';
import { sendVerificationEmail } from './mailjet.ts';
import { verificationEmailContent } from './verification-email-template.ts';

export type EmailBindings = Pick<Env, 'EMAIL_FROM' | 'PUBLIC_ORIGIN'> & { MAILJET_API_KEY?: string; MAILJET_SECRET_KEY?: string; EMAIL_VERIFY_INBOX?: string };
type EmailEnv = Partial<EmailBindings> & { DB: D1Database };
export const EMAIL_VERIFICATION_TTL = 30 * 60 * 1000;

export class EmailVerificationError extends Error {
  status: 400 | 409 | 429 | 503;
  code?: string;
  retryAfter?: number;
  constructor(message: string, status: 400 | 409 | 429 | 503, code?: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export function isEmailVerified(value: unknown): boolean {
  return value === true || value === 1;
}

export async function hashAuthValue(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

type RateReservation = { key: string; resetAt: number };

export async function rateLimit(db: D1Database, key: string, max: number, windowMs: number, now: number): Promise<RateReservation> {
  const result = await db.prepare(`INSERT INTO auth_rate_limits (key, count, reset_at)
    VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET
    count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
    reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    WHERE reset_at <= ? OR count < ? RETURNING reset_at`)
    .bind(key, now + windowMs, now, now, now, max).first<{ reset_at: number }>();
  if (!result) {
    const limit = await db.prepare('SELECT reset_at FROM auth_rate_limits WHERE key = ?')
      .bind(key).first<{ reset_at: number }>();
    const retryAfter = Math.max(1, Math.ceil(((limit?.reset_at ?? now + windowMs) - Date.now()) / 1000));
    throw new EmailVerificationError(`发送过于频繁，请在 ${retryAfter} 秒后重试。`, 429, 'email_rate_limited', retryAfter);
  }
  return { key, resetAt: result.reset_at };
}

export function refundReservations(db: D1Database, reservations: RateReservation[]) {
  return reservations.flatMap(({ key, resetAt }) => [
    db.prepare('UPDATE auth_rate_limits SET count = MAX(0, count - 1) WHERE key = ? AND reset_at = ?')
      .bind(key, resetAt),
    db.prepare('DELETE FROM auth_rate_limits WHERE key = ? AND reset_at = ? AND count = 0')
      .bind(key, resetAt),
  ]);
}

function deliveryError(error: unknown): EmailVerificationError {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  // Log only a bounded machine code, never addresses, message content or links.
  const providerCode = /^E_[A-Z_]{1,64}$/.test(code) ? code : error instanceof TypeError ? 'INVALID_PAYLOAD' : 'UNKNOWN';
  const httpStatus = typeof error === 'object' && error !== null && 'httpStatus' in error ? error.httpStatus : undefined;
  console.error(JSON.stringify({ event: 'email_verification_send_failed', provider_code: providerCode,
    ...(typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? { provider_http_status: httpStatus } : {}),
  }));
  if (providerCode === 'E_MAILJET_CONFIGURATION') {
    return new EmailVerificationError('该电子邮箱地址暂时无法使用邮件服务，请联系管理员。此次失败不会消耗您的发送配额。', 503, 'email_delivery_unavailable');
  }
  if (providerCode === 'E_MAILJET_QUOTA_EXCEEDED' || providerCode === 'E_MAILJET_RATE_LIMITED') {
    return new EmailVerificationError('邮件服务已达到发送上限，请稍后再试。此次失败不会消耗您的发送配额。', 503, 'email_service_limited');
  }
  return new EmailVerificationError('验证邮件发送失败，请稍后再试。此次失败不会消耗您的发送配额。', 503, 'email_send_failed');
}

export async function requestEmailVerification(env: EmailEnv, userId: string, ip: string) {
  const user = await env.DB.prepare('SELECT email, email_verified FROM users WHERE id = ?')
    .bind(userId).first<{ email: string; email_verified: number }>();
  if (!user) throw new EmailVerificationError('账户不存在。', 400);
  if (isEmailVerified(user.email_verified)) return { verified: true, sent: false };
  const email = normalizeEmail(user.email);
  if (!email) throw new EmailVerificationError('电子邮箱地址格式无效，请联系管理员。', 409);
  const duplicates = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE lower(trim(email)) = ?')
    .bind(email).first<{ n: number }>();
  if (duplicates?.n !== 1) throw new EmailVerificationError('此电子邮箱地址对应多个历史账户，请联系管理员寻求帮助。', 409);
  let origin: URL;
  try {
    origin = new URL(env.PUBLIC_ORIGIN || '');
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error();
  } catch {
    throw new EmailVerificationError('邮箱验证功能暂时不可用，请稍后再试。', 503);
  }
  if (!env.MAILJET_API_KEY?.trim() || !env.MAILJET_SECRET_KEY?.trim() || !normalizeEmail(env.EMAIL_FROM)) {
    throw new EmailVerificationError('邮箱验证功能暂时不可用，请稍后再试。', 503);
  }

  const now = Date.now();
  // Reserve before sending to prevent concurrent sends. Refund every acquired
  // bucket if a later limit, storage operation or provider call fails.
  const reservations: RateReservation[] = [];
  const token = randomOAuthValue();
  const tokenHash = await hashAuthValue(token);
  let previous: { email: string; token_hash: string; expires_at: number } | null = null;
  // Fragments never reach HTTP logs or referrers. GET never verifies an address.
  const content = verificationEmailContent(origin.origin, token);
  try {
    reservations.push(await rateLimit(env.DB, `verify:minute:${userId}`, 1, 60_000, now));
    reservations.push(await rateLimit(env.DB, `verify:hour:${userId}`, 5, 3_600_000, now));
    reservations.push(await rateLimit(env.DB, `verify:ip:${await hashAuthValue(ip)}`, 20, 3_600_000, now));
    previous = await env.DB.prepare('SELECT email, token_hash, expires_at FROM email_verifications WHERE user_id = ?')
      .bind(userId).first();
    await env.DB.prepare(`INSERT INTO email_verifications (user_id, email, token_hash, expires_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET
      email = excluded.email, token_hash = excluded.token_hash, expires_at = excluded.expires_at`)
      .bind(userId, user.email, tokenHash, now + EMAIL_VERIFICATION_TTL).run();
    try {
      await sendVerificationEmail(env.MAILJET_API_KEY, env.MAILJET_SECRET_KEY, {
        from: { name: 'SEKAI Pass', email: normalizeEmail(env.EMAIL_FROM)! }, to: email,
        subject: '验证您的 SEKAI Pass 电子邮箱地址。', ...content,
      });
    } catch (error) { throw deliveryError(error); }
  } catch (error) {
    if (!reservations.length) throw error;
    const cleanup = refundReservations(env.DB, reservations);
    if (previous && previous.expires_at > Date.now()) {
      // A failed resend must not invalidate a previously delivered link. The
      // compare-and-swap must not overwrite a newer send or consumed token.
      cleanup.push(env.DB.prepare(`UPDATE email_verifications SET email = ?, token_hash = ?, expires_at = ?
        WHERE user_id = ? AND token_hash = ?`)
        .bind(previous.email, previous.token_hash, previous.expires_at, userId, tokenHash));
    } else {
      cleanup.push(env.DB.prepare('DELETE FROM email_verifications WHERE user_id = ? AND token_hash = ?')
        .bind(userId, tokenHash));
    }
    await env.DB.batch(cleanup);
    throw error;
  }
  return { verified: false, sent: true };
}

export async function confirmEmailVerification(db: D1Database, userId: string, token: unknown) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new EmailVerificationError('验证链接无效或已过期。请重新发送。', 400);
  }
  const tokenHash = await hashAuthValue(token);
  const now = Date.now();
  // Both statements are one D1 transaction. Replays and concurrent submissions
  // cannot verify twice, and an email changed after sending cannot be verified.
  const results = await db.batch([
    db.prepare(`UPDATE users SET email_verified = 1, email_verified_at = ?, updated_at = ?
      WHERE id = ? AND email_verified = 0 AND EXISTS (
        SELECT 1 FROM email_verifications v WHERE v.user_id = users.id
        AND v.email = users.email AND v.token_hash = ? AND v.expires_at > ?)
      AND (SELECT COUNT(*) FROM users other WHERE lower(trim(other.email)) = lower(trim(users.email))) = 1`)
      .bind(now, now, userId, tokenHash, now),
    db.prepare('DELETE FROM email_verifications WHERE user_id = ? AND token_hash = ?').bind(userId, tokenHash),
  ]);
  if (results[0].meta.changes !== 1) {
    throw new EmailVerificationError('验证链接无效、已过期，或不属于当前账户。请确认您登录的账户，然后重试。', 400);
  }
}
