/* Copyright 2026 The 25-ji-code-de Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { D1Database } from '@cloudflare/workers-types';
import { validateRedirectUri } from './applications.ts';
import { generateId } from './password.ts';
import { validateCodeChallenge } from './pkce.ts';
import { formatScopes, validateScopeParameter } from './scope.ts';
import { isOIDCRequest } from './oidc-scope.ts';

export interface AuthorizationRequest {
  client_id: string;
  redirect_uri: string;
  response_type: 'code';
  code_challenge: string;
  code_challenge_method: 'S256';
  state: string | null;
  scope: string;
  nonce: string | null;
}

interface AuthorizationApp {
  id: string;
  name: string;
  client_id: string;
  redirect_uris: string;
}

export function authorizationTarget(uri: string): string {
  const parsed = new URL(uri);
  return /^https?:$/.test(parsed.protocol) ? parsed.hostname : parsed.protocol.slice(0, -1);
}

/** Preview and both submission formats must validate the same request. */
export async function prepareAuthorization(db: D1Database, input: Record<string, unknown>) {
  const invalid = (error: string) => ({ error, status: 400 as const });
  for (const key of ['client_id', 'redirect_uri', 'code_challenge']) {
    if (typeof input[key] !== 'string' || !input[key]) return invalid(`Missing ${key}`);
  }
  for (const key of ['response_type', 'code_challenge_method', 'scope', 'state', 'nonce']) {
    if (input[key] !== undefined && input[key] !== null && typeof input[key] !== 'string') {
      return invalid(`Invalid ${key}`);
    }
  }
  // Older JSON and form callers omit response_type; only code is supported.
  if (input.response_type !== undefined && input.response_type !== 'code') {
    return invalid('Only response_type=code is supported');
  }
  const method = input.code_challenge_method || 'S256';
  if (method !== 'S256') return invalid('Only S256 code_challenge_method is supported');
  if (!validateCodeChallenge(input.code_challenge as string, method)) return invalid('Invalid code_challenge');

  const app = await db.prepare('SELECT id, name, client_id, redirect_uris FROM applications WHERE client_id = ?')
    .bind(input.client_id).first<AuthorizationApp>();
  if (!app) return invalid('Invalid client');
  let allowed: string[];
  try {
    const parsed = JSON.parse(app.redirect_uris);
    allowed = Array.isArray(parsed) ? parsed : [String(parsed)];
  } catch {
    allowed = app.redirect_uris.split(',').map(uri => uri.trim()).filter(Boolean);
  }
  const redirectUri = input.redirect_uri as string;
  if (!allowed.includes(redirectUri) || validateRedirectUri(redirectUri)) return invalid('Invalid redirect URI');
  const scope = validateScopeParameter(input.scope as string | null | undefined);
  if (!scope.valid) return invalid(scope.error || 'Invalid scope');

  const request: AuthorizationRequest = {
    client_id: input.client_id as string,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: input.code_challenge as string,
    code_challenge_method: method,
    scope: formatScopes(scope.scopes),
    state: input.state as string | null | undefined ?? null,
    nonce: input.nonce as string | null | undefined ?? null,
  };
  return { app: { id: app.id, name: app.name, client_id: app.client_id }, request };
}

/** The browser only follows a callback URL produced after server validation. */
export async function completeAuthorization(
  db: D1Database,
  userId: string,
  request: AuthorizationRequest,
  issuer: string,
  action: 'allow' | 'deny',
) {
  const callback = new URL(request.redirect_uri);
  callback.searchParams.delete('code');
  callback.searchParams.delete('error');
  callback.searchParams.set('iss', issuer);
  if (request.state !== null) callback.searchParams.set('state', request.state);
  if (action === 'deny') {
    callback.searchParams.set('error', 'access_denied');
    return { error: 'access_denied', iss: issuer, state: request.state, redirect_url: callback.toString() };
  }

  const code = generateId(32);
  const now = Date.now();
  const statements = [db.prepare(
    'INSERT INTO auth_codes (code, user_id, client_id, redirect_uri, expires_at, created_at, code_challenge, code_challenge_method, state, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(code, userId, request.client_id, request.redirect_uri, now + 10 * 60 * 1000, now,
    request.code_challenge, request.code_challenge_method, request.state, request.scope)];
  if (isOIDCRequest(request.scope)) {
    statements.push(db.prepare('INSERT INTO oidc_auth_data (code, nonce, auth_time) VALUES (?, ?, ?)')
      .bind(code, request.nonce, now));
  }
  await db.batch(statements);
  callback.searchParams.set('code', code);
  return { success: true, code, iss: issuer, state: request.state, redirect_url: callback.toString() };
}
