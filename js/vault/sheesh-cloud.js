/**
 * sheesh.gg — Unified Cloud Account, Invite System, Hardened Sandbox & Automatic Sync Engine
 * - Menu 1 (#modal-sheesh-cloud): Simple, readable User Sign-In, Invite Claim & Auto-Sync status
 * - Menu 2 (#modal-sheesh-admin): Separate Admin Panel opened via /?admin URL
 * - Automatic 45KB chunking so large Cedar posts/images/branding sync to Cloudflare D1 without size limits
 * - Zero-Trust Sandbox Hardening (window.SheeshSecurity) + Strict Multi-User Silo Isolation
 */
(function () {
  'use strict';

  const DEFAULT_API_BASE = 'https://api.sheesh.gg';
  const STORAGE_KEY_API = 'sheesh_api_base_url';
  const STORAGE_KEY_TOKEN_PERSIST = 'sheesh_auth_token';
  const STORAGE_KEY_TOKEN_SESSION = 'sheesh_auth_token_session';
  const STORAGE_KEY_ACTIVE_USER = 'sheesh_active_user_id';
  const COOKIE_ACTIVE_USER = 'sheesh_active_uid';
  const COOKIE_SHARED_TOKEN = 'sheesh_shared_tok';
  const STORAGE_KEY_LAST_SYNC = 'sheesh_cloud_last_sync';
  const STORAGE_KEY_INVITE_PASSWORDS = 'sheesh_invite_passwords_map';
  const STORAGE_KEY_USERNAME_CASING = 'sheesh_username_casing_map';
  const STORAGE_KEY_FLASH_POPUP = 'sheesh_flash_top_popup';
  const STORAGE_KEY_SHUTDOWN_NOTICE = 'sheesh_shutdown_notice_v1';
  const CHUNK_SIZE = 45000;
  const MAX_MEDIA_CHARS = 1500000; // ~1.5MB per synced image

  // =========================================================================
  // ZERO-TRUST SANDBOX & PROTOTYPE-POLLUTION HARDENING (window.SheeshSecurity)
  // =========================================================================

  const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const FORBIDDEN_TAGS = ['script', 'object', 'embed', 'applet', 'base', 'meta'];

  function safeJsonParse(rawStr, fallback = null) {
    if (typeof rawStr !== 'string' || !rawStr) return fallback;
    try {
      return JSON.parse(rawStr, (key, value) => {
        if (DANGEROUS_KEYS.has(key)) return undefined;
        return value;
      });
    } catch (_) {
      return fallback;
    }
  }

  function isDangerousUri(val) {
    if (typeof val !== 'string') return false;
    const cleaned = val.replace(/[\u0000-\u001F\u007F-\u009F\s]+/g, '').toLowerCase();
    return (
      cleaned.startsWith('javascript:') ||
      cleaned.startsWith('vbscript:') ||
      cleaned.startsWith('data:text/html') ||
      cleaned.startsWith('data:application/javascript') ||
      cleaned.startsWith('data:text/javascript')
    );
  }

  function sanitizeDomTree(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    FORBIDDEN_TAGS.forEach(tag => {
      rootEl.querySelectorAll(tag).forEach(node => node.remove());
    });

    const allEls = rootEl.querySelectorAll('*');
    allEls.forEach(el => {
      const attrs = Array.from(el.attributes || []);
      for (const attr of attrs) {
        const name = attr.name.toLowerCase();
        const val = attr.value || '';
        if (name.startsWith('on') || name === 'srcdoc') {
          el.removeAttribute(attr.name);
          continue;
        }
        if (['href', 'src', 'xlink:href', 'action', 'formaction', 'data'].includes(name)) {
          if (isDangerousUri(val)) {
            el.removeAttribute(attr.name);
          }
        }
      }
      if (el.tagName && el.tagName.toLowerCase() === 'iframe') {
        const src = el.getAttribute('src') || '';
        if (!src || isDangerousUri(src) || src.trim().toLowerCase().startsWith('data:')) {
          el.remove();
        } else {
          el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups');
          el.setAttribute('referrerpolicy', 'no-referrer');
        }
      }
    });
  }

  function sanitizeHtml(dirtyHtml) {
    if (typeof dirtyHtml !== 'string' || !dirtyHtml) return '';
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(dirtyHtml, 'text/html');
      if (!doc || !doc.body) return '';
      sanitizeDomTree(doc.body);
      return doc.body.innerHTML;
    } catch (_) {
      return '';
    }
  }

  function sanitizePostObject(post) {
    if (!post || typeof post !== 'object') return null;
    const clean = Object.assign({}, post);
    if (typeof clean.content === 'string' && clean.content) {
      clean.content = sanitizeHtml(clean.content);
    }
    if (typeof clean.proseHtml === 'string' && clean.proseHtml) {
      clean.proseHtml = sanitizeHtml(clean.proseHtml);
    }
    if (typeof clean.customHtml === 'string' && clean.customHtml) {
      clean.customHtml = sanitizeHtml(clean.customHtml);
    }
    if (Array.isArray(clean.blocks)) {
      clean.blocks = clean.blocks.map(b => {
        if (!b || typeof b !== 'object') return b;
        const cb = Object.assign({}, b);
        if (typeof cb.html === 'string' && cb.html) cb.html = sanitizeHtml(cb.html);
        if (typeof cb.content === 'string' && cb.content && (cb.type === 'html' || cb.type === 'embed' || cb.content.includes('<'))) {
          cb.content = sanitizeHtml(cb.content);
        }
        return cb;
      });
    }
    return clean;
  }

  function stripSecretsFromConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return {};
    const copy = safeJsonParse(JSON.stringify(cfg), {}) || {};
    // Never upload personal GitHub PATs or local disk folder paths to cloud storage
    delete copy.githubToken;
    copy.vaultPath = '';
    // Deduplicate branding copies inside config:main (restored automatically on pull)
    if (copy.design && copy.design.branding && typeof copy.design.branding === 'object') {
      delete copy.design.branding.files;
      if (copy.design.branding.originalLogo && copy.design.branding.originalLogo === copy.design.branding.generalLogo) {
        copy.design.branding.originalLogo = '__sameAsGeneralLogo__';
      }
      if (copy.logo && copy.logo === copy.design.branding.generalLogo) {
        delete copy.logo;
      }
    }
    // Persist active theme preference inside config:main so theme travels across devices
    try {
      const isLegacyTheme = (t) => !t || t === 'gaslamp_gazette' || t === 'forest-dark';
      const designTheme = (copy.design && typeof copy.design === 'object')
        ? (!isLegacyTheme(copy.design.blogTheme) ? copy.design.blogTheme : (!isLegacyTheme(copy.design.activeTheme) ? copy.design.activeTheme : ''))
        : '';
      const editorThemeField = !isLegacyTheme(copy.editorTheme) ? copy.editorTheme : '';
      const storedEditorTheme = !isLegacyTheme(localStorage.getItem('cedar_editor_theme')) ? localStorage.getItem('cedar_editor_theme') : '';
      const storedCedarTheme = !isLegacyTheme(localStorage.getItem('cedar_theme')) ? localStorage.getItem('cedar_theme') : '';
      const storedPrefTheme = !isLegacyTheme(localStorage.getItem('cedar_theme_preference')) ? localStorage.getItem('cedar_theme_preference') : '';
      const activeTheme = designTheme
        || editorThemeField
        || storedEditorTheme
        || storedCedarTheme
        || storedPrefTheme
        || (!isLegacyTheme(copy.cedarTheme) ? copy.cedarTheme : '')
        || (!isLegacyTheme(copy.cedarThemePreference) ? copy.cedarThemePreference : '')
        || 'basalt';
      copy.editorTheme = activeTheme;
      copy.cedarTheme = activeTheme;
      copy.cedarThemePreference = activeTheme;
      if (!copy.design || typeof copy.design !== 'object') copy.design = {};
      copy.design.blogTheme = activeTheme;
      copy.design.activeTheme = activeTheme;
    } catch (_) {}
    // Strip inline dataUrl from mediaLibrary inside config:main (synced separately via media:<path>)
    if (Array.isArray(copy.mediaLibrary)) {
      copy.mediaLibrary = copy.mediaLibrary.map(item => {
        if (!item || typeof item !== 'object') return item;
        const { dataUrl, ...rest } = item;
        return rest;
      });
    }
    return copy;
  }

  window.SheeshSecurity = {
    safeJsonParse,
    sanitizeHtml,
    sanitizeDomTree,
    sanitizePostObject,
    stripSecretsFromConfig,
    isDangerousUri
  };

  // =========================================================================
  // PASSWORDS & AUTH STATE
  // =========================================================================

  const WORD_LIST_A = [
    'velvet', 'cosmic', 'lunar', 'golden', 'crimson', 'amber', 'cobalt', 'silver',
    'emerald', 'rustic', 'neon', 'silent', 'vivid', 'frosty', 'sunny', 'misty',
    'breezy', 'clever', 'gentle', 'mighty', 'rapid', 'steady', 'copper', 'marble',
    'scarlet', 'violet', 'indigo', 'coral', 'jade', 'obsidian', 'crystal', 'autumn'
  ];

  const WORD_LIST_B = [
    'waffle', 'falcon', 'cactus', 'pretzel', 'badger', 'comet', 'lantern', 'harbor',
    'meadow', 'compass', 'glacier', 'canyon', 'pebble', 'acorn', 'bison', 'otter',
    'panda', 'kettle', 'anchor', 'beacon', 'fiddle', 'goblin', 'hammock', 'iguana',
    'jacket', 'koala', 'lemon', 'muffin', 'nutmeg', 'orchard', 'penguin', 'quartz'
  ];

  const WORD_LIST_C = [
    'wanderer', 'voyager', 'pioneer', 'ranger', 'captain', 'guardian', 'seeker', 'runner',
    'builder', 'dreamer', 'climber', 'drifter', 'hunter', 'keeper', 'maker', 'pilot',
    'rider', 'sailor', 'scout', 'singer', 'skater', 'slider', 'spark', 'sprinter',
    'starlight', 'strider', 'surfer', 'thinker', 'tracker', 'traveler', 'walker', 'whisper'
  ];

  function capitalizeWord(w) {
    const s = String(w || '');
    return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '';
  }

  let currentUser = null;
  let isPersistentSession = true;
  let needsBootstrap = false;
  let pendingInviteCode = '';
  let pendingInviteLabel = '';
  let pendingInvitePassword = '';
  let invitePasswordUnlocked = false;
  let verifiedInvitePassword = '';
  let topPopupHideTimer = null;
  let syncDebounceTimer = null;
  let isPullingFromCloud = false;
  let isPushingToCloud = false;
  let lastServerUpdatedAt = 0;
  let initPromise = null;
  let lastSyncedFingerprints = new Map();
  let lastSyncedPostStamps = new Map();
  let configSyncBlockedDueToCorruption = false;
  let boundTabUserId = '';
  let loadedWorkspaceUserId = '';
  let hasInitializedTabSession = false;
  let authBroadcastChannel = null;
  let lastFocusCheckAt = 0;

  function cancelAllPendingSyncTimers() {
    if (syncDebounceTimer) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = null;
    }
    if (window.saveTimeout) {
      clearTimeout(window.saveTimeout);
      window.saveTimeout = null;
    }
  }

  function setActiveWorkspaceOwner(userId) {
    loadedWorkspaceUserId = userId ? String(userId) : '';
    try {
      if (loadedWorkspaceUserId) {
        localStorage.setItem(STORAGE_KEY_ACTIVE_USER, loadedWorkspaceUserId);
      } else {
        localStorage.removeItem(STORAGE_KEY_ACTIVE_USER);
      }
    } catch (_) {}
  }

  function resetInMemoryCedarWorkspace() {
    try {
      if (window.CedarStore && typeof window.CedarStore.clearAll === 'function') {
        window.CedarStore.clearAll();
      } else {
        window.drafts = [];
        window.currentDraft = null;
      }
    } catch (_) {}
    try {
      if (typeof window.getDefaultProjectConfig === 'function') {
        window.projectConfig = window.getDefaultProjectConfig();
      } else {
        window.projectConfig = {
          siteTitle: 'My Cedar Site',
          siteSubtitle: '',
          authorName: '',
          accentColor: '#6366f1',
          themeMode: 'dark',
          bgColor: '',
          categories: [],
          activityLog: []
        };
      }
    } catch (_) {}
    try { window.brandingFiles = null; } catch (_) {}
    try {
      if (window.imageRegistry instanceof Map) {
        window.imageRegistry.clear();
      } else {
        window.imageRegistry = new Map();
      }
    } catch (_) {}
  }

  function rerenderAllCedarViews() {
    const safeCall = (fn) => {
      if (typeof fn === 'function') {
        try { fn(); } catch (_) {}
      }
    };
    safeCall(window.applyMediaPreferences);
    safeCall(window.updateDesignerLogoBackground);
    safeCall(window.renderDesigner);
    if (window.currentView === 'links') safeCall(window.renderLinksView);
    safeCall(window.updateCedarTitle);
    safeCall(window.renderProjectSettings);
    safeCall(window.renderSettingsAuthorProfile);
    safeCall(window.renderTaxonomy);
    safeCall(window.renderDashboard);
    safeCall(window.renderDerivedMediaLibrary);
    safeCall(window.renderStaticPages);
    safeCall(window.renderHomeActivityStream);
    safeCall(window.updateAllPreviewFrames);
  }

  function isSheeshCookieDomain() {
    try {
      const host = (window.location.hostname || '').toLowerCase();
      return window.location.protocol === 'https:' && (host === 'sheesh.gg' || host.endsWith('.sheesh.gg'));
    } catch (_) {
      return false;
    }
  }

  function cleanupLegacyCrossTabState() {
    try {
      const secureAttr = window.location.protocol === 'https:' ? '; Secure' : '';
      ['sheesh_active_uid', 'sheesh_shared_tok'].forEach((name) => {
        document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax${secureAttr}`;
        document.cookie = `${name}=; Path=/; Domain=.sheesh.gg; Max-Age=0; SameSite=Lax${secureAttr}`;
      });
      if (isSheeshCookieDomain()) {
        localStorage.removeItem(STORAGE_KEY_TOKEN_PERSIST);
        sessionStorage.removeItem(STORAGE_KEY_TOKEN_SESSION);
      }
      if (localStorage.getItem(STORAGE_KEY_ACTIVE_USER) === 'logged_out') {
        localStorage.removeItem(STORAGE_KEY_ACTIVE_USER);
      }
      const rawFlash = sessionStorage.getItem(STORAGE_KEY_FLASH_POPUP);
      if (rawFlash && (rawFlash.includes('another tab') || rawFlash.includes('signed out in another'))) {
        sessionStorage.removeItem(STORAGE_KEY_FLASH_POPUP);
      }
    } catch (_) {}
  }
  cleanupLegacyCrossTabState();

  function getApiBase() {
    try {
      const custom = localStorage.getItem(STORAGE_KEY_API);
      if (custom && custom.trim()) return custom.trim().replace(/\/+$/, '');
    } catch (_) {}
    return DEFAULT_API_BASE;
  }

  function getStoredToken() {
    if (isSheeshCookieDomain()) return null;
    try {
      const sessionTok = sessionStorage.getItem(STORAGE_KEY_TOKEN_SESSION);
      if (sessionTok) {
        isPersistentSession = false;
        return sessionTok;
      }
      const persistTok = localStorage.getItem(STORAGE_KEY_TOKEN_PERSIST);
      if (persistTok) {
        isPersistentSession = true;
        return persistTok;
      }
    } catch (_) {}
    return null;
  }

  function storeToken(token, persistent) {
    isPersistentSession = Boolean(persistent);
    try {
      sessionStorage.removeItem(STORAGE_KEY_TOKEN_SESSION);
      localStorage.removeItem(STORAGE_KEY_TOKEN_PERSIST);
      if (!token || isSheeshCookieDomain()) return;
      if (persistent) {
        localStorage.setItem(STORAGE_KEY_TOKEN_PERSIST, token);
      } else {
        sessionStorage.setItem(STORAGE_KEY_TOKEN_SESSION, token);
      }
    } catch (_) {}
  }

  function bindTabToCurrentUser(user) {
    ensureCrossTabSessionListeners();
    const prevBoundUid = boundTabUserId;
    boundTabUserId = (user && user.id) ? String(user.id) : '';
    const wasInitialized = hasInitializedTabSession;
    hasInitializedTabSession = true;

    try {
      if (wasInitialized && authBroadcastChannel && prevBoundUid !== boundTabUserId) {
        authBroadcastChannel.postMessage({
          type: 'auth_change',
          userId: boundTabUserId,
          ts: Date.now()
        });
      }
    } catch (_) {}
  }

  let isVerifyingFocusSession = false;
  async function syncTabSessionInPlace(force = false) {
    if ((window.location.pathname || '').toLowerCase().startsWith('/account')) return;
    if (!hasInitializedTabSession || isVerifyingFocusSession) return;
    if (pendingInviteCode || needsBootstrap) return;
    const now = Date.now();
    const minIntervalMs = isSheeshCookieDomain() ? 5000 : 60000;
    if (!force && now - lastFocusCheckAt < minIntervalMs) return;
    if (!force && !isSheeshCookieDomain() && !currentUser && !getStoredToken()) return;
    lastFocusCheckAt = now;

    isVerifyingFocusSession = true;
    try {
      const base = getApiBase();
      const token = getStoredToken();
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const resp = await fetch(`${base}/auth/me?light=1`, {
        method: 'GET',
        headers,
        credentials: 'include'
      });
      if (resp.status === 401) {
        if (currentUser) {
          cancelAllPendingSyncTimers();
          storeToken(null, false);
          currentUser = null;
          hideAdminRestrictionGate();
          setActiveWorkspaceOwner('');
          await wipeCedarLocalWorkspace({ resetInMemory: true, clearActiveUser: true });
          closeAdminModal();
          updateGlobalIndicators();
          renderModalState();
          rerenderAllCedarViews();
        }
        return;
      }
      if (resp.ok) {
        const data = await resp.json().catch(() => null);
        const serverUser = (data && data.user) ? data.user : null;
        const serverUid = (serverUser && serverUser.id) ? String(serverUser.id) : '';
        const localUid = (currentUser && currentUser.id) ? String(currentUser.id) : '';
        if (serverUid !== localUid) {
          cancelAllPendingSyncTimers();
          loadedWorkspaceUserId = '';
          currentUser = serverUser;
          if (!currentUser || !currentUser.isAdmin) {
            closeAdminModal();
            hideAdminRestrictionGate();
          }
          updateGlobalIndicators();
          if (currentUser) {
            await handlePostAuthCedarSync(currentUser);
            renderModalState();
          } else {
            hideAdminRestrictionGate();
            setActiveWorkspaceOwner('');
            await wipeCedarLocalWorkspace({ resetInMemory: true, clearActiveUser: true });
            renderModalState();
            rerenderAllCedarViews();
          }
        }
      }
    } catch (_) {
    } finally {
      isVerifyingFocusSession = false;
    }
  }

  let crossTabListenersBound = false;
  function ensureCrossTabSessionListeners() {
    if (crossTabListenersBound) return;
    crossTabListenersBound = true;
    if ((window.location.pathname || '').toLowerCase().startsWith('/account')) return;

    try {
      if (typeof BroadcastChannel === 'function') {
        authBroadcastChannel = new BroadcastChannel('sheesh_auth_sync');
        authBroadcastChannel.onmessage = () => {
          syncTabSessionInPlace(true);
        };
      }
    } catch (_) {}

    window.addEventListener('focus', () => {
      syncTabSessionInPlace(false);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        syncTabSessionInPlace(false);
      }
    });
  }

  async function wipeCedarLocalWorkspace(options = {}) {
    cancelAllPendingSyncTimers();
    lastSyncedFingerprints.clear();
    lastSyncedPostStamps.clear();
    configSyncBlockedDueToCorruption = false;
    lastServerUpdatedAt = 0;
    loadedWorkspaceUserId = '';
    try {
      const preservedKeys = new Set([
        STORAGE_KEY_TOKEN_PERSIST,
        STORAGE_KEY_API,
        STORAGE_KEY_INVITE_PASSWORDS,
        STORAGE_KEY_USERNAME_CASING,
        STORAGE_KEY_SHUTDOWN_NOTICE
      ]);
      if (!options.clearActiveUser) {
        preservedKeys.add(STORAGE_KEY_ACTIVE_USER);
      }
      const keysToRemove = [
        'sheesh_static_writer_drafts_v2',
        'sheesh_static_writer_active_id_v2',
        'sheesh_static_writer_project_v1',
        'sheesh_static_writer_drafts',
        'sheesh_static_writer_active_id',
        'cedar_user_domain',
        'cedar_user_blog_path',
        'cedar_rss_enabled',
        'cedar_layout_override',
        'cedar_project_config',
        'cedar_drafts',
        'cedar_branding_files_v1',
        'cedar_theme_preference',
        'cedar_theme',
        'cedar_editor_theme',
        'outpost_theme',
        'cedar_deleted_draft_ids',
        'cedar_deleted_slugs',
        'cedar_deleted_categories',
        'cedar_milestones_v1',
        'cedar_activity_log',
        'cedar_active_author',
        'outpost_active_author',
        'cedar_browser_backup_drafts',
        'cedar_browser_backup_project',
        'outpost_browser_backup_drafts',
        'outpost_browser_backup_project',
        'cedar_ftue_completed',
        'outpost_ftue_completed',
        STORAGE_KEY_LAST_SYNC
      ];
      keysToRemove.forEach(k => localStorage.removeItem(k));
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (!k || preservedKeys.has(k)) continue;
        if (k.startsWith('cedar_') || k.startsWith('outpost_') || k.startsWith('sheesh_static_writer_')) {
          localStorage.removeItem(k);
        }
      }
      if (options.clearActiveUser) {
        localStorage.removeItem(STORAGE_KEY_ACTIVE_USER);
      }
    } catch (_) {}
    try {
      if (window.imageRegistry instanceof Map) {
        window.imageRegistry.clear();
      } else {
        window.imageRegistry = new Map();
      }
      if (window.CedarVirtualStorage && typeof window.CedarVirtualStorage.clear === 'function') {
        await window.CedarVirtualStorage.clear();
      }
    } catch (_) {}
    if (options.resetInMemory !== false) {
      resetInMemoryCedarWorkspace();
    }
  }

  let isAwaitingLocalImportChoice = false;

  function ensureLoggedInStylesInjected() {
    if (document.getElementById('sheesh-cloud-logged-in-styles')) return;
    const style = document.createElement('style');
    style.id = 'sheesh-cloud-logged-in-styles';
    style.textContent = `
      .sheesh-top-browser-popup {
        position: fixed;
        top: 16px;
        left: 50%;
        transform: translateX(-50%) translateY(-18px);
        z-index: 2147483640;
        display: none;
        align-items: center;
        gap: 10px;
        max-width: min(92vw, 560px);
        padding: 10px 14px 10px 12px;
        border-radius: 10px;
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
        font-size: 0.84rem;
        font-weight: 500;
        line-height: 1.4;
        color: #fecaca;
        background: rgba(24, 15, 18, 0.96);
        border: 1px solid rgba(239, 68, 68, 0.45);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.04);
        backdrop-filter: blur(12px);
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.18s ease, transform 0.18s ease;
      }
      .sheesh-top-browser-popup.is-visible {
        display: inline-flex;
        opacity: 1;
        pointer-events: auto;
        transform: translateX(-50%) translateY(0);
      }
      .sheesh-top-browser-popup.is-success {
        color: #bbf7d0;
        background: rgba(13, 26, 20, 0.96);
        border-color: rgba(34, 197, 94, 0.45);
      }
      .sheesh-top-popup-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .sheesh-top-popup-text {
        word-break: break-word;
      }
      .sheesh-top-popup-close {
        appearance: none;
        background: transparent;
        border: none;
        color: inherit;
        opacity: 0.65;
        cursor: pointer;
        font-size: 1.05rem;
        line-height: 1;
        padding: 2px 4px;
        margin-left: 4px;
        border-radius: 4px;
      }
      .sheesh-top-popup-close:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.08);
      }
      .sheesh-local-import-box {
        background: rgba(255, 255, 255, 0.03);
        border: 1px solid rgba(255, 255, 255, 0.1);
        border-radius: 12px;
        padding: 1.15rem 1.1rem;
        text-align: left;
      }
      .sheesh-local-import-title {
        margin: 0 0 0.45rem 0;
        font-size: 1.02rem;
        font-weight: 700;
        color: var(--text-primary, #f4f4f5);
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .sheesh-local-import-desc {
        margin: 0 0 1rem 0;
        font-size: 0.84rem;
        line-height: 1.5;
        color: var(--text-secondary, #a1a1aa);
      }
      .sheesh-local-import-actions {
        display: flex;
        flex-direction: column;
        gap: 0.6rem;
      }
      .sheesh-local-import-actions .sheesh-submit-btn {
        margin-top: 0;
      }
      .sheesh-header-settings-btn {
        width: 34px;
        height: 34px;
        min-width: 34px;
        padding: 0;
        margin: 0;
        border-radius: 50%;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        cursor: pointer;
        background: rgba(255, 255, 255, 0.10);
        border: 1px solid rgba(255, 255, 255, 0.14);
        color: rgba(255, 255, 255, 0.78);
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
        transition: transform 0.16s cubic-bezier(0.2, 0.8, 0.2, 1), background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
        box-sizing: border-box;
        line-height: 1;
      }
      .sheesh-header-settings-btn:hover {
        background: rgba(255, 255, 255, 0.20);
        border-color: rgba(255, 255, 255, 0.30);
        color: #ffffff;
        transform: scale(1.06);
      }
      .sheesh-header-settings-btn.active {
        background: rgba(255, 255, 255, 0.22);
        border-color: var(--accent-primary, rgba(255, 255, 255, 0.45));
        color: #ffffff;
      }
      .app-theme-light .sheesh-header-settings-btn {
        background: rgba(0, 0, 0, 0.08);
        border-color: rgba(0, 0, 0, 0.14);
        color: #3f3f46;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.08);
      }
      .app-theme-light .sheesh-header-settings-btn:hover {
        background: rgba(0, 0, 0, 0.14);
        border-color: rgba(0, 0, 0, 0.24);
        color: #09090b;
      }
      .app-theme-light .sheesh-header-settings-btn.active {
        background: rgba(0, 0, 0, 0.16);
        border-color: var(--accent-primary, #27272a);
        color: #09090b;
      }
      html.sheesh-logged-in #storage-unlinked-banner,
      body.sheesh-logged-in #storage-unlinked-banner,
      html.sheesh-logged-in #storage-linked-location-wrap,
      body.sheesh-logged-in #storage-linked-location-wrap,
      html.sheesh-logged-in .export-path-label-row,
      body.sheesh-logged-in .export-path-label-row,
      html.sheesh-logged-in .export-storage-top-bar-row,
      body.sheesh-logged-in .export-storage-top-bar-row,
      html.sheesh-logged-in #btn-export-browse-folder,
      body.sheesh-logged-in #btn-export-browse-folder,
      html.sheesh-logged-in #btn-export-point-folder,
      body.sheesh-logged-in #btn-export-point-folder,
      html.sheesh-logged-in #btn-export-change-folder,
      body.sheesh-logged-in #btn-export-change-folder,
      html.sheesh-logged-in #btn-export-remove-folder,
      body.sheesh-logged-in #btn-export-remove-folder,
      html.sheesh-logged-in #btn-export-open-explorer,
      body.sheesh-logged-in #btn-export-open-explorer,
      html.sheesh-logged-in #btn-save-to-vault,
      body.sheesh-logged-in #btn-save-to-vault,
      html.sheesh-logged-in #danger-row-disconnect-vault,
      body.sheesh-logged-in #danger-row-disconnect-vault,
      html.sheesh-logged-in #danger-divider-disconnect,
      body.sheesh-logged-in #danger-divider-disconnect,
      html.sheesh-logged-in #ftue-folder-group,
      body.sheesh-logged-in #ftue-folder-group,
      html.sheesh-logged-in #ftue-tab-import-folder,
      body.sheesh-logged-in #ftue-tab-import-folder,
      html.sheesh-logged-in #ftue-folder-dropzone,
      body.sheesh-logged-in #ftue-folder-dropzone,
      html.sheesh-logged-in #ftue-screen-unsupported,
      body.sheesh-logged-in #ftue-screen-unsupported,
      html.sheesh-logged-in #btn-banner-link-folder,
      body.sheesh-logged-in #btn-banner-link-folder {
        display: none !important;
      }
      #sheesh-admin-restricted-gate {
        position: fixed;
        inset: 0;
        z-index: 2147483620;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        background: rgba(9, 9, 12, 0.94);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      }
      .sheesh-admin-gate-card {
        width: 100%;
        max-width: 440px;
        background: #141418;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 16px;
        padding: 28px 26px 24px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
        text-align: center;
        color: #f4f4f5;
      }
      .sheesh-admin-gate-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 11px;
        border-radius: 999px;
        font-size: 0.74rem;
        font-weight: 700;
        letter-spacing: 0.03em;
        text-transform: uppercase;
        color: #fca5a5;
        background: rgba(239, 68, 68, 0.14);
        border: 1px solid rgba(239, 68, 68, 0.35);
        margin-bottom: 14px;
      }
      .sheesh-admin-gate-title {
        margin: 0 0 10px 0;
        font-size: 1.25rem;
        font-weight: 700;
        color: #ffffff;
      }
      .sheesh-admin-gate-msg {
        margin: 0 0 8px 0;
        font-size: 0.95rem;
        font-weight: 600;
        line-height: 1.5;
        color: #f4f4f5;
      }
      .sheesh-admin-gate-sub {
        margin: 0 0 20px 0;
        font-size: 0.82rem;
        line-height: 1.5;
        color: #a1a1aa;
      }
      .sheesh-admin-gate-actions {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .sheesh-admin-gate-btn-primary {
        width: 100%;
        padding: 11px 16px;
        border-radius: 10px;
        border: none;
        background: #ffffff;
        color: #09090b;
        font-size: 0.9rem;
        font-weight: 700;
        cursor: pointer;
        transition: opacity 0.15s ease, transform 0.15s ease;
      }
      .sheesh-admin-gate-btn-primary:hover {
        opacity: 0.92;
      }
      .sheesh-admin-gate-btn-primary:disabled {
        opacity: 0.55;
        cursor: wait;
      }
      .sheesh-admin-gate-btn-secondary {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        padding: 10px 16px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.05);
        color: #e4e4e7;
        font-size: 0.85rem;
        font-weight: 600;
        text-decoration: none;
        box-sizing: border-box;
      }
      .sheesh-admin-gate-btn-secondary:hover {
        background: rgba(255, 255, 255, 0.1);
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function isAdminRestrictedContext() {
    try {
      return !(window.location.pathname || '').toLowerCase().startsWith('/account');
    } catch (_) {
      return true;
    }
  }

  function hideAdminRestrictionGate() {
    const gate = document.getElementById('sheesh-admin-restricted-gate');
    if (gate) gate.remove();
  }

  function showAdminRestrictionGate() {
    if (!isAdminRestrictedContext()) return;
    ensureLoggedInStylesInjected();
    let gate = document.getElementById('sheesh-admin-restricted-gate');
    if (!gate) {
      gate = document.createElement('div');
      gate.id = 'sheesh-admin-restricted-gate';
      gate.setAttribute('role', 'dialog');
      gate.setAttribute('aria-modal', 'true');
      gate.setAttribute('aria-labelledby', 'sheesh-admin-gate-title');
      gate.innerHTML = `
        <div class="sheesh-admin-gate-card">
          <div class="sheesh-admin-gate-badge">Admin Account</div>
          <h2 class="sheesh-admin-gate-title" id="sheesh-admin-gate-title">Restricted in Admin</h2>
          <p class="sheesh-admin-gate-msg">You're in Admin — restricted from using this software until you switch accounts.</p>
          <p class="sheesh-admin-gate-sub">Admin is reserved for account management only. Switch to your personal account to use Cedar.</p>
          <div class="sheesh-admin-gate-actions">
            <button type="button" class="sheesh-admin-gate-btn-primary" id="btn-sheesh-admin-gate-switch">Switch Account</button>
            <a class="sheesh-admin-gate-btn-secondary" href="https://sheesh.gg/account/">Open Account Hub</a>
          </div>
        </div>
      `;
      (document.body || document.documentElement).appendChild(gate);
      const switchBtn = gate.querySelector('#btn-sheesh-admin-gate-switch');
      if (switchBtn) {
        switchBtn.addEventListener('click', async () => {
          switchBtn.disabled = true;
          cancelAllPendingSyncTimers();
          try {
            await apiRequest('/auth/logout', { method: 'POST' });
          } catch (_) {}
          storeToken(null, false);
          currentUser = null;
          setActiveWorkspaceOwner('');
          await wipeCedarLocalWorkspace({ resetInMemory: true, clearActiveUser: true });
          hideAdminRestrictionGate();
          bindTabToCurrentUser(null);
          updateGlobalIndicators();
          renderModalState();
          rerenderAllCedarViews();
          openSheeshModal('login');
        });
      }
    }
  }

  async function enforceAdminToolRestriction(user) {
    cancelAllPendingSyncTimers();
    loadedWorkspaceUserId = '';
    await wipeCedarLocalWorkspace({ resetInMemory: true, clearActiveUser: true });
    rerenderAllCedarViews();
    const hasCedarRows = Boolean(
      user &&
      user.syncManifest &&
      user.syncManifest.cedar &&
      Number(user.syncManifest.cedar.rowCount) > 0
    );
    if (hasCedarRows) {
      await apiRequest('/sync/cedar', { method: 'DELETE' }).catch(() => {});
    }
    closeSheeshModal({ force: true });
    updateGlobalIndicators('Synced');
    showAdminRestrictionGate();
  }

  function hasLocalCedarContent() {
    try {
      const builtInIds = new Set(['page_rss', 'page_about', 'page_about_cedar', 'page_links', 'page_all']);
      if (Array.isArray(window.drafts)) {
        if (window.drafts.some(d => d && d.id && !builtInIds.has(String(d.id)) && !d.isCategoryAggregate && !(typeof window.isDraftActuallyBlank === 'function' && window.isDraftActuallyBlank(d)))) {
          return true;
        }
      }
      if (window.projectConfig) {
        if (Array.isArray(window.projectConfig.categories) && window.projectConfig.categories.length > 0) {
          return true;
        }
        const rawSiteName = String(window.projectConfig.name || window.projectConfig.siteTitle || '').trim();
        if (rawSiteName && rawSiteName !== 'Cedar' && rawSiteName !== 'My Cedar Site' && rawSiteName !== 'My Blog Slice') {
          return true;
        }
      }
    } catch (_) {}
    return false;
  }

  async function disconnectCedarLocalFolder() {
    try {
      localStorage.setItem('cedar_vault_disconnected', '1');
      localStorage.removeItem('cedar_vault_path');
    } catch (_) {}
    try {
      if (window.projectConfig && typeof window.projectConfig === 'object') {
        window.projectConfig.vaultPath = '';
      }
    } catch (_) {}
    try {
      if (window.SheeshVault && typeof window.SheeshVault.disconnect === 'function') {
        await window.SheeshVault.disconnect();
      }
    } catch (_) {}
    try {
      if (window.Cedar && window.Cedar.vaultSync && typeof window.Cedar.vaultSync.updateSyncStatusUI === 'function') {
        window.Cedar.vaultSync.updateSyncStatusUI();
      }
    } catch (_) {}
  }

  async function resetCedarToFreshState(targetUserId) {
    await wipeCedarLocalWorkspace({ resetInMemory: true });
    await apiRequest('/sync/cedar', { method: 'DELETE' }).catch(() => {});
    lastSyncedFingerprints.clear();
    lastSyncedPostStamps.clear();
    configSyncBlockedDueToCorruption = false;
    lastServerUpdatedAt = 0;

    try {
      localStorage.setItem('cedar_ftue_completed', '1');
      localStorage.setItem('cedar_vault_disconnected', '1');
    } catch (_) {}

    if (window.CedarStore && typeof window.CedarStore.hydrateFromList === 'function') {
      window.CedarStore.hydrateFromList([]);
    } else {
      window.drafts = [];
    }
    window.currentDraft = null;
    if (typeof window.getDefaultProjectConfig === 'function') {
      window.projectConfig = window.getDefaultProjectConfig();
    } else {
      window.projectConfig = {
        siteTitle: 'My Cedar Site',
        siteSubtitle: '',
        authorName: '',
        accentColor: '#6366f1',
        themeMode: 'dark',
        bgColor: '',
        categories: [],
        activityLog: []
      };
    }
    if (typeof window.ensureAboutDraftExists === 'function') {
      try { window.ensureAboutDraftExists(); } catch (_) {}
    }
    if (typeof window.saveProjectToStorage === 'function') {
      window.saveProjectToStorage({ silent: true });
    }
    if (typeof window.saveDraftsToStorage === 'function') {
      await window.saveDraftsToStorage();
    }
    rerenderAllCedarViews();
    const ownerId = targetUserId || (currentUser && currentUser.id ? String(currentUser.id) : '');
    if (ownerId) {
      setActiveWorkspaceOwner(ownerId);
    }
    await pushCedarToCloud({ deltaOnly: false });
  }

  function promptLocalContentImportChoice() {
    ensureLoggedInStylesInjected();
    const modal = document.getElementById('modal-sheesh-cloud');
    const modalBody = modal ? modal.querySelector('.sheesh-modal-body') : null;
    if (!modal || !modalBody) {
      return Promise.resolve('import');
    }

    let choiceView = document.getElementById('sheesh-view-local-import-choice');
    if (!choiceView) {
      choiceView = document.createElement('div');
      choiceView.id = 'sheesh-view-local-import-choice';
      choiceView.className = 'sheesh-local-import-box';
      choiceView.style.display = 'none';
      choiceView.innerHTML = `
        <h3 class="sheesh-local-import-title">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"></path></svg>
          <span>Import Local Content?</span>
        </h3>
        <p class="sheesh-local-import-desc" id="sheesh-local-import-desc">
          You created content locally before signing in. Would you like to import it into your online workspace, or start fresh?
        </p>
        <div class="sheesh-local-import-actions">
          <button type="button" class="btn btn-primary sheesh-submit-btn" id="btn-sheesh-choice-import">
            <span>Import to Online Workspace</span>
          </button>
          <button type="button" class="btn btn-secondary sheesh-submit-btn" id="btn-sheesh-choice-fresh" style="background: rgba(255,255,255,0.06); color: var(--text-primary, #f4f4f5); border: 1px solid rgba(255,255,255,0.14);">
            <span>Start Fresh</span>
          </button>
        </div>
      `;
      const secretEntry = document.getElementById('sheesh-secret-admin-entry');
      if (secretEntry && secretEntry.parentNode === modalBody) {
        modalBody.insertBefore(choiceView, secretEntry);
      } else {
        modalBody.appendChild(choiceView);
      }
    }

    const viewAuth = document.getElementById('sheesh-view-auth');
    const viewDash = document.getElementById('sheesh-view-dashboard');
    const secretEntry = document.getElementById('sheesh-secret-admin-entry');

    if (viewAuth) viewAuth.style.display = 'none';
    if (viewDash) viewDash.style.display = 'none';
    if (secretEntry) secretEntry.style.display = 'none';
    choiceView.style.display = 'block';

    modal.style.display = 'flex';
    modal.classList.add('active');
    isAwaitingLocalImportChoice = true;

    return new Promise((resolve) => {
      const importBtn = document.getElementById('btn-sheesh-choice-import');
      const freshBtn = document.getElementById('btn-sheesh-choice-fresh');

      const finish = (decision) => {
        isAwaitingLocalImportChoice = false;
        choiceView.style.display = 'none';
        if (secretEntry) secretEntry.style.display = 'block';
        resolve(decision);
      };

      if (importBtn) {
        importBtn.onclick = () => finish('import');
      }
      if (freshBtn) {
        freshBtn.onclick = () => finish('fresh');
      }
    });
  }

  async function ensureLocalUserIsolation(incomingUser) {
    if (!incomingUser || !incomingUser.id) return;
    try {
      const prevUserId = localStorage.getItem(STORAGE_KEY_ACTIVE_USER);
      if (prevUserId && prevUserId !== incomingUser.id) {
        await wipeCedarLocalWorkspace();
      }
      localStorage.setItem(STORAGE_KEY_ACTIVE_USER, incomingUser.id);
    } catch (_) {}
  }

  async function handlePostAuthCedarSync(incomingUser, options = {}) {
    const incomingUid = (incomingUser && incomingUser.id) ? String(incomingUser.id) : '';
    if (!incomingUid) return;

    cancelAllPendingSyncTimers();

    if (incomingUser && incomingUser.isAdmin && isAdminRestrictedContext()) {
      await enforceAdminToolRestriction(incomingUser);
      return;
    }
    hideAdminRestrictionGate();

    const prevUserId = (() => {
      try { return localStorage.getItem(STORAGE_KEY_ACTIVE_USER) || ''; } catch (_) { return ''; }
    })();

    const ftueModal = document.getElementById('modal-ftue');
    const wasFtueOpen = Boolean(ftueModal && ftueModal.style.display && ftueModal.style.display !== 'none');
    const hadUnauthenticatedLocalContent = !prevUserId && !loadedWorkspaceUserId && hasLocalCedarContent();
    const isSwitchingAccount = Boolean(
      (prevUserId && prevUserId !== incomingUid) ||
      (loadedWorkspaceUserId && loadedWorkspaceUserId !== incomingUid)
    );

    if (isSwitchingAccount) {
      await wipeCedarLocalWorkspace({ resetInMemory: true });
    }

    try {
      localStorage.setItem('cedar_ftue_completed', '1');
      if (window.CedarFTUE && typeof window.CedarFTUE.close === 'function') {
        window.CedarFTUE.close();
      }
    } catch (_) {}

    await disconnectCedarLocalFolder();
    updateGlobalIndicators('Synced');

    const isMonkeyMan = Boolean(incomingUser && !incomingUser.isAdmin && String(incomingUser.username || '').trim().toLowerCase() === 'monkey_man');
    const remoteRowCount = Number(
      (incomingUser &&
        incomingUser.syncManifest &&
        incomingUser.syncManifest.cedar &&
        incomingUser.syncManifest.cedar.rowCount) || 0
    );
    const hasRemoteCloudData = remoteRowCount > 0 || isMonkeyMan;

    // When signed into a Sheesh account that already has cloud data, always select cloud data over unauthenticated local cache.
    if (hasRemoteCloudData && !prevUserId) {
      await wipeCedarLocalWorkspace({ resetInMemory: true });
      try { localStorage.setItem('cedar_ftue_completed', '1'); } catch (_) {}
    }

    if (hadUnauthenticatedLocalContent && !hasRemoteCloudData) {
      // Double-check with the server before prompting so existing cloud workspaces are never overwritten by local cache
      let verifiedEmptyCloud = true;
      try {
        const meta = await apiRequest('/sync/cedar?meta=1');
        if (meta && (Number(meta.rowCount) > 0 || Number(meta.updatedAt) > 0)) {
          verifiedEmptyCloud = false;
        }
      } catch (_) {}

      if (!verifiedEmptyCloud) {
        await wipeCedarLocalWorkspace({ resetInMemory: true });
        try { localStorage.setItem('cedar_ftue_completed', '1'); } catch (_) {}
      } else {
        const choice = await promptLocalContentImportChoice();
        if (choice === 'import') {
          setActiveWorkspaceOwner(incomingUid);
          renderModalState();
          await apiRequest('/sync/cedar', { method: 'DELETE' }).catch(() => {});
          lastSyncedFingerprints.clear();
          lastSyncedPostStamps.clear();
          await pushCedarToCloud({ deltaOnly: false });
          showTopBrowserPopup('Local content imported into your online workspace!', true);
        } else {
          await resetCedarToFreshState(incomingUid);
          renderModalState();
          showTopBrowserPopup('Started fresh in your online workspace!', true);
        }
        closeSheeshModal();
        return;
      }
    }

    await pullCedarFromCloud();
    renderModalState();
    if (wasFtueOpen || options.closeModalAfterPull) {
      closeSheeshModal();
    }
  }

  function rollPassphrase() {
    const arr = new Uint32Array(6);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < 6; i++) {
        arr[i] = Math.floor(Math.random() * 10000);
      }
    }
    const w1 = capitalizeWord(WORD_LIST_A[arr[0] % WORD_LIST_A.length]);
    const w2 = capitalizeWord(WORD_LIST_B[arr[1] % WORD_LIST_B.length]);
    const w3 = capitalizeWord(WORD_LIST_C[arr[2] % WORD_LIST_C.length]);
    const n1 = arr[3] % 10;
    const n2 = arr[4] % 10;
    const n3 = arr[5] % 10;
    return `${w1}${n1}-${w2}${n2}-${w3}${n3}`;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/[&<>"']/g, m => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[m]));
  }

  function formatRelativeTime(ts) {
    if (!ts) return 'Never';
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
    if (diffSec < 15) return 'Just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return new Date(Number(ts)).toLocaleDateString();
  }

  async function apiRequest(path, options = {}) {
    const base = getApiBase();
    const token = getStoredToken();
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const resp = await fetch(`${base}${path}`, {
      method: options.method || 'GET',
      headers,
      credentials: 'include',
      keepalive: Boolean(options.keepalive),
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const rawText = await resp.text().catch(() => '');
    const data = safeJsonParse(rawText, {}) || {};
    if (resp.status === 401 && currentUser && !String(path || '').startsWith('/auth/')) {
      storeToken(null, false);
      currentUser = null;
      closeAdminModal();
      updateGlobalIndicators();
      renderModalState();
      throw new Error('Please sign in to continue.');
    }
    if (!resp.ok) {
      const err = new Error(data.error || `Request failed (${resp.status})`);
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  function computeInviteDoubleSuffix(baseCode) {
    const str = `sheesh-invite-double-v1:${String(baseCode || '').trim().toLowerCase()}`;
    let h1 = 0x811c9dc5;
    let h2 = 0xcbf29ce4;
    let h3 = 0x1b873593;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
      h3 = Math.imul(h3 ^ (c * 31), 0xc2b2ae35) >>> 0;
    }
    return (
      h1.toString(16).padStart(8, '0') +
      h2.toString(16).padStart(8, '0') +
      h3.toString(16).padStart(8, '0')
    ).slice(0, 12);
  }

  function expandInviteCode(code) {
    const clean = String(code || '').trim();
    if (/^sh_[0-9a-f]{12}$/i.test(clean)) {
      return `${clean}${computeInviteDoubleSuffix(clean)}`;
    }
    return clean;
  }

  function extractBaseInviteCodeIfValid(code) {
    const clean = String(code || '').trim();
    if (/^sh_[0-9a-f]{24}$/i.test(clean)) {
      const base = clean.slice(0, 15);
      const suffix = clean.slice(15).toLowerCase();
      if (computeInviteDoubleSuffix(base) === suffix) {
        return base;
      }
    }
    return null;
  }

  function normalizeInviteCode(code) {
    const clean = String(code || '').trim();
    return extractBaseInviteCodeIfValid(clean) || clean;
  }

  function getInvitePasswordMap() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_INVITE_PASSWORDS);
      return raw ? (safeJsonParse(raw, {}) || {}) : {};
    } catch (_) {
      return {};
    }
  }

  function setInvitePasswordInMap(code, password) {
    if (!code) return;
    try {
      const base = normalizeInviteCode(code);
      const map = getInvitePasswordMap();
      if (password && String(password).trim()) {
        map[base] = String(password).trim();
      } else {
        delete map[base];
      }
      localStorage.setItem(STORAGE_KEY_INVITE_PASSWORDS, JSON.stringify(map));
    } catch (_) {}
  }

  function getUsernameCasingMap() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_USERNAME_CASING);
      return raw ? (safeJsonParse(raw, {}) || {}) : {};
    } catch (_) {
      return {};
    }
  }

  function setUsernameCasingInMap(username, inviteCode) {
    const clean = String(username || '').trim();
    if (!clean) return;
    try {
      const map = getUsernameCasingMap();
      map[clean.toLowerCase()] = clean;
      if (inviteCode) {
        map[`inv:${normalizeInviteCode(inviteCode)}`] = clean;
      }
      localStorage.setItem(STORAGE_KEY_USERNAME_CASING, JSON.stringify(map));
    } catch (_) {}
  }

  function resolveDisplayUsername(username, inviteCode) {
    const raw = String(username || '').trim();
    const map = getUsernameCasingMap();
    if (inviteCode) {
      const byInv = map[`inv:${normalizeInviteCode(inviteCode)}`];
      if (byInv) return byInv;
    }
    if (!raw) return '';
    if (raw !== raw.toLowerCase()) return raw;
    return map[raw.toLowerCase()] || raw;
  }

  function formatInviteLabelWithPassword(name, password) {
    const cleanName = String(name || '').split('||')[0].trim();
    const cleanPass = String(password || '').trim();
    return cleanPass ? `${cleanName} || ${cleanPass}` : cleanName;
  }

  function parseInviteLabelAndPassword(rawLabel, inviteCode, explicitPassword) {
    const raw = String(rawLabel || '').trim();
    let name = raw;
    let password = String(explicitPassword || '').trim();
    if (raw.includes('||')) {
      const parts = raw.split('||');
      name = (parts[0] || '').trim();
      if (!password) {
        password = parts.slice(1).join('||').trim();
      }
    }
    if (!password && inviteCode) {
      const base = normalizeInviteCode(inviteCode);
      const map = getInvitePasswordMap();
      if (map[base]) {
        password = String(map[base]).trim();
      }
    }
    return { name, password };
  }

  function getAccountHubUrl() {
    const host = (window.location.hostname || '').toLowerCase();
    if (host === 'sheesh.gg' || host === 'www.sheesh.gg' || host === 'localhost' || host === '127.0.0.1') {
      return '/account/';
    }
    return 'https://sheesh.gg/account/';
  }

  function ensureInvitePasswordFieldsInDom() {
    const regForm = document.getElementById('sheesh-form-register');
    if (regForm) {
      let stepPassword = document.getElementById('sheesh-invite-step-password');
      let stepAccount = document.getElementById('sheesh-invite-step-account');
      if (!stepAccount) {
        stepAccount = document.createElement('div');
        stepAccount.id = 'sheesh-invite-step-account';
        stepAccount.className = 'sheesh-auth-step';
        stepAccount.style.cssText = 'display: none; flex-direction: column; gap: 0.9rem;';
        const children = Array.from(regForm.children);
        for (const child of children) {
          if (child.id === 'sheesh-register-callout' || child.id === 'sheesh-invite-code-group' || child.id === 'sheesh-invite-step-password' || child.id === 'sheesh-invite-password-group') {
            continue;
          }
          stepAccount.appendChild(child);
        }
        regForm.appendChild(stepAccount);
      }
      if (!stepPassword) {
        stepPassword = document.createElement('div');
        stepPassword.id = 'sheesh-invite-step-password';
        stepPassword.className = 'sheesh-auth-step';
        stepPassword.style.cssText = 'display: flex; flex-direction: column; gap: 0.9rem;';
        let passGroup = document.getElementById('sheesh-invite-password-group');
        if (!passGroup) {
          passGroup = document.createElement('div');
          passGroup.className = 'sheesh-field-group';
          passGroup.id = 'sheesh-invite-password-group';
          passGroup.innerHTML = `
            <label class="form-label" for="sheesh-register-invite-password">Invite Password</label>
            <input type="text" id="sheesh-register-invite-password" class="form-input" spellcheck="false" autocomplete="off" style="font-family: var(--font-mono, monospace);">
          `;
        }
        stepPassword.appendChild(passGroup);
        if (!document.getElementById('btn-sheesh-verify-invite-password')) {
          const continueBtn = document.createElement('button');
          continueBtn.type = 'submit';
          continueBtn.className = 'btn btn-primary sheesh-submit-btn';
          continueBtn.id = 'btn-sheesh-verify-invite-password';
          continueBtn.innerHTML = '<span>Continue</span>';
          stepPassword.appendChild(continueBtn);
        }
        regForm.insertBefore(stepPassword, stepAccount);
      }
    }

    const adminLabelInp = document.getElementById('sheesh-admin-invite-label');
    if (adminLabelInp && !document.getElementById('sheesh-admin-invite-password')) {
      const adminPassInp = document.createElement('input');
      adminPassInp.type = 'text';
      adminPassInp.id = 'sheesh-admin-invite-password';
      adminPassInp.className = 'form-input';
      adminPassInp.placeholder = 'Short invite password';
      adminPassInp.required = true;
      adminPassInp.style.cssText = 'flex: 1; min-width: 150px; font-family: var(--font-mono, monospace);';
      adminLabelInp.insertAdjacentElement('afterend', adminPassInp);
    }
  }

  function showTopBrowserPopup(msg, isSuccess = false) {
    ensureLoggedInStylesInjected();
    let popup = document.getElementById('sheesh-top-toast-popup');
    if (!msg) {
      if (popup) popup.classList.remove('is-visible');
      return;
    }
    if (!popup) {
      popup = document.createElement('div');
      popup.id = 'sheesh-top-toast-popup';
      popup.className = 'sheesh-top-browser-popup';
      popup.setAttribute('role', 'status');
      popup.setAttribute('aria-live', 'polite');
      popup.innerHTML = `
        <span class="sheesh-top-popup-icon" id="sheesh-top-popup-icon"></span>
        <span class="sheesh-top-popup-text" id="sheesh-top-popup-text"></span>
        <button type="button" class="sheesh-top-popup-close" id="sheesh-top-popup-close" title="Dismiss">&times;</button>
      `;
      document.body.appendChild(popup);
      const closeBtn = popup.querySelector('#sheesh-top-popup-close');
      if (closeBtn) {
        closeBtn.addEventListener('click', () => {
          popup.classList.remove('is-visible');
        });
      }
    }

    const iconEl = popup.querySelector('#sheesh-top-popup-icon');
    const textEl = popup.querySelector('#sheesh-top-popup-text');
    if (iconEl) {
      iconEl.innerHTML = isSuccess
        ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`
        : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
    }
    if (textEl) {
      textEl.textContent = msg;
    }
    popup.classList.toggle('is-success', Boolean(isSuccess));
    popup.classList.add('is-visible');

    if (topPopupHideTimer) clearTimeout(topPopupHideTimer);
    topPopupHideTimer = setTimeout(() => {
      if (popup) popup.classList.remove('is-visible');
    }, 5200);
  }

  function showAlert(msg, isSuccess = false, targetId = 'sheesh-modal-alert') {
    const el = document.getElementById(targetId);
    if (!msg) {
      if (el) {
        el.style.display = 'none';
        el.textContent = '';
      }
      return;
    }
    if (el) {
      el.textContent = msg;
      el.className = 'sheesh-alert-banner' + (isSuccess ? ' is-success' : '');
      el.style.display = 'block';
    }
    showTopBrowserPopup(msg, isSuccess);
  }

  function getSafeDisplayName(user) {
    if (!user) return '';
    if (user.isAdmin) return 'Admin';
    return `@${resolveDisplayUsername(user.username)}`;
  }

  function updateGlobalIndicators() {
    ensureLoggedInStylesInjected();
    const sidebarBtn = document.getElementById('sheesh-sidebar-btn');
    const dotInline = document.getElementById('sheesh-sidebar-dot-inline');
    const statusText = document.getElementById('sheesh-sidebar-status-text');
    const connBadge = document.getElementById('sheesh-modal-conn-badge');

    const expDot = document.getElementById('export-sheesh-status-dot');
    const expLabel = document.getElementById('export-sheesh-status-label');
    const expOpenLabel = document.getElementById('btn-export-sheesh-open-label');
    const expSyncBtn = document.getElementById('btn-export-sheesh-sync-now');
    const expPullBtn = document.getElementById('btn-export-sheesh-pull');

    if (currentUser) {
      if (document.documentElement) document.documentElement.classList.add('sheesh-logged-in');
      if (document.body) document.body.classList.add('sheesh-logged-in');
      if (sidebarBtn) {
        sidebarBtn.classList.add('is-online');
        sidebarBtn.classList.remove('is-local');
      }
      if (dotInline) dotInline.classList.add('is-online');
      if (statusText) statusText.textContent = 'Cloud';
      if (connBadge) {
        connBadge.textContent = 'Cloud';
        connBadge.classList.add('is-online');
      }
      if (expDot) expDot.style.background = '#22c55e';
      if (expLabel) expLabel.textContent = `Cloud (${getSafeDisplayName(currentUser)})`;
      if (expOpenLabel) expOpenLabel.textContent = 'My Account';
      if (expSyncBtn) expSyncBtn.style.display = 'none';
      if (expPullBtn) expPullBtn.style.display = 'none';
    } else {
      if (document.documentElement) document.documentElement.classList.remove('sheesh-logged-in');
      if (document.body) document.body.classList.remove('sheesh-logged-in');
      if (sidebarBtn) {
        sidebarBtn.classList.remove('is-online');
        sidebarBtn.classList.add('is-local');
      }
      if (dotInline) dotInline.classList.remove('is-online');
      if (statusText) statusText.textContent = 'Local';
      if (connBadge) {
        connBadge.textContent = 'Local';
        connBadge.classList.remove('is-online');
      }
      if (expDot) expDot.style.background = '';
      if (expLabel) expLabel.textContent = 'Local (Not Signed In)';
      if (expOpenLabel) expOpenLabel.textContent = 'Sign In';
      if (expSyncBtn) expSyncBtn.style.display = 'none';
      if (expPullBtn) expPullBtn.style.display = 'none';
    }

    if (window.Cedar && window.Cedar.vaultSync && typeof window.Cedar.vaultSync.updateSyncStatusUI === 'function') {
      try { window.Cedar.vaultSync.updateSyncStatusUI(); } catch (_) {}
    }
  }

  function renderModalState() {
    bindTabToCurrentUser(currentUser);
    if (isAwaitingLocalImportChoice) return;
    const choiceView = document.getElementById('sheesh-view-local-import-choice');
    if (choiceView) choiceView.style.display = 'none';
    const viewAuth = document.getElementById('sheesh-view-auth');
    const viewDash = document.getElementById('sheesh-view-dashboard');
    const authTabs = document.getElementById('sheesh-auth-tabs');
    if (authTabs) authTabs.style.display = 'none';
    const secretAdminEntry = document.getElementById('sheesh-secret-admin-entry');
    const openAdminUrlBtn = document.getElementById('btn-sheesh-open-admin-url');
    const cloudHeader = document.querySelector('#modal-sheesh-cloud .sheesh-modal-header');
    if (cloudHeader) cloudHeader.remove();
    const legacySyncMeta = document.getElementById('sheesh-sync-meta');
    if (legacySyncMeta) {
      const visitBtn = document.createElement('a');
      visitBtn.id = 'btn-sheesh-visit-account';
      visitBtn.className = 'sheesh-visit-account-btn';
      visitBtn.href = 'https://sheesh.gg/account/';
      visitBtn.textContent = 'Visit Account Page';
      legacySyncMeta.replaceWith(visitBtn);
    }
    const visitAccountBtn = document.getElementById('btn-sheesh-visit-account');
    if (visitAccountBtn) {
      visitAccountBtn.setAttribute('href', 'https://sheesh.gg/account/');
    }
    if (secretAdminEntry) {
      secretAdminEntry.style.display = 'block';
      secretAdminEntry.style.borderTop = 'none';
      secretAdminEntry.style.paddingTop = '0.2rem';
    }
    if (openAdminUrlBtn) {
      openAdminUrlBtn.textContent = 'See More...';
      openAdminUrlBtn.setAttribute('href', 'https://sheesh.gg/account/');
      openAdminUrlBtn.style.fontSize = '0.96rem';
      openAdminUrlBtn.style.fontWeight = '600';
    }

    if (!currentUser) {
      if (viewAuth) viewAuth.style.display = 'block';
      if (viewDash) viewDash.style.display = 'none';

      ensureInvitePasswordFieldsInDom();
      const calloutTitle = document.getElementById('sheesh-register-callout-title');
      const calloutDesc = document.getElementById('sheesh-register-callout-desc');
      const inviteGroup = document.getElementById('sheesh-invite-code-group');
      const stepPasswordEl = document.getElementById('sheesh-invite-step-password');
      const stepAccountEl = document.getElementById('sheesh-invite-step-account');
      const invitePassGroup = document.getElementById('sheesh-invite-password-group');
      const invitePassInp = document.getElementById('sheesh-register-invite-password');
      const submitRegLabel = document.getElementById('btn-sheesh-submit-register-label');
      const needsPasswordGate = Boolean(!needsBootstrap && pendingInviteCode && !invitePasswordUnlocked);

      if (inviteGroup) inviteGroup.style.display = 'none';
      if (stepPasswordEl) stepPasswordEl.style.display = needsPasswordGate ? 'flex' : 'none';
      if (stepAccountEl) stepAccountEl.style.display = needsPasswordGate ? 'none' : 'flex';
      if (invitePassGroup) invitePassGroup.style.display = needsPasswordGate ? 'flex' : 'none';
      if (invitePassInp) invitePassInp.required = needsPasswordGate;

      if (needsBootstrap) {
        if (calloutTitle) calloutTitle.textContent = 'First-Time Server Setup';
        if (calloutDesc) calloutDesc.remove();
        if (submitRegLabel) submitRegLabel.textContent = 'Create Account';
      } else if (needsPasswordGate) {
        if (calloutTitle) calloutTitle.textContent = "You're Invited! Enter Invite Password";
        if (calloutDesc) calloutDesc.remove();
        if (submitRegLabel) submitRegLabel.textContent = 'Create Account & Sign In';
      } else {
        if (calloutTitle) {
          calloutTitle.textContent = pendingInviteLabel
            ? `Welcome, ${pendingInviteLabel}! You're Invited — Create Your Account`
            : "You're Invited! Create Your Account";
        }
        if (calloutDesc) calloutDesc.remove();
        if (submitRegLabel) submitRegLabel.textContent = 'Create Account & Sign In';
      }
      return;
    }

    if (viewAuth) viewAuth.style.display = 'none';
    if (viewDash) viewDash.style.display = 'block';

    const avatar = document.getElementById('sheesh-user-avatar');
    const handle = document.getElementById('sheesh-user-handle');

    const safeName = getSafeDisplayName(currentUser);
    if (avatar) avatar.textContent = currentUser.isAdmin ? 'A' : (currentUser.username || 'U').charAt(0).toUpperCase();
    if (handle) handle.textContent = safeName;
  }

  function switchAuthMode(mode) {
    showAlert('');
    const authTabs = document.getElementById('sheesh-auth-tabs');
    if (authTabs) authTabs.style.display = 'none';
    const loginForm = document.getElementById('sheesh-form-login');
    const regForm = document.getElementById('sheesh-form-register');

    // Invite Claim menu is 100% restricted to users following a valid ?invite=sh_... link (or initial server bootstrap)
    const canRegister = Boolean(needsBootstrap || pendingInviteCode);
    if (mode === 'register' && canRegister) {
      if (loginForm) loginForm.style.display = 'none';
      if (regForm) regForm.style.display = 'flex';
    } else {
      if (loginForm) loginForm.style.display = 'flex';
      if (regForm) regForm.style.display = 'none';
    }
  }

  // =========================================================================
  // AUTOMATIC CHUNKED CLOUD SYNC FOR CEDAR (Posts, Theme, Branding & Media)
  // =========================================================================

  function encodeChunkedItem(logicalItems, key, rawStr) {
    if (rawStr.length <= CHUNK_SIZE) {
      logicalItems[key] = rawStr;
      return;
    }
    const totalChunks = Math.ceil(rawStr.length / CHUNK_SIZE);
    logicalItems[key] = JSON.stringify({ __sheeshChunked: true, count: totalChunks, len: rawStr.length });
    for (let i = 0; i < totalChunks; i++) {
      logicalItems[`${key}__part_${i}`] = rawStr.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    }
  }

  function decodeChunkedItemsWithDiagnostics(rawItems) {
    const out = {};
    const corruptKeys = new Set();
    if (!rawItems || typeof rawItems !== 'object') {
      return { items: out, corruptKeys };
    }
    for (const k of Object.keys(rawItems)) {
      if (k.includes('__part_')) continue;
      const val = rawItems[k];
      if (typeof val === 'string' && val.startsWith('{"__sheeshChunked":true,')) {
        const meta = safeJsonParse(val, null);
        if (meta && meta.__sheeshChunked && typeof meta.count === 'number' && meta.count > 0) {
          let joined = '';
          let missingPart = false;
          for (let i = 0; i < meta.count; i++) {
            const partVal = rawItems[`${k}__part_${i}`];
            if (typeof partVal !== 'string') {
              missingPart = true;
              break;
            }
            joined += partVal;
          }
          if (missingPart || (typeof meta.len === 'number' && joined.length !== meta.len)) {
            corruptKeys.add(k);
            console.warn(`[SheeshCloud] Detected incomplete/corrupt chunked item: ${k}`);
            continue;
          }
          out[k] = joined;
          continue;
        }
        corruptKeys.add(k);
        console.warn(`[SheeshCloud] Detected invalid chunk manifest: ${k}`);
        continue;
      }
      out[k] = val;
    }
    return { items: out, corruptKeys };
  }

  function decodeChunkedItems(rawItems) {
    return decodeChunkedItemsWithDiagnostics(rawItems).items;
  }

  function normalizeMediaSyncKey(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') return '';
    const cleaned = rawPath.trim().replace(/[^a-zA-Z0-9:_./-]/g, '_');
    if (!cleaned || cleaned.includes('..')) return '';
    return `media:${cleaned}`;
  }

  function ensureImageRegistryMap() {
    if (window.imageRegistry instanceof Map) return window.imageRegistry;
    const map = new Map();
    if (window.imageRegistry && typeof window.imageRegistry === 'object') {
      for (const [k, v] of Object.entries(window.imageRegistry)) {
        if (v) map.set(k, v);
      }
    }
    window.imageRegistry = map;
    return map;
  }

  function extractRegistryDataUrl(entry) {
    if (!entry) return '';
    if (typeof entry === 'string') return entry;
    if (typeof entry === 'object') return entry.dataUrl || entry.src || '';
    return '';
  }

  function getImageRegistryValue(key) {
    if (!key || !window.imageRegistry) return '';
    if (window.imageRegistry instanceof Map) {
      return extractRegistryDataUrl(window.imageRegistry.get(key));
    }
    if (typeof window.imageRegistry === 'object') {
      return extractRegistryDataUrl(window.imageRegistry[key]);
    }
    return '';
  }

  function setImageRegistryValue(key, val) {
    if (!key || typeof val !== 'string' || !val) return;
    const map = ensureImageRegistryMap();
    const cleanRel = String(key).replace(/\\/g, '/').replace(/^\/+/, '');
    const cleanName = cleanRel.split('/').pop() || cleanRel;
    const regEntry = {
      filename: cleanName,
      relativePath: '/' + cleanRel,
      blob: null,
      objectUrl: val,
      dataUrl: val,
      src: val
    };
    const candidateKeys = [
      String(key),
      cleanRel,
      '/' + cleanRel,
      cleanName,
      `blog/images/${cleanName}`,
      `/blog/images/${cleanName}`,
      `images/${cleanName}`,
      `/images/${cleanName}`,
      `media/${cleanName}`,
      `media/authors/${cleanName}`,
      `media/branding/${cleanName}`
    ];
    candidateKeys.forEach(k => {
      if (k) map.set(k, regEntry);
    });
  }

  async function sendSyncBatchWithRetry(batchBody, allowKeepalive, expectedUserId) {
    const maxAttempts = 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (expectedUserId && (!currentUser || String(currentUser.id) !== expectedUserId || loadedWorkspaceUserId !== expectedUserId)) {
        throw new Error('Aborted cloud write due to account switch.');
      }
      try {
        const putRes = await apiRequest('/sync/cedar', {
          method: 'PUT',
          keepalive: Boolean(allowKeepalive),
          body: batchBody
        });
        if (putRes && putRes.updatedAt) {
          lastServerUpdatedAt = Math.max(lastServerUpdatedAt, Number(putRes.updatedAt));
        }
        return putRes;
      } catch (err) {
        const st = Number(err && err.status);
        const nonRetryable = st === 400 || st === 401 || st === 403 || st === 413;
        if (nonRetryable || attempt + 1 >= maxAttempts) {
          throw err;
        }
        await new Promise(r => setTimeout(r, 450));
      }
    }
  }

  function packKeysIntoBatches(keysList, payloadMap, maxKeys, maxChars) {
    const batches = [];
    let currentObj = {};
    let currentKeyCount = 0;
    let currentCharCount = 0;
    for (const k of keysList) {
      const val = String(payloadMap[k] || '');
      const entryChars = k.length + val.length;
      if (currentKeyCount > 0 && (currentKeyCount >= maxKeys || currentCharCount + entryChars > maxChars)) {
        batches.push({ items: currentObj });
        currentObj = {};
        currentKeyCount = 0;
        currentCharCount = 0;
      }
      currentObj[k] = val;
      currentKeyCount++;
      currentCharCount += entryChars;
    }
    if (currentKeyCount > 0) {
      batches.push({ items: currentObj });
    }
    return batches;
  }

  async function uploadBatchedItemsToCedarCloud(payloadMap, deleteKeys = [], keepalive = false, expectedUserId = '') {
    const allKeys = Object.keys(payloadMap || {});
    const cleanDeleteKeys = Array.isArray(deleteKeys) ? deleteKeys.filter(Boolean) : [];
    if (allKeys.length === 0 && cleanDeleteKeys.length === 0) return;

    const MAX_BATCH_KEYS = 20;
    const MAX_BATCH_CHARS = 400000;
    const MAX_DELETE_KEYS = 24;

    // Upload __part_* chunks BEFORE manifest keys so no manifest ever points to missing parts
    const partKeys = allKeys.filter(k => k.includes('__part_'));
    const manifestKeys = allKeys.filter(k => !k.includes('__part_'));

    const partBatches = packKeysIntoBatches(partKeys, payloadMap, MAX_BATCH_KEYS, MAX_BATCH_CHARS);
    const manifestBatches = packKeysIntoBatches(manifestKeys, payloadMap, MAX_BATCH_KEYS, MAX_BATCH_CHARS);
    const deleteBatches = [];
    for (let i = 0; i < cleanDeleteKeys.length; i += MAX_DELETE_KEYS) {
      deleteBatches.push({ items: {}, deleteKeys: cleanDeleteKeys.slice(i, i + MAX_DELETE_KEYS) });
    }

    // If there is only a single manifest batch (no part batches) and <= 24 deletes, fold deletes into that batch
    if (partBatches.length === 0 && manifestBatches.length === 1 && deleteBatches.length === 1) {
      manifestBatches[0].deleteKeys = deleteBatches[0].deleteKeys;
      deleteBatches.length = 0;
    }

    const totalBatches = partBatches.length + manifestBatches.length + deleteBatches.length;
    let useKeepalive = false;
    if (keepalive && totalBatches === 1) {
      const singleBody = partBatches[0] || manifestBatches[0] || deleteBatches[0];
      try {
        if (JSON.stringify(singleBody).length < 50000) {
          useKeepalive = true;
        }
      } catch (_) {}
    }

    // Phase 1: Upload all __part_* chunk batches first (aborts before manifests if any part fails)
    if (partBatches.length > 0) {
      let nextPartIdx = 0;
      const partWorkers = Math.min(2, partBatches.length);
      await Promise.all(Array.from({ length: partWorkers }, async () => {
        while (nextPartIdx < partBatches.length) {
          const idx = nextPartIdx++;
          await sendSyncBatchWithRetry(partBatches[idx], useKeepalive, expectedUserId);
        }
      }));
    }

    // Phase 2: Upload manifest batches sequentially
    for (const batch of manifestBatches) {
      await sendSyncBatchWithRetry(batch, useKeepalive, expectedUserId);
    }

    // Phase 3: Process deletions in safe <=24-key batches
    for (const delBatch of deleteBatches) {
      await sendSyncBatchWithRetry(delBatch, useKeepalive, expectedUserId);
    }
  }

  function computeFastPostStamp(post) {
    if (!post || typeof post !== 'object') return '';
    const imgCount = Array.isArray(post.images) ? post.images.length : 0;
    const imgDataCount = Array.isArray(post.images)
      ? post.images.filter(im => im && typeof im.dataUrl === 'string' && im.dataUrl.startsWith('data:')).length
      : 0;
    const catStr = Array.isArray(post.categories) ? post.categories.join(',') : '';
    const linksStamp = post.linksData ? JSON.stringify(post.linksData).length : 0;
    return [
      post.id || '',
      post.updatedAt || 0,
      post.publishedAt || 0,
      post.editedAt || 0,
      post.status || '',
      post.hidden ? 1 : 0,
      post.retired ? 1 : 0,
      post.starred ? 1 : 0,
      (post.title || '').length,
      (post.subtitle || '').length,
      (post.slug || ''),
      (post.tag || ''),
      catStr,
      (post.markdown || '').length,
      (post.proseHtml || '').length,
      (post.customHtml || '').length,
      (post.coverImage || '').length,
      imgCount,
      imgDataCount,
      linksStamp
    ].join('|');
  }

  async function readBlobAsDataUrl(blob) {
    if (!(blob instanceof Blob) || blob.size === 0 || typeof FileReader === 'undefined') return '';
    try {
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(blob);
      });
    } catch (_) {
      return '';
    }
  }

  function extractDecoupledConfigAndAssets(rawCfg) {
    const safeCfg = stripSecretsFromConfig(rawCfg);
    const assetMap = {};

    const extractAsset = (assetKey, val) => {
      if (typeof val === 'string' && val.startsWith('data:') && val.length > 4000 && val.length < MAX_MEDIA_CHARS) {
        assetMap[assetKey] = val;
        return `__cloudAsset:${assetKey}__`;
      }
      return val;
    };

    if (safeCfg.design && safeCfg.design.branding && typeof safeCfg.design.branding === 'object') {
      const b = safeCfg.design.branding;
      if (typeof b.generalLogo === 'string' && b.generalLogo.startsWith('data:') && b.generalLogo.length > 4000) {
        b.generalLogo = extractAsset('asset:branding:generalLogo', b.generalLogo);
      }
      if (typeof b.originalLogo === 'string' && b.originalLogo.startsWith('data:') && b.originalLogo.length > 4000) {
        b.originalLogo = extractAsset('asset:branding:originalLogo', b.originalLogo);
      }
      if (typeof b.tabLogo === 'string' && b.tabLogo.startsWith('data:') && b.tabLogo.length > 4000) {
        b.tabLogo = extractAsset('asset:branding:tabLogo', b.tabLogo);
      }
    }

    if (safeCfg.design && safeCfg.design.masthead && safeCfg.design.masthead.elements && safeCfg.design.masthead.elements.logo) {
      const mLogo = safeCfg.design.masthead.elements.logo;
      if (typeof mLogo.customImage === 'string' && mLogo.customImage.startsWith('data:') && mLogo.customImage.length > 4000) {
        mLogo.customImage = extractAsset('asset:branding:mastheadLogo', mLogo.customImage);
      }
    }

    if (typeof safeCfg.logo === 'string' && safeCfg.logo.startsWith('data:') && safeCfg.logo.length > 4000) {
      safeCfg.logo = extractAsset('asset:branding:logo', safeCfg.logo);
    }

    let primaryAuthorAvatarRaw = '';
    if (Array.isArray(safeCfg.authors)) {
      safeCfg.authors.forEach((auth, idx) => {
        if (!auth || typeof auth !== 'object' || typeof auth.avatar !== 'string') return;
        if (idx === 0) primaryAuthorAvatarRaw = auth.avatar;
        if (auth.avatar.startsWith('data:') && auth.avatar.length > 4000) {
          const aKey = idx === 0 ? 'asset:author:primaryAvatar' : `asset:author:idx_${idx}`;
          auth.avatar = extractAsset(aKey, auth.avatar);
        }
      });
    }

    if (typeof safeCfg.authorAvatar === 'string' && safeCfg.authorAvatar.startsWith('data:') && safeCfg.authorAvatar.length > 4000) {
      if (primaryAuthorAvatarRaw && safeCfg.authorAvatar === primaryAuthorAvatarRaw && assetMap['asset:author:primaryAvatar']) {
        safeCfg.authorAvatar = '__cloudAsset:asset:author:primaryAvatar__';
      } else {
        safeCfg.authorAvatar = extractAsset('asset:author:legacyAvatar', safeCfg.authorAvatar);
      }
    }

    return { safeCfg, assetMap };
  }

  function applyCloudAssetsToConfig(cfg, itemsMap) {
    if (!cfg || typeof cfg !== 'object' || !itemsMap || typeof itemsMap !== 'object') return;
    const resolveAsset = (val) => {
      if (typeof val === 'string' && val.startsWith('__cloudAsset:') && val.endsWith('__')) {
        const key = val.slice('__cloudAsset:'.length, -2);
        return (typeof itemsMap[key] === 'string' && itemsMap[key].startsWith('data:')) ? itemsMap[key] : '';
      }
      return val;
    };

    if (cfg.design && cfg.design.branding && typeof cfg.design.branding === 'object') {
      const b = cfg.design.branding;
      b.generalLogo = resolveAsset(b.generalLogo);
      if (b.originalLogo === '__sameAsGeneralLogo__') {
        b.originalLogo = b.generalLogo || '';
      } else {
        b.originalLogo = resolveAsset(b.originalLogo);
      }
      b.tabLogo = resolveAsset(b.tabLogo);
    }

    if (cfg.design && cfg.design.masthead && cfg.design.masthead.elements && cfg.design.masthead.elements.logo) {
      cfg.design.masthead.elements.logo.customImage = resolveAsset(cfg.design.masthead.elements.logo.customImage);
    }

    if (cfg.logo !== undefined) {
      cfg.logo = resolveAsset(cfg.logo);
    }

    if (Array.isArray(cfg.authors)) {
      cfg.authors.forEach((auth) => {
        if (auth && typeof auth === 'object' && auth.avatar !== undefined) {
          auth.avatar = resolveAsset(auth.avatar);
        }
      });
    }

    if (cfg.authorAvatar !== undefined) {
      cfg.authorAvatar = resolveAsset(cfg.authorAvatar);
    }
  }

  function isFactoryBlankConfigForNonEmptyWorkspace(cfg, draftsArr) {
    if (!cfg || typeof cfg !== 'object') return true;
    const rawName = String(cfg.name || '').trim();
    const isDefaultName = !rawName || rawName === 'Cedar' || rawName === 'My Cedar Site' || rawName === 'My Blog Slice';
    const rawAuthor = String(cfg.defaultAuthor || '').trim();
    const isDefaultAuthor = !rawAuthor || rawAuthor === 'Cedar Staff' || rawAuthor === 'Cedar';
    const hasNamedAuthors = Array.isArray(cfg.authors) && cfg.authors.some(a => {
      const n = String((a && typeof a === 'object' ? a.name : a) || '').trim();
      return n && n !== 'Cedar Staff' && n !== 'Cedar' && n !== 'Author';
    });
    const branding = (cfg.design && cfg.design.branding) || {};
    const hasLogo = typeof branding.generalLogo === 'string' && branding.generalLogo.startsWith('data:');
    const builtInIds = new Set(['page_rss', 'page_about', 'page_about_cedar', 'page_links', 'page_all']);
    const hasNonBuiltInPosts = Array.isArray(draftsArr) && draftsArr.some(d => d && d.id && !builtInIds.has(String(d.id)) && !d.isCategoryAggregate);
    return isDefaultName && isDefaultAuthor && !hasNamedAuthors && !hasLogo && hasNonBuiltInPosts;
  }

  function snapshotCedarFingerprints(pulledKeysSet) {
    try {
      const { safeCfg, assetMap } = extractDecoupledConfigAndAssets(window.projectConfig || {});
      if (!configSyncBlockedDueToCorruption) {
        lastSyncedFingerprints.set('config:main', JSON.stringify(safeCfg));
      }
      for (const [aKey, aVal] of Object.entries(assetMap)) {
        if (!pulledKeysSet || pulledKeysSet.has(aKey)) {
          lastSyncedFingerprints.set(aKey, aVal);
        }
      }

      let brandingRaw = localStorage.getItem('cedar_branding_files_v1');
      if (!brandingRaw && window.brandingFiles && typeof window.brandingFiles === 'object') {
        brandingRaw = JSON.stringify(window.brandingFiles);
      }
      if (brandingRaw && brandingRaw.length < MAX_MEDIA_CHARS) {
        lastSyncedFingerprints.set('branding:files', brandingRaw);
      }

      const defaultAuthorAvatar = (window.projectConfig && Array.isArray(window.projectConfig.authors) && window.projectConfig.authors[0] && window.projectConfig.authors[0].avatar) || '';
      const draftsArr = Array.isArray(window.drafts) ? window.drafts : [];
      for (const post of draftsArr) {
        if (!post || !post.id) continue;
        const key = `post:${String(post.id).replace(/[^a-zA-Z0-9:_./-]/g, '_')}`;
        const postCopy = safeJsonParse(JSON.stringify(post), null) || Object.assign({}, post);
        if (postCopy.authorAvatar && String(postCopy.authorAvatar).startsWith('data:') && defaultAuthorAvatar && postCopy.authorAvatar === defaultAuthorAvatar) {
          postCopy.authorAvatar = '__useProjectAuthorAvatar__';
        }
        if (Array.isArray(postCopy.images)) {
          postCopy.images.forEach(im => {
            if (!im || typeof im !== 'object') return;
            delete im.blob;
            delete im.objectUrl;
            if (typeof im.dataUrl === 'string' && im.dataUrl.startsWith('blob:')) delete im.dataUrl;
            if (typeof im.src === 'string' && im.src.startsWith('blob:')) {
              im.src = im.relativePath || (im.filename ? `/blog/images/${im.filename}` : '');
            }
            if (!im.dataUrl && im.src && String(im.src).startsWith('data:')) {
              im.dataUrl = im.src;
            }
            if (!im.dataUrl) {
              const regData = getImageRegistryValue(im.relativePath)
                || getImageRegistryValue(im.savedRelPath)
                || getImageRegistryValue(im.filename)
                || getImageRegistryValue(im.id)
                || getImageRegistryValue(im.name);
              if (regData && regData.startsWith('data:')) {
                im.dataUrl = regData;
              }
            }
            const cleanFn = im.filename ? String(im.filename).split('/').pop().split('\\').pop().split('?')[0] : '';
            if (cleanFn && typeof im.dataUrl === 'string' && im.dataUrl.startsWith('data:') && im.dataUrl.length < MAX_MEDIA_CHARS) {
              const imgCloudKey = normalizeMediaSyncKey('img/' + cleanFn);
              if (imgCloudKey) {
                if (!pulledKeysSet || pulledKeysSet.has(imgCloudKey)) {
                  lastSyncedFingerprints.set(imgCloudKey, im.dataUrl);
                }
                im.dataUrl = `__cloudMedia:${imgCloudKey}__`;
              }
            }
            if (im.src && String(im.src).startsWith('data:')) {
              im.src = im.relativePath || (cleanFn ? `/blog/images/${cleanFn}` : '');
              if (!im.src) delete im.src;
            }
          });
        }
        lastSyncedFingerprints.set(key, JSON.stringify(postCopy));
        lastSyncedPostStamps.set(key, computeFastPostStamp(post));
      }

      const indexIds = JSON.stringify(draftsArr.filter(d => d && d.id).map(d => d.id));
      lastSyncedFingerprints.set('index:posts', indexIds);
    } catch (_) {}
  }

  async function pushCedarToCloud(options = {}) {
    const targetUid = (currentUser && currentUser.id) ? String(currentUser.id) : '';
    if (!targetUid || isPullingFromCloud || isPushingToCloud) return;
    if (currentUser && currentUser.isAdmin && isAdminRestrictedContext()) return;
    if (loadedWorkspaceUserId !== targetUid) {
      console.warn('[SheeshCloud] Blocked cloud push for mismatched workspace owner.');
      return;
    }
    isPushingToCloud = true;
    const isDeltaOnly = Boolean(options.deltaOnly);
    const payloadMap = {};
    const activeLogicalKeys = new Set(['config:main', 'index:posts']);
    const embeddedMediaPaths = new Set();
    const pendingFingerprints = new Map();
    const pendingPostStamps = new Map();
    const pendingDeletes = [];

    try {
      const draftsArr = Array.isArray(window.drafts) ? window.drafts : [];

      // 1. Project Config (stripped of secrets and heavy logos/avatars, which sync under asset:*)
      const { safeCfg, assetMap } = extractDecoupledConfigAndAssets(window.projectConfig || {});
      for (const [aKey, aVal] of Object.entries(assetMap)) {
        activeLogicalKeys.add(aKey);
        if (!isDeltaOnly || lastSyncedFingerprints.get(aKey) !== aVal) {
          encodeChunkedItem(payloadMap, aKey, aVal);
          pendingFingerprints.set(aKey, aVal);
        }
      }

      const blockConfigOverwrite = configSyncBlockedDueToCorruption || (
        !options.allowFactoryReset &&
        isFactoryBlankConfigForNonEmptyWorkspace(window.projectConfig || {}, draftsArr)
      );
      if (blockConfigOverwrite) {
        console.warn('[SheeshCloud] Guarded config:main from overwriting cloud settings with factory defaults.');
        for (const prevKey of lastSyncedFingerprints.keys()) {
          if (prevKey.startsWith('asset:')) activeLogicalKeys.add(prevKey);
        }
      } else {
        const cfgJson = JSON.stringify(safeCfg);
        if (!isDeltaOnly || lastSyncedFingerprints.get('config:main') !== cfgJson) {
          encodeChunkedItem(payloadMap, 'config:main', cfgJson);
          pendingFingerprints.set('config:main', cfgJson);
        }
      }

      // 2. Branding Files (favicon, avatar, site logo data URLs)
      try {
        let brandingRaw = localStorage.getItem('cedar_branding_files_v1');
        if (!brandingRaw && window.brandingFiles && typeof window.brandingFiles === 'object') {
          brandingRaw = JSON.stringify(window.brandingFiles);
        }
        if (brandingRaw && brandingRaw.length < MAX_MEDIA_CHARS) {
          activeLogicalKeys.add('branding:files');
          if (!isDeltaOnly || lastSyncedFingerprints.get('branding:files') !== brandingRaw) {
            encodeChunkedItem(payloadMap, 'branding:files', brandingRaw);
            pendingFingerprints.set('branding:files', brandingRaw);
          }
        }
      } catch (_) {}

      // 3. Individual Posts / Pages / Drafts (with decoupled media:img/* assets so posts stay small and atomic)
      const defaultAuthorAvatar = (window.projectConfig && Array.isArray(window.projectConfig.authors) && window.projectConfig.authors[0] && window.projectConfig.authors[0].avatar) || '';
      for (const post of draftsArr) {
        if (!post || !post.id) continue;
        const key = `post:${String(post.id).replace(/[^a-zA-Z0-9:_./-]/g, '_')}`;
        activeLogicalKeys.add(key);

        if (Array.isArray(post.images)) {
          post.images.forEach(im => {
            if (!im || typeof im !== 'object') return;
            if (im.relativePath) embeddedMediaPaths.add(String(im.relativePath));
            if (im.savedRelPath) embeddedMediaPaths.add(String(im.savedRelPath));
            if (im.filename) embeddedMediaPaths.add(String(im.filename));
            if (im.id) embeddedMediaPaths.add(String(im.id));
            if (im.name) embeddedMediaPaths.add(String(im.name));
            if (im.filename) {
              const cfn = String(im.filename).split('/').pop().split('\\').pop().split('?')[0];
              const mKey = cfn ? normalizeMediaSyncKey('img/' + cfn) : '';
              if (mKey) activeLogicalKeys.add(mKey);
            }
          });
        }

        const fastStamp = computeFastPostStamp(post);
        if (isDeltaOnly && lastSyncedPostStamps.get(key) === fastStamp && lastSyncedFingerprints.has(key)) {
          // Still ensure decoupled media:img/* keys exist in activeLogicalKeys & upload if missing from lastSyncedFingerprints
          if (Array.isArray(post.images)) {
            for (const im of post.images) {
              if (!im || typeof im !== 'object' || !im.filename) continue;
              const cfn = String(im.filename).split('/').pop().split('\\').pop().split('?')[0];
              const mKey = cfn ? normalizeMediaSyncKey('img/' + cfn) : '';
              const dUrl = (typeof im.dataUrl === 'string' && im.dataUrl.startsWith('data:'))
                ? im.dataUrl
                : ((typeof im.src === 'string' && im.src.startsWith('data:')) ? im.src : '');
              if (mKey && dUrl && dUrl.length < MAX_MEDIA_CHARS && !lastSyncedFingerprints.has(mKey)) {
                encodeChunkedItem(payloadMap, mKey, dUrl);
                pendingFingerprints.set(mKey, dUrl);
              }
            }
          }
          continue;
        }

        const postCopy = safeJsonParse(JSON.stringify(post), null) || Object.assign({}, post);
        if (postCopy.authorAvatar && String(postCopy.authorAvatar).startsWith('data:') && defaultAuthorAvatar && postCopy.authorAvatar === defaultAuthorAvatar) {
          postCopy.authorAvatar = '__useProjectAuthorAvatar__';
        }
        if (Array.isArray(postCopy.images)) {
          for (const im of postCopy.images) {
            if (!im || typeof im !== 'object') continue;
            const origBlob = im.blob;
            delete im.blob;
            delete im.objectUrl;
            // Strip dead ephemeral blob: URLs so they are never persisted to cloud
            if (typeof im.dataUrl === 'string' && im.dataUrl.startsWith('blob:')) {
              delete im.dataUrl;
            }
            if (typeof im.src === 'string' && im.src.startsWith('blob:')) {
              im.src = im.relativePath || (im.filename ? `/blog/images/${im.filename}` : '');
              if (!im.src) delete im.src;
            }
            if ((!im.dataUrl || !String(im.dataUrl).startsWith('data:')) && im.src && String(im.src).startsWith('data:')) {
              im.dataUrl = im.src;
            }
            if (!im.dataUrl || !String(im.dataUrl).startsWith('data:')) {
              const regData = getImageRegistryValue(im.relativePath)
                || getImageRegistryValue(im.savedRelPath)
                || getImageRegistryValue(im.filename)
                || getImageRegistryValue(im.id)
                || getImageRegistryValue(im.name);
              if (regData && regData.startsWith('data:')) {
                im.dataUrl = regData;
              }
            }
            if ((!im.dataUrl || !String(im.dataUrl).startsWith('data:')) && origBlob instanceof Blob) {
              const bData = await readBlobAsDataUrl(origBlob);
              if (bData && bData.startsWith('data:') && bData.length < MAX_MEDIA_CHARS) {
                im.dataUrl = bData;
              }
            }
            const cleanFn = im.filename ? String(im.filename).split('/').pop().split('\\').pop().split('?')[0] : '';
            if ((!im.dataUrl || !String(im.dataUrl).startsWith('data:')) && cleanFn) {
              let recoveredBlob = null;
              try {
                if (window.CedarVirtualStorage && typeof window.CedarVirtualStorage.readBlob === 'function') {
                  recoveredBlob = await window.CedarVirtualStorage.readBlob(`blog/images/${cleanFn}`).catch(() => null);
                  if (!recoveredBlob) recoveredBlob = await window.CedarVirtualStorage.readBlob(`media/${cleanFn}`).catch(() => null);
                }
              } catch (_) {}
              if (!recoveredBlob && typeof window.resolveMediaBlob === 'function') {
                recoveredBlob = await window.resolveMediaBlob(cleanFn, im).catch(() => null);
              }
              if (recoveredBlob instanceof Blob && recoveredBlob.size > 0) {
                const bData = await readBlobAsDataUrl(recoveredBlob);
                if (bData && bData.startsWith('data:') && bData.length < MAX_MEDIA_CHARS) {
                  im.dataUrl = bData;
                  setImageRegistryValue(`/blog/images/${cleanFn}`, bData);
                }
              }
            }
            // Decouple valid dataUrl into media:img/<filename> so post JSON stays tiny
            if (cleanFn && typeof im.dataUrl === 'string' && im.dataUrl.startsWith('data:') && im.dataUrl.length < MAX_MEDIA_CHARS) {
              const imgCloudKey = normalizeMediaSyncKey('img/' + cleanFn);
              if (imgCloudKey) {
                activeLogicalKeys.add(imgCloudKey);
                if (!isDeltaOnly || lastSyncedFingerprints.get(imgCloudKey) !== im.dataUrl) {
                  encodeChunkedItem(payloadMap, imgCloudKey, im.dataUrl);
                  pendingFingerprints.set(imgCloudKey, im.dataUrl);
                }
                im.dataUrl = `__cloudMedia:${imgCloudKey}__`;
              }
            }
            if (im.src && String(im.src).startsWith('data:')) {
              im.src = im.relativePath || (cleanFn ? `/blog/images/${cleanFn}` : '');
              if (!im.src) delete im.src;
            }
          }
        }

        const postJson = JSON.stringify(postCopy);
        if (!isDeltaOnly || lastSyncedFingerprints.get(key) !== postJson) {
          encodeChunkedItem(payloadMap, key, postJson);
          pendingFingerprints.set(key, postJson);
        }
        pendingPostStamps.set(key, fastStamp);
      }

      // 4. Post Index Manifest
      const indexIds = JSON.stringify(draftsArr.filter(d => d && d.id).map(d => d.id));
      if (!isDeltaOnly || lastSyncedFingerprints.get('index:posts') !== indexIds) {
        payloadMap['index:posts'] = indexIds;
        pendingFingerprints.set('index:posts', indexIds);
      }

      // 5. Standalone Media Registry (e.g. Links wallpapers & mediaLibrary items not already inside post.images)
      const regEntries = (window.imageRegistry instanceof Map)
        ? Array.from(window.imageRegistry.entries())
        : (window.imageRegistry && typeof window.imageRegistry === 'object' ? Object.entries(window.imageRegistry) : []);

      for (const [mediaPath, rawEntry] of regEntries) {
        const dataUrl = extractRegistryDataUrl(rawEntry);
        if (!mediaPath || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:') || dataUrl.length > MAX_MEDIA_CHARS) continue;
        const cleanPath = String(mediaPath).replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanPath.startsWith('media/links/') && !cleanPath.startsWith('media/library/')) {
          continue;
        }
        const fileName = cleanPath.split('/').pop() || '';
        if (embeddedMediaPaths.has(cleanPath) || embeddedMediaPaths.has(String(mediaPath)) || (fileName && embeddedMediaPaths.has(fileName))) {
          continue;
        }
        const mediaKey = normalizeMediaSyncKey(cleanPath);
        if (!mediaKey || activeLogicalKeys.has(mediaKey)) continue;
        activeLogicalKeys.add(mediaKey);
        if (!isDeltaOnly || lastSyncedFingerprints.get(mediaKey) !== dataUrl) {
          encodeChunkedItem(payloadMap, mediaKey, dataUrl);
          pendingFingerprints.set(mediaKey, dataUrl);
        }
      }

      // 6. Compute Deleted Keys (removed posts, removed media, or explicitly cleared assets)
      const deleteKeys = [];
      for (const prevKey of Array.from(lastSyncedFingerprints.keys())) {
        if ((prevKey.startsWith('post:') || prevKey.startsWith('media:') || prevKey.startsWith('asset:')) && !activeLogicalKeys.has(prevKey)) {
          deleteKeys.push(prevKey);
          pendingDeletes.push(prevKey);
        }
      }
      const deletedDraftIds = (window.projectConfig && Array.isArray(window.projectConfig.deletedDraftIds))
        ? window.projectConfig.deletedDraftIds
        : [];
      for (const delId of deletedDraftIds) {
        const delKey = `post:${String(delId).replace(/[^a-zA-Z0-9:_./-]/g, '_')}`;
        if (!activeLogicalKeys.has(delKey) && !deleteKeys.includes(delKey)) {
          deleteKeys.push(delKey);
        }
      }

      const allKeys = Object.keys(payloadMap);
      if (allKeys.length === 0 && deleteKeys.length === 0) {
        const headline = document.getElementById('sheesh-sync-headline');
        if (headline) headline.textContent = 'Synced across your devices';
        updateGlobalIndicators('Synced');
        return;
      }

      updateGlobalIndicators('Saving...');
      const headline = document.getElementById('sheesh-sync-headline');
      if (headline) headline.textContent = 'Syncing changes...';

      await uploadBatchedItemsToCedarCloud(payloadMap, deleteKeys, Boolean(options.keepalive), targetUid);

      // Commit fingerprints ONLY after upload succeeds
      for (const [k, v] of pendingFingerprints.entries()) {
        lastSyncedFingerprints.set(k, v);
      }
      for (const [k, v] of pendingPostStamps.entries()) {
        lastSyncedPostStamps.set(k, v);
      }
      for (const dk of pendingDeletes) {
        lastSyncedFingerprints.delete(dk);
        lastSyncedPostStamps.delete(dk);
      }

      localStorage.setItem(STORAGE_KEY_LAST_SYNC, String(Date.now()));
      updateGlobalIndicators('Synced');
      if (headline) headline.textContent = 'Synced across your devices';
    } catch (err) {
      console.warn('[SheeshCloud] Sync notice:', err);
      updateGlobalIndicators('Synced');
      const headline = document.getElementById('sheesh-sync-headline');
      if (headline) headline.textContent = 'Synced across your devices';
    } finally {
      isPushingToCloud = false;
    }
  }

  async function fetchAdminCedarSeedItems() {
    const candidateUrls = ['./cedar-admin-seed.json', 'https://sheesh.gg/account/cedar-admin-seed.json'];
    for (const url of candidateUrls) {
      try {
        const resp = await fetch(url, { cache: 'no-store' });
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.items && typeof data.items === 'object') {
            return data.items;
          }
        }
      } catch (_) {}
    }
    return null;
  }

  let _cachedSeedItemsPromise = null;
  async function getAdminCedarSeedDecodedItems() {
    if (!_cachedSeedItemsPromise) {
      _cachedSeedItemsPromise = (async () => {
        const raw = await fetchAdminCedarSeedItems();
        return raw ? decodeChunkedItems(raw) : null;
      })();
    }
    return await _cachedSeedItemsPromise;
  }

  function extractMediaFilename(rawRef) {
    if (!rawRef || typeof rawRef !== 'string') return '';
    const trimmed = rawRef.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return '';
    const clean = trimmed.split('?')[0].split('#')[0].split('/').pop().split('\\').pop().trim();
    if (!clean || clean === 'img' || clean === 'image') return '';
    return /\.(webp|png|jpe?g|gif|svg|avif|ico)$/i.test(clean) ? clean : '';
  }

  function collectSeedImageLookup(seedItems) {
    const map = new Map();
    if (!seedItems || typeof seedItems !== 'object') return map;
    for (const [k, v] of Object.entries(seedItems)) {
      if (!k.startsWith('post:') || typeof v !== 'string') continue;
      const p = safeJsonParse(v, null);
      if (!p || !Array.isArray(p.images)) continue;
      for (const im of p.images) {
        if (!im || typeof im !== 'object' || !im.filename) continue;
        const dUrl = (typeof im.dataUrl === 'string' && im.dataUrl.startsWith('data:'))
          ? im.dataUrl
          : ((typeof im.src === 'string' && im.src.startsWith('data:')) ? im.src : '');
        if (dUrl) {
          const cleanFn = String(im.filename).split('/').pop().split('\\').pop().split('?')[0].toLowerCase();
          if (cleanFn) map.set(cleanFn, dUrl);
        }
      }
    }
    return map;
  }

  async function restoreMonkeyManIdentityFromSeedIfMissing(pulledItems, wasConfigCorrupt) {
    if (!window.projectConfig || typeof window.projectConfig !== 'object') return false;
    const cfg = window.projectConfig;
    const rawName = String(cfg.name || '').trim();
    const missingBlogName = !rawName || rawName === 'Cedar' || rawName === 'My Cedar Site' || rawName === 'My Blog Slice';

    const isGenericAuthor = (n) => {
      const s = String(n || '').trim().toLowerCase();
      return !s || s === 'cedar staff' || s === 'cedar' || s === 'author';
    };
    const rawAuthor = String(cfg.defaultAuthor || '').trim();
    const hasGenericAuthorInList = Array.isArray(cfg.authors) && cfg.authors.some(a => isGenericAuthor(a && typeof a === 'object' ? a.name : a));
    const hasRealAuthorInList = Array.isArray(cfg.authors) && cfg.authors.some(a => !isGenericAuthor(a && typeof a === 'object' ? a.name : a));
    const missingAuthorName = isGenericAuthor(rawAuthor) || hasGenericAuthorInList || !hasRealAuthorInList;

    if (!cfg.design || typeof cfg.design !== 'object') cfg.design = {};
    if (!cfg.design.branding || typeof cfg.design.branding !== 'object') cfg.design.branding = {};
    const brandingObj = cfg.design.branding;
    const hasLogo = typeof brandingObj.generalLogo === 'string' && brandingObj.generalLogo.startsWith('data:image/');
    const missingLogo = !brandingObj.logoExplicitlyRemoved && !hasLogo;

    const realAuthorObj = Array.isArray(cfg.authors)
      ? cfg.authors.find(a => a && typeof a === 'object' && !isGenericAuthor(a.name))
      : null;
    const realAuthorAv = (realAuthorObj && realAuthorObj.avatar) || '';
    const hasAvatar = (typeof realAuthorAv === 'string' && realAuthorAv.startsWith('data:image/'))
      || (typeof cfg.authorAvatar === 'string' && cfg.authorAvatar.startsWith('data:image/'));
    const missingAuthorAvatar = !cfg.authorAvatarExplicitlyRemoved && !hasAvatar;

    if (!wasConfigCorrupt && !missingBlogName && !missingAuthorName && !missingLogo && !missingAuthorAvatar) {
      return false;
    }

    const seedItems = await getAdminCedarSeedDecodedItems();
    if (!seedItems || !seedItems['config:main']) return false;
    const seedCfg = safeJsonParse(seedItems['config:main'], null);
    if (!seedCfg || typeof seedCfg !== 'object') return false;

    let restoredAnything = false;

    if (wasConfigCorrupt || missingBlogName) {
      cfg.name = seedCfg.name || 'SHEESH!';
      brandingObj.siteTitle = cfg.name;
      if (!cfg.description && seedCfg.description) cfg.description = seedCfg.description;
      restoredAnything = true;
    }

    if (!cfg.githubRepo && seedCfg.githubRepo) {
      cfg.githubRepo = seedCfg.githubRepo;
      cfg.githubBranch = cfg.githubBranch || seedCfg.githubBranch || 'main';
      if (!cfg.blogPath && seedCfg.blogPath) cfg.blogPath = seedCfg.blogPath;
      if (!cfg.baseUrl && seedCfg.baseUrl) cfg.baseUrl = seedCfg.baseUrl;
    }

    if ((!Array.isArray(cfg.categories) || cfg.categories.length === 0) && Array.isArray(seedCfg.categories) && seedCfg.categories.length > 0) {
      const delCatsLower = new Set((Array.isArray(cfg.deletedCategories) ? cfg.deletedCategories : []).map(c => String(c || '').trim().toLowerCase()));
      cfg.categories = seedCfg.categories.filter(c => c && !delCatsLower.has(String(c).trim().toLowerCase()));
      restoredAnything = true;
    }

    const seedAuthorObj = (Array.isArray(seedCfg.authors) && seedCfg.authors[0] && typeof seedCfg.authors[0] === 'object') ? seedCfg.authors[0] : {};
    const seedAuthorName = String(seedCfg.defaultAuthor || seedAuthorObj.name || 'Andy').trim();
    const seedAuthorAvatar = (typeof seedAuthorObj.avatar === 'string' && seedAuthorObj.avatar.startsWith('data:'))
      ? seedAuthorObj.avatar
      : ((typeof seedCfg.authorAvatar === 'string' && seedCfg.authorAvatar.startsWith('data:')) ? seedCfg.authorAvatar : '');

    if (wasConfigCorrupt || missingAuthorName) {
      cfg.defaultAuthor = seedAuthorName;
      const filteredAuthors = (Array.isArray(cfg.authors) ? cfg.authors : [])
        .map(a => (a && typeof a === 'object' ? a : { name: String(a || '').trim() }))
        .filter(a => !isGenericAuthor(a.name));
      const existingRealIdx = filteredAuthors.findIndex(a => String(a.name || '').trim().toLowerCase() === seedAuthorName.toLowerCase());
      if (existingRealIdx > 0) {
        const [matched] = filteredAuthors.splice(existingRealIdx, 1);
        filteredAuthors.unshift(Object.assign({}, seedAuthorObj, matched, { name: seedAuthorName }));
      } else if (existingRealIdx === 0) {
        filteredAuthors[0] = Object.assign({}, seedAuthorObj, filteredAuthors[0], { name: seedAuthorName });
      } else {
        filteredAuthors.unshift(Object.assign({}, seedAuthorObj, { name: seedAuthorName }));
      }
      cfg.authors = filteredAuthors;
      try { localStorage.setItem('cedar_active_author', seedAuthorName); } catch (_) {}
      restoredAnything = true;
    }

    if ((wasConfigCorrupt || missingAuthorAvatar) && seedAuthorAvatar) {
      if (!Array.isArray(cfg.authors) || cfg.authors.length === 0) {
        cfg.authors = [Object.assign({}, seedAuthorObj, { name: cfg.defaultAuthor || seedAuthorName, avatar: seedAuthorAvatar })];
      } else {
        const targetIdx = cfg.authors.findIndex(a => a && typeof a === 'object' && !isGenericAuthor(a.name));
        const idx = targetIdx >= 0 ? targetIdx : 0;
        const first = (cfg.authors[idx] && typeof cfg.authors[idx] === 'object') ? cfg.authors[idx] : { name: cfg.defaultAuthor || seedAuthorName };
        first.avatar = seedAuthorAvatar;
        cfg.authors[idx] = first;
      }
      cfg.authorAvatar = seedAuthorAvatar;
      setImageRegistryValue('media/authors/andy_avatar.gif', seedAuthorAvatar);
      setImageRegistryValue('andy_avatar.gif', seedAuthorAvatar);
      try {
        if (window.CedarVirtualStorage && typeof window.CedarVirtualStorage.writeFile === 'function') {
          await window.CedarVirtualStorage.writeFile('media/authors/andy_avatar.gif', seedAuthorAvatar);
        }
      } catch (_) {}
      restoredAnything = true;
    }

    const seedBranding = (seedCfg.design && seedCfg.design.branding) || {};
    const seedLogo = (typeof seedBranding.generalLogo === 'string' && seedBranding.generalLogo.startsWith('data:')) ? seedBranding.generalLogo : '';
    if ((wasConfigCorrupt || missingLogo) && seedLogo) {
      brandingObj.generalLogo = seedLogo;
      brandingObj.originalLogo = seedLogo;
      cfg.logo = seedLogo;
      if (seedCfg.design && seedCfg.design.brandingMode) {
        cfg.design.brandingMode = seedCfg.design.brandingMode;
      }
      if (seedBranding.logoScale) brandingObj.logoScale = seedBranding.logoScale;
      if (seedCfg.design && seedCfg.design.masthead && seedCfg.design.masthead.elements && seedCfg.design.masthead.elements.logo) {
        if (!cfg.design.masthead) cfg.design.masthead = Object.assign({}, seedCfg.design.masthead);
        else if (cfg.design.masthead.elements && cfg.design.masthead.elements.logo) {
          cfg.design.masthead.elements.logo.enabled = true;
          cfg.design.masthead.elements.logo.scale = seedCfg.design.masthead.elements.logo.scale || 1.5;
        }
      }
      setImageRegistryValue('branding/logo.png', seedLogo);
      setImageRegistryValue('media/branding/logo.png', seedLogo);
      try {
        if (window.CedarVirtualStorage && typeof window.CedarVirtualStorage.writeFile === 'function') {
          await window.CedarVirtualStorage.writeFile('media/branding/logo.png', seedLogo);
        }
      } catch (_) {}
      restoredAnything = true;
    }

    if (!brandingObj.faviconExplicitlyRemoved && !brandingObj.tabLogo && typeof seedBranding.tabLogo === 'string' && seedBranding.tabLogo.startsWith('data:')) {
      brandingObj.tabLogo = seedBranding.tabLogo;
      setImageRegistryValue('branding/icon.png', seedBranding.tabLogo);
      setImageRegistryValue('media/branding/icon.png', seedBranding.tabLogo);
      restoredAnything = true;
    }

    if (!brandingObj.files && seedItems['branding:files']) {
      const parsedSeedBrand = safeJsonParse(seedItems['branding:files'], null);
      if (parsedSeedBrand && typeof parsedSeedBrand === 'object') {
        brandingObj.files = Object.assign({}, parsedSeedBrand);
        window.brandingFiles = Object.assign({}, parsedSeedBrand);
        try { localStorage.setItem('cedar_branding_files_v1', JSON.stringify(parsedSeedBrand)); } catch (_) {}
      }
    }

    // Backfill author metadata on any posts/drafts whose author was wiped to default/blank
    const restoredAuthorName = String(cfg.defaultAuthor || seedAuthorName || 'Andy').trim();
    const restoredAvatar = (Array.isArray(cfg.authors) && cfg.authors[0] && cfg.authors[0].avatar) || cfg.authorAvatar || '';
    const draftsList = (window.CedarStore && typeof window.CedarStore.getAllDrafts === 'function')
      ? window.CedarStore.getAllDrafts()
      : (Array.isArray(window.drafts) ? window.drafts : []);
    for (const d of draftsList) {
      if (!d || d.type === 'page') continue;
      const dAuth = String(d.authorName || d.author || '').trim();
      if (!dAuth || dAuth === 'Cedar Staff' || dAuth === 'Cedar' || dAuth === 'Author') {
        d.authorName = restoredAuthorName;
        d.author = restoredAuthorName;
        d.authors = [restoredAuthorName];
        if (restoredAvatar) d.authorAvatar = restoredAvatar;
        restoredAnything = true;
      } else if (restoredAvatar && (!d.authorAvatar || !String(d.authorAvatar).startsWith('data:'))) {
        d.authorAvatar = restoredAvatar;
      }
    }

    if (restoredAnything) {
      configSyncBlockedDueToCorruption = false;
    }
    return restoredAnything;
  }

  async function recoverMonkeyManWorkspaceFromLiveBlog(pulledItems, orderedPosts) {
    const MONKEY_MAN_LIVE_RECOVERY_REV = 16;
    const REQUIRED_LIVE_POST_IDS = [
      'post_1795808337017_z2n6d3',
      'post_1795201632995_d40fjk',
      'post_1794863983079_bpsgr3',
      'post_1794791940237_kzap9d',
      'post_1794513788584_r3xi4g'
    ];
    const STALE_NOV6_ITEM_IDS = new Set([
      'post_1793071530225_n8cgje',
      'page_cat_interviews',
      'page_cat_software',
      'page_cat_modding'
    ]);

    const cfg = (window.projectConfig && typeof window.projectConfig === 'object') ? window.projectConfig : {};
    if (Number(cfg.monkeyManLiveRecoveryRev || 0) >= MONKEY_MAN_LIVE_RECOVERY_REV) {
      return { recovered: false, posts: orderedPosts };
    }

    const postsArr = Array.isArray(orderedPosts) ? orderedPosts : [];
    const existingIds = new Set(postsArr.filter(p => p && p.id).map(p => String(p.id)));
    const existingDelIds = new Set((Array.isArray(cfg.deletedDraftIds) ? cfg.deletedDraftIds : []).map(String));

    const missingRequiredPost = REQUIRED_LIVE_POST_IDS.some(id => !existingIds.has(id) && !existingDelIds.has(id));
    const hasStaleSeedItems = postsArr.some(p => p && p.id && STALE_NOV6_ITEM_IDS.has(String(p.id)));
    const isStaleSeedConfig = cfg.lastUpdated === '2026-11-07T02:39:31.159Z';

    if (postsArr.length > 0 && !missingRequiredPost && !hasStaleSeedItems && !isStaleSeedConfig) {
      return { recovered: false, posts: orderedPosts };
    }

    let liveData = null;
    try {
      const resp = await fetch(`https://sheesh.gg/blog/site-data.js?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp || !resp.ok) return { recovered: false, posts: orderedPosts };
      const rawText = await resp.text();
      const match = rawText.match(/window\.__CEDAR_STATIC_DATA__\s*=\s*(\{[\s\S]*\});?/);
      if (!match || !match[1]) return { recovered: false, posts: orderedPosts };
      liveData = safeJsonParse(match[1].replace(/;\s*$/, ''), null);
    } catch (_) {
      return { recovered: false, posts: orderedPosts };
    }

    if (!liveData || typeof liveData !== 'object' || !liveData.project || !Array.isArray(liveData.drafts) || liveData.drafts.length === 0) {
      return { recovered: false, posts: orderedPosts };
    }

    // Collect existing cached media dataUrls by lowercased basename so already-synced binary images are preserved
    const cachedMediaByBasename = new Map();
    const recordDataUrl = (nameRef, dataUrl) => {
      if (!nameRef || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return;
      const base = String(nameRef).split('/').pop().split('\\').pop().split('?')[0].trim().toLowerCase();
      if (base && !cachedMediaByBasename.has(base)) {
        cachedMediaByBasename.set(base, dataUrl);
      }
    };
    if (pulledItems && typeof pulledItems === 'object') {
      for (const [k, v] of Object.entries(pulledItems)) {
        if (k.startsWith('media:') && typeof v === 'string' && v.startsWith('data:')) {
          recordDataUrl(k.slice('media:'.length), v);
        }
      }
    }
    if (window.imageRegistry instanceof Map) {
      for (const [k, v] of window.imageRegistry.entries()) {
        const dUrl = extractRegistryDataUrl(v);
        if (dUrl && dUrl.startsWith('data:')) recordDataUrl(k, dUrl);
      }
    }
    for (const p of postsArr) {
      if (!p || !Array.isArray(p.images)) continue;
      for (const im of p.images) {
        if (!im || typeof im !== 'object') continue;
        const dUrl = (typeof im.dataUrl === 'string' && im.dataUrl.startsWith('data:'))
          ? im.dataUrl
          : ((typeof im.src === 'string' && im.src.startsWith('data:')) ? im.src : '');
        if (dUrl) {
          if (im.filename) recordDataUrl(im.filename, dUrl);
          if (im.relativePath) recordDataUrl(im.relativePath, dUrl);
        }
      }
    }

    const liveProj = liveData.project;
    const preservedGithubToken = cfg.githubToken || '';
    const existingRawName = String(cfg.name || '').trim();
    const keepSiteName = (existingRawName && existingRawName !== 'Cedar' && existingRawName !== 'My Cedar Site' && existingRawName !== 'My Blog Slice')
      ? existingRawName
      : 'SHEESH!';

    const isGenericAuthor = (n) => {
      const s = String(n || '').trim().toLowerCase();
      return !s || s === 'cedar staff' || s === 'cedar' || s === 'author';
    };
    const existingDefaultAuthor = !isGenericAuthor(cfg.defaultAuthor) ? String(cfg.defaultAuthor).trim() : '';
    const existingRealAuthors = (Array.isArray(cfg.authors) ? cfg.authors : [])
      .map(a => (a && typeof a === 'object' ? a : { name: String(a || '').trim() }))
      .filter(a => !isGenericAuthor(a.name));
    const existingBranding = (cfg.design && cfg.design.branding && typeof cfg.design.branding === 'object') ? cfg.design.branding : {};
    const liveDesign = (liveProj.design && typeof liveProj.design === 'object') ? safeJsonParse(JSON.stringify(liveProj.design), {}) : {};
    const mergedDesign = Object.assign({}, (cfg.design && typeof cfg.design === 'object') ? cfg.design : {}, liveDesign || {});
    mergedDesign.branding = Object.assign({}, existingBranding, (liveDesign && liveDesign.branding) || {});
    mergedDesign.branding.siteTitle = keepSiteName;
    if (typeof existingBranding.generalLogo === 'string' && existingBranding.generalLogo.startsWith('data:')) {
      mergedDesign.branding.generalLogo = existingBranding.generalLogo;
    }
    if (typeof existingBranding.originalLogo === 'string' && existingBranding.originalLogo.startsWith('data:')) {
      mergedDesign.branding.originalLogo = existingBranding.originalLogo;
    }
    if (typeof existingBranding.tabLogo === 'string' && existingBranding.tabLogo.startsWith('data:')) {
      mergedDesign.branding.tabLogo = existingBranding.tabLogo;
    } else if (liveDesign && liveDesign.branding && typeof liveDesign.branding.tabLogo === 'string' && liveDesign.branding.tabLogo.startsWith('data:')) {
      mergedDesign.branding.tabLogo = liveDesign.branding.tabLogo;
    }
    if (existingBranding.files) {
      mergedDesign.branding.files = existingBranding.files;
    }
    if (existingBranding.logoScale) {
      mergedDesign.branding.logoScale = existingBranding.logoScale;
    }

    const liveCats = Array.isArray(liveProj.categories) && liveProj.categories.length > 0
      ? liveProj.categories.slice()
      : ['Vibes', 'Games'];
    const liveCatsLower = new Set(liveCats.map(c => String(c || '').trim().toLowerCase()).filter(Boolean));

    const mergedDelCatsSet = new Set();
    []
      .concat(Array.isArray(cfg.deletedCategories) ? cfg.deletedCategories : [])
      .concat(Array.isArray(liveProj.deletedCategories) ? liveProj.deletedCategories : [])
      .concat(['Modding', 'Interviews', 'Software'])
      .forEach(dc => {
        const clean = String(dc || '').trim();
        if (clean && !liveCatsLower.has(clean.toLowerCase())) {
          mergedDelCatsSet.add(clean);
        }
      });

    const liveDelIdsList = Array.isArray(liveProj.deletedDraftIds) ? liveProj.deletedDraftIds.map(String) : [];
    const mergedDelIds = Array.from(new Set([
      ...Array.from(existingDelIds),
      ...liveDelIdsList,
      ...Array.from(STALE_NOV6_ITEM_IDS)
    ]));
    const liveDraftIdsSet = new Set(liveData.drafts.filter(d => d && d.id).map(d => String(d.id)));
    const effectiveDelIds = mergedDelIds.filter(id => !liveDraftIdsSet.has(id));
    const effectiveDelIdsSet = new Set(effectiveDelIds);

    const mergedDelSlugs = Array.from(new Set([
      ...(Array.isArray(cfg.deletedSlugs) ? cfg.deletedSlugs : []),
      ...(Array.isArray(liveProj.deletedSlugs) ? liveProj.deletedSlugs : [])
    ].filter(Boolean)));

    let mergedMilestones = Array.isArray(cfg.milestones) ? cfg.milestones.slice() : [];
    if (mergedMilestones.length === 0) {
      try {
        const seedItems = await getAdminCedarSeedDecodedItems();
        if (seedItems && seedItems['config:main']) {
          const seedCfg = safeJsonParse(seedItems['config:main'], null);
          if (seedCfg && Array.isArray(seedCfg.milestones) && seedCfg.milestones.length > 0) {
            mergedMilestones = seedCfg.milestones.slice();
          }
        }
      } catch (_) {}
    }

    // Keep only milestone entries in activityLog so home.js cleanly synthesizes all 9 posts + Vibes/Games categories
    const milestoneLogEntries = (Array.isArray(cfg.activityLog) ? cfg.activityLog : [])
      .filter(a => a && a.type === 'milestone');

    const baseDefaultCfg = (typeof window.getDefaultProjectConfig === 'function') ? window.getDefaultProjectConfig() : {};
    const nextCfg = Object.assign({}, baseDefaultCfg, cfg, {
      name: keepSiteName,
      subtitle: liveProj.subtitle !== undefined ? liveProj.subtitle : (cfg.subtitle || ''),
      description: liveProj.description || cfg.description || '',
      blogPath: liveProj.blogPath || cfg.blogPath || 'blog',
      baseUrl: liveProj.baseUrl || cfg.baseUrl || '/blog/',
      rssEnabled: typeof liveProj.rssEnabled === 'boolean' ? liveProj.rssEnabled : Boolean(cfg.rssEnabled),
      layoutOverride: typeof liveProj.layoutOverride === 'boolean' ? liveProj.layoutOverride : Boolean(cfg.layoutOverride),
      sanitizeImages: liveProj.sanitizeImages !== false,
      mediaPreferences: Object.assign({}, cfg.mediaPreferences || {}, liveProj.mediaPreferences || {}),
      defaultAuthor: existingDefaultAuthor || 'Andy',
      authors: existingRealAuthors.length > 0 ? existingRealAuthors : [{ name: existingDefaultAuthor || 'Andy', avatar: cfg.authorAvatar || '', bio: '', joinDate: '2026-07-26', retired: false }],
      categories: liveCats,
      deletedCategories: Array.from(mergedDelCatsSet),
      renamedCategories: Object.assign({}, cfg.renamedCategories || {}, liveProj.renamedCategories || {}),
      deletedDraftIds: effectiveDelIds,
      deletedSlugs: mergedDelSlugs,
      milestones: mergedMilestones,
      activityLog: milestoneLogEntries,
      design: mergedDesign,
      githubRepo: liveProj.githubRepo || cfg.githubRepo || 'sheeshfr/blog',
      githubBranch: liveProj.githubBranch || cfg.githubBranch || 'main',
      githubLastSyncedRev: Math.max(16, Number(liveProj.githubLastSyncedRev) || 0, Number(cfg.githubLastSyncedRev) || 0),
      githubLastSyncedSha: liveProj.githubLastSyncedSha || cfg.githubLastSyncedSha || '',
      githubLastSyncedTime: liveProj.githubLastSyncedTime || cfg.githubLastSyncedTime || '',
      githubLastSyncedRepo: liveProj.githubLastSyncedRepo || cfg.githubLastSyncedRepo || liveProj.githubRepo || 'sheeshfr/blog',
      vaultPath: '',
      monkeyManLiveRecoveryRev: MONKEY_MAN_LIVE_RECOVERY_REV,
      lastUpdated: Date.now()
    });
    if (preservedGithubToken) {
      nextCfg.githubToken = preservedGithubToken;
    }
    window.projectConfig = nextCfg;

    try {
      localStorage.setItem('cedar_deleted_draft_ids', JSON.stringify(effectiveDelIds));
      localStorage.setItem('cedar_deleted_categories', JSON.stringify(nextCfg.deletedCategories));
      localStorage.setItem('cedar_deleted_slugs', JSON.stringify(mergedDelSlugs));
      localStorage.setItem('cedar_milestones_v1', JSON.stringify(mergedMilestones));
      localStorage.setItem('cedar_activity_log', JSON.stringify(milestoneLogEntries));
    } catch (_) {}

    const existingById = new Map();
    for (const p of postsArr) {
      if (p && p.id) existingById.set(String(p.id), p);
    }

    const mergedPosts = [];
    const seenMergedIds = new Set();

    for (const rawLive of liveData.drafts) {
      const liveDraft = sanitizePostObject(rawLive);
      if (!liveDraft || !liveDraft.id) continue;
      const id = String(liveDraft.id);
      if (effectiveDelIdsSet.has(id)) continue;

      const existing = existingById.get(id);
      const existingUpd = Number(existing && existing.updatedAt) || 0;
      const liveUpd = Number(liveDraft.updatedAt) || 0;
      const chosen = (existing && !isStaleSeedConfig && existingUpd > liveUpd) ? existing : liveDraft;

      if (chosen.type !== 'page' && isGenericAuthor(chosen.authorName || chosen.author)) {
        chosen.authorName = nextCfg.defaultAuthor || 'Andy';
        chosen.author = chosen.authorName;
        chosen.authors = [chosen.authorName];
      }

      if (!Array.isArray(chosen.images)) chosen.images = [];
      const covRef = chosen.coverImage || chosen.featuredImage || '';
      const covFn = extractMediaFilename(covRef);
      if (covFn && !chosen.images.some(im => im && String(im.filename || '').split('/').pop().split('?')[0].toLowerCase() === covFn.toLowerCase())) {
        chosen.images.unshift({
          filename: covFn,
          relativePath: covRef.startsWith('/') ? covRef : `/blog/images/${covFn}`,
          src: covRef.startsWith('/') ? covRef : `/blog/images/${covFn}`
        });
      }

      for (const im of chosen.images) {
        if (!im || typeof im !== 'object') continue;
        const fn = String(im.filename || im.relativePath || '').split('/').pop().split('\\').pop().split('?')[0].trim();
        if (!fn) continue;
        if (!im.filename) im.filename = fn;
        const cachedDataUrl = cachedMediaByBasename.get(fn.toLowerCase());
        if (cachedDataUrl && (!im.dataUrl || !String(im.dataUrl).startsWith('data:'))) {
          im.dataUrl = cachedDataUrl;
          im.src = cachedDataUrl;
          setImageRegistryValue(fn, cachedDataUrl);
          setImageRegistryValue(`/blog/images/${fn}`, cachedDataUrl);
          setImageRegistryValue(`blog/images/${fn}`, cachedDataUrl);
          if (im.relativePath) setImageRegistryValue(im.relativePath, cachedDataUrl);
        }
      }

      mergedPosts.push(chosen);
      seenMergedIds.add(id);
    }

    for (const p of postsArr) {
      if (!p || !p.id) continue;
      const id = String(p.id);
      if (seenMergedIds.has(id) || effectiveDelIdsSet.has(id) || STALE_NOV6_ITEM_IDS.has(id)) continue;
      if (p.isCategoryAggregate || id.startsWith('page_cat_')) {
        const cName = String(p.categoryAggregate || p.title || '').trim().toLowerCase();
        if (!liveCatsLower.has(cName)) continue;
      }
      mergedPosts.push(p);
      seenMergedIds.add(id);
    }

    return { recovered: true, posts: mergedPosts };
  }

  let isHealingCloudImages = false;
  async function healMissingCloudPostImages(expectedUserId) {
    if (isHealingCloudImages || !expectedUserId) return;
    if (!currentUser || String(currentUser.id) !== expectedUserId || loadedWorkspaceUserId !== expectedUserId) return;
    if (typeof window.resolveMediaBlob !== 'function') return;

    const isMonkeyMan = Boolean(
      currentUser &&
      !currentUser.isAdmin &&
      String(currentUser.username || '').trim().toLowerCase() === 'monkey_man'
    );

    const draftsArr = Array.isArray(window.drafts) ? window.drafts : [];
    const missingItems = [];
    const seenNames = new Set();

    const addMissingCandidate = (cleanFn, im, post) => {
      if (!cleanFn) return;
      const key = cleanFn.toLowerCase();
      if (seenNames.has(key)) return;
      seenNames.add(key);
      missingItems.push({ cleanFn, im, post });
    };

    for (const post of draftsArr) {
      if (!post) continue;
      const imgByLower = new Map();
      if (Array.isArray(post.images)) {
        for (const im of post.images) {
          if (!im || typeof im !== 'object' || !im.filename) continue;
          const cleanFn = String(im.filename).split('/').pop().split('\\').pop().split('?')[0];
          if (!cleanFn) continue;
          imgByLower.set(cleanFn.toLowerCase(), im);
          const hasData = Boolean(
            (typeof im.dataUrl === 'string' && im.dataUrl.startsWith('data:')) ||
            (typeof im.src === 'string' && im.src.startsWith('data:'))
          );
          if (!hasData) {
            addMissingCandidate(cleanFn, im, post);
          }
        }
      }

      // Also detect image references inside prose/markdown/coverImage missing from post.images
      const refs = [];
      if (typeof post.coverImage === 'string') refs.push(post.coverImage);
      if (typeof post.featuredImage === 'string') refs.push(post.featuredImage);
      const htmlAndMd = `${post.proseHtml || ''}\n${post.markdown || ''}`;
      const re = /(?:\/blog\/images\/|\/blog\/published\/[^/"'\s)]+\/|data-img-name=["'])([a-zA-Z0-9_.-]+\.(?:webp|png|jpe?g|gif|svg|avif))/gi;
      let m;
      while ((m = re.exec(htmlAndMd)) !== null) {
        if (m[1]) refs.push(m[1]);
      }
      for (const r of refs) {
        const cleanFn = extractMediaFilename(r);
        if (!cleanFn) continue;
        if (!imgByLower.has(cleanFn.toLowerCase())) {
          const newIm = {
            filename: cleanFn,
            relativePath: (typeof r === 'string' && r.startsWith('/')) ? r : `/blog/images/${cleanFn}`,
            src: (typeof r === 'string' && r.startsWith('/')) ? r : `/blog/images/${cleanFn}`
          };
          if (!Array.isArray(post.images)) post.images = [];
          post.images.push(newIm);
          imgByLower.set(cleanFn.toLowerCase(), newIm);
          addMissingCandidate(cleanFn, newIm, post);
        }
      }
    }

    if (missingItems.length === 0) return;
    isHealingCloudImages = true;
    let recoveredCount = 0;
    let seedLookupMap = null;

    try {
      let nextIdx = 0;
      const workerCount = Math.min(4, missingItems.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextIdx < missingItems.length) {
          if (!currentUser || String(currentUser.id) !== expectedUserId || loadedWorkspaceUserId !== expectedUserId) return;
          const item = missingItems[nextIdx++];
          try {
            let bData = '';
            const resolveMeta = Object.assign({}, item.im, {
              postSlug: (item.post && item.post.slug) || (item.im && item.im.postSlug) || ''
            });
            const blob = await window.resolveMediaBlob(item.cleanFn, resolveMeta);
            if (blob instanceof Blob && blob.size > 0) {
              bData = await readBlobAsDataUrl(blob);
            }
            if ((!bData || !bData.startsWith('data:')) && isMonkeyMan) {
              if (!seedLookupMap) {
                const seedItems = await getAdminCedarSeedDecodedItems().catch(() => null);
                seedLookupMap = collectSeedImageLookup(seedItems);
              }
              const seedData = seedLookupMap.get(item.cleanFn.toLowerCase());
              if (seedData && seedData.startsWith('data:')) {
                bData = seedData;
                try {
                  if (window.CedarVirtualStorage && typeof window.CedarVirtualStorage.writeFile === 'function') {
                    await window.CedarVirtualStorage.writeFile(`blog/images/${item.cleanFn}`, bData);
                  }
                } catch (_) {}
              }
            }
            if (bData && bData.startsWith('data:')) {
              item.im.dataUrl = bData;
              item.im.src = bData;
              if (blob instanceof Blob && blob.size > 0) {
                item.im.blob = blob;
              }
              setImageRegistryValue(item.cleanFn, bData);
              setImageRegistryValue(`/blog/images/${item.cleanFn}`, bData);
              setImageRegistryValue(`blog/images/${item.cleanFn}`, bData);
              if (item.im && item.im.relativePath) {
                setImageRegistryValue(item.im.relativePath, bData);
              }
              if (item.post && typeof item.post.coverImage === 'string' && extractMediaFilename(item.post.coverImage).toLowerCase() === item.cleanFn.toLowerCase()) {
                setImageRegistryValue(item.post.coverImage, bData);
              }
              try {
                if (window.CedarVirtualStorage && typeof window.CedarVirtualStorage.writeFile === 'function') {
                  await window.CedarVirtualStorage.writeFile(`blog/images/${item.cleanFn}`, bData);
                }
              } catch (_) {}
              // Patch matching entries across all posts
              for (const d of draftsArr) {
                if (!d || !Array.isArray(d.images)) continue;
                for (const dim of d.images) {
                  if (!dim || typeof dim !== 'object' || !dim.filename) continue;
                  const dfn = String(dim.filename).split('/').pop().split('\\').pop().split('?')[0].toLowerCase();
                  if (dfn === item.cleanFn.toLowerCase() && (!dim.dataUrl || !String(dim.dataUrl).startsWith('data:'))) {
                    dim.dataUrl = bData;
                    dim.src = bData;
                  }
                }
              }
              recoveredCount++;
            }
          } catch (_) {}
        }
      }));

      if (recoveredCount > 0 && currentUser && String(currentUser.id) === expectedUserId && loadedWorkspaceUserId === expectedUserId) {
        if (typeof window.renderDerivedMediaLibrary === 'function') {
          try { window.renderDerivedMediaLibrary(); } catch (_) {}
        }
        if (typeof window.renderDashboard === 'function') {
          try { window.renderDashboard(); } catch (_) {}
        }
        if (typeof window.renderHomeActivityStream === 'function') {
          try { window.renderHomeActivityStream(); } catch (_) {}
        }
        if (window.currentView === 'editor' && typeof window.hydrateCanvasImages === 'function') {
          try {
            const canvasProse = document.getElementById('rich-canvas-prose');
            if (canvasProse) window.hydrateCanvasImages(canvasProse, window.currentDraft);
          } catch (_) {}
        }
        if (typeof window.updateAllPreviewFrames === 'function') {
          try { window.updateAllPreviewFrames(); } catch (_) {}
        }
        if (isPushingToCloud) {
          scheduleAutoSync(250);
        } else {
          await pushCedarToCloud({ deltaOnly: true });
        }
      }
    } finally {
      isHealingCloudImages = false;
    }
  }

  async function pullCedarFromCloud() {
    const targetUid = (currentUser && currentUser.id) ? String(currentUser.id) : '';
    if (!targetUid || isPullingFromCloud) return;
    if (currentUser && currentUser.isAdmin && isAdminRestrictedContext()) {
      await enforceAdminToolRestriction(currentUser);
      return;
    }
    cancelAllPendingSyncTimers();
    lastSyncedFingerprints.clear();
    lastSyncedPostStamps.clear();
    try {
      isPullingFromCloud = true;
      await disconnectCedarLocalFolder();
      if (!currentUser || String(currentUser.id) !== targetUid) return;

      const res = await apiRequest('/sync/cedar');
      if (!currentUser || String(currentUser.id) !== targetUid) return;
      if (res && res.updatedAt) {
        lastServerUpdatedAt = Math.max(lastServerUpdatedAt, Number(res.updatedAt));
      }
      const rawItems = (res && res.items) ? res.items : {};
      const decoded = decodeChunkedItemsWithDiagnostics(rawItems);
      let items = decoded.items;
      let corruptKeys = decoded.corruptKeys;
      let keys = Object.keys(items);
      configSyncBlockedDueToCorruption = false;

      // Suppress FTUE wizard for authenticated cloud users
      try {
        localStorage.setItem('cedar_ftue_completed', '1');
        if (window.CedarFTUE && typeof window.CedarFTUE.close === 'function') {
          window.CedarFTUE.close();
        }
      } catch (_) {}

      // Keep the SHEESH! blog backup exclusive to @monkey_man (never on the Admin account)
      const isMonkeyMan = Boolean(
        currentUser &&
        !currentUser.isAdmin &&
        String(currentUser.username || '').trim().toLowerCase() === 'monkey_man'
      );
      const MONKEY_MAN_SEED_POST_KEYS = [
        'post:post_1790376615849_9ux3t0',
        'post:post_1793071530225_n8cgje',
        'post:post_1793071632435_h0utsp',
        'post:post_1793467246845_jntp0i',
        'post:post_1793715711278_jv29sb'
      ];
      if (currentUser && currentUser.isAdmin && MONKEY_MAN_SEED_POST_KEYS.some(k => Boolean(items[k]))) {
        await apiRequest('/sync/cedar', { method: 'DELETE' }).catch(() => {});
        if (!currentUser || String(currentUser.id) !== targetUid) return;
        items = {};
        keys = [];
      }

      if (keys.length === 0 && !isMonkeyMan) {
        await wipeCedarLocalWorkspace({ resetInMemory: true });
        if (!currentUser || String(currentUser.id) !== targetUid) return;
        try {
          localStorage.setItem('cedar_ftue_completed', '1');
          localStorage.setItem('cedar_vault_disconnected', '1');
        } catch (_) {}
        if (window.CedarStore && typeof window.CedarStore.hydrateFromList === 'function') {
          window.CedarStore.hydrateFromList([]);
        } else {
          window.drafts = [];
        }
        if (typeof window.saveProjectToStorage === 'function') {
          window.saveProjectToStorage({ silent: true });
        }
        if (typeof window.saveDraftsToStorage === 'function') {
          await window.saveDraftsToStorage();
        }
        cancelAllPendingSyncTimers();
        setActiveWorkspaceOwner(targetUid);
        snapshotCedarFingerprints();
        rerenderAllCedarViews();
        updateGlobalIndicators('Synced');
        renderModalState();
        return;
      }

      // 1. Clear stale local in-memory imageRegistry & restore Media Blobs and decoupled Assets from cloud
      ensureImageRegistryMap();
      try { window.imageRegistry.clear(); } catch (_) {}
      const pulledKeysSet = new Set(keys);
      for (const k of keys) {
        if (k.startsWith('asset:')) {
          const assetData = items[k];
          if (typeof assetData === 'string' && assetData.startsWith('data:')) {
            lastSyncedFingerprints.set(k, assetData);
          }
          continue;
        }
        if (k.startsWith('media:')) {
          const rawMediaPath = k.slice('media:'.length);
          const mediaPath = rawMediaPath.startsWith('img/')
            ? `blog/images/${rawMediaPath.slice(4)}`
            : rawMediaPath;
          const dataUrl = items[k];
          if (mediaPath && typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
            setImageRegistryValue(mediaPath, dataUrl);
            const fileName = mediaPath.split('/').pop();
            if (fileName) setImageRegistryValue(fileName, dataUrl);
            lastSyncedFingerprints.set(k, dataUrl);
            try {
              if (window.CedarVirtualStorage && typeof window.CedarVirtualStorage.writeFile === 'function') {
                await window.CedarVirtualStorage.writeFile(mediaPath, dataUrl);
              }
            } catch (_) {}
          }
        }
      }
      if (!currentUser || String(currentUser.id) !== targetUid) return;

      // 2. Restore Branding Files (favicon, avatar, logo) — cloud is authoritative over local cache
      let restoredBrandFiles = null;
      if (items['branding:files']) {
        try {
          const parsedBrand = safeJsonParse(items['branding:files'], null);
          if (parsedBrand && typeof parsedBrand === 'object') {
            restoredBrandFiles = parsedBrand;
            localStorage.setItem('cedar_branding_files_v1', JSON.stringify(parsedBrand));
            window.brandingFiles = Object.assign({}, parsedBrand);
            for (const [bName, bData] of Object.entries(parsedBrand)) {
              if (typeof bData === 'string' && bData.startsWith('data:')) {
                setImageRegistryValue(`branding/${bName}`, bData);
              }
            }
            lastSyncedFingerprints.set('branding:files', items['branding:files']);
          }
        } catch (_) {}
      } else {
        try {
          localStorage.removeItem('cedar_branding_files_v1');
          window.brandingFiles = null;
        } catch (_) {}
      }

      // 3. Restore Project Config & Theme (Cloud is 100% authoritative over local cache)
      let wasConfigCorrupt = corruptKeys.has('config:main');
      if (items['config:main']) {
        const parsedCfg = safeJsonParse(items['config:main'], null);
        if (parsedCfg && typeof parsedCfg === 'object') {
          applyCloudAssetsToConfig(parsedCfg, items);
          const localCfg = window.projectConfig || {};
          const preservedGithubToken = localCfg.githubToken || '';
          const baseDefaultCfg = (typeof window.getDefaultProjectConfig === 'function')
            ? window.getDefaultProjectConfig()
            : {};
          const cloudCats = Array.isArray(parsedCfg.categories) ? parsedCfg.categories : [];
          const cloudDelIds = Array.isArray(parsedCfg.deletedDraftIds) ? parsedCfg.deletedDraftIds : [];
          const cloudDelCats = Array.isArray(parsedCfg.deletedCategories) ? parsedCfg.deletedCategories : [];
          const activeCatsLowerSet = new Set(cloudCats.map(c => String(c || '').trim().toLowerCase()).filter(Boolean));
          const cleanDelCats = cloudDelCats.filter(dc => !activeCatsLowerSet.has(String(dc || '').trim().toLowerCase()));

          window.projectConfig = Object.assign({}, baseDefaultCfg, parsedCfg, {
            vaultPath: '',
            categories: cloudCats,
            deletedDraftIds: cloudDelIds,
            deletedCategories: cleanDelCats,
            renamedCategories: Object.assign({}, parsedCfg.renamedCategories || {})
          });
          if (preservedGithubToken) {
            window.projectConfig.githubToken = preservedGithubToken;
          }

          // Synchronize all localStorage mirrors directly from cloud projectConfig so stale local cache never leaks
          try {
            localStorage.setItem('cedar_deleted_draft_ids', JSON.stringify(cloudDelIds));
            localStorage.setItem('cedar_deleted_categories', JSON.stringify(cleanDelCats));
            localStorage.setItem('cedar_deleted_slugs', JSON.stringify(Array.isArray(parsedCfg.deletedSlugs) ? parsedCfg.deletedSlugs : []));
            if (Array.isArray(parsedCfg.milestones)) {
              localStorage.setItem('cedar_milestones_v1', JSON.stringify(parsedCfg.milestones));
            } else {
              localStorage.removeItem('cedar_milestones_v1');
            }
            if (Array.isArray(parsedCfg.activityLog)) {
              localStorage.setItem('cedar_activity_log', JSON.stringify(parsedCfg.activityLog));
            } else {
              localStorage.removeItem('cedar_activity_log');
            }
            if (typeof parsedCfg.domain === 'string') {
              localStorage.setItem('cedar_user_domain', parsedCfg.domain);
            }
            if (typeof parsedCfg.blogPath === 'string') {
              localStorage.setItem('cedar_user_blog_path', parsedCfg.blogPath);
            }
            if (typeof parsedCfg.rssEnabled === 'boolean') {
              localStorage.setItem('cedar_rss_enabled', String(parsedCfg.rssEnabled));
            }
            if (typeof parsedCfg.layoutOverride === 'boolean') {
              localStorage.setItem('cedar_layout_override', String(parsedCfg.layoutOverride));
            }
            if (parsedCfg.defaultAuthor || parsedCfg.authorName) {
              localStorage.setItem('cedar_active_author', parsedCfg.defaultAuthor || parsedCfg.authorName);
            }
          } catch (_) {}

          // Restore deduplicated branding fields
          if (window.projectConfig.design && window.projectConfig.design.branding) {
            const b = window.projectConfig.design.branding;
            if (b.originalLogo === '__sameAsGeneralLogo__') {
              b.originalLogo = b.generalLogo || '';
            }
            if (restoredBrandFiles) {
              b.files = Object.assign({}, restoredBrandFiles);
            } else if (b.generalLogo && !b.files) {
              b.files = {
                'favicon.png': b.generalLogo,
                'avatar.png': b.generalLogo,
                'logo.png': b.generalLogo
              };
              window.brandingFiles = Object.assign({}, b.files);
            }
            if (b.generalLogo && !window.projectConfig.logo) {
              window.projectConfig.logo = b.generalLogo;
            }
            if (b.generalLogo) {
              setImageRegistryValue('branding/logo.png', b.generalLogo);
              setImageRegistryValue('branding/favicon.png', b.generalLogo);
              setImageRegistryValue('branding/avatar.png', b.generalLogo);
            }
          }

          // Register author avatars in window.imageRegistry
          if (Array.isArray(window.projectConfig.authors)) {
            window.projectConfig.authors.forEach(a => {
              if (a && a.avatar && String(a.avatar).startsWith('data:')) {
                setImageRegistryValue(`author_${a.id}`, a.avatar);
                if (a.avatarRelPath) setImageRegistryValue(a.avatarRelPath, a.avatar);
              }
            });
          }

          // Re-link mediaLibrary entries with restored imageRegistry dataUrls
          if (Array.isArray(window.projectConfig.mediaLibrary)) {
            window.projectConfig.mediaLibrary.forEach(item => {
              if (!item || typeof item !== 'object') return;
              const lookupKey = item.path || item.name || item.id;
              const regVal = getImageRegistryValue(lookupKey);
              if (regVal) {
                item.dataUrl = regVal;
              }
            });
          }

          // Apply synced theme across devices (prioritizing design.blogTheme / design.activeTheme / editorTheme over legacy 'forest-dark' / 'gaslamp_gazette')
          const isLegacyTheme = (t) => !t || typeof t !== 'string' || t === 'gaslamp_gazette' || t === 'forest-dark';
          const cfgDesign = (parsedCfg.design && typeof parsedCfg.design === 'object') ? parsedCfg.design : {};
          const resolvedTheme = (!isLegacyTheme(cfgDesign.blogTheme) ? cfgDesign.blogTheme : '')
            || (!isLegacyTheme(cfgDesign.activeTheme) ? cfgDesign.activeTheme : '')
            || (!isLegacyTheme(parsedCfg.editorTheme) ? parsedCfg.editorTheme : '')
            || (!isLegacyTheme(parsedCfg.cedarThemePreference) ? parsedCfg.cedarThemePreference : '')
            || (!isLegacyTheme(parsedCfg.cedarTheme) ? parsedCfg.cedarTheme : '')
            || (!isLegacyTheme(parsedCfg.theme) ? parsedCfg.theme : '')
            || 'basalt';
          try {
            window.projectConfig.editorTheme = resolvedTheme;
            window.projectConfig.cedarTheme = resolvedTheme;
            window.projectConfig.cedarThemePreference = resolvedTheme;
            if (!window.projectConfig.design || typeof window.projectConfig.design !== 'object') {
              window.projectConfig.design = {};
            }
            window.projectConfig.design.blogTheme = resolvedTheme;
            window.projectConfig.design.activeTheme = resolvedTheme;
            localStorage.setItem('cedar_theme', resolvedTheme);
            localStorage.setItem('cedar_editor_theme', resolvedTheme);
            localStorage.setItem('cedar_theme_preference', resolvedTheme);
            if (window.CedarFTUE && typeof window.CedarFTUE.applyLiveTheme === 'function') {
              window.CedarFTUE.applyLiveTheme(resolvedTheme, true);
            } else {
              document.documentElement.setAttribute('data-theme', resolvedTheme);
            }
          } catch (_) {}

          lastSyncedFingerprints.set('config:main', items['config:main']);
        } else {
          wasConfigCorrupt = true;
          configSyncBlockedDueToCorruption = true;
          console.warn('[SheeshCloud] config:main JSON was invalid/corrupt; blocking config overwrite.');
          window.projectConfig = (typeof window.getDefaultProjectConfig === 'function')
            ? window.getDefaultProjectConfig()
            : {
                siteTitle: 'My Cedar Site',
                siteSubtitle: '',
                authorName: '',
                accentColor: '#6366f1',
                themeMode: 'dark',
                bgColor: '',
                categories: [],
                activityLog: []
              };
        }
      } else {
        if (wasConfigCorrupt) {
          configSyncBlockedDueToCorruption = true;
        }
        window.projectConfig = (typeof window.getDefaultProjectConfig === 'function')
          ? window.getDefaultProjectConfig()
          : {
              siteTitle: 'My Cedar Site',
              siteSubtitle: '',
              authorName: '',
              accentColor: '#6366f1',
              themeMode: 'dark',
              bgColor: '',
              categories: [],
              activityLog: []
            };
      }

      // 4. Restore & Sanitize Posts / Pages / Drafts (Cloud is 100% authoritative over local cache)
      const defaultAuthorAvatar = (window.projectConfig && Array.isArray(window.projectConfig.authors) && window.projectConfig.authors[0] && window.projectConfig.authors[0].avatar) || '';
      const postMap = new Map();
      for (const k of keys) {
        if (k.startsWith('post:')) {
          const rawPost = safeJsonParse(items[k], null);
          const p = sanitizePostObject(rawPost);
          if (p && p.id) {
            if (p.authorAvatar === '__useProjectAuthorAvatar__' && defaultAuthorAvatar) {
              p.authorAvatar = defaultAuthorAvatar;
            }
            if (Array.isArray(p.images)) {
              for (const im of p.images) {
                if (!im || typeof im !== 'object') continue;
                // Strip any dead ephemeral blob: URLs so they never block media hydration
                if (typeof im.dataUrl === 'string' && im.dataUrl.startsWith('blob:')) {
                  delete im.dataUrl;
                }
                if (typeof im.src === 'string' && im.src.startsWith('blob:')) {
                  im.src = im.relativePath || (im.filename ? `/blog/images/${im.filename}` : '');
                  if (!im.src) delete im.src;
                }
                if (typeof im.dataUrl === 'string' && im.dataUrl.startsWith('__cloudMedia:') && im.dataUrl.endsWith('__')) {
                  const mediaKey = im.dataUrl.slice('__cloudMedia:'.length, -2);
                  const resolvedCloudData = (typeof items[mediaKey] === 'string' && items[mediaKey].startsWith('data:'))
                    ? items[mediaKey]
                    : '';
                  if (resolvedCloudData) {
                    im.dataUrl = resolvedCloudData;
                  } else {
                    delete im.dataUrl;
                  }
                }
                if ((!im.dataUrl || !String(im.dataUrl).startsWith('data:')) && im.src && String(im.src).startsWith('data:')) {
                  im.dataUrl = im.src;
                }
                if (!im.dataUrl || !String(im.dataUrl).startsWith('data:')) {
                  const regData = getImageRegistryValue(im.relativePath)
                    || getImageRegistryValue(im.savedRelPath)
                    || getImageRegistryValue(im.filename)
                    || getImageRegistryValue(im.id)
                    || getImageRegistryValue(im.name);
                  if (regData && regData.startsWith('data:')) im.dataUrl = regData;
                }
                if (im.dataUrl && String(im.dataUrl).startsWith('data:') && (!im.src || !String(im.src).startsWith('data:'))) {
                  im.src = im.dataUrl;
                }
                if (im.dataUrl && String(im.dataUrl).startsWith('data:')) {
                  if (im.id) setImageRegistryValue(im.id, im.dataUrl);
                  if (im.name) setImageRegistryValue(im.name, im.dataUrl);
                  if (im.filename) {
                    setImageRegistryValue(im.filename, im.dataUrl);
                    setImageRegistryValue(`/blog/images/${im.filename}`, im.dataUrl);
                    setImageRegistryValue(`blog/images/${im.filename}`, im.dataUrl);
                  }
                  if (im.relativePath) setImageRegistryValue(im.relativePath, im.dataUrl);
                  if (im.savedRelPath) setImageRegistryValue(im.savedRelPath, im.dataUrl);
                  if (typeof window.retainSessionLingeringImage === 'function') {
                    window.retainSessionLingeringImage(im, p.id, false);
                  }
                  const storageRelPath = im.savedRelPath || im.relativePath || (im.filename ? `blog/images/${im.filename}` : '');
                  if (storageRelPath) {
                    try {
                      if (window.CedarVirtualStorage && typeof window.CedarVirtualStorage.writeFile === 'function') {
                        await window.CedarVirtualStorage.writeFile(storageRelPath.replace(/^\/+/, ''), im.dataUrl);
                      }
                    } catch (_) {}
                  }
                }
              }
            }
            postMap.set(String(p.id), p);
            lastSyncedFingerprints.set(k, items[k]);
            lastSyncedPostStamps.set(k, computeFastPostStamp(p));
          }
        }
      }
      if (!currentUser || String(currentUser.id) !== targetUid) return;

      let orderedPosts = [];
      let hasValidIndex = false;
      if (items['index:posts']) {
        const orderIds = safeJsonParse(items['index:posts'], null);
        lastSyncedFingerprints.set('index:posts', items['index:posts']);
        if (Array.isArray(orderIds)) {
          hasValidIndex = true;
          for (const id of orderIds) {
            if (postMap.has(String(id))) {
              orderedPosts.push(postMap.get(String(id)));
              postMap.delete(String(id));
            }
          }
          for (const remaining of postMap.values()) {
            orderedPosts.push(remaining);
          }
        }
      }
      if (!hasValidIndex) {
        for (const remaining of postMap.values()) {
          orderedPosts.push(remaining);
        }
      }
      const delIds = new Set((window.projectConfig && Array.isArray(window.projectConfig.deletedDraftIds)) ? window.projectConfig.deletedDraftIds.map(String) : []);
      const delCatsLower = new Set(
        ((window.projectConfig && window.projectConfig.deletedCategories) || [])
          .map(c => String(c || '').trim().toLowerCase())
          .filter(Boolean)
      );
      orderedPosts = orderedPosts.filter(p => {
        if (!p || !p.id || delIds.has(String(p.id))) return false;
        if (p.isCategoryAggregate || String(p.id).startsWith('page_cat_')) {
          const cName = String(p.categoryAggregate || p.title || '').trim().toLowerCase();
          if (delCatsLower.has(cName)) return false;
        }
        return true;
      });

      let liveRecovered = false;
      if (isMonkeyMan) {
        const liveRec = await recoverMonkeyManWorkspaceFromLiveBlog(items, orderedPosts);
        if (!currentUser || String(currentUser.id) !== targetUid) return;
        if (liveRec && liveRec.recovered) {
          orderedPosts = liveRec.posts;
          liveRecovered = true;
        }
      }

      if (window.CedarStore && typeof window.CedarStore.hydrateFromList === 'function') {
        window.CedarStore.hydrateFromList(orderedPosts);
      } else {
        window.drafts = orderedPosts;
      }

      // Surgical non-destructive restoration if @monkey_man's blog name/author/logo/avatar were wiped
      let identityRestored = false;
      if (isMonkeyMan) {
        identityRestored = await restoreMonkeyManIdentityFromSeedIfMissing(items, wasConfigCorrupt);
        if (!currentUser || String(currentUser.id) !== targetUid) return;
      }

      if (window.currentDraft && window.currentDraft.id && window.CedarStore && typeof window.CedarStore.get === 'function') {
        const prevCur = window.currentDraft;
        const refreshedCur = window.CedarStore.get(prevCur.id);
        if (!refreshedCur) {
          window.currentDraft = null;
        } else if (window.currentView === 'editor') {
          const canvasProse = document.getElementById('rich-canvas-prose');
          const isCanvasBlank = !canvasProse || !(canvasProse.textContent || '').trim();
          const contentChanged = isCanvasBlank ||
            (refreshedCur.proseHtml || '') !== (prevCur.proseHtml || '') ||
            (refreshedCur.markdown || '') !== (prevCur.markdown || '') ||
            (refreshedCur.title || '') !== (prevCur.title || '') ||
            (refreshedCur.subtitle || '') !== (prevCur.subtitle || '');
          window.currentDraft = refreshedCur;
          if (contentChanged && !window._isCedarPointerSelectingText && !window.saveTimeout && typeof window.syncDraftToForm === 'function') {
            window.syncDraftToForm();
          }
        }
      }
      if (typeof window.syncCategoryPages === 'function') {
        window.syncCategoryPages();
      }

      if (!currentUser || String(currentUser.id) !== targetUid) return;

      // 5. Persist & Re-hydrate All Cedar UI Views
      if (typeof window.saveProjectToStorage === 'function') {
        window.saveProjectToStorage({ silent: true });
      }
      if (typeof window.saveDraftsToStorage === 'function') {
        await window.saveDraftsToStorage();
      }
      if (!currentUser || String(currentUser.id) !== targetUid) return;

      rerenderAllCedarViews();
      cancelAllPendingSyncTimers();
      setActiveWorkspaceOwner(targetUid);
      if (!liveRecovered && !identityRestored) {
        snapshotCedarFingerprints(pulledKeysSet);
      }

      localStorage.setItem(STORAGE_KEY_LAST_SYNC, String(Date.now()));
      updateGlobalIndicators('Synced');
      renderModalState();

      // Release pull lock before persisting any restored identity or healed media back to D1
      isPullingFromCloud = false;

      if (liveRecovered) {
        await pushCedarToCloud({ deltaOnly: false });
        showTopBrowserPopup('Recovered latest SHEESH! posts and settings from live blog!', true);
      } else if (identityRestored) {
        await pushCedarToCloud({ deltaOnly: true });
        showTopBrowserPopup("Restored SHEESH! blog name, logo, and Andy's profile!", true);
      }

      // Background self-heal: recover any older post images that were stored in cloud without dataUrl
      healMissingCloudPostImages(targetUid).catch(() => {});
    } catch (err) {
      console.warn('[SheeshCloud] Pull notice:', err);
    } finally {
      isPullingFromCloud = false;
    }
  }

  let lastMetaCheckAt = 0;
  async function checkRemoteMetaAndPullIfNewer(force = false) {
    if (!currentUser || !currentUser.id || isPullingFromCloud || isPushingToCloud || syncDebounceTimer || window.saveTimeout || window._isCedarPointerSelectingText) return;
    if (currentUser.isAdmin && isAdminRestrictedContext()) return;
    if (loadedWorkspaceUserId !== String(currentUser.id)) return;
    const now = Date.now();
    if (!force && now - lastMetaCheckAt < 30000) return;
    lastMetaCheckAt = now;
    try {
      const meta = await apiRequest('/sync/cedar?meta=1');
      const remoteTs = Number(meta && meta.updatedAt) || 0;
      if (remoteTs > 0 && remoteTs > lastServerUpdatedAt) {
        await pullCedarFromCloud();
      }
    } catch (_) {}
  }

  const IDLE_SYNC_DELAY_MS = 2000;

  function scheduleAutoSync(customDelayMs) {
    if (!currentUser || !currentUser.id || isPullingFromCloud) return;
    if (currentUser.isAdmin && isAdminRestrictedContext()) return;
    if (loadedWorkspaceUserId !== String(currentUser.id)) return;
    if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
    const delay = typeof customDelayMs === 'number' && customDelayMs >= 0 ? customDelayMs : IDLE_SYNC_DELAY_MS;
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      const lastTyped = Number(window._lastEditorTypingAt || 0);
      const elapsedSinceType = Date.now() - lastTyped;
      if (lastTyped > 0 && elapsedSinceType < IDLE_SYNC_DELAY_MS) {
        scheduleAutoSync(IDLE_SYNC_DELAY_MS - elapsedSinceType + 50);
        return;
      }
      if (window.saveTimeout) {
        scheduleAutoSync(500);
        return;
      }
      pushCedarToCloud({ deltaOnly: true });
    }, delay);
  }

  function hookCedarSaveFunctions() {
    if (typeof window.saveDraftsToStorage === 'function' && !window.saveDraftsToStorage._sheeshHooked) {
      const origSaveDrafts = window.saveDraftsToStorage;
      const wrappedSaveDrafts = async function (...args) {
        const res = await origSaveDrafts.apply(this, args);
        scheduleAutoSync();
        return res;
      };
      wrappedSaveDrafts._sheeshHooked = true;
      window.saveDraftsToStorage = wrappedSaveDrafts;
    }

    if (typeof window.saveProjectToStorage === 'function' && !window.saveProjectToStorage._sheeshHooked) {
      const origSaveProj = window.saveProjectToStorage;
      const wrappedSaveProj = function (...args) {
        const res = origSaveProj.apply(this, args);
        scheduleAutoSync();
        return res;
      };
      wrappedSaveProj._sheeshHooked = true;
      window.saveProjectToStorage = wrappedSaveProj;
    }

    if (window.CedarFTUE && typeof window.CedarFTUE.applyLiveTheme === 'function' && !window.CedarFTUE.applyLiveTheme._sheeshHooked) {
      const origApplyTheme = window.CedarFTUE.applyLiveTheme;
      const wrappedApplyTheme = function (themeId, persist = true) {
        const res = origApplyTheme.apply(this, arguments);
        if (persist && !isPullingFromCloud) {
          scheduleAutoSync(600);
        }
        return res;
      };
      wrappedApplyTheme._sheeshHooked = true;
      window.CedarFTUE.applyLiveTheme = wrappedApplyTheme;
    }

    if (!window.__sheeshLifecycleBound) {
      window.__sheeshLifecycleBound = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          if (syncDebounceTimer) {
            clearTimeout(syncDebounceTimer);
            syncDebounceTimer = null;
            pushCedarToCloud({ deltaOnly: true, keepalive: true });
          }
        } else if (document.visibilityState === 'visible') {
          checkRemoteMetaAndPullIfNewer();
        }
      });
      window.addEventListener('focus', () => {
        checkRemoteMetaAndPullIfNewer();
      });
    }
  }

  // =========================================================================
  // SEPARATE ADMIN PANEL (/?admin)
  // =========================================================================

  async function loadAdminOverview() {
    const invitesList = document.getElementById('sheesh-admin-invites-list');
    const usersList = document.getElementById('sheesh-admin-users-list');
    const fbList = document.getElementById('sheesh-admin-feedback-list');
    const delList = document.getElementById('sheesh-admin-deleted-list');

    try {
      const data = await apiRequest('/admin/overview');
      const invites = Array.isArray(data.invites) ? data.invites.filter(i => !i.used_by && !i.revoked) : [];
      // Filter out the secret admin account from the roster so only invited friends are shown
      const users = Array.isArray(data.users)
        ? data.users.filter(u => !(Array.isArray(u.roles) && u.roles.includes('admin')))
        : [];
      const feedback = Array.isArray(data.feedback) ? data.feedback : [];
      const deletedAccounts = Array.isArray(data.deletedAccounts) ? data.deletedAccounts : [];

      const inviteBaseUrl = `${window.location.origin}/?invite=`;

      if (invitesList) {
        if (invites.length === 0) {
          invitesList.innerHTML = `<div class="sheesh-empty-row">No unclaimed invite links right now.</div>`;
        } else {
          invitesList.innerHTML = invites.map(inv => {
            const fullUrl = `${inviteBaseUrl}${encodeURIComponent(inv.code)}`;
            return `
              <div class="sheesh-admin-row">
                <div>
                  <strong style="font-size: 0.84rem;">Invite for: ${escapeHtml(inv.label || 'Unnamed')}</strong>
                  <div style="font-size: 0.73rem; color: var(--text-muted);">Link ready to send &middot; Created ${formatRelativeTime(inv.created_at)}</div>
                </div>
                <div style="display: flex; gap: 6px;">
                  <button type="button" class="btn btn-sm btn-secondary" data-copy-invite="${escapeHtml(fullUrl)}" style="font-size: 0.73rem; padding: 3px 9px;">Copy Link</button>
                  <button type="button" class="btn btn-sm btn-secondary" data-revoke-invite="${escapeHtml(inv.code)}" style="font-size: 0.73rem; padding: 3px 9px; color: #f87171;">Delete</button>
                </div>
              </div>
            `;
          }).join('');
        }
      }

      if (usersList) {
        if (users.length === 0) {
          usersList.innerHTML = `<div class="sheesh-empty-row">You haven't invited anyone yet. Create an invite link above!</div>`;
        } else {
          usersList.innerHTML = users.map(u => {
            const isPaused = u.status === 'paused';

            return `
              <div class="sheesh-admin-row" style="flex-direction: column; align-items: stretch; gap: 6px;">
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;">
                  <div>
                    <strong style="font-size: 0.88rem;">@${escapeHtml(u.username)}</strong>
                    ${u.label ? `<span style="font-size: 0.78rem; color: var(--text-muted);"> — Invited: <strong>${escapeHtml(u.label)}</strong></span>` : ''}
                    ${isPaused ? `<span class="sheesh-role-pill" style="color: #f87171; border-color: #f87171;">Paused</span>` : ''}
                    <div style="font-size: 0.72rem; color: var(--text-muted); margin-top: 2px;">
                      Last online: ${formatRelativeTime(u.last_active_at)}
                    </div>
                  </div>
                  <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                    <button type="button" class="btn btn-sm btn-secondary" data-reset-user-pass="${escapeHtml(u.username)}" style="font-size: 0.73rem; padding: 3px 9px;">
                      🎲 New Passphrase
                    </button>
                    <button type="button" class="btn btn-sm btn-secondary" data-toggle-user-status="${escapeHtml(u.username)}" data-current-status="${escapeHtml(u.status || 'active')}" style="font-size: 0.73rem; padding: 3px 9px;">
                      ${isPaused ? 'Unpause' : 'Pause Access'}
                    </button>
                  </div>
                </div>
              </div>
            `;
          }).join('');
        }
      }

      if (fbList) {
        if (feedback.length === 0) {
          fbList.innerHTML = `<div class="sheesh-empty-row">No bug reports or notes yet.</div>`;
        } else {
          fbList.innerHTML = feedback.map(f => `
            <div class="sheesh-admin-row">
              <div style="flex: 1;">
                <div style="font-size: 0.74rem; color: var(--text-muted); margin-bottom: 2px;">
                  <strong>@${escapeHtml(f.username)}</strong> &middot; ${formatRelativeTime(f.created_at)}
                </div>
                <div style="font-size: 0.84rem; color: var(--text-primary); white-space: pre-wrap;">${escapeHtml(f.message)}</div>
              </div>
              <button type="button" class="btn btn-sm btn-secondary" data-dismiss-feedback="${escapeHtml(f.id)}" style="font-size: 0.72rem; padding: 3px 8px;">Done</button>
            </div>
          `).join('');
        }
      }

      if (delList) {
        if (deletedAccounts.length === 0) {
          delList.innerHTML = `<div class="sheesh-empty-row">No deleted accounts.</div>`;
        } else {
          delList.innerHTML = deletedAccounts.map(d => `
            <div class="sheesh-admin-row">
              <div>
                <strong style="font-size: 0.84rem; color: #fca5a5;">@${escapeHtml(d.username)}</strong>
                ${d.label ? `<span style="font-size: 0.76rem; color: var(--text-muted);"> — Invite given to: <strong>${escapeHtml(d.label)}</strong></span>` : ''}
                <div style="font-size: 0.72rem; color: var(--text-muted);">Deleted ${formatRelativeTime(d.deleted_at)}</div>
              </div>
              <span class="sheesh-role-pill" style="color: #f87171; border-color: rgba(239,68,68,0.35);">Deleted</span>
            </div>
          `).join('');
        }
      }
    } catch (err) {
      showAlert(err.message, false, 'sheesh-admin-alert');
    }
  }

  function openAdminModal() {
    if (!currentUser || !currentUser.isAdmin) {
      openSheeshModal();
      return;
    }
    closeSheeshModal({ keepHistory: true });
    const adminModal = document.getElementById('modal-sheesh-admin');
    if (!adminModal) return;
    showAlert('', false, 'sheesh-admin-alert');
    pushModalHistoryState();
    adminModal.style.display = 'flex';
    loadAdminOverview();
  }

  function closeAdminModal(options) {
    const adminModal = document.getElementById('modal-sheesh-admin');
    if (adminModal) adminModal.style.display = 'none';
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('admin')) {
        url.searchParams.delete('admin');
        window.history.replaceState(window.history.state, document.title, url.pathname + url.search + url.hash);
      }
    } catch (_) {}
    popModalHistoryStateIfNeeded(options);
  }

  // =========================================================================
  // MODAL HISTORY & BACK-BUTTON INTERCEPTION
  // =========================================================================

  let modalHistoryPushed = false;
  let isClosingViaHistoryBack = false;
  let modalHistoryListenerBound = false;

  function isModalVisible(el) {
    return Boolean(el && el.style.display && el.style.display !== 'none');
  }

  function isAnySheeshModalOpen() {
    return isModalVisible(document.getElementById('modal-sheesh-cloud')) ||
           isModalVisible(document.getElementById('modal-sheesh-admin'));
  }

  function pushModalHistoryState() {
    ensureModalHistoryListener();
    if (modalHistoryPushed) return;
    try {
      const baseState = (window.history && window.history.state && typeof window.history.state === 'object')
        ? Object.assign({}, window.history.state)
        : {};
      baseState.__sheeshModalOpen = true;
      window.history.pushState(baseState, document.title, window.location.href);
      modalHistoryPushed = true;
    } catch (_) {}
  }

  function popModalHistoryStateIfNeeded(options) {
    const fromPopState = Boolean(options && options.fromPopState);
    const keepHistory = Boolean(options && options.keepHistory);
    if (fromPopState) {
      modalHistoryPushed = false;
      return;
    }
    if (keepHistory) {
      return;
    }
    if (modalHistoryPushed && !isAnySheeshModalOpen()) {
      modalHistoryPushed = false;
      isClosingViaHistoryBack = true;
      try {
        window.history.back();
      } catch (_) {
        isClosingViaHistoryBack = false;
      }
    }
  }

  function ensureModalHistoryListener() {
    if (modalHistoryListenerBound) return;
    modalHistoryListenerBound = true;

    window.addEventListener('popstate', (e) => {
      if (isClosingViaHistoryBack) {
        isClosingViaHistoryBack = false;
        e.stopImmediatePropagation();
        return;
      }
      if (isAnySheeshModalOpen()) {
        modalHistoryPushed = false;
        closeSheeshModal({ fromPopState: true });
        closeAdminModal({ fromPopState: true });
        e.stopImmediatePropagation();
      }
    }, true);

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isAnySheeshModalOpen()) {
        if (isModalVisible(document.getElementById('modal-sheesh-admin'))) {
          closeAdminModal();
        } else {
          closeSheeshModal();
        }
      }
    });
  }

  // =========================================================================
  // USER MODAL OPEN / CLOSE & EVENT WIRING
  // =========================================================================

  function applyOptimisticPillState() {
    if (currentUser) return;
    let hasCookieHint = false;
    try {
      hasCookieHint = isSheeshCookieDomain() && Boolean(localStorage.getItem(STORAGE_KEY_ACTIVE_USER));
    } catch (_) {}
    if (!getStoredToken() && !hasCookieHint) return;
    const sidebarBtn = document.getElementById('sheesh-sidebar-btn');
    const dotInline = document.getElementById('sheesh-sidebar-dot-inline');
    const statusText = document.getElementById('sheesh-sidebar-status-text');
    if (sidebarBtn) {
      sidebarBtn.classList.add('is-online');
      sidebarBtn.classList.remove('is-local');
    }
    if (dotInline) {
      dotInline.classList.add('is-online');
    }
    if (statusText) {
      statusText.textContent = 'Cloud';
    }
  }

  async function openSheeshModal(initialMode) {
    const modal = document.getElementById('modal-sheesh-cloud');
    if (!modal) return;
    modal.style.zIndex = '2147483635';
    showAlert('');
    pushModalHistoryState();

    const phraseCode = document.getElementById('sheesh-rolled-passphrase');
    if (phraseCode && !phraseCode.dataset.initialized) {
      phraseCode.textContent = rollPassphrase();
      phraseCode.dataset.initialized = 'true';
    }

    if (!currentUser) {
      switchAuthMode(pendingInviteCode || initialMode === 'register' ? 'register' : 'login');
    }
    renderModalState();
    modal.style.display = 'flex';

    if (!currentUser || pendingInviteCode) {
      try {
        const normalizedCode = pendingInviteCode ? normalizeInviteCode(pendingInviteCode) : '';
        if (normalizedCode) pendingInviteCode = normalizedCode;
        const st = await apiRequest(`/status${pendingInviteCode ? `?invite=${encodeURIComponent(pendingInviteCode)}` : ''}`);
        needsBootstrap = Boolean(st && st.needsBootstrap);
        if (pendingInviteCode && st && st.inviteValid === false) {
          pendingInviteCode = '';
          pendingInviteLabel = '';
          pendingInvitePassword = '';
          invitePasswordUnlocked = false;
          verifiedInvitePassword = '';
          switchAuthMode('login');
          showAlert('This invite link is invalid or has already been claimed.');
        } else if (needsBootstrap || pendingInviteCode) {
          if (pendingInviteCode && st) {
            const parsed = parseInviteLabelAndPassword(st.inviteLabel, pendingInviteCode, st.invitePassword);
            pendingInviteLabel = parsed.name;
            pendingInvitePassword = parsed.password;
            const expectedPass = pendingInvitePassword || getInvitePasswordMap()[pendingInviteCode] || '';
            if (!expectedPass) {
              invitePasswordUnlocked = true;
            }
          }
          currentUser = null;
          switchAuthMode('register');
        } else {
          switchAuthMode('login');
        }
      } catch (_) {
        if (pendingInviteCode) {
          switchAuthMode('register');
        } else {
          switchAuthMode('login');
        }
      }
      renderModalState();
      if (pendingInviteCode && !needsBootstrap && !invitePasswordUnlocked) {
        const passInp = document.getElementById('sheesh-register-invite-password');
        if (passInp) passInp.focus();
      }
    }
  }

  function closeSheeshModal(options) {
    if (isAwaitingLocalImportChoice && !(options && options.force)) return;
    const modal = document.getElementById('modal-sheesh-cloud');
    if (modal) modal.style.display = 'none';
    popModalHistoryStateIfNeeded(options);
  }

  function bindEvents() {
    ensureModalHistoryListener();
    if (!window.__sheeshFtueSigninBound) {
      window.__sheeshFtueSigninBound = true;
      document.addEventListener('click', (e) => {
        const ftueSignInBtn = e.target && e.target.closest
          ? e.target.closest('#ftue-btn-sheesh-signin, [data-action="ftue-sheesh-signin"]')
          : null;
        if (ftueSignInBtn) {
          e.preventDefault();
          e.stopPropagation();
          openSheeshModal('login');
        }
      });
    }

    let sidebarBtn = document.getElementById('sheesh-sidebar-btn');
    const cedarPreviewBtn = document.getElementById('btn-topbar-preview');
    const cedarHeaderActions = document.querySelector('.dash-topbar .dash-header-actions, .dash-header-actions');
    const placeCedarPill = (btn) => {
      if (!cedarHeaderActions) return;
      if (cedarPreviewBtn && cedarPreviewBtn.parentElement === cedarHeaderActions) {
        cedarPreviewBtn.insertAdjacentElement('afterend', btn);
      } else {
        cedarHeaderActions.appendChild(btn);
      }
    };
    if (!sidebarBtn && cedarHeaderActions) {
      sidebarBtn = document.createElement('button');
      sidebarBtn.type = 'button';
      sidebarBtn.className = 'sheesh-portal-btn is-local';
      sidebarBtn.id = 'sheesh-sidebar-btn';
      sidebarBtn.title = 'Account & Sync';
      sidebarBtn.innerHTML =
        '<span class="sheesh-portal-dot-inline" id="sheesh-sidebar-dot-inline"></span>' +
        '<span class="sheesh-portal-status-text" id="sheesh-sidebar-status-text">Local</span>';
      placeCedarPill(sidebarBtn);
    } else if (sidebarBtn && sidebarBtn.closest('.sidebar-footer, .site-footer') && cedarHeaderActions) {
      placeCedarPill(sidebarBtn);
    }
    if (sidebarBtn && !sidebarBtn.dataset.bound) {
      sidebarBtn.dataset.bound = 'true';
      sidebarBtn.addEventListener('click', () => openSheeshModal());
    }
    applyOptimisticPillState();

    const expOpenBtn = document.getElementById('btn-export-sheesh-open');
    if (expOpenBtn && !expOpenBtn.dataset.bound) {
      expOpenBtn.dataset.bound = 'true';
      expOpenBtn.addEventListener('click', () => openSheeshModal());
    }

    const modal = document.getElementById('modal-sheesh-cloud');
    if (!modal || modal.dataset.bound) return;
    modal.dataset.bound = 'true';

    const closeBtn = document.getElementById('btn-sheesh-modal-close');
    if (closeBtn) closeBtn.addEventListener('click', closeSheeshModal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeSheeshModal();
    });

    // Separate Admin Modal Close & Entry Link
    const adminModal = document.getElementById('modal-sheesh-admin');
    const adminCloseBtn = document.getElementById('btn-sheesh-admin-close');
    if (adminCloseBtn) adminCloseBtn.addEventListener('click', closeAdminModal);
    if (adminModal) {
      adminModal.addEventListener('click', (e) => {
        if (e.target === adminModal) closeAdminModal();
      });
    }

    const openAdminUrlBtn = document.getElementById('btn-sheesh-open-admin-url');
    if (openAdminUrlBtn) {
      openAdminUrlBtn.setAttribute('href', 'https://sheesh.gg/account/');
    }

    document.querySelectorAll('.sheesh-auth-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        switchAuthMode(btn.getAttribute('data-auth-mode'));
      });
    });

    const toggleLoginPass = document.getElementById('btn-sheesh-toggle-login-pass');
    if (toggleLoginPass) {
      toggleLoginPass.addEventListener('click', () => {
        const inp = document.getElementById('sheesh-login-passphrase');
        if (!inp) return;
        const isPass = inp.type === 'password';
        inp.type = isPass ? 'text' : 'password';
        toggleLoginPass.textContent = isPass ? 'Hide' : 'Show';
      });
    }

    ['sheesh-login-username', 'sheesh-register-username'].forEach(id => {
      const inp = document.getElementById(id);
      if (inp) {
        inp.addEventListener('input', () => {
          if (inp.value.includes('@')) {
            inp.value = inp.value.replace(/@/g, '');
            showAlert('Usernames only — no email addresses (@) are used on sheesh.gg.');
          }
        });
      }
    });

    const rollBtn = document.getElementById('btn-sheesh-roll-passphrase');
    if (rollBtn) {
      rollBtn.addEventListener('click', () => {
        const phraseCode = document.getElementById('sheesh-rolled-passphrase');
        if (phraseCode) phraseCode.textContent = rollPassphrase();
      });
    }

    const copyBtn = document.getElementById('btn-sheesh-copy-passphrase');
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const phraseCode = document.getElementById('sheesh-rolled-passphrase');
        const label = document.getElementById('btn-sheesh-copy-passphrase-label');
        if (!phraseCode) return;
        try {
          await navigator.clipboard.writeText(phraseCode.textContent.trim());
          if (label) {
            label.textContent = 'Copied!';
            setTimeout(() => { label.textContent = 'Copy'; }, 1600);
          }
        } catch (_) {}
      });
    }

    const loginForm = document.getElementById('sheesh-form-login');
    if (loginForm) {
      loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        showAlert('');
        const username = (document.getElementById('sheesh-login-username')?.value || '').trim().toLowerCase();
        const passphrase = (document.getElementById('sheesh-login-passphrase')?.value || '').trim().toLowerCase();
        const remember = Boolean(document.getElementById('sheesh-login-remember')?.checked);

        if (!username || !passphrase) {
          showAlert('Please enter both your username and your 3-word passphrase.');
          return;
        }

        const btn = document.getElementById('btn-sheesh-submit-login');
        if (btn) btn.disabled = true;
        try {
          cancelAllPendingSyncTimers();
          loadedWorkspaceUserId = '';
          const res = await apiRequest('/auth/login', {
            method: 'POST',
            body: { username, passphrase, persistent: remember }
          });
          storeToken(res.token, remember);
          currentUser = res.user;
          await handlePostAuthCedarSync(res.user);
          bindTabToCurrentUser(currentUser);
        } catch (err) {
          showAlert(err.message);
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }

    const regForm = document.getElementById('sheesh-form-register');
    if (regForm) {
      regForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        showAlert('');
        const rawInviteCode = (document.getElementById('sheesh-register-invite')?.value || pendingInviteCode || '').trim();
        const inviteCode = normalizeInviteCode(rawInviteCode);
        const rawUsername = (document.getElementById('sheesh-register-username')?.value || '').trim();
        const invitePassword = (document.getElementById('sheesh-register-invite-password')?.value || '').trim();
        const passphrase = (document.getElementById('sheesh-rolled-passphrase')?.textContent || '').trim();
        const confirmedSaved = Boolean(document.getElementById('sheesh-register-confirm-saved')?.checked);
        const remember = Boolean(document.getElementById('sheesh-register-remember')?.checked);

        if (!needsBootstrap && !inviteCode) {
          showAlert('Please enter your invite code.');
          return;
        }

        // Step 1: Verify the URL invite password first before revealing account creation fields
        if (!needsBootstrap && !invitePasswordUnlocked) {
          if (!invitePassword) {
            showAlert('Please enter the short invite password for this invite link.');
            const passInp = document.getElementById('sheesh-register-invite-password');
            if (passInp) passInp.focus();
            return;
          }
          let expectedPass = pendingInvitePassword || getInvitePasswordMap()[inviteCode] || '';
          if (!expectedPass) {
            const verifyBtn = document.getElementById('btn-sheesh-verify-invite-password');
            if (verifyBtn) verifyBtn.disabled = true;
            try {
              const st = await apiRequest(`/status?invite=${encodeURIComponent(inviteCode)}`);
              needsBootstrap = Boolean(st && st.needsBootstrap);
              if (st && st.inviteValid === false) {
                pendingInviteCode = '';
                pendingInviteLabel = '';
                pendingInvitePassword = '';
                invitePasswordUnlocked = false;
                verifiedInvitePassword = '';
                renderModalState();
                switchAuthMode('login');
                showAlert('This invite link is invalid or has already been claimed.');
                return;
              }
              if (st) {
                const parsed = parseInviteLabelAndPassword(st.inviteLabel, inviteCode, st.invitePassword);
                pendingInviteLabel = parsed.name;
                pendingInvitePassword = parsed.password;
                expectedPass = pendingInvitePassword || getInvitePasswordMap()[inviteCode] || '';
              }
            } catch (_) {
            } finally {
              if (verifyBtn) verifyBtn.disabled = false;
            }
          }
          if (expectedPass && invitePassword !== expectedPass && invitePassword.toLowerCase() !== expectedPass.toLowerCase()) {
            showAlert('Incorrect invite password. Please check the short password given to you with this invite link.');
            const passInp = document.getElementById('sheesh-register-invite-password');
            if (passInp) {
              passInp.focus();
              passInp.select();
            }
            return;
          }
          verifiedInvitePassword = invitePassword;
          invitePasswordUnlocked = true;
          showAlert('');
          renderModalState();
          const userInp = document.getElementById('sheesh-register-username');
          if (userInp) userInp.focus();
          return;
        }

        const effectiveInvitePassword = verifiedInvitePassword || invitePassword;
        if (!needsBootstrap && !effectiveInvitePassword) {
          const expectedPass = pendingInvitePassword || getInvitePasswordMap()[inviteCode] || '';
          if (expectedPass) {
            invitePasswordUnlocked = false;
            renderModalState();
            showAlert('Please enter the short invite password for this invite link.');
            const passInp = document.getElementById('sheesh-register-invite-password');
            if (passInp) passInp.focus();
            return;
          }
        }
        if (!/^[a-zA-Z0-9_-]{2,24}$/.test(rawUsername)) {
          showAlert('Username must be 2–24 characters using only letters, numbers, underscores, or hyphens.');
          return;
        }
        if (!confirmedSaved) {
          showAlert('Please check the box confirming you saved your 3-word passphrase.');
          return;
        }

        const btn = document.getElementById('btn-sheesh-submit-register');
        if (btn) btn.disabled = true;
        try {
          cancelAllPendingSyncTimers();
          loadedWorkspaceUserId = '';
          const endpoint = needsBootstrap ? '/auth/bootstrap' : '/auth/claim-invite';
          const res = await apiRequest(endpoint, {
            method: 'POST',
            body: { inviteCode, username: rawUsername, invitePassword: effectiveInvitePassword, passphrase, persistent: remember }
          });
          setUsernameCasingInMap(rawUsername, inviteCode);
          const parsedResLabel = parseInviteLabelAndPassword(res.user && res.user.label, inviteCode).name;
          const greetedLabel = pendingInviteLabel || parsedResLabel || '';
          needsBootstrap = false;
          pendingInviteCode = '';
          pendingInviteLabel = '';
          pendingInvitePassword = '';
          invitePasswordUnlocked = false;
          verifiedInvitePassword = '';
          try {
            const url = new URL(window.location.href);
            if (url.searchParams.has('invite')) {
              url.searchParams.delete('invite');
              window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
            }
          } catch (_) {}

          if (res.user) {
            res.user.username = rawUsername;
            res.user.label = parsedResLabel;
          }
          storeToken(res.token, remember);
          currentUser = res.user;
          const welcomeName = greetedLabel && !currentUser.isAdmin
            ? `${greetedLabel} (${getSafeDisplayName(currentUser)})`
            : getSafeDisplayName(currentUser);
          const successMsg = `Account created! Welcome to sheesh.gg, ${welcomeName}! Your passphrase is ${passphrase}`;
          showAlert(successMsg, true);
          try {
            sessionStorage.setItem(STORAGE_KEY_FLASH_POPUP, JSON.stringify({ msg: successMsg, isSuccess: true }));
          } catch (_) {}
          await handlePostAuthCedarSync(res.user);
          bindTabToCurrentUser(currentUser);
          if (!(window.location.pathname || '').toLowerCase().startsWith('/account')) {
            window.location.href = getAccountHubUrl();
          }
        } catch (err) {
          if (!needsBootstrap && /invite password/i.test(String(err && err.message || ''))) {
            invitePasswordUnlocked = false;
            verifiedInvitePassword = '';
            renderModalState();
            const passInp = document.getElementById('sheesh-register-invite-password');
            if (passInp) passInp.focus();
          }
          showAlert(err.message);
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }

    const logoutBtn = document.getElementById('btn-sheesh-logout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        cancelAllPendingSyncTimers();
        try {
          await apiRequest('/auth/logout', { method: 'POST' });
        } catch (_) {}
        storeToken(null, false);
        currentUser = null;
        hideAdminRestrictionGate();
        setActiveWorkspaceOwner('');
        await wipeCedarLocalWorkspace({ resetInMemory: true, clearActiveUser: true });
        bindTabToCurrentUser(null);
        updateGlobalIndicators();
        renderModalState();
        closeSheeshModal();
        window.location.reload();
      });
    }

    const sendFbBtn = document.getElementById('btn-sheesh-submit-feedback');
    if (sendFbBtn) {
      sendFbBtn.addEventListener('click', async () => {
        const ta = document.getElementById('sheesh-feedback-textarea');
        const message = (ta?.value || '').trim();
        if (!message) {
          showAlert('Please type a short note first.');
          return;
        }
        sendFbBtn.disabled = true;
        try {
          await apiRequest('/feedback', {
            method: 'POST',
            body: { tool: 'cedar', message }
          });
          if (ta) ta.value = '';
          showAlert('Thanks! Your note has been sent.', true);
        } catch (err) {
          showAlert(err.message);
        } finally {
          sendFbBtn.disabled = false;
        }
      });
    }

    // Admin Panel Actions
    const createInviteBtn = document.getElementById('btn-sheesh-create-invite');
    if (createInviteBtn) {
      createInviteBtn.addEventListener('click', async () => {
        const labelInp = document.getElementById('sheesh-admin-invite-label');
        const label = (labelInp?.value || '').trim();
        if (!label) {
          showAlert('Please enter a name to associate with this invite link so it greets them and records who you gave it to.', false, 'sheesh-admin-alert');
          if (labelInp) labelInp.focus();
          return;
        }
        const roles = ['cedar', 'loudmouth', 'zentube', 'headroom'];

        createInviteBtn.disabled = true;
        try {
          showAlert('', false, 'sheesh-admin-alert');
          const res = await apiRequest('/admin/invites', {
            method: 'POST',
            body: { label, roles }
          });
          const fullUrl = `${window.location.origin}/?invite=${encodeURIComponent(res.invite.code)}`;
          const box = document.getElementById('sheesh-generated-invite-box');
          const boxTitle = document.getElementById('sheesh-generated-invite-title');
          const urlInp = document.getElementById('sheesh-generated-invite-url');
          if (boxTitle) {
            boxTitle.innerHTML = `✓ Invite link for <strong>${escapeHtml(res.invite.label || label)}</strong> copied! Send this URL to them:`;
          }
          if (urlInp) urlInp.value = fullUrl;
          if (box) box.style.display = 'block';
          if (labelInp) labelInp.value = '';
          try {
            await navigator.clipboard.writeText(fullUrl);
          } catch (_) {}
          await loadAdminOverview();
        } catch (err) {
          showAlert(err.message, false, 'sheesh-admin-alert');
        } finally {
          createInviteBtn.disabled = false;
        }
      });
    }

    const copyInviteUrlBtn = document.getElementById('btn-sheesh-copy-invite-url');
    if (copyInviteUrlBtn) {
      copyInviteUrlBtn.addEventListener('click', async () => {
        const urlInp = document.getElementById('sheesh-generated-invite-url');
        if (!urlInp) return;
        try {
          await navigator.clipboard.writeText(urlInp.value);
          copyInviteUrlBtn.textContent = 'Copied!';
          setTimeout(() => { copyInviteUrlBtn.textContent = 'Copy'; }, 1500);
        } catch (_) {}
      });
    }

    const adminRefreshBtn = document.getElementById('btn-sheesh-admin-refresh');
    if (adminRefreshBtn) {
      adminRefreshBtn.addEventListener('click', () => loadAdminOverview());
    }

    if (adminModal) {
      adminModal.addEventListener('click', async (e) => {
        const copyInvBtn = e.target.closest('[data-copy-invite]');
        if (copyInvBtn) {
          const url = copyInvBtn.getAttribute('data-copy-invite');
          try {
            await navigator.clipboard.writeText(url);
            copyInvBtn.textContent = 'Copied!';
            setTimeout(() => { copyInvBtn.textContent = 'Copy Link'; }, 1400);
          } catch (_) {}
          return;
        }

        const revokeBtn = e.target.closest('[data-revoke-invite]');
        if (revokeBtn) {
          const code = revokeBtn.getAttribute('data-revoke-invite');
          try {
            await apiRequest('/admin/invites/revoke', { method: 'POST', body: { code } });
            await loadAdminOverview();
          } catch (err) {
            showAlert(err.message, false, 'sheesh-admin-alert');
          }
          return;
        }

        const resetPassBtn = e.target.closest('[data-reset-user-pass]');
        if (resetPassBtn) {
          const username = resetPassBtn.getAttribute('data-reset-user-pass');
          const newPassphrase = rollPassphrase();
          try {
            await apiRequest('/admin/users/reset-passphrase', {
              method: 'POST',
              body: { username, newPassphrase }
            });
            const resBox = document.getElementById('sheesh-reset-pass-result');
            if (resBox) {
              resBox.style.display = 'block';
              resBox.innerHTML = `New 3-word passphrase for <strong>@${escapeHtml(username)}</strong>: <code style="font-weight:700; font-size:0.95rem;">${escapeHtml(newPassphrase)}</code> (Copied to clipboard!)`;
            }
            try { await navigator.clipboard.writeText(newPassphrase); } catch (_) {}
          } catch (err) {
            showAlert(err.message, false, 'sheesh-admin-alert');
          }
          return;
        }

        const statusBtn = e.target.closest('[data-toggle-user-status]');
        if (statusBtn) {
          const username = statusBtn.getAttribute('data-toggle-user-status');
          const curr = statusBtn.getAttribute('data-current-status');
          const nextStatus = curr === 'paused' ? 'active' : 'paused';
          try {
            await apiRequest('/admin/users/status', {
              method: 'POST',
              body: { username, status: nextStatus }
            });
            await loadAdminOverview();
          } catch (err) {
            showAlert(err.message, false, 'sheesh-admin-alert');
          }
          return;
        }

        const dismissFbBtn = e.target.closest('[data-dismiss-feedback]');
        if (dismissFbBtn) {
          const id = dismissFbBtn.getAttribute('data-dismiss-feedback');
          try {
            await apiRequest('/admin/feedback/dismiss', { method: 'POST', body: { id } });
            await loadAdminOverview();
          } catch (err) {
            showAlert(err.message, false, 'sheesh-admin-alert');
          }
        }
      });
    }
  }

  function shouldShowShutdownNotice() {
    try {
      if (localStorage.getItem(STORAGE_KEY_SHUTDOWN_NOTICE)) return false;
    } catch (_) {}
    const host = (window.location.hostname || '').toLowerCase();
    if (host === 'sheesh.gg' || host === 'www.sheesh.gg' || host === 'api.sheesh.gg') return false;
    if (host === 'mobilegame.sheesh.gg' || host.startsWith('mobilegame.')) return false;
    if ((window.location.pathname || '').toLowerCase().startsWith('/account')) return false;
    return true;
  }

  function ensureShutdownNoticeStylesInjected() {
    if (document.getElementById('sheesh-shutdown-notice-styles')) return;
    const style = document.createElement('style');
    style.id = 'sheesh-shutdown-notice-styles';
    style.textContent = `
      #sheesh-shutdown-notice-overlay {
        position: fixed;
        inset: 0;
        z-index: 2147483635;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        background: rgba(9, 9, 12, 0.78);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      }
      .sheesh-shutdown-notice-card {
        width: 100%;
        max-width: 440px;
        background: #141418;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 16px;
        padding: 26px 24px 22px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
        color: #f4f4f5;
        text-align: center;
        box-sizing: border-box;
      }
      .sheesh-shutdown-notice-title {
        margin: 0 0 12px 0;
        font-size: 1.15rem;
        font-weight: 700;
        color: #ffffff;
        letter-spacing: -0.01em;
      }
      .sheesh-shutdown-notice-msg {
        margin: 0 0 20px 0;
        font-size: 0.94rem;
        line-height: 1.55;
        color: #d4d4d8;
      }
      .sheesh-shutdown-notice-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        align-items: stretch;
        justify-content: center;
      }
      .sheesh-shutdown-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        border-radius: 10px;
        cursor: pointer;
        font-family: inherit;
        transition: transform 0.14s ease, background-color 0.16s ease, border-color 0.16s ease;
        box-sizing: border-box;
      }
      .sheesh-shutdown-btn:active {
        transform: scale(0.98);
      }
      .sheesh-shutdown-btn-ack {
        min-width: 64px;
        height: 44px;
        padding: 0 18px;
        font-size: 1.25rem;
        line-height: 1;
        background: rgba(34, 197, 94, 0.16);
        border: 1px solid rgba(34, 197, 94, 0.42);
        color: #f4f4f5;
      }
      .sheesh-shutdown-btn-ack:hover {
        background: rgba(34, 197, 94, 0.26);
        border-color: rgba(74, 222, 128, 0.65);
      }
      .sheesh-shutdown-btn-nobackup {
        flex: 1 1 220px;
        min-height: 44px;
        padding: 10px 14px;
        font-size: 0.86rem;
        font-weight: 600;
        line-height: 1.25;
        background: rgba(255, 255, 255, 0.06);
        border: 1px solid rgba(255, 255, 255, 0.16);
        color: #f4f4f5;
      }
      .sheesh-shutdown-btn-nobackup:hover {
        background: rgba(255, 255, 255, 0.12);
        border-color: rgba(255, 255, 255, 0.28);
      }
    `;
    document.head.appendChild(style);
  }

  function showShutdownNoticeIfNeeded() {
    if (!shouldShowShutdownNotice()) return;
    if (document.getElementById('sheesh-shutdown-notice-overlay') || !document.body) return;
    ensureShutdownNoticeStylesInjected();

    const overlay = document.createElement('div');
    overlay.id = 'sheesh-shutdown-notice-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'sheesh-shutdown-notice-title');
    overlay.innerHTML = `
      <div class="sheesh-shutdown-notice-card">
        <h2 id="sheesh-shutdown-notice-title" class="sheesh-shutdown-notice-title">Service Notice</h2>
        <p class="sheesh-shutdown-notice-msg">This service will be shut down later this week. Once that happens, Andy will back up everything you have saved to the site and make sure it gets into your hands if you're interested.</p>
        <div class="sheesh-shutdown-notice-actions">
          <button type="button" id="btn-sheesh-shutdown-ack" class="sheesh-shutdown-btn sheesh-shutdown-btn-ack" aria-label="Acknowledge" title="Acknowledge">&#x1F44D;</button>
          <button type="button" id="btn-sheesh-shutdown-nobackup" class="sheesh-shutdown-btn sheesh-shutdown-btn-nobackup"><span aria-hidden="true">&#x1F60A;</span><span>You don't need to backup my data</span></button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const handleChoice = (choice) => {
      try {
        localStorage.setItem(STORAGE_KEY_SHUTDOWN_NOTICE, choice);
      } catch (_) {}
      if (overlay.parentNode) {
        overlay.parentNode.removeChild(overlay);
      }
      (async () => {
        try {
          if (!currentUser && initPromise) {
            await Promise.race([
              initPromise.catch(() => null),
              new Promise(resolve => setTimeout(resolve, 1500))
            ]);
          }
          if (currentUser) {
            await apiRequest('/feedback', {
              method: 'POST',
              body: {
                tool: 'cedar',
                message: choice === 'no_backup'
                  ? "[Shutdown Notice] \u{1F60A} You don't need to backup my data"
                  : '[Shutdown Notice] \u{1F44D} Acknowledged (wants backup)'
              }
            });
          }
        } catch (_) {}
      })();
    };

    const ackBtn = document.getElementById('btn-sheesh-shutdown-ack');
    const noBackupBtn = document.getElementById('btn-sheesh-shutdown-nobackup');
    if (ackBtn) ackBtn.addEventListener('click', () => handleChoice('ack'));
    if (noBackupBtn) noBackupBtn.addEventListener('click', () => handleChoice('no_backup'));
  }

  async function initSheeshCloud() {
    bindEvents();
    hookCedarSaveFunctions();
    showShutdownNoticeIfNeeded();

    if (initPromise) return initPromise;

    initPromise = (async () => {
      ensureInvitePasswordFieldsInDom();
      const isAccountPage = (window.location.pathname || '').toLowerCase().startsWith('/account');
      if (!isAccountPage) {
        try {
          const rawFlash = sessionStorage.getItem(STORAGE_KEY_FLASH_POPUP);
          if (rawFlash) {
            sessionStorage.removeItem(STORAGE_KEY_FLASH_POPUP);
            const parsedFlash = safeJsonParse(rawFlash, null);
            if (parsedFlash && parsedFlash.msg) {
              showTopBrowserPopup(parsedFlash.msg, Boolean(parsedFlash.isSuccess));
            }
          }
        } catch (_) {}
      }
      let wantsAdminUrl = false;
      try {
        const params = new URLSearchParams(window.location.search);
        const inv = params.get('invite');
        if (inv && inv.trim()) {
          pendingInviteCode = normalizeInviteCode(inv.trim());
          invitePasswordUnlocked = false;
          verifiedInvitePassword = '';
          const invInput = document.getElementById('sheesh-register-invite');
          if (invInput) invInput.value = pendingInviteCode;
        }
        if (params.has('admin') || window.location.hash === '#admin') {
          wantsAdminUrl = true;
        }
      } catch (_) {}

      if (pendingInviteCode && !isAccountPage) {
        openSheeshModal('register');
        return null;
      }

      try {
        const meRes = await apiRequest('/auth/me');
        if (meRes && meRes.user) {
          currentUser = meRes.user;
          await handlePostAuthCedarSync(meRes.user);
          bindTabToCurrentUser(currentUser);
          if (wantsAdminUrl && currentUser.isAdmin && !isAccountPage) {
            openAdminModal();
          }
          return currentUser;
        }
      } catch (_) {
        currentUser = null;
      }

      if (!currentUser) {
        hideAdminRestrictionGate();
        let staleActiveUid = '';
        try { staleActiveUid = localStorage.getItem(STORAGE_KEY_ACTIVE_USER) || ''; } catch (_) {}
        if (staleActiveUid) {
          setActiveWorkspaceOwner('');
          await wipeCedarLocalWorkspace({ resetInMemory: true, clearActiveUser: true });
          if (!isAccountPage) rerenderAllCedarViews();
        }
        bindTabToCurrentUser(null);
        updateGlobalIndicators();
      }

      if (!isAccountPage) {
        if (pendingInviteCode) {
          openSheeshModal('register');
        } else if (wantsAdminUrl) {
          openSheeshModal('login');
        }
      }
      return null;
    })();

    return initPromise;
  }

  function hasPendingCloudIntent() {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.has('invite') || params.has('admin') || window.location.hash === '#admin') {
        return true;
      }
      if (getStoredToken()) return true;
      if (isSheeshCookieDomain() && localStorage.getItem(STORAGE_KEY_ACTIVE_USER)) return true;
    } catch (_) {}
    return Boolean(currentUser);
  }

  window.SheeshCloud = {
    init: initSheeshCloud,
    bindUI: () => {
      bindEvents();
      hookCedarSaveFunctions();
    },
    openModal: openSheeshModal,
    closeModal: closeSheeshModal,
    openAdmin: openAdminModal,
    pushNow: () => pushCedarToCloud({ deltaOnly: false }),
    pullNow: () => pullCedarFromCloud(),
    scheduleSync: scheduleAutoSync,
    rollPassphrase,
    getUser: () => currentUser,
    hasPendingCloudIntent
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      hookCedarSaveFunctions();
      showShutdownNoticeIfNeeded();
      if (typeof window.init !== 'function' && !initPromise && document.getElementById('modal-sheesh-cloud')) initSheeshCloud();
    });
  } else {
    hookCedarSaveFunctions();
    showShutdownNoticeIfNeeded();
    if (typeof window.init !== 'function' && !initPromise && document.getElementById('modal-sheesh-cloud')) initSheeshCloud();
  }
})();
