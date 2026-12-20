/**
 * Cedar Preview — Router, Navigation, URL Sync & App Lifecycle
 */
(function () {
  'use strict';
  window.CedarPreview = window.CedarPreview || window.OutpostPreview || {};
  window.OutpostPreview = window.CedarPreview;

  let lastRenderedFingerprint = '';

  const getConfig = () => window.projectConfig || {};
  const getDrafts = () => window.drafts || [];

  function getSiteTitle() {
    const cfg = getConfig();
    const brand = (cfg.design && cfg.design.branding) || {};
    return brand.siteTitle || cfg.name || cfg.domain || 'Cedar';
  }

  function getSiteTagline() {
    const cfg = getConfig();
    const brand = (cfg.design && cfg.design.branding) || {};
    return (brand.tagline !== undefined && brand.tagline !== null) ? brand.tagline : (cfg.subtitle || '');
  }

  function parseQueryParams(queryString) {
    const params = {};
    if (!queryString) return params;
    const cleanQuery = queryString.startsWith('?') ? queryString.slice(1) : queryString;
    cleanQuery.split('&').forEach(part => {
      if (!part) return;
      const [key, val] = part.split('=');
      params[decodeURIComponent(key)] = val !== undefined ? decodeURIComponent(val) : true;
    });
    return params;
  }

  /**
   * Parse any hash or clean URL into a normalized route object.
   * Handles both #/... and #... styles, query strings, and clean pathnames.
   */
  
    function isLocalPreviewServer() {
      const h = (window.location && window.location.hostname) || '';
      return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
    }
    function isPreviewSubpathMode() {
      if (window.__CEDAR_PRODUCTION__ || window.__CEDAR_STATIC_DATA__) return false;
      const p = (window.location && window.location.pathname) || '';
      return p === '/preview.html' || p.endsWith('/preview.html') || p.includes('/preview.html/');
    }
    let _cachedProdBasePrefix = null;
    function getProductionBasePrefix() {
      if (_cachedProdBasePrefix !== null) return _cachedProdBasePrefix;
      try {
        const pathname = (window.location && window.location.pathname) || '';
        const scripts = document.querySelectorAll('script[src]');
        for (let i = 0; i < scripts.length; i++) {
          const rawSrc = scripts[i].getAttribute('src') || '';
          if (rawSrc.includes('site-data.js')) {
            if (rawSrc.startsWith('./') && (pathname === '/blog' || pathname === '/blog/')) {
              _cachedProdBasePrefix = '/blog';
              return _cachedProdBasePrefix;
            }
            if (scripts[i].src) {
              const u = new URL(scripts[i].src, window.location.origin);
              const idx = u.pathname.indexOf('/site-data.js');
              if (idx !== -1) {
                _cachedProdBasePrefix = u.pathname.slice(0, idx).replace(/\/+$/, '');
                return _cachedProdBasePrefix;
              }
            }
          }
        }
        const baseEl = document.querySelector('base[href]');
        if (baseEl && baseEl.href) {
          const bu = new URL(baseEl.href, window.location.origin);
          _cachedProdBasePrefix = bu.pathname.replace(/\/+$/, '');
          return _cachedProdBasePrefix;
        }
      } catch (_) {}
      _cachedProdBasePrefix = '';
      return _cachedProdBasePrefix;
    }
    if (window.__CEDAR_PRODUCTION__ || window.__CEDAR_STATIC_DATA__) {
      getProductionBasePrefix();
    }
    function getSiteBasePrefix() {
      if (isPreviewSubpathMode()) {
        const p = (window.location && window.location.pathname) || '';
        const idx = p.indexOf('/preview.html');
        return idx !== -1 ? p.slice(0, idx + '/preview.html'.length) : '/preview.html';
      }
      if (window.__CEDAR_PRODUCTION__ || window.__CEDAR_STATIC_DATA__) {
        return getProductionBasePrefix();
      }
      return '';
    }
    window.isPreviewSubpathMode = isPreviewSubpathMode;
    window.getSiteBasePrefix = getSiteBasePrefix;

    function toPreviewUrl(canonical) {
      const prefix = getSiteBasePrefix();
      const isProdSubpath = !isPreviewSubpathMode() && Boolean(prefix);
      const useHashForStaticPreview = isPreviewSubpathMode() && !isLocalPreviewServer();
      let clean = (canonical || '').trim();
      if (!clean || clean === '#' || clean === '#/' || clean === '/' || clean === '/preview.html' || clean === '/preview.html/' || clean === prefix || clean === prefix + '/') {
        if (useHashForStaticPreview) return prefix + '#/';
        if (isProdSubpath) return prefix + '/';
        return prefix || '/';
      }
      clean = clean.replace(/^#\/?/, '/');
      if (prefix && clean.startsWith(prefix + '/')) {
        clean = clean.slice(prefix.length);
      } else if (clean.startsWith('/preview.html/')) {
        clean = clean.slice('/preview.html'.length);
      } else if (clean === '/preview.html' || (prefix && clean === prefix)) {
        if (useHashForStaticPreview) return prefix + '#/';
        if (isProdSubpath) return prefix + '/';
        return prefix || '/';
      }
      if (!clean.startsWith('/')) clean = '/' + clean;
      if (useHashForStaticPreview) {
        return prefix + '#' + clean;
      }
      return prefix ? (prefix + clean) : clean;
    }
    window.toPreviewUrl = toPreviewUrl;

    function buildPostUrl(draft) {
      const prefix = getSiteBasePrefix();
      if (!draft) return prefix || '/';
      if (draft.isRedirect && (draft.redirectUrl || draft.url)) {
        return draft.redirectUrl || draft.url;
      }
      let slug = draft.slug || draft.id;
      if (!slug) return prefix || '/';
      if (draft.type === 'page') {
        return (prefix || '') + '/' + encodeURIComponent(slug);
      } else {
        return (prefix || '') + '/p/' + encodeURIComponent(slug) + '/';
      }
    }
    window.buildPostUrl = buildPostUrl;

    function findCategoryBySlug(slugOrName) {
      if (!slugOrName) return null;
      const cleanTarget = slugOrName.toLowerCase().trim().replace(/\s+/g, '-');
      if (cleanTarget === 'uncategorized') return 'uncategorized';
      const allCats = new Set(['uncategorized']);
      (getConfig().categories || []).forEach(c => {
        const val = (typeof c === 'object' ? (c.name || c.title || '') : String(c)).trim();
        if (val) allCats.add(val);
      });
      (getDrafts() || []).forEach(d => {
        if (!d) return;
        if (d.isCategoryAggregate || String(d.id || '').startsWith('page_cat_')) {
          const cat = String(d.categoryAggregate || d.title || '').trim();
          if (cat) allCats.add(cat);
        }
        if (d.status === 'published' && !d.hidden && !d.retired) {
          if (d.tag) allCats.add(d.tag.trim());
          if (Array.isArray(d.categories)) d.categories.forEach(c => c && allCats.add(String(c).trim()));
        }
      });
      for (const cat of allCats) {
        if (cat.toLowerCase().trim().replace(/\s+/g, '-') === cleanTarget || cat.toLowerCase().trim() === cleanTarget) {
          return cat;
        }
      }
      return null;
    }
    window.findCategoryBySlug = findCategoryBySlug;

    function isAllPostsDisabled() {
      const cfg = (typeof getConfig === 'function') ? getConfig() : (window.projectConfig || {});
      if (cfg && (cfg.allDisabled === true || cfg.allEnabled === false)) return true;
      try {
        if (localStorage.getItem('cedar_all_disabled') === 'true') return true;
      } catch (_) {}
      const draftsList = (typeof getDrafts === 'function' ? getDrafts() : window.drafts) || [];
      const allPage = draftsList.find(d => d && (d.id === 'page_all' || d.slug === 'all' || String(d.title || '').trim().toLowerCase() === 'all'));
      if (allPage) {
        if (typeof window.isPageHidden === 'function' && window.isPageHidden(allPage)) return true;
        if (allPage.hidden === true || allPage.retired === true || allPage.status === 'draft') return true;
      }
      return false;
    }
    window.isAllPostsDisabled = isAllPostsDisabled;

    function buildCategoryUrl(category, page = 1) {
      const prefix = getSiteBasePrefix();
      if (!category || category === 'ALL') {
        if (isAllPostsDisabled()) return (prefix || '') + '/';
        return (prefix || '') + '/blog';
      }
      const catSlug = encodeURIComponent(category.toLowerCase().trim().replace(/\s+/g, '-'));
      if (page > 1) {
        return `${prefix}/${catSlug}/${page}`;
      }
      return `${prefix}/${catSlug}`;
    }
    window.buildCategoryUrl = buildCategoryUrl;

    function resolveAssetUrl(url) {
      if (!url) return '';
      if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:') || url.startsWith('blob:')) return url;
      const prodPrefix = (window.__CEDAR_PRODUCTION__ || window.__CEDAR_STATIC_DATA__) ? getProductionBasePrefix() : '';
      let clean = url.startsWith('/') ? url : '/' + url;
      if (prodPrefix && clean !== prodPrefix && !clean.startsWith(prodPrefix + '/')) {
        return prodPrefix + clean;
      }
      return clean;
    }
    window.resolveAssetUrl = resolveAssetUrl;

    function parseRoute() {
      let rawHash = window.location.hash || '';
      let pathname = window.location.pathname || '';

      // If no hash, inspect pathname for clean preview or production URLs (e.g. /preview.html/about, /about/, /category/slug/)
      if (!rawHash || rawHash === '#' || rawHash === '#/') {
        const activeBlogPath = (typeof window.resolveProjectBlogPath === 'function') ? window.resolveProjectBlogPath() : '';
        let cleanP = pathname.replace(/^.*\/preview\.html(?:\/|$)/i, '/').replace(/\/index\.html(?:\/|$)/i, '/');
        const prodPrefix = (window.__CEDAR_PRODUCTION__ || window.__CEDAR_STATIC_DATA__) ? getProductionBasePrefix() : '';
        if (prodPrefix && (cleanP === prodPrefix || cleanP.startsWith(prodPrefix + '/'))) {
          cleanP = cleanP.slice(prodPrefix.length) || '/';
        }
        if (activeBlogPath && activeBlogPath !== 'blog' && cleanP.startsWith('/' + activeBlogPath)) {
          cleanP = cleanP.slice(activeBlogPath.length + 1);
        }
        if (cleanP.startsWith('/preview/')) cleanP = cleanP.slice(8);
        else if (cleanP === '/preview') cleanP = '';
        if (cleanP.startsWith('/')) cleanP = cleanP.slice(1);
        if (cleanP) {
          rawHash = '#' + cleanP;
        }
      }

      let h = (rawHash || '').trim();
    if (h.startsWith('#')) h = h.slice(1);
    if (h.startsWith('/')) h = h.slice(1);

    // Extract query string
    let queryString = '';
    if (h.includes('?')) {
      const qIdx = h.indexOf('?');
      queryString = h.slice(qIdx + 1);
      h = h.slice(0, qIdx);
    }
    const query = parseQueryParams(queryString);

    // Home routes
    if (!h || h === 'home' || h === '/' || h === 'index.html') {
      return { view: 'home', canonicalHash: '#/' };
    }

    // Backend #write/:slug or #write?post=... or #write?page=... or #write?id=...
    if (h === 'write' || h.startsWith('write/')) {
      const parts = h.split('/');
      const slugOrId = parts[1] || query.post || query.page || query.id;
      if (slugOrId) {
        const found = getDrafts().find(d => d.id === slugOrId || d.slug === slugOrId);
        if (found && (found.isCategoryAggregate || String(found.id || '').startsWith('page_cat_'))) {
          const catName = found.categoryAggregate || found.title || found.slug;
          const catSlug = encodeURIComponent((found.slug || slugOrId).toLowerCase().replace(/\s+/g, '-'));
          return { view: 'posts', page: 1, category: catName, canonicalHash: `#/${catSlug}` };
        }
        const slug = (found && found.slug) ? found.slug : slugOrId;
        const type = (found && found.type === 'page') ? 'page' : 'post';
        return { view: 'reader', type: type, slug: slug, canonicalHash: `#/${encodeURIComponent(slug)}` };
      }
      return { view: 'home', canonicalHash: '#/' };
    }

    const segments = h.split('/').map(s => decodeURIComponent(s).trim()).filter(Boolean);
    const rootToken = (segments[0] || '').toLowerCase();

    // 0. Secret About Cedar Page
    if (rootToken === 'about-cedar') {
      return { view: 'reader', type: 'page', slug: 'about-cedar', canonicalHash: '#/about-cedar' };
    }

    // 1. Primary Blog Route: /blog (archive) or /blog/:slug (reader) or /blog/page/:num
    if (rootToken === 'blog') {
      if (segments.length === 1) {
        let page = 1;
        if (query.page) page = parseInt(query.page, 10) || 1;
        const category = query.category || query.cat || null;
        if (category) {
          const matchedCat = findCategoryBySlug(category) || category;
          const catSlug = encodeURIComponent(matchedCat.toLowerCase().replace(/\s+/g, '-'));
          const canonical = page > 1 ? `#/${catSlug}/${page}` : `#/${catSlug}`;
          return { view: 'posts', page: page, category: matchedCat, canonicalHash: canonical };
        }
        if (isAllPostsDisabled()) {
          return { view: 'home', canonicalHash: '#/' };
        }
        let canonical = page > 1 ? `#/blog?page=${page}` : '#/blog';
        return { view: 'posts', page: page, category: null, canonicalHash: canonical };
      }
      if (segments[1] === 'page' && segments[2]) {
        const page = parseInt(segments[2], 10) || 1;
        const cat = query.category || query.cat || null;
        if (!cat && isAllPostsDisabled()) {
          return { view: 'home', canonicalHash: '#/' };
        }
        return { view: 'posts', page: page, category: cat, canonicalHash: page > 1 ? `#/blog?page=${page}` : '#/blog' };
      }
      const slug = segments.slice(1).join('/');
      const draft = getDrafts().find(d => d.slug === slug || d.id === slug);
      const itemType = (draft && draft.type === 'page') ? 'page' : 'post';
      return { view: 'reader', type: itemType, slug: slug, canonicalHash: `#/${encodeURIComponent(slug)}` };
    }

    // 2. All Posts Archive: /posts or /all
    if ((rootToken === 'posts' || rootToken === 'all') && segments.length === 1) {
      let page = 1;
      if (query.page) page = parseInt(query.page, 10) || 1;
      const category = query.category || query.cat || null;
      if (!category && isAllPostsDisabled()) {
        return { view: 'home', canonicalHash: '#/' };
      }
      let canonical = '#/blog';
      const qParts = [];
      if (category) qParts.push(`category=${encodeURIComponent(category)}`);
      if (page > 1) qParts.push(`page=${page}`);
      if (qParts.length > 0) canonical += '?' + qParts.join('&');
      return { view: 'posts', page: page, category: category, canonicalHash: canonical };
    }
    if ((rootToken === 'posts' || rootToken === 'all') && segments[1] === 'page' && segments[2]) {
      const page = parseInt(segments[2], 10) || 1;
      const cat = query.category || query.cat || null;
      if (!cat && isAllPostsDisabled()) {
        return { view: 'home', canonicalHash: '#/' };
      }
      return { view: 'posts', page: page, category: cat, canonicalHash: page > 1 ? `#/blog?page=${page}` : '#/blog' };
    }

    // 3. Single Post Reader: /p/:slug (and legacy /posts/:slug or /post/:slug)
    if ((rootToken === 'p' || rootToken === 'posts' || rootToken === 'post') && segments.length >= 2) {
      const slug = segments.slice(1).join('/');
      return { view: 'reader', type: 'post', slug: slug, canonicalHash: `#/p/${encodeURIComponent(slug)}/` };
    }

    // 4. Legacy Static Pages: /pages/:slug or /page/:slug
    if ((rootToken === 'pages' || rootToken === 'page') && segments.length >= 2) {
      const slug = segments.slice(1).join('/');
      if (slug.toLowerCase() === 'posts' || slug.toLowerCase() === 'blog' || slug.toLowerCase() === 'all') {
        if (isAllPostsDisabled()) {
          return { view: 'home', canonicalHash: '#/' };
        }
        return { view: 'posts', page: 1, canonicalHash: '#/blog' };
      }
      const directDraft = getDrafts().find(d => d.slug === slug || d.id === slug);
      if (directDraft && (directDraft.isCategoryAggregate || String(directDraft.id || '').startsWith('page_cat_'))) {
        const catName = directDraft.categoryAggregate || directDraft.title || slug;
        const catSlug = encodeURIComponent((directDraft.slug || slug).toLowerCase().replace(/\s+/g, '-'));
        return { view: 'posts', page: 1, category: catName, canonicalHash: `#/${catSlug}` };
      }
      return { view: 'reader', type: 'page', slug: slug, canonicalHash: `#/${encodeURIComponent(slug)}` };
    }

    // 5. Legacy notes routes redirect to posts
    if (rootToken === 'notes' || rootToken === 'note') {
      return { view: 'posts', page: 1, canonicalHash: '#/blog' };
    }

    // 6. Author Profile: /author/:name or /authors/:name
    if ((rootToken === 'author' || rootToken === 'authors') && segments.length >= 2) {
      let authorName = segments[1];
      let tab = query.tab || 'articles';
      if (segments.length >= 3 && ['articles', 'notes', 'all', 'posts'].includes(segments[2].toLowerCase())) {
        tab = segments[2].toLowerCase() === 'posts' ? 'articles' : segments[2].toLowerCase();
      }
      let canonical = `#/author/${encodeURIComponent(authorName)}`;
      if (tab && tab !== 'articles') canonical += `?tab=${encodeURIComponent(tab)}`;
      return { view: 'author', name: authorName, tab: tab, canonicalHash: canonical };
    }

    function findCategoryPageDraft(catName) {
      if (!catName) return null;
      const targetLower = String(catName).trim().toLowerCase();
      const targetSlug = targetLower.replace(/\s+/g, '-');
      return getDrafts().find(d => {
        if (!d || d.type !== 'page') return false;
        const agg = (d.categoryAggregate || '').trim().toLowerCase();
        const title = (d.title || '').trim().toLowerCase();
        const slug = (d.slug || '').trim().toLowerCase().replace(/^pages\//, '');
        return agg === targetLower || title === targetLower || slug === targetSlug;
      }) || null;
    }

    // 7. Category Archive: /category/:name or /categories/:name (with optional page number)
    if ((rootToken === 'category' || rootToken === 'categories') && segments.length >= 2) {
      const cat = findCategoryBySlug(segments[1]) || segments[1];
      if (typeof window.isCategoryPageHidden === 'function' && window.isCategoryPageHidden(cat)) {
        return { view: 'home', canonicalHash: '#/' };
      }
      const catSlug = encodeURIComponent(cat.toLowerCase().replace(/\s+/g, '-'));
      let page = 1;
      if (segments.length >= 3 && /^\d+$/.test(segments[2])) {
        page = parseInt(segments[2], 10) || 1;
      } else if (query.page) {
        page = parseInt(query.page, 10) || 1;
      }
      const canonical = page > 1 ? `#/${catSlug}/${page}` : `#/${catSlug}`;
      return { view: 'posts', page: page, category: cat, canonicalHash: canonical };
    }

    // 8. Direct Category Route: /:category or /:category/:page or /:category/:slug
    const matchedCategory = findCategoryBySlug(segments[0]);
    if (matchedCategory) {
      const catSlug = encodeURIComponent(matchedCategory.toLowerCase().replace(/\s+/g, '-'));
      // Page 1: /category or /category/
      if (segments.length === 1) {
        if (typeof window.isCategoryPageHidden === 'function' && window.isCategoryPageHidden(matchedCategory)) {
          return { view: 'home', canonicalHash: '#/' };
        }
        let page = 1;
        if (query.page) page = parseInt(query.page, 10) || 1;
        const canonical = page > 1 ? `#/${catSlug}/${page}` : `#/${catSlug}`;
        return { view: 'posts', page: page, category: matchedCategory, canonicalHash: canonical };
      }
      // Page N: /category/2 or /category/2/
      if (segments.length === 2 && /^\d+$/.test(segments[1])) {
        if (typeof window.isCategoryPageHidden === 'function' && window.isCategoryPageHidden(matchedCategory)) {
          return { view: 'home', canonicalHash: '#/' };
        }
        const page = parseInt(segments[1], 10) || 1;
        const canonical = page > 1 ? `#/${catSlug}/${page}` : `#/${catSlug}`;
        return { view: 'posts', page: page, category: matchedCategory, canonicalHash: canonical };
      }
      // Single post under category: /category/post-slug/
      if (segments.length >= 2) {
        const targetSlug = segments[segments.length - 1];
        const draft = getDrafts().find(d => d.slug === targetSlug || d.id === targetSlug);
        if (draft) {
          return { view: 'reader', type: draft.type || 'post', slug: draft.slug || draft.id, canonicalHash: buildPostUrl(draft) };
        }
      }
    }

    // Fallback: /:categoryName/:pageNum where category wasn't statically indexed
    if (segments.length === 2 && /^\d+$/.test(segments[1])) {
      const rawCat = segments[0];
      const page = parseInt(segments[1], 10) || 1;
      const catSlug = encodeURIComponent(rawCat.toLowerCase().replace(/\s+/g, '-'));
      const canonical = page > 1 ? `#/${catSlug}/${page}` : `#/${catSlug}`;
      return { view: 'posts', page: page, category: rawCat, canonicalHash: canonical };
    }

    // Fallback: check if slug matches a post or page directly
    const segmentsForFallback = h.replace(/\/$/, '').split('/');
    const lastSegment = segmentsForFallback[segmentsForFallback.length - 1];
    const directDraft = getDrafts().find(d => d.slug === lastSegment || d.id === lastSegment);

    if (directDraft) {
      if (directDraft.isRedirect && (directDraft.redirectUrl || directDraft.url)) {
        const dest = directDraft.redirectUrl || directDraft.url;
        window.location.href = dest;
        return { view: 'home', canonicalHash: '#/' };
      }
      if (directDraft.isCategoryAggregate || String(directDraft.id || '').startsWith('page_cat_')) {
        const catName = directDraft.categoryAggregate || directDraft.title || lastSegment;
        const catSlug = encodeURIComponent((directDraft.slug || lastSegment).toLowerCase().replace(/\s+/g, '-'));
        return { view: 'posts', page: 1, category: catName, canonicalHash: `#/${catSlug}` };
      }
      return { view: 'reader', type: directDraft.type || 'post', slug: directDraft.slug || directDraft.id, canonicalHash: buildPostUrl(directDraft) };
    }

    return { view: 'home', canonicalHash: '#/' };
  }

  function notifyParentNavigated(canonicalHash, pageTitle, route) {
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({
          type: 'CEDAR_PREVIEW_NAVIGATED',
          hash: canonicalHash,
          title: pageTitle,
          route: route
        }, '*');
      } catch (e) {}
    }
  }

  function updatePageTitle(titleStr) {
    const titleEl = document.getElementById('page-title');
    if (titleEl) titleEl.textContent = titleStr;
    document.title = titleStr;
  }

  function maybeRenderApp() {
    const currentHash = getWorkspaceFingerprint();
    if (currentHash === lastRenderedFingerprint) {
      return false; // No change: DO NOT touch DOM, completely eliminates flickering
    }
    lastRenderedFingerprint = currentHash;
    renderApp({ preserveScroll: true });
    return true;
  }

  function rememberNonPostRoute(canonicalHash) {
    if (!canonicalHash) return;
    const norm = String(canonicalHash).trim();
    if (!norm || norm.startsWith('#/p/') || norm.startsWith('#/post/') || norm.startsWith('#/posts/')) return;
    if ((norm === '#/blog' || norm === '#/posts' || norm === '#/all') && isAllPostsDisabled()) return;
    window.__lastPreviewListRoute = norm;
    try {
      sessionStorage.setItem('cedar_last_list_route', norm);
    } catch (_) {}
  }

  function sanitizeBackRoute(candidate) {
    if (!candidate) return '';
    let c = String(candidate).trim();
    if (!c) return '';
    if (!c.startsWith('#') && !c.startsWith('/')) c = '#/' + c;
    const norm = c.replace(/^#\/?/, '').replace(/^\/+|\/+$/g, '').toLowerCase();
    if (norm.startsWith('p/') || norm.startsWith('post/')) return '';
    if ((norm === 'blog' || norm === 'posts' || norm === 'all' || norm.startsWith('blog?') || norm.startsWith('posts?') || norm.startsWith('all?')) && isAllPostsDisabled()) {
      return '#/';
    }
    return c.startsWith('#') ? c : ('#/' + c.replace(/^\/+/, ''));
  }

  function getReaderBackTarget() {
    const fromMem = sanitizeBackRoute(window.__lastPreviewListRoute);
    if (fromMem) return fromMem;
    try {
      const fromSession = sanitizeBackRoute(sessionStorage.getItem('cedar_last_list_route'));
      if (fromSession) return fromSession;
    } catch (_) {}
    try {
      if (document.referrer) {
        const refUrl = new URL(document.referrer, window.location.origin);
        if (refUrl.origin === window.location.origin) {
          const refHash = (refUrl.hash || '').trim();
          if (refHash && refHash !== '#') {
            const cleanRefHash = sanitizeBackRoute(refHash);
            if (cleanRefHash) return cleanRefHash;
          }
          let refPath = refUrl.pathname.replace(/^.*\/preview\.html(?:\/|$)/i, '/').replace(/\/index\.html(?:\/|$)/i, '/');
          const prodPrefix = (window.__CEDAR_PRODUCTION__ || window.__CEDAR_STATIC_DATA__) ? getProductionBasePrefix() : '';
          if (prodPrefix && (refPath === prodPrefix || refPath.startsWith(prodPrefix + '/'))) {
            refPath = refPath.slice(prodPrefix.length) || '/';
          }
          const cleanRefPath = sanitizeBackRoute(refPath === '/' ? '#/' : ('#/' + refPath.replace(/^\/+/, '')));
          if (cleanRefPath) return cleanRefPath;
        }
      }
    } catch (_) {}
    return isAllPostsDisabled() ? '#/' : '#/blog';
  }
  window.getReaderBackTarget = getReaderBackTarget;

  function navigateBackFromReader() {
    if (window.__hasInAppNavigated && window.history.length > 1) {
      window.history.back();
      return;
    }
    navigateTo(getReaderBackTarget());
  }
  window.navigateBackFromReader = navigateBackFromReader;

  function route(options = {}) {
    const r = parseRoute();
    const siteTitle = getSiteTitle();
    const tagline = getSiteTagline();
    const header = document.querySelector('.site-header');
    if (header) {
      header.classList.remove('header-hidden');
      header.style.transform = '';
    }

    if (r.canonicalHash) {
      try {
        let cleanUrl = toPreviewUrl(r.canonicalHash);
        const currentUrl = cleanUrl.includes('#')
          ? (window.location.pathname + window.location.search + window.location.hash)
          : (window.location.pathname + window.location.search);
        if (currentUrl !== cleanUrl) {
          const rawPath = window.location.pathname.replace(/^.*\/preview\.html(?:\/|$)/i, '/').replace(/^\/+|\/+$/g, '');
          const rawHash = (window.location.hash || '').replace(/^#\/?/, '').trim();
          const hasRequestedSubroute = Boolean(rawPath || rawHash);
          if (r.canonicalHash === '#/' && hasRequestedSubroute && !window.__hasSyncedWithServer) {
            // Do not wipe URL to home while initial server sync is pending
          } else {
            history.replaceState(null, '', cleanUrl);
          }
        }
      } catch (e) {
        if (window.location.hash !== r.canonicalHash) {
          window.location.hash = r.canonicalHash;
        }
      }
    }

    if (r.view !== 'reader') {
      const popoutOverlay = document.getElementById('cedar-image-popout-overlay');
      if (popoutOverlay && popoutOverlay.classList.contains('is-open')) {
        if (typeof window.closeBlogImagePopout === 'function') {
          window.closeBlogImagePopout({ skipHistoryBack: true });
        } else {
          popoutOverlay.classList.remove('is-open');
        }
      }
    }

    if (r.view === 'posts') {
      rememberNonPostRoute(r.canonicalHash);
      let pageTitle = `All Posts — ${siteTitle}`;
      if (r.category && r.category !== 'ALL') {
        pageTitle = `${r.category} Articles — ${siteTitle}`;
      }
      updatePageTitle(pageTitle);
      renderAllPosts(r.page || 1, r.category || null, options);
      notifyParentNavigated(r.canonicalHash, pageTitle, r);
    } else if (r.view === 'reader') {
      if (r.type === 'page') {
        rememberNonPostRoute(r.canonicalHash);
      }
      const renderedItem = renderReader(r.type || 'post', r.slug, r.page || 1, options);
      const isLinks = renderedItem && (renderedItem.id === 'page_links' || renderedItem.slug === 'links' || r.slug === 'links');
      const itemTitle = isLinks
        ? ((renderedItem && renderedItem.title) || 'Links')
        : ((renderedItem && renderedItem.title) || 'Article');
      let pageTitle = `${itemTitle} — ${siteTitle}`;
      updatePageTitle(pageTitle);
      notifyParentNavigated(r.canonicalHash, pageTitle, r);
    } else if (r.view === 'author') {
      rememberNonPostRoute(r.canonicalHash);
      const pageTitle = `${r.name} — ${siteTitle}`;
      updatePageTitle(pageTitle);
      if (typeof renderAuthorProfile === 'function') renderAuthorProfile(r.name, r.tab || 'articles', options);
      notifyParentNavigated(r.canonicalHash, pageTitle, r);
    } else {
      rememberNonPostRoute(r.canonicalHash || '#/');
      const pageTitle = `Home — ${siteTitle}`;
      updatePageTitle(pageTitle);
      renderHome(options);
      notifyParentNavigated(r.canonicalHash, pageTitle, r);
    }
  }

  function navigateTo(targetRoute, options = {}) {
    window.__hasInAppNavigated = true;
    let clean = (targetRoute || '').trim();
    let previewUrl = toPreviewUrl(clean);
    const searchModal = document.getElementById('search-modal');
    const hadSearchHistory = Boolean(window.__cedarSearchHistoryPushed || (window.history && window.history.state && window.history.state.__cedarSearchModal));
    if (searchModal && searchModal.style.display === 'flex') {
      searchModal.style.display = 'none';
      const searchInput = document.getElementById('search-modal-input');
      if (searchInput) searchInput.blur();
    }
    window.__cedarSearchHistoryPushed = false;

    const popoutOverlay = document.getElementById('cedar-image-popout-overlay');
    const hadPopoutHistory = Boolean(window.__cedarImagePopoutHistoryPushed || (window.history && window.history.state && window.history.state.__cedarImagePopout));
    if (popoutOverlay && popoutOverlay.classList.contains('is-open')) {
      if (typeof window.closeBlogImagePopout === 'function') {
        window.closeBlogImagePopout({ skipHistoryBack: true });
      } else {
        popoutOverlay.classList.remove('is-open');
      }
    }
    window.__cedarImagePopoutHistoryPushed = false;

    if (options.replace || hadSearchHistory || hadPopoutHistory) {
      try {
        history.replaceState(null, '', previewUrl);
      } catch (e) {
        window.location.hash = clean;
      }
    } else {
      try {
        history.pushState(null, '', previewUrl);
      } catch (e) {
        window.location.hash = clean;
      }
    }
    route(options);
  }

  function renderApp(options = {}) {
    const prevScrollY = (typeof options.scrollY === 'number')
      ? options.scrollY
      : (window.pageYOffset || window.scrollY || (document.documentElement ? document.documentElement.scrollTop : 0) || (document.body ? document.body.scrollTop : 0) || 0);

    lastRenderedFingerprint = getWorkspaceFingerprint();
    try {
      const brandLink = document.getElementById('header-brand-link');
      if (brandLink) brandLink.setAttribute('href', toPreviewUrl('/'));
      const footerPowered = document.getElementById('footer-powered-by');
      if (footerPowered) footerPowered.setAttribute('href', toPreviewUrl('/about-cedar/'));
      updateBranding({ preserveTitle: true });
    } catch (err) {
      console.error('[Preview] Error in updateBranding:', err);
    }
    try {
      route(options);
    } catch (err) {
      console.error('[Preview] Error in route: ' + (err && (err.stack || err.message || err)));
    }

    if (options && options.preserveScroll && prevScrollY > 0) {
      window.scrollTo({ top: prevScrollY, behavior: 'instant' });
      requestAnimationFrame(() => {
        window.scrollTo({ top: prevScrollY, behavior: 'instant' });
      });
    }
  }

  window.renderApp = renderApp;
  window.renderHome = renderHome;
  window.maybeRenderApp = maybeRenderApp;
  window.route = route;
  window.navigateTo = navigateTo;

  window.CedarPreview.renderApp = renderApp;
  window.OutpostPreview.renderApp = renderApp;
  window.CedarPreview.maybeRenderApp = maybeRenderApp;
  window.OutpostPreview.maybeRenderApp = maybeRenderApp;
  window.CedarPreview.route = route;
  window.OutpostPreview.route = route;
  window.CedarPreview.parseRoute = parseRoute;
  window.CedarPreview.navigateTo = navigateTo;

  // Back buttons
  const btnBack = document.getElementById('btn-reader-back');
  if (btnBack) {
    btnBack.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      navigateBackFromReader();
    });
  }

  const btnBottomBack = document.getElementById('btn-reader-bottom-back');
  if (btnBottomBack) {
    btnBottomBack.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      navigateBackFromReader();
    });
  }

  const btnPostsBack = document.getElementById('btn-posts-back-home');
  if (btnPostsBack) {
    btnPostsBack.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      navigateTo('/');
    });
  }

  // Storage & tab focus event listeners for real-time reactivity across tabs
  function refreshPreviewFromWorkspace(e) {
    if (e && e.type === 'storage') {
      if (e.newValue === e.oldValue) return;
      const allowedKeys = new Set([
        'sheesh_static_writer_drafts_v2',
        'sheesh_static_writer_drafts',
        'sheesh_static_writer_project_v1',
        'cedar_user_domain',
        'cedar_theme',
        'cedar_editor_theme',
        'cedar_rss_enabled',
        'outpost_rss_enabled',
        'cedar_all_disabled'
      ]);
      if (e.key && !allowedKeys.has(e.key)) return;
    }
    const prevScrollY = window.pageYOffset || window.scrollY || (document.documentElement ? document.documentElement.scrollTop : 0) || 0;
    loadWorkspaceData();
    applyThemeToPreview();
    const didRender = maybeRenderApp();
    if (!window.__CEDAR_PRODUCTION__ && !window.__CEDAR_STATIC_DATA__) {
      syncWithServer();
    }
    if (didRender && prevScrollY > 0) {
      window.scrollTo({ top: prevScrollY, behavior: 'instant' });
      requestAnimationFrame(() => window.scrollTo({ top: prevScrollY, behavior: 'instant' }));
    }
  }
  window.addEventListener('storage', refreshPreviewFromWorkspace);
  window.addEventListener('focus', refreshPreviewFromWorkspace);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshPreviewFromWorkspace();
    }
  });

  // PostMessage listener for real-time theme & navigation updates from Cedar studio
  window.addEventListener('message', (e) => {
    if (!e.data) return;
    if (e.data.type === 'CEDAR_THEME_CHANGED' || e.data.type === 'OUTPOST_THEME_CHANGED') {
      applyThemeToPreview(e.data.themeId);
    } else if (e.data.type === 'CEDAR_BRANDING_UPDATED') {
      if (e.data.projectConfig) {
        window.projectConfig = e.data.projectConfig;
        if (typeof setProjectConfig === 'function') setProjectConfig(e.data.projectConfig);
        else if (typeof window.setProjectConfig === 'function') window.setProjectConfig(e.data.projectConfig);
      }
      if (typeof updateBranding === 'function') updateBranding();
      route({ preserveScroll: true });
    } else if (e.data.type === 'CEDAR_CONFIG_CHANGED' || e.data.type === 'CEDAR_WORKSPACE_UPDATED') {
      const prevScrollY = (typeof e.data.scrollY === 'number')
        ? e.data.scrollY
        : (window.pageYOffset || window.scrollY || (document.documentElement ? document.documentElement.scrollTop : 0) || 0);

      if (e.data.projectConfig) {
        window.projectConfig = e.data.projectConfig;
        if (typeof setProjectConfig === 'function') setProjectConfig(e.data.projectConfig);
        else if (typeof window.setProjectConfig === 'function') window.setProjectConfig(e.data.projectConfig);
      }
      if (Array.isArray(e.data.drafts)) {
        window.drafts = e.data.drafts;
        if (typeof setDrafts === 'function') setDrafts(e.data.drafts);
        else if (typeof window.setDrafts === 'function') window.setDrafts(e.data.drafts);
      }
      if (typeof applyThemeToPreview === 'function') {
        applyThemeToPreview(e.data.themeId || (window.projectConfig && window.projectConfig.design && window.projectConfig.design.blogTheme));
      }
      if (typeof updateBranding === 'function') updateBranding();
      renderApp({ preserveScroll: true, scrollY: prevScrollY });
      if (prevScrollY > 0) {
        window.scrollTo({ top: prevScrollY, behavior: 'instant' });
        requestAnimationFrame(() => window.scrollTo({ top: prevScrollY, behavior: 'instant' }));
      }
    } else if (e.data.type === 'CEDAR_PREVIEW_NAVIGATE_TO') {
      if (e.data.hash) {
        navigateTo(e.data.hash);
      }
    }
  });

  // Periodic live-sync polling only for standalone preview instances (not embedded in studio iframe or production static build)
  if (!window.__CEDAR_PRODUCTION__ && !window.__CEDAR_STATIC_DATA__) {
    try {
      if (!window.parent || window.parent === window) {
        setInterval(syncWithServer, 2500);
      }
    } catch (_) {
      setInterval(syncWithServer, 2500);
    }
  }

  function handleHistoryNavigation() {
    if (window.__cedarSuppressNextPopstateRoute) {
      window.__cedarSuppressNextPopstateRoute = false;
      return;
    }
    const popoutOverlay = document.getElementById('cedar-image-popout-overlay');
    if (popoutOverlay && popoutOverlay.classList.contains('is-open')) {
      if (typeof window.closeBlogImagePopout === 'function') {
        window.closeBlogImagePopout({ fromPopState: true });
      } else {
        popoutOverlay.classList.remove('is-open');
        window.__cedarImagePopoutHistoryPushed = false;
      }
      return;
    }
    const searchModal = document.getElementById('search-modal');
    if (searchModal && searchModal.style.display === 'flex') {
      searchModal.style.display = 'none';
      window.__cedarSearchHistoryPushed = false;
      const searchInput = document.getElementById('search-modal-input');
      if (searchInput) searchInput.blur();
      return;
    }
    route();
  }

  window.addEventListener('hashchange', handleHistoryNavigation);
  window.addEventListener('popstate', handleHistoryNavigation);

  // Intercept navigation links for smooth client-side routing
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented) return;
    const link = e.target.closest('a');
    if (!link) return;
    if (link.id === 'btn-reader-back' || link.id === 'btn-reader-bottom-back' || link.id === 'btn-posts-back-home') {
      return;
    }
    const href = link.getAttribute('href');
    if (!href) return;

    if (link.target === '_blank' || href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:') || href.startsWith('javascript:')) {
      return;
    }

    const previewPrefix = getSiteBasePrefix();
    if (
      link.id === 'header-brand-link' ||
      href === '#/' ||
      href === '/' ||
      href === 'preview.html' ||
      href === 'preview.html/' ||
      href === '/preview.html' ||
      href === '/preview.html/' ||
      (previewPrefix && (href === previewPrefix || href === previewPrefix + '/')) ||
      href === '#'
    ) {
      e.preventDefault();
      navigateTo('/');
      return;
    }

    if (
      href.startsWith('preview.html/') ||
      href.startsWith('/preview.html/') ||
      (previewPrefix && href.startsWith(previewPrefix + '/'))
    ) {
      e.preventDefault();
      const idx = href.indexOf('preview.html/');
      const sub = idx !== -1 ? href.slice(idx + 'preview.html/'.length) : href.slice(previewPrefix.length + 1);
      navigateTo('#/' + sub);
      return;
    }

    if (
      href.startsWith('preview.html#') ||
      href.startsWith('/preview.html#') ||
      (previewPrefix && href.startsWith(previewPrefix + '#'))
    ) {
      e.preventDefault();
      const idx = href.indexOf('preview.html#');
      const rawSub = idx !== -1 ? href.slice(idx + 'preview.html#'.length) : href.slice(previewPrefix.length + 1);
      const sub = rawSub.replace(/^\/+/, '');
      navigateTo('#/' + sub);
      return;
    }

    if (href.startsWith('#/')) {
      e.preventDefault();
      navigateTo(href);
      return;
    }

    if (href.startsWith('/') && !/\.(xml|json|png|jpg|jpeg|webp|gif|svg|ico|css|js|pdf|zip)$/i.test(href.split('?')[0])) {
      e.preventDefault();
      let routeTarget = href;
      const prodPrefix = (window.__CEDAR_PRODUCTION__ || window.__CEDAR_STATIC_DATA__) ? getProductionBasePrefix() : '';
      if (prodPrefix && (routeTarget === prodPrefix || routeTarget === prodPrefix + '/')) {
        navigateTo('/');
        return;
      }
      if (prodPrefix && routeTarget.startsWith(prodPrefix + '/')) {
        routeTarget = routeTarget.slice(prodPrefix.length);
      }
      navigateTo('#/' + routeTarget.replace(/^\/+/, ''));
      return;
    }
  });

  // Keep site header persistently visible across all views and posts
  function initMobileHeadroom() {
    const header = document.querySelector('.site-header');
    if (!header) return;
    header.classList.remove('header-hidden');
  }

  // Init on DOM ready or immediate
  async function init() {
    loadWorkspaceData();
    applyThemeToPreview();
    const drafts = (typeof getDrafts === 'function') ? getDrafts() : [];
    const hasPosts = Array.isArray(drafts) && drafts.some(d => d && (!d.type || d.type === 'post') && !d.isCategoryAggregate && !String(d.id || '').startsWith('page_'));
    const isStandalone = !(window.parent && window.parent !== window && (window.parent.projectConfig || window.parent.CedarStore));
    if (isStandalone && !hasPosts) {
      await syncWithServer();
    }
    renderApp();
    if (isStandalone && hasPosts) {
      syncWithServer();
    }
    initMobileHeadroom();
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'CEDAR_PREVIEW_FRAME_READY' }, '*');
      }
    } catch (_) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
