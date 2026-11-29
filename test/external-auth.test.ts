import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAuthorizationUrl,
  createPKCEChallenge,
  isExternalProviderEnabled,
  listEnabledExternalProviders,
  sanitizeExternalLoginRedirect,
  sanitizeInternalRedirect,
  resolveExternalIdentity,
} from "../src/lib/external-auth.ts";
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

test('OIDC email authority follows Google guidance and rejects invalid token claims', async t => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const publicJwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [publicJwk] }));
  const now = Math.floor(Date.now() / 1000);
  const base = { iss: 'https://accounts.google.com', sub: 'subject', aud: 'client', exp: now + 300, iat: now, nonce: 'nonce', email: 'alice@gmail.com', email_verified: true };
  async function resolve(overrides: Record<string, unknown> = {}) {
    const payload = { ...base, ...overrides };
    for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
    const token = await new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).sign(privateKey);
    return resolveExternalIdentity({ GOOGLE_CLIENT_ID: 'client' }, 'google', 'unused', token, 'nonce');
  }
  assert.equal((await resolve()).emailAuthority, true);
  assert.equal((await resolve({ email: 'alice@company.com', hd: 'company.com' })).emailAuthority, true);
  assert.equal((await resolve({ email: 'alice@company.com' })).emailAuthority, false);
  assert.equal((await resolve({ email_verified: 'true' })).emailAuthority, false);
  for (const overrides of [
    { exp: undefined }, { exp: now - 1 }, { iat: undefined }, { iss: 'https://attacker.example' },
    { aud: 'other-client' }, { nonce: 'wrong' }, { sub: '' }, { azp: 'other-client' },
    { aud: ['client', 'other-client'], azp: undefined },
  ]) await assert.rejects(resolve(overrides));
  assert.equal((await resolve({ aud: ['client', 'other-client'], azp: 'client' })).subject, 'subject');
});

describe("external auth provider registry", () => {
  test("only providers with both credentials are public", () => {
    const env = {
      GOOGLE_CLIENT_ID: "google-id",
      GOOGLE_CLIENT_SECRET: "google-secret",
      GITHUB_CLIENT_ID: "github-id",
    };
    assert.equal(isExternalProviderEnabled(env, "google"), true);
    assert.equal(isExternalProviderEnabled(env, "github"), false);
    assert.deepEqual(listEnabledExternalProviders(env).map((provider) => provider.id), ["google"]);
  });
});

describe("external auth flow values", () => {
  test("redirects are same-origin paths only", () => {
    assert.equal(sanitizeInternalRedirect("/settings?tab=login"), "/settings?tab=login");
    assert.equal(sanitizeInternalRedirect("https://attacker.example/"), "/");
    assert.equal(sanitizeInternalRedirect("//attacker.example/"), "/");
    assert.equal(sanitizeInternalRedirect("javascript:alert(1)"), "/");
  });

  test("login redirects cannot target protocol callbacks", () => {
    assert.equal(
      sanitizeExternalLoginRedirect("/api/auth/external/linuxdo/callback?code=one&state=two"),
      "/",
    );
    assert.equal(sanitizeExternalLoginRedirect("/settings"), "/settings");
  });

  test("login redirects may resume the OAuth consent page", () => {
    const consent =
      "/oauth/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&response_type=code&state=xyz";
    assert.equal(sanitizeExternalLoginRedirect(consent), consent);
  });

  test("PKCE challenge is RFC 7636 base64url", async () => {
    const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~";
    const challenge = await createPKCEChallenge(verifier);
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  });

  test("authorization URL contains state, nonce and S256", () => {
    const url = new URL(buildAuthorizationUrl(
      { GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret" },
      "google",
      "https://pass.example/api/auth/external/google/callback",
      "state",
      "challenge",
      "nonce",
    ));
    assert.equal(url.searchParams.get("client_id"), "client");
    assert.equal(url.searchParams.get("state"), "state");
    assert.equal(url.searchParams.get("nonce"), "nonce");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  });
});
