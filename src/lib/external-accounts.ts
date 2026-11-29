// SPDX-License-Identifier: Apache-2.0
import type { ExternalIdentity } from './external-auth.ts';
import { randomOAuthValue } from './external-auth.ts';
import { isEmailVerified, normalizeEmail } from './email-verification.ts';

export function trustedExternalEmail(identity: ExternalIdentity, email: unknown): boolean {
  return identity.emailVerified === true && identity.emailAuthority === true &&
    normalizeEmail(identity.email) !== null && normalizeEmail(identity.email) === normalizeEmail(email);
}

export async function findEmailAccounts(db: D1Database, email: unknown) {
  const normalized = normalizeEmail(email);
  if (!normalized) return [];
  const result = await db.prepare('SELECT id, email_verified FROM users WHERE lower(trim(email)) = ? LIMIT 2')
    .bind(normalized).all<{ id: string; email_verified: number }>();
  return result.results;
}

/** A previously bound subject authenticates the original account. Only an
 * authoritative proof of its unchanged, unique local email can verify it. */
export async function verifyLinkedExternalEmail(db: D1Database, userId: string, identity: ExternalIdentity): Promise<void> {
  if (!trustedExternalEmail(identity, identity.email)) return;
  const email = normalizeEmail(identity.email);
  await db.prepare(`UPDATE users SET email_verified = 1, email_verified_at = ?, updated_at = ?
    WHERE id = ? AND email_verified = 0 AND lower(trim(email)) = ?
    AND (SELECT COUNT(*) FROM users WHERE lower(trim(email)) = ?) = 1
    AND EXISTS (SELECT 1 FROM oauth_accounts WHERE user_id = users.id AND provider = ? AND provider_user_id = ?)`)
    .bind(Date.now(), Date.now(), userId, email, email, identity.provider, identity.subject).run();
}

/** Stable provider subject always wins. Email is only evidence for first linking. */
export async function autoLinkExternalAccount(db: D1Database, identity: ExternalIdentity): Promise<string | null> {
  if (!trustedExternalEmail(identity, identity.email)) return null;
  const candidates = await findEmailAccounts(db, identity.email);
  if (candidates.length !== 1 || !isEmailVerified(candidates[0].email_verified)) return null;
  const userId = candidates[0].id;
  await db.prepare(`INSERT INTO oauth_accounts (provider, provider_user_id, user_id, created_at)
    SELECT ?, ?, id, ? FROM users WHERE id = ? AND email_verified = 1 AND lower(trim(email)) = ?
    AND (SELECT COUNT(*) FROM users WHERE lower(trim(email)) = ?) = 1
    AND NOT EXISTS (SELECT 1 FROM oauth_accounts WHERE user_id = users.id AND provider = ? AND provider_user_id <> ?)
    ON CONFLICT(provider, provider_user_id) DO NOTHING`)
    .bind(identity.provider, identity.subject, Date.now(), userId, normalizeEmail(identity.email),
      normalizeEmail(identity.email), identity.provider, identity.subject).run();
  const linked = await db.prepare('SELECT user_id FROM oauth_accounts WHERE provider = ? AND provider_user_id = ?')
    .bind(identity.provider, identity.subject).first<{ user_id: string }>();
  return linked?.user_id === userId ? userId : null;
}

/** Explicit administrator recovery requires fresh, authoritative Google proof.
 * A matching email alone never creates this permission. The transaction claims
 * the one-use grant, binds the subject and retires credentials from before recovery.
 */
export async function recoverExternalAccount(db: D1Database, identity: ExternalIdentity): Promise<string | null> {
  if (identity.provider !== 'google' || !trustedExternalEmail(identity, identity.email)) return null;
  const email = normalizeEmail(identity.email);
  const candidates = await findEmailAccounts(db, email);
  if (candidates.length !== 1) return null;
  const userId = candidates[0].id;
  const now = Date.now();
  // One transaction uses a random temporary claim marker. Concurrent callbacks
  // cannot reuse a successful claim to revoke the newly created session.
  const claim = randomOAuthValue();
  const claimed = `EXISTS (SELECT 1 FROM external_account_recoveries r
    WHERE r.user_id = ? AND r.provider = 'google' AND r.consumed_subject = ?)`;
  const results = await db.batch([
    db.prepare(`UPDATE external_account_recoveries SET consumed_at = ?, consumed_subject = ?
      WHERE user_id = ? AND provider = 'google' AND email = ?
      AND consumed_at IS NULL AND expires_at > ? AND approved_at <= ?
      AND EXISTS (SELECT 1 FROM users WHERE id = ? AND lower(trim(email)) = ?)
      AND (SELECT COUNT(*) FROM users WHERE lower(trim(email)) = ?) = 1
      AND NOT EXISTS (SELECT 1 FROM oauth_accounts WHERE provider = 'google'
        AND (provider_user_id = ? OR user_id = ?))`)
      .bind(now, claim, userId, email, now, now, userId, email, email, identity.subject, userId),
    db.prepare(`INSERT INTO oauth_accounts (provider, provider_user_id, user_id, created_at)
      SELECT 'google', ?, ?, ? WHERE ${claimed}`)
      .bind(identity.subject, userId, now, userId, claim),
    db.prepare(`UPDATE users SET email_verified = 1, email_verified_at = ?, updated_at = ?, hashed_password = ?
      WHERE id = ? AND ${claimed}`)
      .bind(now, now, `!external:${randomOAuthValue(48)}`, userId, userId, claim),
    ...['sessions', 'auth_codes', 'access_tokens', 'refresh_tokens', 'email_verifications'].map(table =>
      db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND ${claimed}`).bind(userId, userId, claim)),
    db.prepare(`UPDATE external_account_recoveries SET consumed_subject = ?
      WHERE user_id = ? AND provider = 'google' AND consumed_subject = ?`)
      .bind(identity.subject, userId, claim),
  ]);
  return results[0].meta.changes === 1 ? userId : null;
}
