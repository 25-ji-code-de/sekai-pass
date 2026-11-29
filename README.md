# SEKAI Pass

<div align="center">

![GitHub License](https://img.shields.io/github/license/25-ji-code-de/sekai-pass?style=flat-square&color=884499)
![GitHub stars](https://img.shields.io/github/stars/25-ji-code-de/sekai-pass?style=flat-square&color=884499)
![GitHub forks](https://img.shields.io/github/forks/25-ji-code-de/sekai-pass?style=flat-square&color=884499)
![GitHub issues](https://img.shields.io/github/issues/25-ji-code-de/sekai-pass?style=flat-square&color=884499)
![GitHub last commit](https://img.shields.io/github/last-commit/25-ji-code-de/sekai-pass?style=flat-square&color=884499)
![GitHub repo size](https://img.shields.io/github/repo-size/25-ji-code-de/sekai-pass?style=flat-square&color=884499)
[![CodeFactor](https://img.shields.io/codefactor/grade/github/25-ji-code-de/sekai-pass?style=flat-square&color=884499)](https://www.codefactor.io/repository/github/25-ji-code-de/sekai-pass)

[English](./README.en.md) | 简体中文

</div>

现代化的 SSO (Single Sign-On) 单点登录系统

使用 Cloudflare Workers 和 Lucia Auth 构建的安全认证系统。

## ✨ 特性

- 🔐 Lucia Auth 安全认证（PBKDF2 密码哈希，100,000次迭代）
- ⚡ Cloudflare Workers 边缘部署
- 🗄️ D1 数据库数据持久化
- 🔄 OAuth 2.1 授权码流程（强制 PKCE）
- 🎯 Hono 框架高速路由
- 🚀 **前后端分离架构** - RESTful API + SPA
- 📱 **双系统支持** - 标准 OAuth 2.1 + 现代 API
- 🔒 **强制 PKCE** - 增强所有客户端安全性
- 🆔 **OpenID Connect 1.0** - 完整 OIDC 支持

## 📦 安装配置

### 1. 安装依赖

```bash
npm install
```

### 2. 创建 Cloudflare D1 数据库

```bash
# 创建数据库
npx wrangler d1 create sekai_pass_db
```

将输出的 `database_id` 配置到 `wrangler.toml` 的 `database_id` 字段。

### 3. 应用数据库架构

**全新的库**：

```bash
# 本地开发环境
npx wrangler d1 execute sekai_pass_db --local --file=./schema.sql

# 生产环境
npx wrangler d1 execute sekai_pass_db --remote --file=./schema.sql
```

**已经在跑的库**：上面这条对你没用。`schema.sql` 通篇是
`CREATE TABLE IF NOT EXISTS`，对已存在的表**一列都不会补** —— 它会安静地成功，
然后你在用到新列的接口上收到 500。升级请走：

```bash
npm run migrate              # 本地库
npm run migrate -- --remote  # 线上库
```

它会先读 `pragma_table_info` 看哪几列已经在了，只补缺的那几列；跑几遍、
或者从上次中断的地方接着跑，结果都一样。跑完还会把「没有 owner、因而在
开放平台里看不见」的存量应用列出来，并给出认领用的 SQL。

### 4. 配置 KV 命名空间（OIDC 密钥存储）

```bash
# 创建 KV 命名空间
npx wrangler kv:namespace create "OIDC_KEYS"
npx wrangler kv:namespace create "OIDC_KEYS" --preview
```

将输出的命名空间 ID 更新到 `wrangler.toml`。

### 5. 设置加密密钥

```bash
# 生成随机密钥
openssl rand -hex 32

# 设置 secret
npx wrangler secret put KEY_ENCRYPTION_SECRET
# 粘贴上面生成的密钥
```

### 6. 配置人机验证

在 `wrangler.toml` 的 `[vars]` 中设置 `TURNSTILE_SITE_KEY`（登录）和
`HCAPTCHA_SITE_KEY`（注册），并将服务端密钥保存为 Worker secrets：

```bash
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put HCAPTCHA_SECRET_KEY
```

### 7. 配置第三方登录（可选）

SEKAI Pass 支持 Google、Microsoft、GitHub、X 和 Linux DO。
每个 provider 都需要在其控制台登记回调地址：

```text
https://<你的域名>/api/auth/external/<provider>/callback
```

将公开 Client ID 设置为 GitHub Actions Variables（或本地 `wrangler.toml` 的 `[vars]`）：
`GOOGLE_CLIENT_ID`、`MICROSOFT_CLIENT_ID`、`GH_OAUTH_CLIENT_ID`、`X_CLIENT_ID`、
`LINUXDO_CLIENT_ID`。对应的 Client Secret 只作为 Worker secret 上传；没有同时配置
ID 与 Secret 的 provider 会自动从登录页隐藏：

```bash
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put MICROSOFT_CLIENT_SECRET
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put X_CLIENT_SECRET
npx wrangler secret put LINUXDO_CLIENT_SECRET
```

### 8. 本地开发

```bash
npm run dev
```

在浏览器中打开 `http://localhost:8787`。

### 9. 部署

首次上线或 `migrations/` 有新增内容时，先使用有 D1 权限的本机 Wrangler 凭据手动执行迁移：

```bash
npm run migrate -- --remote
```

迁移成功后再推送触发 GitHub Actions，或执行下面的本机部署命令。GitHub Actions 不查询或迁移生产数据库；没有新增迁移时无需重复执行。

```bash
npm run deploy
```

## 🎮 使用方法

### 用户注册和登录

1. 访问 `/register` 创建新账户
2. 访问 `/login` 登录
3. 在仪表板查看用户信息

### OAuth 客户端注册

登录后在仪表板页脚点「开放平台」（或直接访问 `/apps`）即可自助创建、修改、删除自己的应用，不需要碰数据库。开放平台是独立页面，不与仪表板共用布局。

也可以走 API：

```bash
curl -X POST https://id.nightcord.de5.net/api/apps \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_SESSION" \
  -d '{
    "name": "My Application",
    "redirect_uris": ["http://localhost:3000/callback"],
    "token_endpoint_auth_method": "none"
  }'
```

响应里的 `client_id` 就是你要的东西。**不会返回 `client_secret`** —— 本服务只支持两种客户端认证方式：

| 方式 | 适用 | 凭据 |
| --- | --- | --- |
| `none` | SPA、移动端、以及任何跑在用户设备上的东西 | 只有 `client_id`，靠 PKCE 保证安全 |
| `private_key_jwt` | 有服务端、需要证明自己身份的应用 | 你自己生成密钥对，把**公钥**登记到 `/apps/:clientId/keys` |

`private_key_jwt` 的私钥自始至终不离开你的机器；`/oauth/token` 也从不接受 `client_secret`。

> **老应用**：平台上线前手工插进库里的应用没有 `owner_user_id`，因此在开放平台里看不见（这是按 owner 隔离的结果，不是故障）。认领办法见
> [`migrations/0001_open_platform.sql`](./migrations/0001_open_platform.sql)，或者直接跑 `npm run migrate`，它会把这样的应用列出来并给出认领用的 SQL。

### OAuth 2.1 流程

#### 1. 授权请求

将用户重定向到以下 URL（强制 PKCE）：

```
GET https://id.nightcord.de5.net/oauth/authorize?client_id=CLIENT_ID&redirect_uri=REDIRECT_URI&response_type=code&code_challenge=CODE_CHALLENGE&code_challenge_method=S256&state=RANDOM_STATE
```

**必需参数**:
- `code_challenge`: PKCE 挑战码（code_verifier 的 SHA256 哈希的 Base64URL 编码）
- `code_challenge_method`: 必须为 `S256`
- `state`: 防止 CSRF 的随机字符串（强烈推荐）

**注意**: OAuth 2.1 **强制要求** PKCE。缺少 `code_challenge` 参数的请求将被拒绝。

#### 2. 获取令牌

使用授权码交换访问令牌（强制 PKCE）：

```bash
curl -X POST https://id.nightcord.de5.net/oauth/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=authorization_code" \
  -d "code=AUTHORIZATION_CODE" \
  -d "client_id=CLIENT_ID" \
  -d "code_verifier=CODE_VERIFIER"
```

**注意**:
- `code_verifier` 是 PKCE 必需的（OAuth 2.1 合规）
- `code_verifier` 是授权请求时 `code_challenge` 对应的原始值
- 公共客户端（SPA、移动应用）不需要 `client_secret`

响应：
```json
{
  "access_token": "access-token",
  "token_type": "Bearer",
  "expires_in": 3600,
  "refresh_token": "refresh-token",
  "scope": "profile"
}
```

**注意**:
- 访问令牌有效期 1 小时
- 刷新令牌有效期 30 天
- 如果包含 `openid` scope，还会返回 `id_token`（OIDC）

#### 3. 获取用户信息

```bash
curl https://id.nightcord.de5.net/oauth/userinfo \
  -H "Authorization: Bearer ACCESS_TOKEN"
```

响应：
```json
{
  "sub": "user-id",
  "preferred_username": "username",
  "name": "Display Name",
  "picture": "https://r2.nightcord.de5.net/avatars/xxx.webp",
  "bio": "Hello, SEKAI",
  "email": "user@example.com",
  "email_verified": false
}
```

> **邮箱验证为必需步骤。** 未验证账号登录后先进入验证页，可接收验证邮件或主动发送邮件验证，完成后才能使用应用和 OAuth 授权。`email_verified` 按账号的真实验证状态返回。
> 账号身份应使用 `iss + sub`，不能仅凭邮箱相同关联。首次可信第三方登录可自动关联到本站唯一、已验证的同邮箱账号。
> 详见[邮箱验证与账号关联](./docs/EMAIL_VERIFICATION.md)。

#### 4. 刷新访问令牌

```bash
curl -X POST https://id.nightcord.de5.net/oauth/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=refresh_token" \
  -d "refresh_token=REFRESH_TOKEN" \
  -d "client_id=CLIENT_ID"
```

**注意**: 刷新令牌使用后会自动轮换，旧令牌失效。

#### 5. 撤销令牌

```bash
curl -X POST https://id.nightcord.de5.net/oauth/revoke \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "token=TOKEN_TO_REVOKE" \
  -d "token_type_hint=refresh_token"
```

### OpenID Connect (OIDC) 流程

#### 1. 授权请求（包含 openid scope）

```
GET https://id.nightcord.de5.net/oauth/authorize?client_id=CLIENT_ID&redirect_uri=REDIRECT_URI&response_type=code&scope=openid%20profile%20email&code_challenge=CODE_CHALLENGE&code_challenge_method=S256&state=RANDOM_STATE&nonce=RANDOM_NONCE
```

**OIDC 特定参数**:
- `scope`: 必须包含 `openid`
- `nonce`: 防重放攻击的随机值（强烈推荐）

#### 2. 获取令牌（包含 ID Token）

响应将包含 ID Token：
```json
{
  "access_token": "...",
  "token_type": "Bearer",
  "expires_in": 3600,
  "refresh_token": "...",
  "scope": "openid profile email",
  "id_token": "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

#### 3. 验证 ID Token

ID Token 是一个 JWT，包含用户信息：
```json
{
  "iss": "https://id.nightcord.de5.net",
  "sub": "user_id",
  "aud": "client_id",
  "exp": 1234567890,
  "iat": 1234567890,
  "auth_time": 1234567890,
  "nonce": "random_nonce",
  "name": "Display Name",
  "preferred_username": "username",
  "email": "user@example.com",
  "email_verified": false
}
```

## 🗄️ 数据库架构

### users 表
```sql
CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    hashed_password TEXT NOT NULL,
    display_name TEXT,
    avatar_url TEXT,
    bio TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
```

### sessions 表
```sql
CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
```

### applications 表
```sql
CREATE TABLE applications (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    client_id TEXT NOT NULL UNIQUE,
    client_secret TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,  -- JSON 数组
    created_at INTEGER NOT NULL
);
```

### auth_codes 表
```sql
CREATE TABLE auth_codes (
    code TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    code_challenge TEXT,              -- PKCE 挑战码
    code_challenge_method TEXT DEFAULT 'S256',  -- PKCE 方法
    state TEXT,                        -- CSRF 防护参数
    scope TEXT DEFAULT 'profile',      -- 权限范围
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
```

### access_tokens 表
```sql
CREATE TABLE access_tokens (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'profile',
    expires_at INTEGER NOT NULL,      -- 1小时有效
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (client_id) REFERENCES applications(client_id) ON DELETE CASCADE
);
```

### refresh_tokens 表
```sql
CREATE TABLE refresh_tokens (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'profile',
    expires_at INTEGER NOT NULL,      -- 30天有效
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,             -- 最后使用时间
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (client_id) REFERENCES applications(client_id) ON DELETE CASCADE
);
```

## 🛣️ API 端点

### 前端路由（SPA）

| 路径 | 说明 |
|------|------|
| `/` | 仪表板（需要登录） |
| `/login` | 登录页面 |
| `/register` | 注册页面 |
| `/oauth/authorize` | OAuth 授权页面 |

OAuth 同意页统一使用 SPA。直接访问和站内导航加载同一套静态页面，Worker 不再逐请求拼装授权 HTML。静态页面和资源沿用 Assets 缓存；应用、用户和权限信息通过一次已认证的 API 请求获取，授权预览和同意／拒绝结果均使用 `no-store`。后端在预览和提交时校验完整请求，并生成回调 URL。

### RESTful API

所有 API 端点返回 JSON 格式，HTTP 401 表示令牌过期。

#### 认证 API

| 方法 | 路径 | 说明 |
|---------|------|------|
| POST | `/api/auth/login` | 用户登录（返回 token） |
| POST | `/api/auth/register` | 用户注册（返回 token） |
| GET | `/api/auth/me` | 获取当前用户信息 |
| POST | `/api/auth/logout` | 用户登出 |

#### OAuth API

| 方法 | 路径 | 说明 |
|---------|------|------|
| GET | `/api/oauth/app-info` | 获取应用信息 |
| GET | `/api/oauth/authorize` | 校验授权请求，返回应用、用户、权限和回调目标 |
| POST | `/api/oauth/authorize` | 同意或拒绝授权，返回后端校验后的 `redirect_url` |

### 标准 OAuth 2.1

| 方法 | 路径 | 说明 |
|---------|------|------|
| GET | `/oauth/authorize` | 授权端点（SPA 静态入口） |
| POST | `/oauth/authorize` | 兼容已有表单提交，共用授权校验和签发逻辑 |
| POST | `/oauth/token` | 令牌端点 |
| GET | `/oauth/userinfo` | 用户信息端点 |
| POST | `/oauth/revoke` | 令牌撤销端点 |

### Discovery 端点

| 方法 | 路径 | 说明 |
|---------|------|------|
| GET | `/.well-known/openid-configuration` | OIDC Discovery |
| GET | `/.well-known/oauth-authorization-server` | OAuth Discovery |
| GET | `/.well-known/jwks.json` | JWKS 公钥集 |

## 🔒 安全特性

- ✅ 密码使用 PBKDF2 哈希（100,000次迭代，SHA-256）
- ✅ 会话由 Lucia Auth 管理（30天有效）
- ✅ 生产环境强制 HTTPS
- ✅ 安全 Cookie（SameSite=Lax）
- ✅ 授权码 10 分钟有效
- ✅ 会话自动更新
- ✅ **强制 PKCE** - 所有客户端必须使用
- ✅ **State 参数** - CSRF 防护
- ✅ **短期访问令牌** - 1 小时有效期
- ✅ **令牌轮换** - 刷新令牌使用后自动轮换
- ✅ **Scope 验证** - 细粒度权限控制
- ✅ **ID Token 签名** - ES256 (ECDSA P-256)

## 📚 文档

详细文档请查看 [docs](./docs/) 目录：

- **[文档中心](./docs/README.md)** - 完整文档索引
- **[OIDC 功能](./docs/features/oidc/README.md)** - OpenID Connect 实现
- **[OAuth 2.1 功能](./docs/features/oauth/README.md)** - OAuth 2.1 实现
- **[API 示例](./docs/api/examples.md)** - API 使用示例
- **[Discovery 端点](./docs/api/discovery.md)** - OAuth/OIDC Discovery 文档
- **[示例代码](./examples/README.md)** - 集成示例代码

## 🎨 自定义

### UI 自定义

前端样式文件位于 `public/css/styles.css`，可以直接编辑：

```css
:root {
  --bg-color: #0b0b0e;
  --primary-color: #a48cd6;
  /* 自定义颜色 */
}
```

### 认证流程自定义

- **API 路由**: 编辑 `src/lib/api.ts`
- **OAuth 路由**: 编辑 `src/index.ts`
- **前端页面**: 编辑 `public/js/pages/*.js`

## 📝 开发备注

### 本地测试

```bash
# 启动开发服务器
npm run dev

# 在另一个终端查看 D1 数据库
npx wrangler d1 execute sekai_pass_db --local --command "SELECT * FROM users"
```

### 调试

Cloudflare Workers 日志可以通过 `wrangler tail` 查看：

```bash
npx wrangler tail
```

## 🚀 生产环境部署

### 部署前检查清单

1. ✅ 确认 `wrangler.toml` 配置正确
2. ✅ 在生产环境创建 D1 数据库
3. ✅ 应用数据库架构（schema.sql）
4. ✅ 创建 KV 命名空间用于 OIDC 密钥存储
5. ✅ 设置加密密钥（KEY_ENCRYPTION_SECRET）
6. ✅ 配置 Turnstile（登录）和 hCaptcha（注册）密钥，用于防止机器人滥用

### 部署命令

```bash
npm run deploy
```

### 部署后验证

1. 访问 `/.well-known/openid-configuration` 确认 OIDC Discovery 正常
2. 测试用户注册和登录功能
3. 测试 OAuth 2.1 授权流程
4. 检查 Cloudflare Workers 日志确认无错误

## 📄 许可证

Apache License 2.0

详见 [LICENSE](LICENSE) 文件。

## 🌐 SEKAI 生态

本项目是 **SEKAI 生态**的一部分。

查看完整的项目列表和架构：**[SEKAI 门户](https://sekai.nightcord.de5.net)**

## 🤝 贡献

欢迎贡献！我们非常感谢任何形式的贡献。

在贡献之前，请阅读：
- [贡献指南](./CONTRIBUTING.md)
- [行为准则](./CODE_OF_CONDUCT.md)

## 🔒 安全

如果发现安全漏洞，请查看我们的 [安全政策](./SECURITY.md)。

## 📞 联系方式

- **GitHub Issues**: [https://github.com/25-ji-code-de/sekai-pass/issues](https://github.com/25-ji-code-de/sekai-pass/issues)
- **项目主页**: [https://id.nightcord.de5.net](https://id.nightcord.de5.net)
- **哔哩哔哩**: [@bili_47177171806](https://space.bilibili.com/3546904856103196)

## ⭐ Star History

如果这个项目对你有帮助，请给我们一个 Star！

[![Star History Chart](https://api.star-history.com/svg?repos=25-ji-code-de/sekai-pass&type=Date)](https://star-history.com/#25-ji-code-de/sekai-pass&Date)

---

<div align="center">

**[SEKAI 生态](https://sekai.nightcord.de5.net)** 的一部分

Made with 💜 by the [25-ji-code-de](https://github.com/25-ji-code-de) team

</div>
