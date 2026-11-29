// SPDX-License-Identifier: Apache-2.0
import { APIClient, getQueryParams } from './utils.js';
import { renderLogin } from './pages/login.js';
import { renderRegister } from './pages/register.js';
import { renderDashboard } from './pages/dashboard.js';
import { renderAuthorize } from './pages/authorize.js';
import { renderSettings } from './pages/settings.js';
import { renderApps } from './pages/apps.js';
import { renderExternalComplete } from './pages/external-complete.js';
import { renderAbout } from './pages/about.js';
import { renderVerifyEmail } from './pages/verify-email.js';

const api = new APIClient('/api');
const app = document.getElementById('app');

// Load token from localStorage on startup
const token = localStorage.getItem('token');
if (token) {
  api.setAuthToken(token);
}

// Load configuration from API
async function loadConfig() {
  try {
    const config = await api.get('/config');
    window.TURNSTILE_SITE_KEY = config.turnstile_site_key;
    window.HCAPTCHA_SITE_KEY = config.hcaptcha_site_key;
  } catch (error) {
    console.error('Failed to load config:', error);
    // Use default test key if config fails to load
    window.TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
    window.HCAPTCHA_SITE_KEY = '';
  }
}

// Simple router
const routes = {
  '/': renderDashboard,
  '/login': renderLogin,
  '/register': renderRegister,
  '/external/complete': renderExternalComplete,
  '/verify-email': renderVerifyEmail,
  '/about': renderAbout,
  '/settings': renderSettings,
  '/apps': renderApps,
  '/oauth/authorize': renderAuthorize,
};

function navigate(path) {
  let target;
  try { target = new URL(path, window.location.origin); } catch { target = new URL('/', window.location.origin); }
  if (target.origin !== window.location.origin || target.pathname.startsWith('/api/')) target = new URL('/', window.location.origin);
  window.history.pushState({}, '', target.pathname + target.search + target.hash);
  return render();
}

let renderVersion = 0;
async function render() {
  const version = ++renderVersion;
  const path = window.location.pathname;
  const route = routes[path] || routes['/'];

  // Check authentication for protected routes
  const token = localStorage.getItem('token');
  const publicRoutes = ['/login', '/register', '/external/complete', '/verify-email', '/about'];

  // Google and other identity providers need a public homepage describing the
  // service. OAuth redirect parameters still take the normal login path.
  if (!token && path === '/' && !new URLSearchParams(window.location.search).get('redirect')) {
    renderAbout(app, api, navigate);
    return;
  }

  // Check for redirect parameter (for all routes when logged in)
  if (token) {
    const params = new URLSearchParams(window.location.search);
    const redirect = params.get('redirect');

    if (redirect && (path === '/' || path === '/login' || path === '/register')) {
      let target;
      try { target = new URL(redirect, window.location.origin); } catch { target = null; }
      if (!target || target.origin !== window.location.origin || target.pathname.startsWith('/api/')
        || target.pathname === '/login' || target.pathname === '/register'
        || (target.pathname === '/' && target.searchParams.has('redirect'))) {
        window.history.replaceState({}, '', '/');
        return render();
      }
      // Redirect to the specified path
      window.history.pushState({}, '', target.pathname + target.search + target.hash);
      return render();
    }

    // If on public routes, redirect to dashboard
    if (path === '/login' || path === '/register' || path === '/about') {
      window.history.pushState({}, '', '/');
      return render();
    }
  }

  if (!token && !publicRoutes.includes(path)) {
    // Save current path as redirect parameter
    const redirectPath = path + window.location.search;
    window.history.pushState({}, '', `/login?redirect=${encodeURIComponent(redirectPath)}`);
    renderLogin(app, api, navigate);
    return;
  }

  if (token && !publicRoutes.includes(path)) {
    app.innerHTML = '<div class="container"><p role="status">正在检查账户状态……</p></div>';
    try {
      const user = await api.get('/auth/me');
      if (version !== renderVersion || token !== localStorage.getItem('token')) return;
      if (user.email_verified !== true) {
        const destination = path + window.location.search + (window.location.hash || '');
        window.history.replaceState({}, '', '/verify-email?continue=' + encodeURIComponent(destination));
        return render();
      }
    } catch (error) {
      if (version !== renderVersion) return;
      app.innerHTML = '<div class="container"><p role="alert">无法检查账户状态，请刷新页面后重试。</p></div>';
      return;
    }
  }
  return route(app, api, navigate);
}

// Handle browser back/forward
window.addEventListener('popstate', render);

// Load config and initial render
loadConfig().then(() => {
  render();
});

// Export for global access
window.navigate = navigate;
window.api = api;
