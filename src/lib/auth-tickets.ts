// SPDX-License-Identifier: Apache-2.0
import { hashAuthValue } from './email-verification.ts';

export async function saveAuthTicket(db: D1Database, purpose: string, token: string, browser: string, data: unknown, ttlMs: number) {
  await db.prepare(`INSERT INTO auth_tickets (token_hash, purpose, browser_hash, data, expires_at)
    VALUES (?, ?, ?, ?, ?)`)
    .bind(await hashAuthValue(token), purpose, await hashAuthValue(browser), JSON.stringify(data), Date.now() + ttlMs).run();
}

export async function readAuthTicket<T>(db: D1Database, purpose: string, token: string, browser: string, consume = false): Promise<T | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !/^[A-Za-z0-9_-]{43}$/.test(browser)) return null;
  const where = 'token_hash = ? AND purpose = ? AND browser_hash = ? AND expires_at > ?';
  const row = await db.prepare(consume ? `DELETE FROM auth_tickets WHERE ${where} RETURNING data` : `SELECT data FROM auth_tickets WHERE ${where}`)
    .bind(await hashAuthValue(token), purpose, await hashAuthValue(browser), Date.now()).first<{ data: string }>();
  return row ? JSON.parse(row.data) as T : null;
}

export function ticketCookieName(token: string): string {
  return `sekai_flow_${token.slice(0, 16)}`;
}
