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
        <button id="verify-email-inbound" class="btn-secondary" type="button" hidden>收不到邮件？通过发信验证</button>
        <button id="verify-email-login" type="button" hidden>登录原账号</button>
        <button id="verify-email-switch" class="btn-secondary" type="button" hidden>切换账号</button>
        <button id="verify-email-continue" class="btn-secondary" type="button">返回账号设置</button>
      </div>
      <section id="inbound-panel" class="inbound-verification" aria-labelledby="inbound-title" hidden>
        <h2 id="inbound-title" tabindex="-1">通过发送邮件验证</h2>
        <p class="verification-copy">请使用 <strong id="inbound-sender"></strong> 新建一封邮件。不要回复或转发，主题请完整保留，无须附件。</p>
        <label for="inbound-recipient">收件人</label>
        <div class="inbound-field"><input id="inbound-recipient" readonly spellcheck="false"><button id="inbound-copy-recipient" class="btn-secondary" type="button">复制收件人</button></div>
        <label for="inbound-subject">邮件主题</label>
        <div class="inbound-field"><textarea id="inbound-subject" rows="3" readonly spellcheck="false"></textarea><button id="inbound-copy-subject" class="btn-secondary" type="button">复制主题</button></div>
        <p id="inbound-expiry" class="verification-copy"></p>
        <p id="inbound-status" class="verification-copy" role="status" aria-live="polite"></p>
        <div class="verification-actions">
          <a id="inbound-compose" class="inbound-compose">打开邮件应用</a>
          <button id="inbound-check" class="btn-secondary" type="button">我已发送，检查收信</button>
          <button id="inbound-confirm" type="button" hidden>确认完成验证</button>
        </div>
      </section>
    </div>`;
  const status = document.getElementById('email-status');
  const confirm = document.getElementById('verify-email-confirm');
  const send = document.getElementById('verify-email-send');
  const login = document.getElementById('verify-email-login');
  const switchAccount = document.getElementById('verify-email-switch');
  const next = document.getElementById('verify-email-continue');
  const inbound = document.getElementById('verify-email-inbound');
  const panel = document.getElementById('inbound-panel');
  inbound.after(panel);
  const receiptStatus = document.getElementById('inbound-status');
  const receiptConfirm = document.getElementById('inbound-confirm');
  const check = document.getElementById('inbound-check');
  const compose = document.getElementById('inbound-compose');
  const initialSession = localStorage.getItem('token');
  let currentUser, challenge, checking = false, completed = false;
  const storageKey = 'sekai_inbound_email_verification';
  function forgetChallenge() { try { sessionStorage.removeItem(storageKey); } catch {} }
  function finish() {
    completed = true; forgetChallenge();
    sessionStorage.removeItem('sekai_email_verification');
    status.textContent = '邮箱验证成功。';
    confirm.hidden = true; send.hidden = true; inbound.hidden = true; panel.hidden = true;
    next.textContent = '继续'; next.focus();
  }
  const destination = safeContinue(params.get('continue'));
  next.textContent = params.has('continue') ? '稍后验证，继续使用' : '返回账号设置';
  next.addEventListener('click', () => navigate(destination));
  const loginPath = '/login?redirect=' + encodeURIComponent('/verify-email' + location.search);
  login.addEventListener('click', () => navigate(loginPath));
  switchAccount.addEventListener('click', async () => {
    forgetChallenge();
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
    currentUser = user;
    document.getElementById('email-address').textContent = `${user.username} · ${user.email}`;
    switchAccount.hidden = false;
    if (user.email_verified) {
      status.textContent = '此账号的邮箱已验证。';
      sessionStorage.removeItem('sekai_email_verification');
      forgetChallenge();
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
      finish();
    } catch (error) { showError(error.message || '验证失败，请重试。'); }
    finally { setLoading(confirm, false); }
  });
  send.addEventListener('click', async () => {
    setLoading(send, true);
    try {
      const result = await api.post('/auth/email/send', {}, { headers: api.getAuthHeaders() });
      status.textContent = result.verified ? '邮箱已验证。' : '验证邮件已提交发送，请查看收件箱或垃圾邮件文件夹。收件方仍可能延迟或拒收；再次发送需间隔 60 秒。';
      if (result.verified) finish();
      else { send.textContent = '重新发送验证邮件'; send.dataset.originalText = send.textContent; }
    } catch (error) { showError(error.message || '发送失败，请稍后再试。'); }
    finally { setLoading(send, false); }
  });

  function showChallenge(value, focus = false) {
    challenge = value;
    document.getElementById('inbound-sender').textContent = currentUser.email;
    document.getElementById('inbound-recipient').value = value.recipient;
    document.getElementById('inbound-subject').value = value.subject;
    document.getElementById('inbound-expiry').textContent = `请在 ${new Date(value.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 前发送，并回到此页面确认。重新生成后，旧主题将失效。`;
    compose.href = `mailto:${encodeURIComponent(value.recipient)}?subject=${encodeURIComponent(value.subject)}&body=${encodeURIComponent(value.body)}`;
    compose.hidden = false; check.hidden = false; receiptConfirm.hidden = true;
    receiptStatus.textContent = '等待收到你的邮件…发送后可以保留此页面，我们会自动检查。';
    inbound.textContent = '重新生成发信验证';
    inbound.dataset.originalText = inbound.textContent;
    panel.hidden = false;
    if (focus) document.getElementById('inbound-title').focus();
  }
  function updateReceipt(result) {
    if (result.state === 'verified') { finish(); return; }
    if (!result.available) { inbound.hidden = true; panel.hidden = true; return; }
    if (!challenge) return;
    if (result.state === 'expired' || result.state === 'none' || result.expires_at !== challenge.expires_at) {
      receiptStatus.textContent = '这次验证已过期或被重新生成，请点击“重新生成发信验证”后发送新邮件。';
      receiptConfirm.hidden = true; compose.hidden = true; check.hidden = true; forgetChallenge(); challenge = null;
    } else if (result.state === 'received') {
      receiptStatus.textContent = '已收到并核验你的邮件。请确认完成邮箱验证。';
      receiptConfirm.hidden = false; compose.hidden = true; check.hidden = true;
    } else {
      receiptStatus.textContent = '还没有收到符合要求的邮件。投递可能需要几分钟，请确认发件邮箱和主题正确。';
    }
  }
  async function checkReceipt(manual = false) {
    if (checking || completed || !panel.isConnected || localStorage.getItem('token') !== initialSession) return;
    checking = true;
    if (manual) setLoading(check, true);
    try {
      const result = await api.get('/auth/email/inbound', { headers: api.getAuthHeaders() });
      if (panel.isConnected) updateReceipt(result);
    } catch (error) {
      receiptStatus.textContent = error.status === 401 ? '登录已失效，请重新登录后发起验证。' : '暂时无法检查收信，请稍后点击“检查收信”重试。';
      if (error.status === 401) { challenge = null; receiptConfirm.hidden = true; }
    } finally { checking = false; if (manual) setLoading(check, false); }
  }
  function poll() {
    window.setTimeout(async () => {
      if (!panel.isConnected || completed || localStorage.getItem('token') !== initialSession) return;
      if (challenge && receiptConfirm.hidden && !document.hidden) await checkReceipt();
      poll();
    }, 10000);
  }
  inbound.addEventListener('click', async () => {
    setLoading(inbound, true);
    try {
      const result = await api.post('/auth/email/inbound/start', {}, { headers: api.getAuthHeaders() });
      if (result.verified) { finish(); return; }
      showChallenge(result, true);
      try { sessionStorage.setItem(storageKey, JSON.stringify({ ...result, user_id: currentUser.id })); } catch {}
    } catch (error) { showError(error.message || '无法生成验证邮件，请稍后重试。'); }
    finally { setLoading(inbound, false); }
  });
  check.addEventListener('click', () => checkReceipt(true));
  receiptConfirm.addEventListener('click', async () => {
    if (!challenge) return;
    setLoading(receiptConfirm, true);
    try {
      await api.post('/auth/email/inbound/confirm', { token: challenge.token }, { headers: api.getAuthHeaders() });
      finish();
    } catch (error) { showError(error.message || '确认失败，请稍后重试。'); }
    finally { setLoading(receiptConfirm, false); }
  });
  for (const name of ['recipient', 'subject']) {
    document.getElementById(`inbound-copy-${name}`).addEventListener('click', async () => {
      const field = document.getElementById(`inbound-${name}`);
      try { await navigator.clipboard.writeText(field.value); receiptStatus.textContent = name === 'recipient' ? '收件人已复制。' : '邮件主题已复制，请完整粘贴。'; }
      catch { field.focus(); field.select(); receiptStatus.textContent = '已选中文本，请手动复制。'; }
    });
  }
  try {
    const result = await api.get('/auth/email/inbound', { headers: api.getAuthHeaders() });
    if (!panel.isConnected) return;
    inbound.hidden = !result.available;
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null'); } catch {}
    if (saved?.user_id === currentUser.id && saved.expires_at === result.expires_at && saved.expires_at > Date.now()
      && typeof saved.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(saved.token)
      && saved.subject === `SEKAI-PASS-VERIFY ${saved.token}` && typeof saved.recipient === 'string'
      && result.available && ['pending', 'received'].includes(result.state)) showChallenge(saved);
    else forgetChallenge();
    updateReceipt(result);
    poll();
  } catch { /* Outbound verification remains usable if inbound setup is unavailable. */ }
}
