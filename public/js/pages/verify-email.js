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
    <main class="container auth-task verification-container" aria-labelledby="verification-title">
      <div class="logo"><img src="/logo.svg" alt="SEKAI Pass" width="200"></div>
      <h1 id="verification-title" class="auth-task-title">验证您的电子邮箱地址</h1>
      <div id="verification-account" class="verification-account auth-data-well" hidden>
        <span class="verification-account-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>
        </span>
        <div class="verification-account-details"><span id="email-username"></span><span id="email-address"></span></div>
      </div>
      <div id="error-message" class="error" role="alert" style="display: none;"></div>
      <div id="verification-outbound">
        <p id="email-status" class="verification-copy" role="status" aria-live="polite">正在获取账户信息……</p>
        <div class="verification-actions">
          <button id="verify-email-confirm" type="button" hidden>确认验证此电子邮箱地址</button>
          <button id="verify-email-send" type="button" hidden>发送验证邮件</button>
          <button id="verify-email-login" type="button" hidden>登录原有账户</button>
          <button id="verify-email-continue" type="button" hidden>继续</button>
        </div>
      </div>
      <section id="inbound-panel" class="inbound-verification" aria-labelledby="inbound-title" hidden>
        <h2 id="inbound-title" tabindex="-1">通过发送邮件进行验证</h2>
        <p class="verification-copy">请使用 <strong id="inbound-sender"></strong> 发送一封新邮件。请勿回复或转发此邮件，请确保邮件主题与所提供的内容完全一致，且无需添加任何附件。</p>
        <div class="inbound-fields">
          <div class="inbound-field">
            <div class="inbound-field-head"><label for="inbound-recipient">收件人</label><button id="inbound-copy-recipient" class="btn-link" type="button">复制收件人</button></div>
            <input id="inbound-recipient" readonly spellcheck="false">
          </div>
          <div class="inbound-field">
            <div class="inbound-field-head"><label for="inbound-subject">邮件主题</label><button id="inbound-copy-subject" class="btn-link" type="button">复制主题</button></div>
            <textarea id="inbound-subject" rows="3" readonly spellcheck="false"></textarea>
          </div>
        </div>
        <p id="inbound-expiry" class="verification-hint"></p>
        <p id="inbound-status" class="verification-notice" role="status" aria-live="polite"></p>
        <div class="verification-actions">
          <a id="inbound-compose" class="inbound-compose">打开邮件应用</a>
          <button id="inbound-check" class="btn-secondary" type="button">我已发送邮件</button>
          <button id="inbound-confirm" type="button" hidden>确认完成验证</button>
        </div>
      </section>
      <div class="verification-methods">
        <button id="verify-email-inbound" class="btn-link" type="button" hidden>未收到邮件？通过发送邮件进行验证</button>
        <button id="verify-email-outbound" class="btn-link" type="button" hidden>返回接收验证邮件</button>
      </div>
      <footer class="auth-task-footer"><button id="verify-email-switch" class="btn-link" type="button" hidden>切换账户</button></footer>
    </main>`;
  const status = document.getElementById('email-status');
  const confirm = document.getElementById('verify-email-confirm');
  const send = document.getElementById('verify-email-send');
  const login = document.getElementById('verify-email-login');
  const switchAccount = document.getElementById('verify-email-switch');
  const next = document.getElementById('verify-email-continue');
  const inbound = document.getElementById('verify-email-inbound');
  const panel = document.getElementById('inbound-panel');
  const outboundPanel = document.getElementById('verification-outbound');
  const backToOutbound = document.getElementById('verify-email-outbound');
  const accountCard = document.getElementById('verification-account');
  const receiptStatus = document.getElementById('inbound-status');
  const receiptConfirm = document.getElementById('inbound-confirm');
  const check = document.getElementById('inbound-check');
  const compose = document.getElementById('inbound-compose');
  const initialSession = localStorage.getItem('token');
  let currentUser, challenge, checking = false, completed = false;
  const storageKey = 'sekai_inbound_email_verification';
  function forgetChallenge() { try { sessionStorage.removeItem(storageKey); } catch {} }
  function showMethod(inboundMode) {
    panel.hidden = !inboundMode;
    outboundPanel.hidden = inboundMode;
    backToOutbound.hidden = !inboundMode;
    inbound.textContent = inboundMode ? '重新生成电子邮件验证' : '未收到邮件？通过发送邮件进行验证';
    inbound.dataset.originalText = inbound.textContent;
  }
  backToOutbound.addEventListener('click', () => {
    showMethod(false);
    (verificationToken ? confirm : send).focus();
  });
  function markVerified() {
    accountCard.dataset.verified = 'true';
    accountCard.querySelector('svg').innerHTML = '<path d="m5 12 4 4L19 6"/>';
    status.classList.add('verification-notice');
    status.dataset.state = 'success';
  }
  function finish() {
    completed = true; forgetChallenge();
    sessionStorage.removeItem('sekai_email_verification');
    status.textContent = '电子邮箱验证成功。';
    showMethod(false); markVerified();
    confirm.hidden = true; send.hidden = true; inbound.hidden = true; panel.hidden = true;
    next.textContent = '继续'; next.hidden = false; next.focus();
  }
  const destination = safeContinue(params.get('continue'));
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
    status.textContent = '请登录与此电子邮箱地址关联的原有账户，并确认验证。';
    login.hidden = false; confirm.hidden = true; send.hidden = true;
  }
  if (!localStorage.getItem('token')) { needsLogin(); return; }
  try {
    const user = await api.get('/auth/me', { headers: api.getAuthHeaders() });
    currentUser = user;
    document.getElementById('email-username').textContent = user.username;
    document.getElementById('email-address').textContent = user.email;
    accountCard.hidden = false;
    switchAccount.hidden = false;
    if (user.email_verified) {
      status.textContent = '此账户的电子邮箱地址已完成验证。';
      markVerified();
      sessionStorage.removeItem('sekai_email_verification');
      forgetChallenge();
      next.textContent = '继续';
      next.hidden = false;
      return;
    }
    status.textContent = verificationToken ? '请核对上述账户及电子邮箱地址，并确认验证。'
      : params.get('sent') === '1' ? '验证邮件已发送，请检查您的收件箱或垃圾邮件文件夹。该链接有效期为 30 分钟。请注意，邮件送达可能会有延迟，或被您的电子邮件服务提供商拦截。'
      : '请在继续操作前验证您的电子邮箱地址。您可以接收验证邮件，或通过自行发送邮件来完成验证。';
    confirm.hidden = !verificationToken;
    send.classList.toggle('btn-secondary', !!verificationToken);
    send.hidden = false;
    if (params.get('sent') === '1') send.textContent = '重新发送验证邮件';
  } catch (error) {
    if (error.status === 401) {
      localStorage.removeItem('token'); api.setAuthToken(null); needsLogin();
    } else showError(error.message || '无法获取账户信息，请刷新页面后重试。');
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
      status.textContent = result.verified ? '电子邮箱已完成验证。' : '验证邮件已发送，请检查您的收件箱或垃圾邮件文件夹。邮件送达可能会有延迟，或被您的电子邮件服务提供商拦截。需等待 60 秒后方可再次发送请求。';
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
    document.getElementById('inbound-expiry').textContent = `请在 ${new Date(value.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 之前发送电子邮件，然后返回此页面进行确认。如果您重新发起请求，之前的邮件主题将失效。`;
    compose.href = `mailto:${encodeURIComponent(value.recipient)}?subject=${encodeURIComponent(value.subject)}&body=${encodeURIComponent(value.body)}`;
    compose.hidden = false; check.hidden = false; receiptConfirm.hidden = true;
    receiptStatus.textContent = '正在等待接收您的电子邮件……发送后，您可以保持此页面开启，系统会自动为您检测。';
    receiptStatus.dataset.state = 'pending';
    showMethod(true);
    if (focus) document.getElementById('inbound-title').focus();
  }
  function updateReceipt(result) {
    if (result.state === 'verified') { finish(); return; }
    if (!result.available) { inbound.hidden = true; showMethod(false); return; }
    if (!challenge) return;
    if (result.state === 'expired' || result.state === 'none' || result.expires_at !== challenge.expires_at) {
      receiptStatus.textContent = '此验证请求已过期或已被新的请求取代。请点击“重新生成电子邮件验证”，然后发送一封新邮件。';
      receiptStatus.dataset.state = 'warning';
      receiptConfirm.hidden = true; compose.hidden = true; check.hidden = true; forgetChallenge(); challenge = null;
    } else if (result.state === 'received') {
      receiptStatus.textContent = '我们已收到并验证了您的电子邮件。请继续。';
      receiptStatus.dataset.state = 'success';
      receiptConfirm.hidden = false; compose.hidden = true; check.hidden = true;
    } else {
      receiptStatus.textContent = '尚未收到符合要求的电子邮件。邮件送达可能需要几分钟时间，请确保发件人邮箱地址及邮件主题准确无误。';
      receiptStatus.dataset.state = 'pending';
    }
  }
  async function checkReceipt(manual = false) {
    if (checking || completed || !panel.isConnected || localStorage.getItem('token') !== initialSession) return;
    checking = true;
    if (manual) setLoading(check, true);
    try {
      const result = await api.get('/auth/email/inbound', { headers: api.getAuthHeaders() });
      if (panel.isConnected) {
        updateReceipt(result);
        if (manual && result.state === 'received') receiptConfirm.focus();
      }
    } catch (error) {
      receiptStatus.textContent = error.status === 401 ? '您的登录会话已过期。请重新登录以启动验证流程。' : '目前无法检测新邮件。请稍后点击“我已发送邮件”重试。';
      receiptStatus.dataset.state = 'warning';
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
    if (challenge && panel.hidden) {
      showMethod(true);
      document.getElementById('inbound-title').focus();
      await checkReceipt();
      return;
    }
    setLoading(inbound, true);
    try {
      const result = await api.post('/auth/email/inbound/start', {}, { headers: api.getAuthHeaders() });
      if (result.verified) { finish(); return; }
      showChallenge(result, true);
      try { sessionStorage.setItem(storageKey, JSON.stringify({ ...result, user_id: currentUser.id })); } catch {}
    } catch (error) { showError(error.message || '无法生成验证邮件。请稍后再试。'); }
    finally { setLoading(inbound, false); }
  });
  check.addEventListener('click', () => checkReceipt(true));
  receiptConfirm.addEventListener('click', async () => {
    if (!challenge) return;
    setLoading(receiptConfirm, true);
    try {
      await api.post('/auth/email/inbound/confirm', { token: challenge.token }, { headers: api.getAuthHeaders() });
      finish();
    } catch (error) { showError(error.message || '确认失败，请稍后再试。'); }
    finally { setLoading(receiptConfirm, false); }
  });
  for (const name of ['recipient', 'subject']) {
    document.getElementById(`inbound-copy-${name}`).addEventListener('click', async () => {
      const field = document.getElementById(`inbound-${name}`);
      try { await navigator.clipboard.writeText(field.value); receiptStatus.textContent = name === 'recipient' ? '收件人地址已复制。' : '邮件主题已复制，请完整粘贴。'; }
      catch { field.focus(); field.select(); receiptStatus.textContent = '已选中文本，请手动复制。'; }
    });
  }
  try {
    const result = await api.get('/auth/email/inbound', { headers: api.getAuthHeaders() });
    if (!panel.isConnected) return;
    if (completed) return;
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
