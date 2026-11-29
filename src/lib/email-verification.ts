// SPDX-License-Identifier: Apache-2.0
import { randomOAuthValue } from './external-auth.ts';

export type EmailBindings = Pick<Env, 'EMAIL' | 'EMAIL_FROM' | 'PUBLIC_ORIGIN'>;
type EmailEnv = Partial<EmailBindings> & { DB: D1Database };
export const EMAIL_VERIFICATION_TTL = 30 * 60 * 1000;

export class EmailVerificationError extends Error {
  status: 400 | 409 | 429 | 503;
  constructor(message: string, status: 400 | 409 | 429 | 503) {
    super(message);
    this.status = status;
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

async function rateLimit(db: D1Database, key: string, max: number, windowMs: number, now: number) {
  const result = await db.prepare(`INSERT INTO auth_rate_limits (key, count, reset_at)
    VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET
    count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
    reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    WHERE reset_at <= ? OR count < ? RETURNING count`)
    .bind(key, now + windowMs, now, now, now, max).first();
  if (!result) throw new EmailVerificationError('发送过于频繁，请稍后再试。', 429);
}

export async function requestEmailVerification(env: EmailEnv, userId: string, ip: string) {
  const user = await env.DB.prepare('SELECT email, email_verified FROM users WHERE id = ?')
    .bind(userId).first<{ email: string; email_verified: number }>();
  if (!user) throw new EmailVerificationError('账号不存在。', 400);
  if (isEmailVerified(user.email_verified)) return { verified: true, sent: false };
  const email = normalizeEmail(user.email);
  if (!email) throw new EmailVerificationError('账号邮箱格式无效，请联系管理员。', 409);
  const duplicates = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE lower(trim(email)) = ?')
    .bind(email).first<{ n: number }>();
  if (duplicates?.n !== 1) throw new EmailVerificationError('该邮箱对应多个历史账号，请联系管理员处理。', 409);
  let origin: URL;
  try {
    origin = new URL(env.PUBLIC_ORIGIN || '');
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error();
  } catch {
    throw new EmailVerificationError('邮件验证暂不可用，请稍后再试。', 503);
  }
  if (!env.EMAIL || !normalizeEmail(env.EMAIL_FROM)) {
    throw new EmailVerificationError('邮件验证暂不可用，请稍后再试。', 503);
  }

  const now = Date.now();
  // D1 conditional writes enforce limits across concurrent Workers/regions.
  await rateLimit(env.DB, `verify:minute:${userId}`, 1, 60_000, now);
  await rateLimit(env.DB, `verify:hour:${userId}`, 5, 3_600_000, now);
  await rateLimit(env.DB, `verify:ip:${await hashAuthValue(ip)}`, 20, 3_600_000, now);
  const token = randomOAuthValue();
  const tokenHash = await hashAuthValue(token);
  await env.DB.prepare(`INSERT INTO email_verifications (user_id, email, token_hash, expires_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET
    email = excluded.email, token_hash = excluded.token_hash, expires_at = excluded.expires_at`)
    .bind(userId, user.email, tokenHash, now + EMAIL_VERIFICATION_TTL).run();
  // Fragments never reach HTTP logs or referrers. GET never verifies an address.
  const link = `${origin.origin}/verify-email#token=${token}`;
  const text = `请在登录 SEKAI Pass 原账号的浏览器中打开以下链接，并点击确认验证：\n\n${link}\n\n链接在 30 分钟内有效。若非本人操作，请忽略此邮件。`;
  try {
    await env.EMAIL.send({
      from: { email: env.EMAIL_FROM!, name: 'SEKAI Pass' }, to: email,
      subject: '验证你的 SEKAI Pass 邮箱', text,
      html: `<p>请在登录 SEKAI Pass 原账号的浏览器中打开链接，确认验证邮箱。</p><p><a href="${link}">验证邮箱</a></p><p>链接在 30 分钟内有效。若非本人操作，请忽略此邮件。</p>`,
    });
  } catch {
    await env.DB.prepare('DELETE FROM email_verifications WHERE user_id = ? AND token_hash = ?')
      .bind(userId, tokenHash).run();
    // Provider errors may include recipient addresses; do not log the payload.
    throw new EmailVerificationError('验证邮件发送失败，请稍后重试。', 503);
  }
  return { verified: false, sent: true };
}

export async function confirmEmailVerification(db: D1Database, userId: string, token: unknown) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new EmailVerificationError('验证链接无效或已过期，请重新发送。', 400);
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
    throw new EmailVerificationError('验证链接无效、已过期或不属于当前账号，请确认登录账号后重试。', 400);
  }
}
