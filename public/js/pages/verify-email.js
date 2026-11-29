// SPDX-License-Identifier: Apache-2.0
import { showError, setLoading } from '../utils.js';

function safeContinue(value) {
  try {
    const url = new URL(value || '/settings', location.origin);
    return url.origin === location.origin && !url.pathname.startsWith('/api/')
      ? url.pathname + url.search + url.hash : '/settings';
  } catch { return '/settings'; }
}

export async function renderVerifyEmail(app, api, navigate) {
  const params = new URLSearchParams(location.search);
  const fragmentToken = new URLSearchParams(location.hash.slice(1)).get('token');
  if (fragmentToken) {
    sessionStorage.setItem('sekai_email_verification', JSON.stringify({ token: fragmentToken, at: Date.now() }));
    history.replaceState(null, '', location.pathname + location.search);
  }
  let verificationToken = '';
  try {
    const saved = JSON.parse(sessionStorage.getItem('sekai_email_verification') || 'null');
    if (saved && Date.now() - saved.at < 30 * 60 * 1000) verificationToken = saved.token;
    else sessionStorage.removeItem('sekai_email_verification');
  } catch { sessionStorage.removeItem('sekai_email_verification'); }

  app.innerHTML = `
    <div class="container">
      <div class="logo"><img src="/logo.svg" alt="SEKAI Pass" width="300"></div>
      <h1 class="external-profile-title">验证电子邮箱</h1>
      <div id="error-message" class="error" role="alert" style="display: none;"></div>
      <p id="email-status" class="verification-copy" role="status" aria-live="polite">正在读取账号信息…</p>
      <p id="email-address" class="verification-address"></p>
      <div class="verification-actions">
        <button id="verify-email-confirm" type="button" hidden>确认验证此邮箱</button>
        <button id="verify-email-send" type="button" hidden>发送验证邮件</button>
        <button id="verify-email-login" type="button" hidden>登录原账号</button>
        <button id="verify-email-switch" class="btn-secondary" type="button" hidden>切换账号</button>
        <button id="verify-email-continue" class="btn-secondary" type="button">返回账号设置</button>
      </div>
    </div>`;
  const status = document.getElementById('email-status');
  const confirm = document.getElementById('verify-email-confirm');
  const send = document.getElementById('verify-email-send');
  const login = document.getElementById('verify-email-login');
  const switchAccount = document.getElementById('verify-email-switch');
  const next = document.getElementById('verify-email-continue');
  const destination = safeContinue(params.get('continue'));
  next.textContent = params.has('continue') ? '稍后验证，继续使用' : '返回账号设置';
  next.addEventListener('click', () => navigate(destination));
  const loginPath = '/login?redirect=' + encodeURIComponent('/verify-email' + location.search);
  login.addEventListener('click', () => navigate(loginPath));
  switchAccount.addEventListener('click', async () => {
    try { await api.post('/auth/logout', {}, { headers: api.getAuthHeaders() }); } catch {}
    localStorage.removeItem('token'); api.setAuthToken(null);
    navigate(loginPath);
  });
  function needsLogin() {
    status.textContent = '请登录需要验证邮箱的原账号，再确认验证。';
    login.hidden = false; confirm.hidden = true; send.hidden = true;
  }
  if (!localStorage.getItem('token')) { needsLogin(); return; }
  try {
    const user = await api.get('/auth/me', { headers: api.getAuthHeaders() });
    document.getElementById('email-address').textContent = `${user.username} · ${user.email}`;
    switchAccount.hidden = false;
    if (user.email_verified) {
      status.textContent = '此账号的邮箱已验证。';
      sessionStorage.removeItem('sekai_email_verification');
      next.textContent = '继续';
      return;
    }
    status.textContent = verificationToken ? '请核对上方账号和邮箱，然后确认验证。'
      : params.get('sent') === '1' ? '验证邮件已提交发送，请查看收件箱或垃圾邮件文件夹。链接在 30 分钟内有效；收件方仍可能延迟或拒收。'
      : '验证邮箱后，可使用可信的同邮箱第三方账号直接登录。';
    confirm.hidden = !verificationToken;
    send.classList.toggle('btn-secondary', !!verificationToken);
    send.hidden = false;
    if (params.get('sent') === '1') send.textContent = '重新发送验证邮件';
  } catch (error) {
    if (error.status === 401) {
      localStorage.removeItem('token'); api.setAuthToken(null); needsLogin();
    } else showError(error.message || '无法读取账号信息，请刷新重试。');
    return;
  }
  confirm.addEventListener('click', async () => {
    setLoading(confirm, true);
    try {
      await api.post('/auth/email/verify', { token: verificationToken }, { headers: api.getAuthHeaders() });
      sessionStorage.removeItem('sekai_email_verification');
      status.textContent = '邮箱验证成功。';
      confirm.hidden = true; send.hidden = true; next.textContent = '继续'; next.focus();
    } catch (error) { showError(error.message || '验证失败，请重试。'); }
    finally { setLoading(confirm, false); }
  });
  send.addEventListener('click', async () => {
    setLoading(send, true);
    try {
      const result = await api.post('/auth/email/send', {}, { headers: api.getAuthHeaders() });
      status.textContent = result.verified ? '邮箱已验证。' : '验证邮件已提交发送，请查看收件箱或垃圾邮件文件夹。收件方仍可能延迟或拒收；再次发送需间隔 60 秒。';
      if (result.verified) { send.hidden = true; confirm.hidden = true; }
      else send.textContent = '重新发送验证邮件';
    } catch (error) { showError(error.message || '发送失败，请稍后再试。'); }
    finally { setLoading(send, false); }
  });
}
