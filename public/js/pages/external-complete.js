// SPDX-License-Identifier: Apache-2.0
import { createHCaptcha } from '../hcaptcha.js';
import { showError, setLoading, escapeHtml } from '../utils.js';
import { describeError } from '../auth-errors.js';

function suggestedUsername(profile) {
  const source = profile.email?.split('@')[0] || profile.display_name || '';
  return source.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 32);
}

async function acceptHandoff(api, navigate, ticket) {
  const result = await api.post('/auth/external/handoff', { ticket });
  localStorage.setItem('token', result.token);
  api.setAuthToken(result.token);
  navigate(result.redirect || '/');
}

export async function renderExternalComplete(app, api, navigate) {
  const ticket = new URLSearchParams(window.location.search).get('ticket') || '';
  app.innerHTML = `
    <main class="container external-complete-container auth-task">
      <div class="logo">
        <img src="/logo.svg" alt="SEKAI Pass" width="200" />
      </div>
      <div id="error-message" class="error" role="alert" style="display: none;"></div>
      <div id="external-complete-loading" class="external-complete-loading" role="status">正在完成登录...</div>
      <div id="external-profile-root"></div>
    </main>
  `;

  if (!ticket) {
    showError(describeError('登录票据无效，请重新登录'));
    return;
  }

  try {
    await acceptHandoff(api, navigate, ticket);
    return;
  } catch (error) {
    if (error.status !== 410) {
      showError(describeError(error && error.message ? error : '登录失败，请重新登录'));
      return;
    }
  }

  let pending;
  try {
    pending = await api.get(`/auth/external/pending?ticket=${encodeURIComponent(ticket)}`);
  } catch (error) {
    showError(describeError(error && error.message ? error : '登录票据已失效，请重新登录'));
    return;
  }

  document.getElementById('external-complete-loading').remove();
  const root = document.getElementById('external-profile-root');
  if (pending.account_exists) {
    root.innerHTML = `
      <h1 class="auth-task-title">关联至现有账户</h1>
      <div class="account-link-summary auth-data-well">
        <div class="account-link-provider">
          <img class="provider-icon--${escapeHtml(pending.provider.id)}" src="${escapeHtml(pending.provider.icon)}" alt="" width="24" height="24">
          <span>${escapeHtml(pending.provider.name)}</span>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14m-5-5 5 5-5 5"/></svg>
          <span>SEKAI Pass</span>
        </div>
        <p class="verification-address">${escapeHtml(pending.profile.email || '')}</p>
        <p id="link-current-account" class="account-link-current" role="status" hidden></p>
      </div>
      <p class="verification-copy">此电子邮箱地址已关联至一个 SEKAI Pass 账户。请登录您原有的账户，并确认与 ${escapeHtml(pending.provider.name)} 的关联，之后，您即可直接通过该平台登录。</p>
      <div class="verification-actions"><button type="button" id="link-existing-account">登录原有账户</button></div>
      <footer class="auth-task-footer"><a href="/login" id="link-switch-account" class="btn-link" hidden>切换账户</a></footer>`;
    const action = document.getElementById('link-existing-account');
    const returnPath = '/external/complete?ticket=' + encodeURIComponent(ticket);
    const loginPath = '/login?redirect=' + encodeURIComponent(returnPath);
    let signedIn = false;
    if (localStorage.getItem('token')) {
      try {
        const user = await api.get('/auth/me', { headers: api.getAuthHeaders() });
        if (!user.email_verified) {
          navigate('/verify-email?continue=' + encodeURIComponent(returnPath));
          return;
        }
        document.getElementById('link-current-account').textContent = `当前账户：${user.username} · ${user.email}`;
        document.getElementById('link-current-account').hidden = false;
        signedIn = true;
        action.textContent = '确认关联并继续';
        document.getElementById('link-switch-account').hidden = false;
      } catch (error) {
        if (error.status !== 401) { showError(error.message); action.disabled = true; return; }
        localStorage.removeItem('token'); api.setAuthToken(null);
      }
    }
    document.getElementById('link-switch-account').addEventListener('click', async (event) => {
      event.preventDefault();
      try { await api.post('/auth/logout', {}, { headers: api.getAuthHeaders() }); } catch {}
      localStorage.removeItem('token'); api.setAuthToken(null); navigate(loginPath);
    });
    action.addEventListener('click', async () => {
      if (!signedIn) { navigate(loginPath); return; }
      setLoading(action, true);
      try {
        const result = await api.post('/auth/external/link-pending', { ticket, confirm: true }, { headers: api.getAuthHeaders() });
        navigate(result.redirect || '/settings');
      } catch (error) { showError(error.message || '关联失败，请重试。'); }
      finally { setLoading(action, false); }
    });
    return;
  }
  root.innerHTML = `
    <div class="external-profile-provider">
      <img class="provider-icon--${pending.provider.id}" src="${pending.provider.icon}" alt="" width="24" height="24">
      <span>${pending.provider.name}</span>
    </div>
    <h1 class="external-profile-title">完善 SEKAI Pass 资料</h1>
    <form id="external-profile-form">
      <div class="form-group">
        <label for="username">用户名</label>
        <input id="username" name="username" maxlength="50" autocomplete="username" required>
      </div>
      <div class="form-group">
        <label for="email">电子邮箱</label>
        <input id="email" name="email" type="email" maxlength="254" autocomplete="email" required>
      </div>
      <label class="terms-agreement">
        <input type="checkbox" id="agree-terms" required>
        我已阅读并同意
        <a href="https://docs.nightcord.de5.net/legal/complete/privacy-sekai-pass" target="_blank">隐私政策</a>
        和
        <a href="https://docs.nightcord.de5.net/legal/complete/terms-sekai-pass" target="_blank">用户服务协议</a>
      </label>
      <div class="form-group captcha-container"><div id="hcaptcha-widget"></div></div>
      <button id="external-profile-submit" type="submit">创建账号并登录</button>
    </form>
    <div class="link"><a href="/login" data-link>返回登录</a></div>
  `;

  const usernameInput = document.getElementById('username');
  const emailInput = document.getElementById('email');
  usernameInput.value = suggestedUsername(pending.profile);
  emailInput.value = pending.profile.email || '';

  const captcha = createHCaptcha({
    api,
    sitekey: window.HCAPTCHA_SITE_KEY || '',
    widgetEl: document.getElementById('hcaptcha-widget'),
  });
  root.querySelector('[data-link]').addEventListener('click', (event) => {
    event.preventDefault();
    captcha.destroy();
    navigate('/login');
  });

  const form = document.getElementById('external-profile-form');
  const submit = document.getElementById('external-profile-submit');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setLoading(submit, true);
    try {
      const proof = await captcha.getProof(8000);
      if (!proof.ok) {
        showError(proof.reason === 'interactive' ? '请先完成人机验证' : '人机验证失败，请重试');
        return;
      }
      const completed = await api.post('/auth/external/complete', {
        ticket,
        username: usernameInput.value.trim(),
        email: emailInput.value.trim(),
        agree_terms: document.getElementById('agree-terms').checked,
        challengeId: proof.challengeId,
        captchaType: proof.type,
        'h-captcha-response': proof.token,
      });
      captcha.destroy();
      await acceptHandoff(api, navigate, completed.handoff_ticket);
    } catch (error) {
      showError(describeError(error && error.message ? error : '创建账号失败，请重试'));
      await captcha.refreshAfterFailure();
    } finally {
      setLoading(submit, false);
    }
  });
}
