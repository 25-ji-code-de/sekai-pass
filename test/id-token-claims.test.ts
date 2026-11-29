/*
 * Copyright 2026 The 25-ji-code-de Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ID Token claim 构造与 OIDC scope 映射的测试。
 *
 * ID Token 是依赖方用来断言「用户是谁」的凭据，里面放了什么就等于披露了什么。
 *
 * 曾经有一处**三方不一致**（已修，见「admin scope：三方必须一致」一节）：
 * 对 admin scope，三个描述「能看到什么」的函数各说各话 ——
 *   buildIDTokenClaims  → 给全部 profile + email 字段（用 hasScopes，admin 一票通过）
 *   filterUserData      → 空对象（用 includes，admin 不含 profile）
 *   getClaimsForScope   → 只有 sub
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildIDTokenClaims, ACR } from '../src/lib/id-token.ts';
import { isOIDCRequest, getClaimsForScope, validateOIDCScope } from '../src/lib/oidc-scope.ts';
import { filterUserData } from '../src/lib/scope.ts';

const root = join(import.meta.dirname, '..');

const user = {
  id: 'u1',
  username: 'nako',
  display_name: 'なこ',
  email: 'nako@example.com',
  avatar_url: 'https://cdn.example/a.png',
  bio: '25時、コードで。',
  password_hash: 'PBKDF2$deadbeef',
};

const ISSUER = 'https://id.nightcord.de5.net';
const CLIENT = 'hub_client';

/** 除去所有协议字段，只留用户数据字段。 */
function userClaims(claims: Record<string, unknown>): string[] {
  const protocolFields = ['iss', 'sub', 'aud', 'exp', 'iat', 'auth_time', 'acr', 'amr', 'nonce'];
  return Object.keys(claims).filter((k) => !protocolFields.includes(k)).sort();
}

const build = (scope: string, nonce: string | null = null) =>
  buildIDTokenClaims(user, CLIENT, ISSUER, nonce, Date.now(), scope);

describe('协议字段', () => {
  test('iss / sub / aud 来自参数', () => {
    const c = build('openid profile');
    assert.equal(c.iss, ISSUER);
    assert.equal(c.sub, user.id);
    assert.equal(c.aud, CLIENT);
  });

  test('有效期 1 小时，且 iat 是秒级', () => {
    const now = Math.floor(Date.now() / 1000);
    const c = build('openid');
    assert.ok(c.iat >= now - 1 && c.iat <= now + 1);
    assert.equal(c.exp - c.iat, 3600);
  });

  test('auth_time 从毫秒转成秒', () => {
    const authTime = 1_700_000_000_000;
    const c = buildIDTokenClaims(user, CLIENT, ISSUER, null, authTime, 'openid');
    assert.equal(c.auth_time, 1_700_000_000);
  });

  test('nonce 给了才带 —— 防重放要靠它', () => {
    assert.equal(build('openid').nonce, undefined);
    assert.equal(build('openid', 'n-abc').nonce, 'n-abc');
  });

  test('带上认证上下文 acr / amr', () => {
    const c = build('openid');
    assert.equal(typeof c.acr, 'string');
    assert.equal(c.amr, undefined);
  });
});

