/*
 * Copyright 2026 The 25-ji-code-de Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

// Execute the real SPA router with page renderers stubbed. History updates
// the current URL, letting login and back/forward exercise the same routing.
async function router(path: string, initialToken: string | null = 'session', verified = true) {
  let current = new URL(path, 'https://pass.example');
  let token = initialToken;
  const navigations: string[] = [];
  const rendered: string[] = [];
  const listeners = new Map<string, () => void>();
  const location = {
    get origin() { return current.origin; },
    get pathname() { return current.pathname; },
    get search() { return current.search; },
    replace(path: string) { navigations.push(path); },
  };
  const window = {
    location,
    history: {
      pushState(_state: unknown, _title: string, path: string) { current = new URL(path, current); },
      replaceState(_state: unknown, _title: string, path: string) { current = new URL(path, current); },
    },
    addEventListener(name: string, callback: () => void) { listeners.set(name, callback); },
    navigate: (_path: string) => {},
  };
  const globals = {
    window,
    document: { getElementById: () => ({}) },
    localStorage: {
      getItem: () => token,
      removeItem: () => { token = null; },
    },
    URLSearchParams,
    URL,
    console,
    APIClient: class {
      setAuthToken() {}
      async get() { return { email_verified: verified }; }
    },
    ...Object.fromEntries(['Login', 'Register', 'Dashboard', 'Settings', 'Apps', 'Authorize', 'ExternalComplete', 'About', 'VerifyEmail']
      .map(page => [`render${page}`, () => rendered.push(page)])),
  };
  const source = readFileSync(join(import.meta.dirname, '../public/js/app.js'), 'utf8');
  runInNewContext(source.replace(/^import[^\n]+;\r?$/gm, ''), globals);
  await new Promise<void>(resolve => setImmediate(resolve));
  return {
    window, navigations, rendered,
    setToken(value: string) { token = value; },
    getToken() { return token; },
    popstate(path: string) {
      current = new URL(path, current);
      return listeners.get('popstate')!();
    },
  };
}

const consent = '/oauth/authorize?' + new URLSearchParams({
  client_id: 'test-client', redirect_uri: 'uk.nightcord.mobile://oauth/callback',
  response_type: 'code', scope: 'openid profile email',
  state: 'state + & =', nonce: 'nonce + & =',
  code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  code_challenge_method: 'S256',
});

describe('SPA consent navigation', () => {
  test('unverified sessions go to verification with the complete continuation', async () => {
    for (const path of [consent, '/settings', '/apps', '/', '/login?redirect=' + encodeURIComponent(consent)]) {
      const app = await router(path, 'limited-session', false);
      assert.deepEqual(app.rendered, ['VerifyEmail']);
      assert.equal(app.window.location.pathname, '/verify-email');
      assert.equal(new URLSearchParams(app.window.location.search).get('continue'), path.startsWith('/login') ? consent : path);
      assert.equal(app.getToken(), 'limited-session');
    }
  });

  test('verification-required API errors preserve the session and authorization parameters', async () => {
    let token: string | null = 'limited-session';
    const location = { pathname: '/oauth/authorize', search: consent.slice(consent.indexOf('?')), href: '' };
    const source = readFileSync(join(import.meta.dirname, '../public/js/utils.js'), 'utf8');
    const request = runInNewContext(source.replace(/^export /gm, '') + "\nnew APIClient('/api').get('/oauth/authorize');", {
      window: { location },
      localStorage: { getItem: () => token, removeItem: () => { token = null; } },
      fetch: async () => new Response(JSON.stringify({ code: 'email_verification_required' }), { status: 403 }),
    });
    await assert.rejects(request, { status: 403 });
    assert.equal(token, 'limited-session');
    const target = new URL(location.href, 'https://pass.example');
    assert.equal(target.pathname, '/verify-email');
    assert.equal(target.searchParams.get('continue'), consent);
  });

  test('verification and linking pages remain accessible with an existing login', async () => {
    assert.deepEqual((await router('/verify-email')).rendered, ['VerifyEmail']);
    assert.deepEqual((await router('/external/complete?ticket=opaque')).rendered, ['ExternalComplete']);
    assert.deepEqual((await router('/verify-email', null)).rendered, ['VerifyEmail']);
  });

  test('reject external and recursive login redirects', async () => {
    for (const target of ['https://attacker.example', '//attacker.example', '/api/auth/login', '/login?redirect=%2Flogin', '/?redirect=%2F']) {
      const app = await router('/login?redirect=' + encodeURIComponent(target));
      assert.deepEqual(app.rendered, ['Dashboard']);
    }
  });
  test('login completion renders consent within the SPA with the full query', async () => {
    const app = await router('/login', null);
    app.setToken('new-session');
    await app.window.navigate(consent);
    assert.deepEqual(app.navigations, []);
    assert.deepEqual(app.rendered, ['Login', 'Authorize']);
    assert.equal(app.window.location.pathname + app.window.location.search, consent);
  });

  test('an existing login follows redirect to SPA consent', async () => {
    const app = await router('/?redirect=' + encodeURIComponent(consent));
    assert.deepEqual(app.navigations, []);
    assert.deepEqual(app.rendered, ['Authorize']);
    assert.equal(app.window.location.pathname + app.window.location.search, consent);
  });

  test('an unauthenticated visit preserves the complete request through login', async () => {
    const app = await router(consent, null);
    assert.deepEqual(app.navigations, []);
    assert.deepEqual(app.rendered, ['Login']);
    assert.equal(app.window.location.pathname, '/login');
    assert.equal(new URLSearchParams(app.window.location.search).get('redirect'), consent);
    app.setToken('new-session');
    await app.window.navigate(new URLSearchParams(app.window.location.search).get('redirect')!);
    assert.deepEqual(app.rendered, ['Login', 'Authorize']);
    assert.equal(app.window.location.pathname + app.window.location.search, consent);
  });

  test('back/forward to consent stays within the SPA', async () => {
    const app = await router('/apps');
    await app.popstate(consent);
    assert.deepEqual(app.navigations, []);
    assert.deepEqual(app.rendered, ['Apps', 'Authorize']);
  });

  test('an expired API session clears the token and returns to login with the complete request', async () => {
    let token: string | null = 'expired-session';
    const location = { pathname: '/oauth/authorize', search: consent.slice(consent.indexOf('?')), href: '' };
    const source = readFileSync(join(import.meta.dirname, '../public/js/utils.js'), 'utf8');
    const request = runInNewContext(source.replace(/^export /gm, '') + "\nnew APIClient('/api').get('/oauth/authorize');", {
      window: { location },
      localStorage: { getItem: () => token, removeItem: () => { token = null; } },
      fetch: async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    });
    await assert.rejects(request, { status: 401 });
    assert.equal(token, null);
    const login = new URL(location.href, 'https://pass.example');
    assert.equal(login.pathname, '/login');
    assert.equal(login.searchParams.get('redirect'), consent);
  });

  test('other pages continue to navigate within the SPA', async () => {
    const app = await router('/apps');
    await app.window.navigate('/settings');
    assert.deepEqual(app.navigations, []);
    assert.deepEqual(app.rendered, ['Apps', 'Settings']);
  });
});
