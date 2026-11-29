# 邮箱验证与第三方账号关联

注册后进入 `/verify-email`，未验证的存量账号登录后也进入验证页。邮件通过 Mailjet 事务邮件 API 发送，发件人为 `SEKAI Pass <pass@sekai.cc.cd>`。邮件同时提供纯文本和手工应用 Brand Kit 的 HTML 正文：使用浅色背景 Logo、紫色按钮、Inter 字体及系统回退字体，表格布局与内联样式兼容常见邮件客户端。图片不可用时保留 Logo 替代文字、验证按钮和完整链接；关闭点击和打开追踪。用户须登录原账号并点击确认，单独打开邮件链接不会验证或登录账号。

邮箱验证为必需步骤。密码或通行密钥认证后的未验证会话仅允许读取自身信息、收发验证邮件、确认验证及退出/切换账号；应用管理、资料修改、第三方绑定和 OAuth 授权均被服务端阻止。未验证账号的旧授权码、访问令牌和刷新令牌不能用于兑换令牌、读取 UserInfo 或刷新访问。验证完成后可使用同一会话继续，页面保留原目标和 OAuth 参数。已经发给第三方的 ID Token 和第三方自行建立的会话由其有效期及第三方策略管理。

验证链接有效期为 30 分钟，只保存令牌的 SHA-256 哈希；成功重发会替换旧链接，发送失败保留上一封仍有效的链接。D1 条件写入预留并发发送额度，限制每账号每分钟 1 封、每小时 5 封，每 IP 每小时 20 封。发送失败或后续限流检查不通过时退回本次预留，失败不消耗发送额度；429 返回 `Retry-After` 和 `retry_after` 秒数。回退只作用于本次占用的时间窗口，不覆盖后续发送或已消费的令牌。

邮箱变更、错误账号、过期、重复提交均不能通过验证。大小写不同但归一化后重复的历史邮箱需管理员处理，不会自动选择其中一个账号。服务端仅记录邮件服务的机器错误码，不记录收件地址、邮件内容或验证链接。

## 第三方登录行为

| 情况 | 行为 |
| --- | --- |
| `provider + subject` 已绑定 | 登录该原账号；可信且与本站唯一原邮箱一致的邮箱证据可完成验证，否则仍需验证；第三方邮箱后来改变不会改绑 |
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
3. 首次启用或新增数据库迁移时，由维护者在发布相关代码前手动运行 `npm run migrate -- --remote`。迁移为旧账号增加默认 `0` 的验证状态，并创建验证、限流和登录票据表。脚本可重复执行，会跳过已存在的列。GitHub 部署工作流只部署 Worker，不查询或迁移生产数据库；本机执行迁移时使用具备目标 D1 数据库权限的 Wrangler 登录凭据。
4. 运行 `npm run type-check`、`node --test --test-concurrency=2 "test/*.test.ts"` 和 `npm run build` 后部署。
5. 在开启强制邮箱验证前，必须使用管理员授权的真实收件地址确认邮件已投递并能完成验证。模拟邮件测试、DNS 检查或 HTTP 页面可访问都不能代替真实投递测试。

Mailjet 的 HTTP 成功不代表每封邮件都成功，发送适配器同时检查 `Messages[0].Status`、嵌套错误、收件地址和消息 ID。即使返回 `success`，也只表示接受请求。真实投递测试须查询 `/v3/REST/message/{id}` 和 `/v3/REST/messagehistory/{id}` 的投递状态与 `sent` 事件，再确认收件箱能打开验证链接；排队或 API 返回消息 ID 都不能当成已投递。消息 ID 可能超出 JavaScript 安全整数范围，优先从固定 Mailjet 格式的 `MessageHref` 提取完整数字，不携带凭据访问响应提供的任意 URL。

请求最多等待 15 秒，不自动重试；使用 Workers 支持的 `redirect: 'manual'` 并拒绝重定向响应，避免跨域携带凭据。`CustomID` 仅用于查询关联，不是幂等保证。不向响应或日志输出密钥、收件人和验证链接；诊断只记录固定错误码和 HTTP 状态。同步拒绝、HTTP 成功中的单封失败、额度、限流、超时、沙盒响应和异常消息 ID 均有回归测试覆盖。异步退信仍须查供应商投递报告，不能据 API 接受直接启用强制验证。部署时用 `wrangler deploy --keep-vars` 保留线上第三方登录的 Client ID。

