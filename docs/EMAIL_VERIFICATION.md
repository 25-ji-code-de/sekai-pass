# 邮箱验证与第三方账号关联

注册后进入 `/verify-email`，存量账号也可从账号设置进入。邮件通过 Mailjet 事务邮件 API 发送，发件人为 `SEKAI Pass <pass@sekai.cc.cd>`。邮件使用纯文本正文，关闭点击和打开追踪，保留完整验证链接。用户须登录原账号并点击确认，单独打开邮件链接不会验证或登录账号。可暂缓验证；未验证账号的 OIDC `email_verified` 保持 `false`。

验证链接有效期为 30 分钟，只保存令牌的 SHA-256 哈希；成功重发会替换旧链接，发送失败保留上一封仍有效的链接。D1 条件写入预留并发发送额度，限制每账号每分钟 1 封、每小时 5 封，每 IP 每小时 20 封。发送失败或后续限流检查不通过时退回本次预留，失败不消耗发送额度；429 返回 `Retry-After` 和 `retry_after` 秒数。回退只作用于本次占用的时间窗口，不覆盖后续发送或已消费的令牌。

邮箱变更、错误账号、过期、重复提交均不能通过验证。大小写不同但归一化后重复的历史邮箱需管理员处理，不会自动选择其中一个账号。服务端仅记录邮件服务的机器错误码，不记录收件地址、邮件内容或验证链接。

## 第三方登录行为

| 情况 | 行为 |
| --- | --- |
| `provider + subject` 已绑定 | 登录该原账号；第三方邮箱后来改变不会改绑 |
| 首次登录，第三方可信邮箱与本站唯一、已验证邮箱相同 | 自动关联并直接登录，保留原用户 ID |
| 同邮箱已有账号，但任一侧不能满足自动关联条件 | 显示登录原账号并确认关联的入口 |
| 没有对应账号 | 补全资料创建账号；用户改填邮箱须重新验证 |

自动关联接受 Google 的已验证 Gmail / Workspace 邮箱，以及 GitHub `/user/emails` 明确标记为已验证的邮箱。Google 使用其他域名且没有 `hd` 时，即使 `email_verified=true` 也不足以自动关联。Microsoft、Linux DO 或没有邮箱的 X 登录可在登录原账号后手动绑定，不使用不明确的邮箱声明自动登录。已有同 provider 的其他 subject 不会被自动替换。

OAuth state、补全资料票据和会话交接票据使用 D1 保存、哈希索引，并绑定发起浏览器的 HttpOnly / SameSite Cookie；回调和交接通过原子删除防重放。保留 S256 PKCE、OIDC nonce、签名、issuer、audience、有效期及 azp 检查。

OAuth 2.1 不规定邮箱合并策略。OIDC 邮箱不是稳定身份标识；本实现将邮箱作为首次关联的证据，此后使用 provider subject。历史未验证账号不能仅凭同名邮箱被接管，也不会从已有资料推断为已验证。

ID Token 与 UserInfo 均读取用户的真实验证状态，只在 `email` scope 下返回邮箱声明。会话没有记录认证方式，因此省略可选的 `amr`，避免把第三方或通行密钥登录标成密码登录。`acr` 仍为 `0`，邮箱验证不是实名核验。

## 部署

