/**
 * sheesh.gg Blueprint — Full-Screen Login Gate (sheesh-gate.js)
 *
 * Place inside <head> after sheesh-gate.css:
 *   <link rel="stylesheet" href="sheesh-gate.css">
 *   <script src="sheesh-gate.js" data-sheesh-tool="project-slug"></script>
 *
 * Behavior:
 * - Immediately locks page visibility before <body> renders (zero flash of private content).
 * - Verifies session with https://api.sheesh.gg/auth/me (cookie + optional Bearer token).
 * - Zero inline styles, zero inline event handlers, zero innerHTML (strict CSP compliant).
 * - Exposes window.SheeshAuth = { apiBase, tool, getUser, isAdmin, signOut, checkSession }.
 */
(function () {
  'use strict';

  const DEFAULT_API_BASE = 'https://api.sheesh.gg';
  const TOKEN_PERSIST_KEY = 'sheesh_auth_token';
  const TOKEN_SESSION_KEY = 'sheesh_auth_token_session';
  const isSheeshDomain = (window.location.hostname === 'sheesh.gg' || window.location.hostname.endsWith('.sheesh.gg')) && window.location.protocol === 'https:';

  const currentScript = document.currentScript;
  const apiBase = ((currentScript && currentScript.getAttribute('data-sheesh-api')) || DEFAULT_API_BASE).replace(/\/+$/, '');
  const toolSlug = ((currentScript && currentScript.getAttribute('data-sheesh-tool')) || '').trim().toLowerCase();

  // Lock immediately before <body> paints to prevent content flash
  document.documentElement.classList.add('sheesh-gate-locked');

  // On *.sheesh.gg, rely strictly on the HttpOnly session cookie (purge any legacy web-storage tokens)
  if (isSheeshDomain) {
    try { window.localStorage.removeItem(TOKEN_PERSIST_KEY); } catch (_) {}
    try { window.sessionStorage.removeItem(TOKEN_SESSION_KEY); } catch (_) {}
  }

  let currentUser = null;
  let gateMounted = false;
  let overlayEl = null;
  let loadingEl = null;
  let cardEl = null;
  let errorEl = null;
  let usernameInput = null;
  let usernameHintEl = null;
  let passInput = null;
  let passToggleBtn = null;
  let rememberInput = null;
  let submitBtn = null;
  let formEl = null;
  let activePendingView = 'loading'; // 'loading' | 'login' | 'unlocked'

  function getStoredToken() {
    if (isSheeshDomain) return '';
    try {
      const s = window.sessionStorage.getItem(TOKEN_SESSION_KEY);
      if (s) return s;
    } catch (_) {}
    try {
      const p = window.localStorage.getItem(TOKEN_PERSIST_KEY);
      if (p) return p;
    } catch (_) {}
    return '';
  }

  function saveToken(token, persistent) {
    clearStoredTokens();
    if (isSheeshDomain || !token) return;
    try {
      if (persistent) {
        window.localStorage.setItem(TOKEN_PERSIST_KEY, token);
      } else {
        window.sessionStorage.setItem(TOKEN_SESSION_KEY, token);
      }
    } catch (_) {}
  }

  function clearStoredTokens() {
    try { window.localStorage.removeItem(TOKEN_PERSIST_KEY); } catch (_) {}
    try { window.sessionStorage.removeItem(TOKEN_SESSION_KEY); } catch (_) {}
  }

  function hasLogoutQueryParam() {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.has('logout');
    } catch (_) {
      return false;
    }
  }

  function stripLogoutQueryParam() {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('logout')) return;
      url.searchParams.delete('logout');
      const next = url.pathname + (url.search ? url.search : '') + url.hash;
      window.history.replaceState(null, '', next);
    } catch (_) {}
  }

  function buildHeaders(includeJson) {
    const headers = {};
    if (includeJson) {
      headers['Content-Type'] = 'application/json';
    }
    const token = getStoredToken();
    if (token) {
      headers['Authorization'] = 'Bearer ' + token;
    }
    return headers;
  }

  function showError(msg) {
    if (!errorEl) return;
    if (msg) {
      errorEl.textContent = String(msg);
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  }

  function updateSignOutButtons(visible) {
    const buttons = document.querySelectorAll('[data-sheesh-signout]');
    buttons.forEach(function (btn) {
      btn.hidden = !visible;
      if (!btn.dataset.sheeshSignoutBound) {
        btn.dataset.sheeshSignoutBound = '1';
        btn.addEventListener('click', function (ev) {
          ev.preventDefault();
          signOut();
        });
      }
    });
    const seps = document.querySelectorAll('[data-sheesh-signout-sep]');
    seps.forEach(function (sep) {
      sep.hidden = !visible;
    });
  }

  function setView(view) {
    activePendingView = view;
    if (view === 'unlocked') {
      document.documentElement.classList.remove('sheesh-gate-locked');
      if (overlayEl) {
        overlayEl.classList.add('is-unlocked');
      }
      if (loadingEl) loadingEl.hidden = true;
      if (cardEl) cardEl.hidden = true;
      updateSignOutButtons(true);
      return;
    }

    document.documentElement.classList.add('sheesh-gate-locked');
    updateSignOutButtons(false);
    if (overlayEl) {
      overlayEl.classList.remove('is-unlocked');
    }
    if (loadingEl) loadingEl.hidden = (view !== 'loading');
    if (cardEl) cardEl.hidden = (view !== 'login');

    if (view === 'login' && usernameInput) {
      setTimeout(function () {
        try { usernameInput.focus(); } catch (_) {}
      }, 20);
    }
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (typeof text === 'string') el.textContent = text;
    return el;
  }

  function mountGate() {
    if (gateMounted || !document.body) return;
    gateMounted = true;

    overlayEl = createEl('div');
    overlayEl.id = 'sheesh-auth-gate';
    overlayEl.setAttribute('role', 'dialog');
    overlayEl.setAttribute('aria-modal', 'true');
    overlayEl.setAttribute('aria-label', 'Sign in to sheesh.gg');

    // Loading state
    loadingEl = createEl('div', 'sheesh-gate-loading');
    const spinner = createEl('div', 'sheesh-gate-spinner');
    spinner.setAttribute('aria-hidden', 'true');
    const loadingText = createEl('span', '', 'Checking session...');
    loadingEl.appendChild(spinner);
    loadingEl.appendChild(loadingText);
    overlayEl.appendChild(loadingEl);

    // Sign-in card
    cardEl = createEl('div', 'sheesh-gate-card');
    cardEl.hidden = true;

    const header = createEl('div', 'sheesh-gate-header');
    const logoImg = createEl('img', 'sheesh-gate-logo');
    logoImg.src = isSheeshDomain ? '/assets/sheesh.png' : 'https://sheesh.gg/assets/sheesh.png';
    logoImg.alt = 'Sheesh!';
    logoImg.width = 973;
    logoImg.height = 270;
    logoImg.draggable = false;
    header.appendChild(logoImg);
    cardEl.appendChild(header);

    errorEl = createEl('p', 'sheesh-gate-error');
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;
    cardEl.appendChild(errorEl);

    formEl = createEl('form', 'sheesh-gate-form');
    formEl.setAttribute('autocomplete', 'on');

    // Username field
    const userField = createEl('div', 'sheesh-gate-field');
    const userLabel = createEl('label', 'sheesh-gate-label', 'Username');
    userLabel.setAttribute('for', 'sheesh-gate-username');
    usernameInput = createEl('input', 'sheesh-gate-input');
    usernameInput.id = 'sheesh-gate-username';
    usernameInput.type = 'text';
    usernameInput.name = 'username';
    usernameInput.required = true;
    usernameInput.spellcheck = false;
    usernameInput.setAttribute('autocomplete', 'username');
    usernameInput.setAttribute('autocapitalize', 'none');
    usernameInput.maxLength = 32;

    usernameHintEl = createEl('p', 'sheesh-gate-hint', 'Usernames only — no email addresses.');
    usernameHintEl.hidden = true;

    usernameInput.addEventListener('input', function () {
      const val = usernameInput.value;
      if (val.indexOf('@') !== -1) {
        usernameInput.value = val.replace(/@/g, '');
        usernameHintEl.hidden = false;
      } else {
        usernameHintEl.hidden = true;
      }
      showError('');
    });

    userField.appendChild(userLabel);
    userField.appendChild(usernameInput);
    userField.appendChild(usernameHintEl);
    formEl.appendChild(userField);

    // Passphrase field
    const passField = createEl('div', 'sheesh-gate-field');
    const passLabel = createEl('label', 'sheesh-gate-label', '3-Word Passphrase');
    passLabel.setAttribute('for', 'sheesh-gate-passphrase');
    const passWrap = createEl('div', 'sheesh-gate-pass-wrap');

    passInput = createEl('input', 'sheesh-gate-input sheesh-gate-input-mono');
    passInput.id = 'sheesh-gate-passphrase';
    passInput.type = 'password';
    passInput.name = 'password';
    passInput.required = true;
    passInput.spellcheck = false;
    passInput.setAttribute('autocomplete', 'current-password');
    passInput.maxLength = 128;
    passInput.addEventListener('input', function () {
      showError('');
    });

    passToggleBtn = createEl('button', 'sheesh-gate-pass-toggle', 'Show');
    passToggleBtn.type = 'button';
    passToggleBtn.setAttribute('aria-label', 'Show passphrase');
    passToggleBtn.addEventListener('click', function () {
      const isHidden = passInput.type === 'password';
      passInput.type = isHidden ? 'text' : 'password';
      passToggleBtn.textContent = isHidden ? 'Hide' : 'Show';
      passToggleBtn.setAttribute('aria-label', isHidden ? 'Hide passphrase' : 'Show passphrase');
    });

    passWrap.appendChild(passInput);
    passWrap.appendChild(passToggleBtn);
    passField.appendChild(passLabel);
    passField.appendChild(passWrap);
    formEl.appendChild(passField);

    // Remember checkbox
    const rememberLabel = createEl('label', 'sheesh-gate-remember');
    rememberLabel.setAttribute('for', 'sheesh-gate-remember');
    rememberInput = createEl('input');
    rememberInput.id = 'sheesh-gate-remember';
    rememberInput.type = 'checkbox';
    rememberInput.checked = true;
    const rememberText = createEl('span', '', 'Keep me signed in on this device');
    rememberLabel.appendChild(rememberInput);
    rememberLabel.appendChild(rememberText);
    formEl.appendChild(rememberLabel);

    // Submit button
    submitBtn = createEl('button', 'sheesh-gate-submit', 'Sign In');
    submitBtn.type = 'submit';
    formEl.appendChild(submitBtn);

    formEl.addEventListener('submit', handleLoginSubmit);

    cardEl.appendChild(formEl);
    overlayEl.appendChild(cardEl);
    document.body.appendChild(overlayEl);

    setView(activePendingView);
  }

  function dispatchReady(user) {
    try {
      document.dispatchEvent(new CustomEvent('sheesh-auth-ready', {
        detail: { user: user, tool: toolSlug }
      }));
    } catch (_) {}
  }

  async function handleLoginSubmit(ev) {
    ev.preventDefault();
    if (!usernameInput || !passInput || !submitBtn) return;

    const username = usernameInput.value.trim();
    const passphrase = passInput.value.trim();
    const persistent = Boolean(rememberInput && rememberInput.checked);

    if (!username || !passphrase) {
      showError('Enter both your username and passphrase.');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in...';
    showError('');

    try {
      const res = await fetch(apiBase + '/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: username,
          passphrase: passphrase,
          persistent: persistent
        })
      });

      let data = {};
      try { data = await res.json(); } catch (_) {}

      if (!res.ok || !data || !data.ok || !data.user) {
        const msg = (data && data.error) ? data.error : 'Invalid username or passphrase.';
        showError(msg);
        return;
      }

      if (!isSheeshDomain && data.token) {
        saveToken(data.token, persistent);
      }
      currentUser = data.user;
      passInput.value = '';
      setView('unlocked');
      dispatchReady(currentUser);
    } catch (_) {
      showError('Could not reach api.sheesh.gg. Please try again.');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign In';
    }
  }

  async function checkSession() {
    if (hasLogoutQueryParam()) {
      stripLogoutQueryParam();
      await signOut(true);
      return null;
    }

    try {
      const res = await fetch(apiBase + '/auth/me', {
        method: 'GET',
        credentials: 'include',
        headers: buildHeaders(false)
      });

      if (!res.ok) {
        clearStoredTokens();
        currentUser = null;
        setView('login');
        return null;
      }

      let data = {};
      try { data = await res.json(); } catch (_) {}

      if (data && data.ok && data.user) {
        currentUser = data.user;
        setView('unlocked');
        dispatchReady(currentUser);
        return currentUser;
      }

      clearStoredTokens();
      currentUser = null;
      setView('login');
      return null;
    } catch (_) {
      currentUser = null;
      setView('login');
      showError('Unable to reach auth server. Please try again.');
      return null;
    }
  }

  async function signOut(skipFocus) {
    const headers = buildHeaders(false);
    clearStoredTokens();
    currentUser = null;
    try {
      await fetch(apiBase + '/auth/logout', {
        method: 'POST',
        credentials: 'include',
        headers: headers
      });
    } catch (_) {}
    if (isSheeshDomain) {
      window.location.reload();
      return;
    }
    if (passInput) passInput.value = '';
    showError('');
    setView('login');
    if (skipFocus && usernameInput) {
      try { usernameInput.focus(); } catch (_) {}
    }
  }

  window.SheeshAuth = {
    apiBase: apiBase,
    tool: toolSlug,
    getUser: function () { return currentUser; },
    isAdmin: function () { return Boolean(currentUser && currentUser.isAdmin); },
    signOut: signOut,
    checkSession: checkSession
  };

  if (document.body) {
    mountGate();
  } else {
    document.addEventListener('DOMContentLoaded', mountGate, { once: true });
  }

  checkSession();
})();
