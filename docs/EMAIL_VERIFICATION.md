# 邮箱验证与第三方账号关联

注册后进入 `/verify-email`，存量账号也可从账号设置进入。邮件由 Cloudflare Email Service 发送，发件人为 `SEKAI Pass <pass@sekai.cc.cd>`。用户须登录原账号并点击确认，单独打开邮件链接不会验证或登录账号。可暂缓验证；未验证账号的 OIDC `email_verified` 保持 `false`。

验证链接有效期为 30 分钟，只保存令牌的 SHA-256 哈希；重发会替换旧链接。D1 原子操作确保令牌仅可使用一次，限制每账号每分钟 1 封、每小时 5 封，每 IP 每小时 20 封。邮箱变更、错误账号、过期、重复提交均不能通过验证。大小写不同但归一化后重复的历史邮箱需管理员处理，不会自动选择其中一个账号。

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

1. 在所属 Cloudflare 账号启用 `sekai.cc.cd` Email Sending，确认 SPF、DKIM、DMARC 和退信 MX 记录。
2. 配置 `send_email` 的 `EMAIL` binding、`EMAIL_FROM=pass@sekai.cc.cd`、`PUBLIC_ORIGIN=https://id.nightcord.de5.net`。链接只使用固定配置的 HTTPS origin，不信任请求 Host。本地测试采用邮件替身；不默认开启远程发信。
3. 部署前运行 `npm run migrate -- --remote`。迁移为旧账号增加默认 `0` 的验证状态，并创建验证、限流和登录票据表。脚本可重复执行；GitHub 部署工作流也在部署前运行迁移。
4. 运行 `npm run type-check`、`node --test --test-concurrency=2 "test/*.test.ts"` 和 `npm run build` 后部署。

发布时正在进行的旧版第三方登录票据会失效，需要重新发起登录；现有账号和登录会话保留。未配置发件人或发信失败时，注册仍可完成，验证页提供重新发送，并明确显示失败；不会误标邮箱已验证。

邮箱验证本身不重置密码。原账号没有可用登录方式且邮箱从未验证时，仍需要管理员核实归属；不能将历史任意填写的邮箱直接视为账号恢复凭据。

## 管理员批准的 Google 恢复

管理员可在 `external_account_recoveries` 为一个明确的 `user_id + Google + 原登记邮箱` 建立有期限的单次许可，记录批准人、原因和时间。没有公开的发放接口。许可不提前将邮箱标为已验证，也不会跳过 Google 签名、nonce、issuer、audience 和邮箱权威性检查。

本人使用指定 Gmail / Workspace 邮箱完成 Google 验证后，事务将许可消费一次、关联稳定 Google subject、记录邮箱验证，并禁用遗失的旧密码、撤销旧会话和 OAuth 凭据，然后创建新会话。用户名、用户 ID、资料和应用归属保留。已有 Google 绑定、重复邮箱、邮箱变更、过期或已使用的许可均不会触发恢复。其他第三方登录和通行密钥不通过此恢复路径自动改绑。

## 依据

- [OIDC Core §5.1 标准声明](https://openid.net/specs/openid-connect-core-1_0.html#StandardClaims)
- [OIDC Core §5.7 声明稳定性和唯一性](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability)
- [Google 验证 ID Token：邮箱权威性](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)
- [Cloudflare Email Service Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)