describe('按 scope 披露用户字段', () => {
  test('profile 给 name / preferred_username / picture / bio', () => {
    assert.deepEqual(userClaims(build('openid profile')), [
      'bio',
      'name',
      'picture',
      'preferred_username',
    ]);
  });

  test('email 给 email 与 email_verified', () => {
    assert.deepEqual(userClaims(build('openid email')), ['email', 'email_verified']);
  });

  test('没有 email scope 就不含 email', () => {
    for (const scope of ['openid', 'openid profile', 'applications']) {
      assert.ok(!('email' in build(scope)), scope);
    }
  });

  describe('email_verified follows stored proof', () => {
    for (const value of [undefined, null, false, 0, '1', 'true']) {
      test(`unverified or malformed value ${value} stays false`, () => {
        const claims = buildIDTokenClaims({ ...user, email_verified: value }, CLIENT, ISSUER, null, Date.now(), 'openid email');
        assert.equal(claims.email_verified, false);
      });
    }
    for (const value of [1, true]) {
      test(`verified value ${value} is disclosed only with email scope`, () => {
        const verified = { ...user, email_verified: value };
        assert.equal(buildIDTokenClaims(verified, CLIENT, ISSUER, null, Date.now(), 'openid email').email_verified, true);
        assert.equal(buildIDTokenClaims(verified, CLIENT, ISSUER, null, Date.now(), 'openid profile').email_verified, undefined);
      });
    }
  });

  describe('acr 不得声称我们没有的身份保障等级', () => {
    /*
     * 与 email_verified 同一类问题。此前无条件发
     * `urn:mace:incommon:iap:silver` —— 而 InCommon 的 Silver 是一套
     * **有具体要求**的等级：身份核验（比对政府证件或等效手段）、凭据强度与
     * 生命周期规定、可审计。
     *
     * 本服务是自助注册 + 一个连确认信都不发的邮箱 + 一个密码。
     *
     * OIDC Core §2：值 "0" 表示未达到 ISO/IEC 29115 level 1。
     */

    test('发的是 "0"', () => {
      assert.equal(build('openid profile email').acr, '0');
      assert.equal(ACR, '0');
    });

    test('赋值处用常量，不写死字面量', () => {
      const src = readFileSync(join(root, 'src/lib/id-token.ts'), 'utf8');
      for (const m of src.matchAll(/^[^\n/*]*claims\.acr\s*=\s*([^;]+);/gm)) {
        assert.equal(m[1].trim(), 'ACR', `acr 被赋成了 ${m[1].trim()}`);
      }
    });

    test('omit amr when the session authentication method is unknown', () => {
      assert.equal(build('openid').amr, undefined);
    });

    test('文档里的 acr 示例与代码一致', () => {
      const doc = readFileSync(join(root, 'docs/features/oidc/implementation.md'), 'utf8');
      for (const m of doc.matchAll(/"acr":\s*"([^"]*)"/g)) {
        assert.equal(m[1], ACR, `文档写着 "acr": "${m[1]}"，代码发的是 "${ACR}"`);
      }
    });

    test('文档说清了什么时候可以改', () => {
      // 「以后想发别的值该满足什么条件」不写下来的话，下次有人直接改常量
      const doc = readFileSync(join(root, 'docs/features/oidc/implementation.md'), 'utf8');
      assert.match(doc, /acr_values_supported/, '没写「改了要在 discovery 里声明」');
    });
  });

  test('绝不外泄 password_hash', () => {
    for (const scope of ['openid profile email', 'admin', '']) {
      assert.ok(!('password_hash' in build(scope)), scope);
    }
  });

  test('可选字段缺失时不出现', () => {
    const minimal = { id: 'u2', username: 'x', display_name: 'X' };
    const c = buildIDTokenClaims(minimal, CLIENT, ISSUER, null, Date.now(), 'openid profile');
    assert.ok(!('picture' in c));
    assert.ok(!('bio' in c));
    assert.equal(c.preferred_username, 'x');
  });
});

describe('admin scope：三方必须一致', () => {
  /*
   * 这一组此前叫「三方不一致（钉住现状）」，最后一条断言的是矛盾本身，
   * 注释写着「修复方向确定后应当改成三者一致」。方向已经确定了 ——
   * **意图本来就写在代码里**，`oidc-scope.ts` 里：
   *
   *     // applications and admin scopes don't add claims to ID token
   *
   * `getClaimsForScope` 照做了，`buildIDTokenClaims` 没有：它用 `hasScopes`，
   * 而那个函数里「admin 一票通过」是给**授权判断**用的，对**披露判断**是错的。
   *
   * 后果：只申请 `admin` 的客户端，ID Token 里白拿到 email / name / bio /
   * picture —— 它既没申请 profile 也没申请 email，用户在授权页上也没看到。
   *
   * 已改成按 `granted.includes(...)` 判断。
   */
  const ADMIN = 'admin';

  test('ID Token 不含任何用户字段', () => {
    assert.deepEqual(userClaims(build(ADMIN)), []);
  });

  test('userinfo 端点也不给', () => {
    assert.deepEqual(filterUserData(user, ADMIN), {});
  });

  test('getClaimsForScope 声称只有 sub', () => {
    assert.deepEqual(getClaimsForScope(ADMIN), ['sub']);
  });

  test('三者对同一个 scope 给同一个答案', () => {
    const inIdToken = userClaims(build(ADMIN)).length;
    const inUserinfo = Object.keys(filterUserData(user, ADMIN)).length;
    const declared = getClaimsForScope(ADMIN).filter((c) => c !== 'sub').length;

    assert.equal(inIdToken, 0, 'ID Token 不该给用户字段');
    assert.equal(inUserinfo, 0, 'userinfo 不该给');
    assert.equal(declared, 0, '声明里也说没有');
    assert.equal(inIdToken, declared, 'ID Token 与对外声明必须一致');
  });

  test('admin 与别的 scope 一起给时，按别的那个算', () => {
    // admin 不该「顺带」放大别的 scope，也不该把它们吃掉
    assert.deepEqual(userClaims(build('admin profile')), [
      'bio',
      'name',
      'picture',
      'preferred_username',
    ]);
    assert.deepEqual(userClaims(build('admin email')), ['email', 'email_verified']);
  });

  test('披露判断不再用 hasScopes', () => {
    /*
     * `hasScopes` 仍然是授权判断的正确工具，别处照用 ——
     * 这里钉的是「buildIDTokenClaims 里不用它」。
     */
    const src = readFileSync(join(root, 'src/lib/id-token.ts'), 'utf8');
    const fn = /export function buildIDTokenClaims[\s\S]*?\n\}/.exec(src)?.[0] ?? '';
    assert.ok(fn, '找不到 buildIDTokenClaims');
    // 剥掉注释再判断 —— 解释「为什么不用它」的注释里当然会提到这个名字
    const code = fn.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /hasScopes\(/, 'buildIDTokenClaims 又用回了 hasScopes');
    assert.match(code, /granted\.includes\(/, '没有改用显式的 scope 成员判断');
  });
});

describe('isOIDCRequest', () => {
  test('含 openid 才算 OIDC 请求', () => {
    assert.equal(isOIDCRequest('openid profile'), true);
    assert.equal(isOIDCRequest('profile'), false);
    assert.equal(isOIDCRequest(null), false);
    assert.equal(isOIDCRequest(''), false);
  });

  test('要整词匹配，不能被子串蒙混', () => {
    assert.equal(isOIDCRequest('openidx'), false);
    assert.equal(isOIDCRequest('notopenid'), false);
  });
});

describe('getClaimsForScope', () => {
  test('sub 永远在', () => {
    for (const scope of ['', 'profile', 'email', 'openid', 'bogus']) {
      assert.ok(getClaimsForScope(scope).includes('sub'), scope);
    }
  });

  test('openid 追加 auth_time', () => {
    assert.ok(getClaimsForScope('openid').includes('auth_time'));
    assert.ok(!getClaimsForScope('profile').includes('auth_time'));
  });

  test('结果去重', () => {
    const claims = getClaimsForScope('openid profile profile email');
    assert.equal(claims.length, new Set(claims).size);
  });

  test('未知 scope 不追加任何 claim', () => {
    assert.deepEqual(getClaimsForScope('bogus'), ['sub']);
  });
});

describe('validateOIDCScope', () => {
  test('接受合法组合', () => {
    assert.equal(validateOIDCScope('openid profile email').valid, true);
  });

  test('空值有明确的处理结果', () => {
    // 不断言具体取值，只要求不抛异常并给出布尔
    assert.equal(typeof validateOIDCScope(null).valid, 'boolean');
    assert.equal(typeof validateOIDCScope(undefined).valid, 'boolean');
  });
});
