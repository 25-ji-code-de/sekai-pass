// SPDX-License-Identifier: Apache-2.0

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** Inline styles and table layout work in mail clients that strip stylesheets. */
export function verificationEmailContent(origin: string, token: string) {
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash
    || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid verification email configuration');
  const link = `${base.origin}/verify-email#token=${token}`;
  const href = escapeHtml(link);
  const logo = escapeHtml(`${base.origin}/images/email/sekai-pass-light.png`);
  const text = `验证您的 SEKAI Pass 电子邮箱地址。\n\n请在您登录了原 SEKAI Pass 账户的浏览器中打开以下链接，并点击确认以完成验证：\n\n${link}\n\n该链接有效期为 30 分钟，且仅限使用一次。如果此操作并非由您发起，请忽略本邮件。\n\nSEKAI Pass`;
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>验证您的 SEKAI Pass 电子邮箱地址。</title></head>
<body style="margin:0;padding:0;background-color:#f5f5f7;color:#1a1a1e;font-family:Inter,Arial,'Microsoft YaHei',sans-serif;">
<div style="display:none;max-height:0;overflow:hidden;">确认您的电子邮箱地址，安全使用 SEKAI Pass。该链接有效期为 30 分钟。</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f5f5f7;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#ffffff;border:1px solid #c3b2de;border-radius:12px;">
<tr><td style="padding:28px 28px 20px;border-top:4px solid #594483;"><a href="${escapeHtml(base.origin)}"><img src="${logo}" width="210" height="81" alt="SEKAI Pass" style="display:block;width:210px;max-width:100%;height:auto;border:0;"></a></td></tr>
<tr><td style="padding:0 28px 28px;">
<h1 style="margin:0 0 16px;font-size:24px;line-height:1.4;color:#594483;">验证您的电子邮箱地址</h1>
<p style="margin:0 0 24px;font-size:16px;line-height:1.75;">请在您登录了原账户的浏览器中打开下方链接，并点击确认以完成电子邮箱验证。</p>
<table role="presentation" cellspacing="0" cellpadding="0"><tr><td bgcolor="#7c5fb8" style="border-radius:4px;text-align:center;"><a href="${href}" style="display:inline-block;padding:12px 24px;border:1px solid #7c5fb8;border-radius:4px;color:#ffffff;text-decoration:none;font-size:16px;font-weight:600;line-height:1.5;">验证电子邮箱地址</a></td></tr></table>
<p style="margin:24px 0 12px;font-size:14px;line-height:1.7;">该链接有效期为 <strong>30 分钟</strong>，且仅限使用一次。如果此操作并非由您发起，请忽略本邮件。</p>
<p style="margin:0 0 8px;font-size:14px;line-height:1.7;">如果无法通过按钮打开链接，请将以下完整链接复制到您的浏览器中：</p>
<p style="margin:0;font-size:12px;line-height:1.8;word-break:break-all;overflow-wrap:anywhere;"><a href="${href}" style="color:#594483;text-decoration:underline;">${href}</a></p>
</td></tr></table>
<p style="margin:20px 0 0;color:#594483;font-size:12px;line-height:1.6;">SEKAI Pass · 账户电子邮箱验证</p>
</td></tr></table></body></html>`;
  return { text, html };
}