2026-11-29 实测：Foxmail 已确认收到真实验证邮件，线上确认接口成功且重复确认被拒绝；Mailjet 向 Proton 发信曾返回 `554 5.7.1 rejected by rspamd filter`。随后用户确认 Proton 主动发信验证成功，后台验证状态也已确认。经用户明确授权开启强制验证，同时保留两种验证路径；这不代表 Mailjet 向 Proton 的直接投递问题已解决。

发布时正在进行的旧版第三方登录票据会失效，需要重新发起登录；现有账号和登录会话保留。未配置发件人或发信失败时，注册仍可完成，验证页提供重新发送，并明确显示失败；不会误标邮箱已验证。

邮箱验证本身不重置密码。原账号没有可用登录方式且邮箱从未验证时，仍需要管理员核实归属；不能将历史任意填写的邮箱直接视为账号恢复凭据。

## 通过发送邮件验证

验证页提供“收不到邮件？通过发信验证”。已登录用户生成一次性邮件主题后，使用账号登记的邮箱主动新建邮件发送到 `EMAIL_VERIFY_INBOX`；页面提供复制和 `mailto:` 快捷入口。验证码为 256 位随机值，数据库仅保存哈希，30 分钟内有效，并绑定账号、原邮箱和发起时的登录会话。重新生成会替换旧主题；限制每账号每分钟 1 次、每小时 5 次，每 IP 每小时 20 次，与向用户发信的额度独立。

Cloudflare 的 `email()` 事件处理来信，没有接收验证凭据的公开 HTTP webhook。只信任 Cloudflare 最前面的、标识为 `mx.cloudflare.net` 的 `Authentication-Results`，要求 DMARC 通过，并匹配通过 DKIM 的域名、selector 和签名摘要前缀。该签名必须覆盖唯一的 From、To 和 Subject；签名域名须与发件邮箱域名完全一致。这些限制可拒绝伪造认证头、未签名主题被替换、旧邮件换收件人等情况。SMTP 信封地址可为服务商的退信地址，但不能用它代替 From 的身份校验。

自动回复、列表邮件、回复/转发主题、多个发件人、重复身份字段、错误收件人和超过 256 KiB 的邮件被拒绝。邮件原文与附件不入库，日志只记录固定事件与原因，不记录地址、主题、验证码或认证头。暂不兼容不能提供上述签名证据的发信服务；可继续使用接收验证链接的方式。

收到符合要求的邮件仅记录收到时间。页面每 10 秒检查一次状态（后台标签页暂停），用户须回到原登录会话点击“确认完成验证”；最终在一个 D1 事务中重新检查有效期、邮箱未变且没有重复账号，再标记已验证、消费一次性凭据。收到邮件本身不能重置密码、登录或绑定第三方账号。

部署步骤：应用 `005_inbound_email_verification.sql`，启用域名的 Cloudflare Email Routing 并按其要求添加 MX、DKIM；SPF 合并 Mailjet 与 Cloudflare 授权，不创建第二条 SPF。为 `verify@sekai.cc.cd` 创建精确匹配的路由，Worker 动作为 `sekai-pass`，无需 catch-all。确认路由可用后配置 `EMAIL_VERIFY_INBOX=verify@sekai.cc.cd`；留空则隐藏备用入口。用真实邮件检查收到、原会话确认、重复确认拒绝，再记录投递结论。

GitHub Actions 部署还需设置仓库 Variable `EMAIL_VERIFY_INBOX=verify@sekai.cc.cd`，工作流将它渲染进配置；只在本机配置该值不会传到 Actions。部署使用 `--keep-vars` 保留未在配置中声明的线上变量，但配置中的显式空值仍会覆盖线上值，因此启用收信验证后不能将该 Variable 留空。

依据：[Cloudflare Email Workers 身份验证结果与运行时接口](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/#authentication-results)。

2026-11-29 上线检查：Cloudflare 路由状态为 `ready`，精确地址规则已启用；Mailjet 生成的自动探测邮件已触发 Worker 并按自动邮件策略拒绝。带品牌样式的真实验证邮件向 Foxmail 投递回执为 `sent`。用户随后确认 Proton 主动发信流程成功，后台 `email_verified=1`。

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