1. 注册 Mailjet 免费账号并验证注册邮箱，先实测 `/v3/REST/sender` 接受 `*@sekai.cc.cd`，再读取 `/v3/REST/dns/sekai.cc.cd` 返回的域名所有权、DKIM 和 SPF 记录。已有 SPF 须合并授权，不能添加第二条 SPF；已有有效 DMARC 策略保留。添加 DNS 后调用 `/v3/REST/dns/sekai.cc.cd/check`，确认 sender 为 `Active`，DKIM/SPF 为 `OK`。域名接入 Cloudflare 不等于通过邮件供应商审核，必须实际检查账号发信权限和投递结果。
   [免费方案](https://www.mailjet.com/pricing/)每月最多 6,000 封、每天最多 200 封，无需信用卡；只使用免费额度，不购买套餐或充值。账号或域名被拒绝、服务商限流或同步发送失败时返回 503，并退回用户本次发送额度。
2. 在 [API Key 设置页](https://app.mailjet.com/account/apikeys)获取 API Key 和 Secret Key，分别通过 `wrangler secret put MAILJET_API_KEY`、`wrangler secret put MAILJET_SECRET_KEY` 保存；两项凭据都不放进 Wrangler 的公开变量。保留 `EMAIL_FROM=pass@sekai.cc.cd`、`PUBLIC_ORIGIN=https://id.nightcord.de5.net`。链接只使用固定配置的 HTTPS origin，不信任请求 Host。本地 `.dev.vars` 被 Git 忽略；未配置任一凭据时明确返回不可用，测试使用 HTTP 替身，不发送真实邮件。旧 Cloudflare `send_email` 绑定已移除。
3. 部署前运行 `npm run migrate -- --remote`。迁移为旧账号增加默认 `0` 的验证状态，并创建验证、限流和登录票据表。脚本可重复执行；GitHub 部署工作流也在部署前运行迁移。
4. 运行 `npm run type-check`、`node --test --test-concurrency=2 "test/*.test.ts"` 和 `npm run build` 后部署。
5. 在开启强制邮箱验证前，必须使用管理员授权的真实收件地址确认邮件已投递并能完成验证。模拟邮件测试、DNS 检查或 HTTP 页面可访问都不能代替真实投递测试。

Mailjet 的 HTTP 成功不代表每封邮件都成功，发送适配器同时检查 `Messages[0].Status`、嵌套错误、收件地址和消息 ID。即使返回 `success`，也只表示接受请求。真实投递测试须查询 `/v3/REST/message/{id}` 和 `/v3/REST/messagehistory/{id}` 的投递状态与 `sent` 事件，再确认收件箱能打开验证链接；排队或 API 返回消息 ID 都不能当成已投递。消息 ID 可能超出 JavaScript 安全整数范围，优先从固定 Mailjet 格式的 `MessageHref` 提取完整数字，不携带凭据访问响应提供的任意 URL。

请求最多等待 15 秒，不自动重试；使用 Workers 支持的 `redirect: 'manual'` 并拒绝重定向响应，避免跨域携带凭据。`CustomID` 仅用于查询关联，不是幂等保证。不向响应或日志输出密钥、收件人和验证链接；诊断只记录固定错误码和 HTTP 状态。同步拒绝、HTTP 成功中的单封失败、额度、限流、超时、沙盒响应和异常消息 ID 均有回归测试覆盖。异步退信仍须查供应商投递报告，不能据 API 接受直接启用强制验证。部署时用 `wrangler deploy --keep-vars` 保留线上第三方登录的 Client ID。

2026-11-29 实测：Foxmail 已确认收到真实验证邮件，线上确认接口成功且重复确认被拒绝；Proton 返回 `554 5.7.1 rejected by rspamd filter`。因此强制验证保持关闭，不能因另一家邮箱成功就认为 Proton 的投递问题已解决。

发布时正在进行的旧版第三方登录票据会失效，需要重新发起登录；现有账号和登录会话保留。未配置发件人或发信失败时，注册仍可完成，验证页提供重新发送，并明确显示失败；不会误标邮箱已验证。

邮箱验证本身不重置密码。原账号没有可用登录方式且邮箱从未验证时，仍需要管理员核实归属；不能将历史任意填写的邮箱直接视为账号恢复凭据。

## 管理员批准的 Google 恢复

管理员可在 `external_account_recoveries` 为一个明确的 `user_id + Google + 原登记邮箱` 建立有期限的单次许可，记录批准人、原因和时间。没有公开的发放接口。许可不提前将邮箱标为已验证，也不会跳过 Google 签名、nonce、issuer、audience 和邮箱权威性检查。

本人使用指定 Gmail / Workspace 邮箱完成 Google 验证后，事务将许可消费一次、关联稳定 Google subject、记录邮箱验证，并禁用遗失的旧密码、撤销旧会话和 OAuth 凭据，然后创建新会话。用户名、用户 ID、资料和应用归属保留。已有 Google 绑定、重复邮箱、邮箱变更、过期或已使用的许可均不会触发恢复。其他第三方登录和通行密钥不通过此恢复路径自动改绑。

## 依据

- [OIDC Core §5.1 标准声明](https://openid.net/specs/openid-connect-core-1_0.html#StandardClaims)
- [OIDC Core §5.7 声明稳定性和唯一性](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability)
- [Google 验证 ID Token：邮箱权威性](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)
- [Mailjet 发信 API](https://dev.mailjet.com/docs/email-api/send-api-v31/send-basic-email)
- [Mailjet 免费方案](https://www.mailjet.com/pricing/)
- [Mailjet 域名验证](https://dev.mailjet.com/docs/email-api/senders-domains/sender-validation)
- [Mailjet 投递事件](https://dev.mailjet.com/docs/email-api/getting-started/view-message-history)
