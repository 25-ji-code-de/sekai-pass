/* SPDX-License-Identifier: Apache-2.0 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { unstable_dev } from 'wrangler';

test('public assets bypass Worker execution while application and protocol paths retain it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sekai-assets-'));
  let worker: Awaited<ReturnType<typeof unstable_dev>> | undefined;
  t.after(async () => { await worker?.stop(); await rm(dir, { recursive: true, force: true }); });
  const template = await readFile(new URL('../wrangler.toml.example', import.meta.url), 'utf8');
  const assets = template.split('[assets]')[1].split('[[d1_databases]]')[0]
    .replace('directory = "public"', `directory = ${JSON.stringify(resolve('public').replaceAll('\\', '/'))}`);
  const config = join(dir, 'wrangler.toml'), script = join(dir, 'worker.js');
  await writeFile(config, `name = "sekai-assets-test"\ncompatibility_date = "2026-02-10"\n[assets]\n${assets}`);
  // Mark every script invocation: absence proves the actual asset router bypassed it.
  await writeFile(script, `export default { async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/') || path.startsWith('/oauth/') || path.startsWith('/.well-known/'))
      return new Response('protocol', { status: 401, headers: { 'X-Test-Worker': 'yes' } });
    const response = new Response((await env.ASSETS.fetch(request)).body);
    response.headers.set('X-Test-Worker', 'yes'); return response;
  } };`);
  worker = await unstable_dev(script, { config, local: true, ip: '127.0.0.1', port: 0,
    experimental: { disableExperimentalWarning: true } });
  for (const path of ['/js/app.js', '/css/styles.css', '/images/providers/google.svg', '/favicon.ico', '/favicon.svg', '/logo.svg', '/site.webmanifest']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await worker.fetch(path, { method });
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('X-Test-Worker'), null, path);
      assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff', path);
      assert.match(response.headers.get('Content-Security-Policy') || '', /frame-ancestors 'none'/);
      await response.body?.cancel();
    }
  }
  const icon = await worker.fetch('/favicon.svg');
  assert.equal(icon.headers.get('Cache-Control'), 'public, max-age=3600'); await icon.body?.cancel();
  const js = await worker.fetch('/js/app.js');
  assert.match(js.headers.get('Cache-Control') || '', /max-age=0/); await js.body?.cancel();
  for (const path of ['/api/auth/session', '/api/private.js', '/oauth/authorize', '/oauth/token', '/.well-known/jwks.json', '/.well-known/openid-configuration']) {
    const response = await worker.fetch(path, { headers: { 'Sec-Fetch-Mode': 'navigate' } });
    assert.equal(response.headers.get('X-Test-Worker'), 'yes', path);
    assert.equal(response.status, 401, path); await response.body?.cancel();
  }
  for (const path of ['/', '/login', '/docs', '/unknown']) {
    const response = await worker.fetch(path);
    assert.equal(response.headers.get('X-Test-Worker'), 'yes', path); await response.body?.cancel();
  }
});
