/* Copyright 2026 The 25-ji-code-de Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { escapeHtml, setLoading } from '../public/js/utils.js';

const source = readFileSync(join(import.meta.dirname, '../public/js/pages/authorize.js'), 'utf8');
const request = {
  client_id: 'client + & =', redirect_uri: 'uk.nightcord.mobile:/callback', response_type: 'code',
  code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256',
  state: 'state + & = / ? # 中文', scope: 'openid profile email', nonce: 'nonce + & =',
};

function page(options: { preview?: any; get?: () => Promise<any>; post?: () => Promise<any>; token?: string | null } = {}) {
  const nodes = new Map<string, any>();
  const errors: unknown[] = [];
  const navigations: string[] = [];
  const calls: { method: string; path: string; body?: any }[] = [];
  function element(id: string) {
    let html = '';
    const listeners = new Map<string, () => Promise<void>>();
    return {
      id, disabled: false, dataset: {}, textContent: id,
      get innerHTML() { return html; },
      set innerHTML(value: string) {
        html = value;
        if (id === 'app') nodes.clear();
        for (const match of value.matchAll(/\bid="([^"]+)"/g)) nodes.set(match[1], element(match[1]));
      },
      addEventListener(name: string, handler: () => Promise<void>) { listeners.set(name, handler); },
      click() { return listeners.get('click')!(); },
      contains(node: unknown) { return [...nodes.values()].includes(node); },
    };
  }
  const app = element('app');
  const params = new URLSearchParams(request);
  const location = { pathname: '/oauth/authorize', search: '?' + params, href: '' };
  const preview = options.preview ?? {
    app: { name: 'Test App' }, user: { username: 'nako', avatar_url: 'https://assets.example/avatar.webp' },
    request, redirect_target: 'uk.nightcord.mobile',
  };
  const api = {
    setAuthToken() {}, getAuthHeaders: () => ({ Authorization: 'Bearer session' }),
    async get(path: string) {
      calls.push({ method: 'GET', path });
      return options.get ? options.get() : preview;
    },
    async post(path: string, body: any) {
      calls.push({ method: 'POST', path, body });
      return options.post ? options.post() : { redirect_url: 'uk.nightcord.mobile:/callback?code=server-code&iss=https%3A%2F%2Fpass.example' };
    },
  };
  const render = runInNewContext(source.replace(/^import[^\n]+;\r?$/gm, '').replace('export async function', 'async function') + '\nrenderAuthorize;', {
    window: { location }, document: { getElementById: (id: string) => nodes.get(id) },
    localStorage: { getItem: () => options.token === undefined ? 'session' : options.token },
    getQueryParams: () => Object.fromEntries(params), URLSearchParams, escapeHtml, setLoading,
    describeError: (error: unknown) => error, mountAvatars() {},
    showError(error: unknown) {
      assert.ok(nodes.has('error-message'), 'an error container must exist before displaying failures');
      errors.push(error);
    },
  });
  return {
    app, nodes, errors, calls, navigations, location,
    render: () => render(app, api, (path: string) => navigations.push(path)),
  };
}

describe('the SPA consent page', () => {
  test('one preview request encodes all parameters and displays validated scopes and target', async () => {
    const p = page();
    await p.render();
    assert.equal(p.calls.length, 1);
    const previewUrl = new URL(p.calls[0].path, 'https://pass.example/api/');
    assert.deepEqual(Object.fromEntries(previewUrl.searchParams), request);
    const html = p.nodes.get('auth-content').innerHTML;
    assert.ok(html.includes('Test App'));
    assert.ok(html.includes('nako'));
    assert.ok(html.includes('uk.nightcord.mobile'));
    for (const scope of ['openid', 'profile', 'email']) assert.ok(html.includes(`>${scope}</span>`));
    assert.equal(p.errors.length, 0);
  });

  for (const action of ['allow', 'deny']) {
    test(`${action} submits validated parameters and follows the server callback unchanged`, async () => {
      const callback = `uk.nightcord.mobile:/callback?${new URLSearchParams({
        [action === 'allow' ? 'code' : 'error']: action === 'allow' ? 'server-code' : 'access_denied',
        state: request.state, iss: 'https://pass.example',
      })}`;
      const p = page({ post: async () => ({ redirect_url: callback }) });
      await p.render();
      await p.nodes.get(`${action}-btn`).click();
      assert.equal(p.calls.length, 2);
      assert.deepEqual(JSON.parse(JSON.stringify(p.calls[1].body)), { ...request, action });
      assert.equal(p.location.href, callback);
    });
  }

  test('untrusted display fields are escaped even if the preview contains hostile text', async () => {
    const payload = '"><img src=x onerror=alert(1)>&\'';
    const p = page({ preview: {
      app: { name: payload }, user: { username: payload, avatar_url: payload },
      request: { ...request, scope: payload }, redirect_target: payload,
    } });
    await p.render();
    const html = p.nodes.get('auth-content').innerHTML;
    assert.equal(html.includes(payload), false);
    assert.ok(html.includes(escapeHtml(payload)));
    assert.equal(html.includes('<img src=x'), false);
  });

  test('failed preview displays an error and no actionable consent', async () => {
    const p = page({ get: async () => { throw new Error('Invalid redirect URI'); } });
    await p.render();
    assert.equal(p.errors.length, 1);
    assert.equal(p.nodes.get('auth-content').innerHTML, '');
    assert.equal(p.nodes.has('allow-btn'), false);
    assert.equal(p.nodes.has('deny-btn'), false);
    assert.equal(p.location.href, '');
  });

  test('both buttons are disabled during submission, duplicate decisions are ignored, and errors allow retry', async () => {
    let reject!: (reason: Error) => void;
    const pending = new Promise((_resolve, fail) => { reject = fail; });
    const p = page({ post: () => pending });
    await p.render();
    const allow = p.nodes.get('allow-btn');
    const deny = p.nodes.get('deny-btn');
    const submission = allow.click();
    assert.equal(allow.disabled, true);
    assert.equal(deny.disabled, true);
    await deny.click();
    assert.equal(p.calls.filter(call => call.method === 'POST').length, 1);
    reject(new Error('Invalid redirect URI'));
    await submission;
    assert.equal(allow.disabled, false);
    assert.equal(deny.disabled, false);
    assert.equal(p.errors.length, 1);
    assert.equal(p.location.href, '');
  });

  test('navigation away while a preview loads prevents stale rendering', async () => {
    let resolve!: (value: unknown) => void;
    const p = page({ get: () => new Promise(done => { resolve = done; }) });
    const loading = p.render();
    p.app.innerHTML = '<p>Other page</p>';
    resolve({});
    await loading;
    assert.equal(p.app.innerHTML, '<p>Other page</p>');
    assert.equal(p.nodes.has('allow-btn'), false);
    assert.equal(p.errors.length, 0);
  });

  test('navigation away during submission prevents an unexpected callback redirect', async () => {
    let resolve!: (value: unknown) => void;
    const p = page({ post: () => new Promise(done => { resolve = done; }) });
    await p.render();
    const submission = p.nodes.get('allow-btn').click();
    p.app.innerHTML = '<p>Other page</p>';
    resolve({ redirect_url: 'uk.nightcord.mobile:/callback?code=unexpected' });
    await submission;
    assert.equal(p.location.href, '');
  });

  test('missing login returns through the full encoded consent URL', async () => {
    const p = page({ token: null });
    await p.render();
    assert.equal(p.calls.length, 0);
    const login = new URL(p.navigations[0], 'https://pass.example');
    assert.equal(login.pathname, '/login');
    assert.equal(login.searchParams.get('redirect'), p.location.pathname + p.location.search);
  });
});
