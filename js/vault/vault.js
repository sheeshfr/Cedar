/**
 * Cedar — Vault (BYOC Local Drive & Storage Engine)
 * 100% Client-Side, Zero Dependencies, Standalone & Offline Ready
 * Uses the Native File System Access API with IndexedDB Persistence & PKZIP Backup/Restore.
 */

(function () {
  'use strict';

  window.Cedar = window.Cedar || window.Outpost || {};
  window.Outpost = window.Cedar;

  if (typeof window.Cedar.isLocalServer !== 'boolean') {
    const _host = (typeof location !== 'undefined' && location.hostname) ? location.hostname : '';
    window.Cedar.isLocalServer = (
      _host === 'localhost' ||
      _host === '127.0.0.1' ||
      _host.endsWith('.local')
    );
  }
  const isLocalServer = () => Boolean(window.Cedar && window.Cedar.isLocalServer);

  // --- Storage & DB Constants ---
  const DB_NAME = 'sheesh_vault_db';
  const DB_VERSION = 1;
  const STORE_NAME = 'handles';
  const HANDLE_KEY = 'root_dir_handle';
  const METADATA_FILE = 'vault.json';

  // --- In-Memory State ---
  let rootHandle = null;
  let vaultInfo = null;
  const eventListeners = new Map();

  // =========================================================================
  // INDEXED DB PERSISTENCE FOR DIRECTORY HANDLES
  // =========================================================================
  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = (e) => resolve(e.target.result);
      request.onerror = (e) => reject(e.target.error);
    });
  }

  async function saveHandleToDb(handle) {
    try {
      const db = await openDatabase();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.put(handle, HANDLE_KEY);
        req.onsuccess = () => resolve();
        req.onerror = (e) => reject(e.target.error);
      });
    } catch (err) {
      console.warn('[Vault] Could not save handle to IndexedDB:', err);
    }
  }

  async function getHandleFromDb() {
    try {
      const db = await openDatabase();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(HANDLE_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = (e) => reject(e.target.error);
      });
    } catch (err) {
      console.warn('[Vault] Could not get handle from IndexedDB:', err);
      return null;
    }
  }

  async function removeHandleFromDb() {
    try {
      const db = await openDatabase();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.delete(HANDLE_KEY);
        req.onsuccess = () => resolve();
        req.onerror = (e) => reject(e.target.error);
      });
    } catch (err) {
      console.warn('[Vault] Could not remove handle from IndexedDB:', err);
    }
  }

  // =========================================================================
  // PERMISSION HELPERS
  // =========================================================================
  async function verifyPermission(fileHandle, readWrite = true) {
    if (!fileHandle) return false;
    const options = { mode: readWrite ? 'readwrite' : 'read' };
    try {
      if ((await fileHandle.queryPermission(options)) === 'granted') {
        return true;
      }
      if ((await fileHandle.requestPermission(options)) === 'granted') {
        return true;
      }
    } catch (e) {
      console.warn('[Vault] Permission verification failed:', e);
    }
    return false;
  }

  // =========================================================================
  // PKZIP GENERATOR & PARSER (Zero Dependencies)
  // =========================================================================
  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[i] = c;
  }

  function crc32(buf) {
    let crc = 0 ^ (-1);
    for (let i = 0; i < buf.length; i++) {
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff];
    }
    return (crc ^ (-1)) >>> 0;
  }

  async function createZipArchive(files) {
    const textEncoder = new TextEncoder();
    const now = new Date();
    const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
    const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

    let localHeaders = [];
    let fileDatas = [];
    let cdHeaders = [];
    let currentOffset = 0;

    for (const file of files) {
      let fileBytes;
      if (typeof file.data === 'string') {
        fileBytes = textEncoder.encode(file.data);
      } else if (file.data instanceof Uint8Array) {
        fileBytes = file.data;
      } else if (file.data instanceof Blob) {
        const ab = await file.data.arrayBuffer();
        fileBytes = new Uint8Array(ab);
      } else if (file.data instanceof ArrayBuffer) {
        fileBytes = new Uint8Array(file.data);
      } else {
        fileBytes = new Uint8Array(0);
      }

      const cleanName = file.name.replace(/\\/g, '/').replace(/^\/+/, '');
      const nameBytes = textEncoder.encode(cleanName);
      const fileCrc = crc32(fileBytes);

      // Local Header
      const lh = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0, true);
      lv.setUint16(8, 0, true); // uncompressed
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, fileCrc, true);
      lv.setUint32(18, fileBytes.length, true);
      lv.setUint32(22, fileBytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      // Central Directory Header
      const cd = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, fileCrc, true);
      cv.setUint32(20, fileBytes.length, true);
      cv.setUint32(24, fileBytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, currentOffset, true);
      cd.set(nameBytes, 46);

      localHeaders.push(lh);
      fileDatas.push(fileBytes);
      cdHeaders.push(cd);

      currentOffset += lh.length + fileBytes.length;
    }

    const cdOffset = currentOffset;
    let cdSize = 0;
    cdHeaders.forEach(c => (cdSize += c.length));

    // End of Central Directory Record
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, cdOffset, true);
    ev.setUint16(20, 0, true);

    const totalSize = currentOffset + cdSize + eocd.length;
    const zipBuffer = new Uint8Array(totalSize);
    let offset = 0;

    for (let i = 0; i < files.length; i++) {
      zipBuffer.set(localHeaders[i], offset);
      offset += localHeaders[i].length;
      zipBuffer.set(fileDatas[i], offset);
      offset += fileDatas[i].length;
    }
    for (let i = 0; i < cdHeaders.length; i++) {
      zipBuffer.set(cdHeaders[i], offset);
      offset += cdHeaders[i].length;
    }
    zipBuffer.set(eocd, offset);

    return zipBuffer;
  }

  // Simple ZIP extractor for uncompressed (store) & deflate-raw (using DecompressionStream)
  async function parseZipArchive(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const uint8 = new Uint8Array(arrayBuffer);
    const textDecoder = new TextDecoder();
    const files = [];

    // Find EOCD by scanning backwards from end
    let eocdOffset = -1;
    for (let i = arrayBuffer.byteLength - 22; i >= Math.max(0, arrayBuffer.byteLength - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }

    if (eocdOffset === -1) {
      throw new Error('Invalid ZIP file: End of Central Directory signature not found.');
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);

    let offset = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (view.getUint32(offset, true) !== 0x02014b50) {
        break;
      }

      const method = view.getUint16(offset + 10, true);
      const compSize = view.getUint32(offset + 20, true);
      const uncompSize = view.getUint32(offset + 24, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);

      const nameBytes = uint8.subarray(offset + 46, offset + 46 + nameLen);
      const fileName = textDecoder.decode(nameBytes);

      // Read local header to find data offset
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;

      const rawData = uint8.subarray(dataOffset, dataOffset + compSize);
      let decompressedData;

      if (method === 0) {
        // Stored (no compression)
        decompressedData = rawData;
      } else if (method === 8 && typeof DecompressionStream !== 'undefined') {
        // Deflate
        const ds = new DecompressionStream('deflate-raw');
        const writer = ds.writable.getWriter();
        writer.write(rawData);
        writer.close();
        const response = new Response(ds.readable);
        const ab = await response.arrayBuffer();
        decompressedData = new Uint8Array(ab);
      } else {
        decompressedData = rawData;
      }

      if (!fileName.endsWith('/')) {
        files.push({
          name: fileName,
          data: decompressedData,
          size: uncompSize
        });
      }

      offset += 46 + nameLen + extraLen + commentLen;
    }

    return files;
  }

  // =========================================================================
  // FILE SYSTEM ACCESS WRAPPER
  // =========================================================================
  function unwrapVaultDataUrl(input) {
    if (typeof window.unwrapCorruptedDataUrl === 'function') return window.unwrapCorruptedDataUrl(input);
    if (typeof input !== 'string') return '';
    let current = input.trim();
    let depth = 0;
    while (depth < 10 && current.startsWith('data:')) {
      const commaIdx = current.indexOf(',');
      if (commaIdx === -1) break;
      const payload = current.slice(commaIdx + 1).trim();
      if (!payload.startsWith('ZGF0YT')) break;
      try {
        const decoded = atob(payload.replace(/\s/g, ''));
        if (decoded && decoded.trim().startsWith('data:')) {
          current = decoded.trim();
          depth++;
          continue;
        }
      } catch (e) {}
      break;
    }
    return current;
  }

  function dataUrlToBlob(dataUrl) {
    const clean = unwrapVaultDataUrl(dataUrl);
    if (!clean || !clean.startsWith('data:')) return null;
    try {
      const parts = clean.split(',');
      const mimeMatch = parts[0].match(/:(.*?);/);
      const mime = mimeMatch ? mimeMatch[1] : 'image/png';
      const bstr = atob(parts[1].replace(/\s/g, ''));
      let n = bstr.length;
      const u8arr = new Uint8Array(n);
      while (n--) {
        u8arr[n] = bstr.charCodeAt(n);
      }
      return new Blob([u8arr], { type: mime });
    } catch (e) {
      return null;
    }
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = reader.result || '';
        const base64 = res.includes(',') ? res.split(',')[1] : res;
        resolve(base64);
      };
      reader.onerror = () => reject(reader.error || new Error('Failed to read blob as base64'));
      reader.readAsDataURL(blob);
    });
  }

  function uint8ArrayToBase64(u8arr) {
    let binary = '';
    const len = u8arr.byteLength;
    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(u8arr[i]);
    }
    return btoa(binary);
  }

  function createServerBridgeHandle(folderPath, folderName) {
    const normPath = (folderPath || '').trim();
    const name = folderName || normPath.split(/[\\/]/).filter(Boolean).pop() || 'cedar';
    return {
      isServerBridge: true,
      kind: 'directory',
      name: name,
      path: normPath
    };
  }

  async function resolvePathOnHandle(dirHandle, path, create = false, kind = 'file') {
    if (!dirHandle) throw new Error('No directory handle provided.');
    const parts = path.replace(/\\/g, '/').split('/').filter(p => p.length > 0);
    if (parts.length === 0) return dirHandle;

    let current = dirHandle;
    for (let i = 0; i < parts.length - 1; i++) {
      current = await current.getDirectoryHandle(parts[i], { create });
    }

    const lastPart = parts[parts.length - 1];
    if (kind === 'directory') {
      return await current.getDirectoryHandle(lastPart, { create });
    } else {
      return await current.getFileHandle(lastPart, { create });
    }
  }

  async function resolvePathHandle(path, create = false, kind = 'file') {
    if (!rootHandle) throw new Error('No vault directory connected.');
    return await resolvePathOnHandle(rootHandle, path, create, kind);
  }

  const _dirWriteLocks = new Map();

  async function _writeFileToDirHandleImpl(dirHandle, path, data) {
    if (dirHandle && dirHandle.isServerBridge) {
      if (!isLocalServer()) return false;
      let content = data;
      let encoding = 'utf-8';
      if (data instanceof Blob) {
        content = await blobToBase64(data);
        encoding = 'base64';
      } else if (data instanceof ArrayBuffer) {
        content = uint8ArrayToBase64(new Uint8Array(data));
        encoding = 'base64';
      } else if (data instanceof Uint8Array) {
        content = uint8ArrayToBase64(data);
        encoding = 'base64';
      } else if (typeof data === 'object') {
        content = JSON.stringify(data, null, 2);
      }

      const res = await fetch('/api/vault-write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderPath: dirHandle.path,
          filePath: path,
          content: content,
          encoding: encoding
        })
      });
      if (!res.ok) {
        throw new Error(`Local Bridge write failed (${res.status}): ${res.statusText}`);
      }
      return true;
    }

    let payload = data;
    if (data instanceof Blob) {
      payload = await data.arrayBuffer();
    }

    const fileHandle = await resolvePathOnHandle(dirHandle, path, true, 'file');
    const writable = await fileHandle.createWritable();

    if (typeof payload === 'string') {
      await writable.write(payload);
    } else if (payload instanceof Blob || payload instanceof ArrayBuffer || payload instanceof Uint8Array) {
      await writable.write(payload);
    } else if (typeof payload === 'object') {
      await writable.write(JSON.stringify(payload, null, 2));
    }

    await writable.close();
    return true;
  }

  async function writeFileToDirHandle(dirHandle, path, data) {
    const lockKey = `${(dirHandle && (dirHandle.path || dirHandle.name)) || 'root'}::${String(path || '').replace(/\\/g, '/').toLowerCase()}`;
    const prev = _dirWriteLocks.get(lockKey) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => _writeFileToDirHandleImpl(dirHandle, path, data));
    _dirWriteLocks.set(lockKey, next);
    try {
      return await next;
    } finally {
      if (_dirWriteLocks.get(lockKey) === next) {
        _dirWriteLocks.delete(lockKey);
      }
    }
  }

  async function readFileFromDirHandle(dirHandle, path, as = 'text') {
    if (dirHandle && dirHandle.isServerBridge) {
      if (!isLocalServer()) return null;
      try {
        const res = await fetch(`/api/vault-read?folder=${encodeURIComponent(dirHandle.path)}&file=${encodeURIComponent(path)}&as=${encodeURIComponent(as)}`);
        if (!res.ok) return null;
        if (as === 'json') return await res.json();
        if (as === 'blob') return await res.blob();
        if (as === 'arrayBuffer' || as === 'arraybuffer') return await res.arrayBuffer();
        return await res.text();
      } catch (e) {
        return null;
      }
    }

    try {
      const fileHandle = await resolvePathOnHandle(dirHandle, path, false, 'file');
      const file = await fileHandle.getFile();
      if (as === 'json') {
        const text = await file.text();
        return JSON.parse(text.replace(/^\uFEFF/, ''));
      } else if (as === 'blob') {
        const ab = await file.arrayBuffer();
        return new Blob([ab], { type: file.type || '' });
      } else if (as === 'arrayBuffer' || as === 'arraybuffer') {
        return await file.arrayBuffer();
      } else {
        return await file.text();
      }
    } catch (e) {
      if (e.name !== 'NotFoundError') throw e;
      return null;
    }
  }

  async function removeDirEntry(dirHandle, path) {
    if (!dirHandle) return false;
    if (dirHandle.isServerBridge && dirHandle.path) {
      if (!isLocalServer()) return false;
      try {
        const res = await fetch('/api/vault-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folderPath: dirHandle.path,
            filePath: path
          })
        });
        return res.ok;
      } catch (e) {
        return false;
      }
    }
    try {
      const parts = path.replace(/\\/g, '/').split('/').filter(p => p.length > 0);
      if (parts.length === 0) return false;
      const target = parts.pop();
      let current = dirHandle;
      for (const part of parts) {
        current = await current.getDirectoryHandle(part, { create: false });
      }
      await current.removeEntry(target, { recursive: true });
      return true;
    } catch (e) {
      return false;
    }
  }

  async function isHandleAccessible(dirHandle) {
    if (!dirHandle) return false;
    if (dirHandle.isServerBridge) {
      if (!isLocalServer() || !dirHandle.path) return false;
      try {
        const resp = await fetch(`/api/check-folder?path=${encodeURIComponent(dirHandle.path)}`);
        if (resp.ok) {
          const data = await resp.json();
          return Boolean(data && data.exists);
        }
      } catch (e) {}
      return false;
    }
    try {
      if (typeof dirHandle.keys === 'function') {
        for await (const _ of dirHandle.keys()) {
          break;
        }
        return true;
      }
      if (typeof dirHandle.entries === 'function') {
        for await (const _ of dirHandle.entries()) {
          break;
        }
        return true;
      }
    } catch (err) {
      return false;
    }
    return false;
  }

  async function isExistingCedarFolder(dirHandle) {
    if (!dirHandle) return false;
    try {
      if (dirHandle.getFileHandle) {
        try { await dirHandle.getFileHandle('config.json'); return true; } catch (e) {}
        try { await dirHandle.getFileHandle('cedar_config.json'); return true; } catch (e) {}
        try { await dirHandle.getFileHandle('vault.json'); return true; } catch (e) {}
        try {
          const ed = await dirHandle.getDirectoryHandle('editor');
          try { await ed.getFileHandle('drafts.json'); return true; } catch (e) {}
          try { await ed.getFileHandle('config.json'); return true; } catch (e) {}
        } catch (e) {}
        try {
          const wr = await dirHandle.getDirectoryHandle('writer');
          try { await wr.getFileHandle('drafts.json'); return true; } catch (e) {}
          try { await wr.getFileHandle('config.json'); return true; } catch (e) {}
        } catch (e) {}
      }
      if (dirHandle.path && isLocalServer()) {
        const resp = await fetch(`/api/check-folder?path=${encodeURIComponent(dirHandle.path)}`);
        if (resp.ok) {
          const data = await resp.json();
          return Boolean(data.isCedar || data.isOutpost);
        }
      }
    } catch (err) {}
    return false;
  }
  const isExistingOutpostFolder = isExistingCedarFolder;
  async function _legacyIsExistingOutpostFolder(dirHandle) {
    if (!dirHandle) return false;
    if (dirHandle.isServerBridge) {
      if (!isLocalServer()) return false;
      try {
        const res = await fetch(`/api/check-folder?path=${encodeURIComponent(dirHandle.path)}`);
        if (res.ok) {
          const data = await res.json();
          return Boolean(data.isCedar || data.isOutpost);
        }
      } catch (e) {}
      return false;
    }

    try {
      try {
        await dirHandle.getFileHandle('config.json');
        return true;
      } catch (e) {}
      try {
        await dirHandle.getFileHandle('vault.json');
        return true;
      } catch (e) {}
      try {
        const wr = await dirHandle.getDirectoryHandle('writer');
        try {
          await wr.getFileHandle('drafts.json');
          return true;
        } catch (e) {}
      } catch (e) {}
      try {
        const sw = await dirHandle.getDirectoryHandle('static-writer');
        try {
          await sw.getFileHandle('drafts.json');
          return true;
        } catch (e) {}
      } catch (e) {}
      try {
        const b = await dirHandle.getDirectoryHandle('blog');
        for await (const [name, entry] of b.entries()) {
          if (name !== 'images') return true;
        }
      } catch (e) {}
    } catch (err) {
      console.warn('[Vault] Check existing folder notice:', err);
    }
    return false;
  }

  async function copyBlogToFolder(dirHandle, options = {}) {
    if (!dirHandle) throw new Error('No target directory provided.');

    // 0. Cloudflare Pages & Git guardrails (.cfignore & .gitignore)
    const cfIgnoreContent = [
      '# Cedar Guardrails - Do NOT deploy internal, draft, milestone, or hidden assets',
      'editor/',
      'writer/',
      'static-writer/',
      'blog/drafts/',
      'blog/hidden/',
      'pages/hidden/',
      'drafts/',
      'milestones/',
      'hidden/',
      'backups/',
      'notes/',
      '*.draft.*',
      '**/draft.json',
      'drafts.json',
      'milestones.json',
      '**/milestones.json',
      'vault.json',
      'notes.json',
      'sync.json',
      '_authors_archive/',
      '_designer_archive/',
      '_legacy_archive/',
      '_notes_archive/',
      '__pycache__/'
    ].join('\n') + '\n';
    await writeFileToDirHandle(dirHandle, '.cfignore', cfIgnoreContent);
    await writeFileToDirHandle(dirHandle, '.gitignore', cfIgnoreContent);

    // 1. config.json (public-safe) and editor/config.json + writer/config.json (full studio state)
    const resolvedEditorTheme = (window.projectConfig?.design && (window.projectConfig.design.customColors || window.projectConfig.design.blogTheme || window.projectConfig.design.activeTheme))
      || window.projectConfig?.editorTheme
      || localStorage.getItem('cedar_theme')
      || localStorage.getItem('cedar_editor_theme')
      || 'basalt';
    const configData = Object.assign({}, window.projectConfig || {}, {
      schemaVersion: 150,
      buildToken: 'v150',
      name: window.projectConfig?.name || 'Cedar',
      subtitle: window.projectConfig?.subtitle || '',
      description: /^(cedar studio|drop-in blog engine)$/i.test(String(window.projectConfig?.description || '').trim()) ? '' : (window.projectConfig?.description || ''),
      domain: window.projectConfig?.domain || '',
      blogPath: window.projectConfig?.blogPath || 'blog',
      baseUrl: window.projectConfig?.baseUrl || '/blog/',
      timezone: window.projectConfig?.timezone || 'America/Chicago',
      defaultAuthor: window.projectConfig?.defaultAuthor || '',
      defaultCategory: window.projectConfig?.defaultCategory || 'Uncategorized',
      authors: window.projectConfig?.authors || [],
      categories: window.projectConfig?.categories || [],
      autoCategoryPages: window.projectConfig?.autoCategoryPages !== false,
      rssEnabled: Boolean(window.projectConfig?.rssEnabled),
      layoutOverride: Boolean(window.projectConfig?.layoutOverride),
      sanitizeImages: window.projectConfig?.sanitizeImages !== false,
      mediaPreferences: window.projectConfig?.mediaPreferences || {},
      editorTheme: resolvedEditorTheme,
      design: window.projectConfig?.design || null,
      vaultPath: (localStorage.getItem('cedar_vault_path') || localStorage.getItem('outpost_vault_path')) || window.projectConfig?.vaultPath || '',
      lastUpdated: Date.now()
    });
    const milestonesList = [];
    const seenSyncMsIds = new Set();
    let storedSyncMs = [];
    try { storedSyncMs = JSON.parse(localStorage.getItem('cedar_milestones_v1') || '[]') || []; } catch (e) {}
    const logMsItems = Array.isArray(window.projectConfig?.activityLog)
      ? window.projectConfig.activityLog.filter(a => a && a.type === 'milestone').map(a => ({
          id: (a.data && a.data.id) || a.id,
          text: (a.data && a.data.text) || a.text || '',
          date: (a.data && a.data.date) || a.date || '',
          timestamp: a.timestamp || Date.now(),
          authorName: (a.data && a.data.authorName) || a.authorName || ''
        }))
      : [];
    []
      .concat(Array.isArray(window.projectConfig?.milestones) ? window.projectConfig.milestones : [])
      .concat(Array.isArray(storedSyncMs) ? storedSyncMs : [])
      .concat(logMsItems)
      .forEach(m => {
        if (m && m.id && m.text && !seenSyncMsIds.has(m.id)) {
          seenSyncMsIds.add(m.id);
          milestonesList.push(m);
        }
      });
    configData.milestones = milestonesList;
    if (window.projectConfig) window.projectConfig.milestones = milestonesList;
    const configSerialized = JSON.stringify(configData, null, 2);
    const publicRootConfig = Object.assign({}, configData);
    delete publicRootConfig.milestones;
    delete publicRootConfig.activityLog;
    await writeFileToDirHandle(dirHandle, 'config.json', JSON.stringify(publicRootConfig, null, 2));
    await writeFileToDirHandle(dirHandle, 'editor/config.json', configSerialized);
    try { await writeFileToDirHandle(dirHandle, 'writer/config.json', configSerialized); } catch (e) {}

    // 2. editor/drafts.json & editor/milestones.json (and clean up legacy static-writer/ and pages/drafts/)
    const draftsList = Array.isArray(window.drafts) ? window.drafts : [];
    await writeFileToDirHandle(dirHandle, 'editor/drafts.json', JSON.stringify(draftsList, null, 2));
    await writeFileToDirHandle(dirHandle, 'editor/milestones.json', JSON.stringify(milestonesList, null, 2));
    try {
      await writeFileToDirHandle(dirHandle, 'writer/drafts.json', JSON.stringify(draftsList, null, 2));
      await writeFileToDirHandle(dirHandle, 'writer/milestones.json', JSON.stringify(milestonesList, null, 2));
    } catch (e) {}
    await removeDirEntry(dirHandle, 'static-writer');
    await removeDirEntry(dirHandle, 'pages/drafts');

    // 3. vault.json
    await writeFileToDirHandle(dirHandle, 'vault.json', JSON.stringify({
      name: dirHandle.name || 'Cedar Vault',
      createdAt: new Date().toISOString(),
      lastSyncedAt: new Date().toISOString(),
      version: '1.0',
      site: 'Cedar'
    }, null, 2));

    // 4. Posts (/blog/{drafts,published,hidden}/<slug>/) & Pages (/pages/{published,hidden}/<slug>/)
    const globalLayoutOverride = Boolean(window.projectConfig?.layoutOverride);
    const activeTierSlugs = {
      'blog/drafts': new Set(),
      'blog/published': new Set(),
      'blog/hidden': new Set(),
      'pages/published': new Set(),
      'pages/hidden': new Set()
    };
    for (const draft of draftsList) {
      if (draft.type === 'note') continue;
      const isPostId = Boolean(draft.id && String(draft.id).startsWith('post_'));
      const isPage = !isPostId && Boolean(draft.type === 'page' || draft.isCategoryAggregate || (draft.id && String(draft.id).startsWith('page_')));
      if (isPage) {
        draft.type = 'page';
        draft.status = 'published';
      } else if (isPostId) {
        draft.type = 'post';
      }
      const slug = draft.slug || (typeof window.generateSlug === 'function' ? window.generateSlug(draft.title) : '') || (isPage ? 'untitled-page' : 'untitled-post');
      
      const isHidden = Boolean(draft.hidden || draft.retired);
      const isPublished = isPage ? !isHidden : (!isHidden && (draft.status === 'published'));

      const baseRoot = isPage ? 'pages' : 'blog';
      const statusSubfolder = isHidden ? 'hidden' : (isPublished ? 'published' : 'drafts');
      const tierKey = `${baseRoot}/${statusSubfolder}`;
      if (activeTierSlugs[tierKey]) {
        activeTierSlugs[tierKey].add(slug);
      }
      const folder = `${tierKey}/${slug}`;

      // Remove stale status folders for this slug so each item only lives in its current status folder
      const validStatuses = isPage ? ['published', 'hidden'] : ['drafts', 'published', 'hidden'];
      for (const st of validStatuses) {
        if (st !== statusSubfolder) {
          await removeDirEntry(dirHandle, `${baseRoot}/${st}/${slug}`);
        }
      }
      if (isPage) {
        for (const pst of ['drafts', 'published', 'hidden']) {
          await removeDirEntry(dirHandle, `blog/${pst}/${slug}`);
        }
      }
      // Clean up legacy top-level folders if migrating
      if (slug !== 'drafts' && slug !== 'published' && slug !== 'hidden') {
        await removeDirEntry(dirHandle, `blog/${slug}`);
        await removeDirEntry(dirHandle, `pages/${slug}`);
        await removeDirEntry(dirHandle, `posts/${slug}`);
        await removeDirEntry(dirHandle, `drafts/${slug}`);
        await removeDirEntry(dirHandle, `hidden/${slug}`);
      }

      const md = (typeof window.generateMarkdownWithFrontmatter === 'function')
        ? window.generateMarkdownWithFrontmatter(draft)
        : (draft.markdown || '');

      await writeFileToDirHandle(dirHandle, `${folder}/index.md`, md);
      await writeFileToDirHandle(dirHandle, `${folder}/draft.json`, JSON.stringify(draft, null, 2));

      // ONLY published posts and pages generate public index.html for Cloudflare to deploy.
      // When Layout Override is enabled (globally or per-post/page), preserve existing manual index.html designs on disk.
      if (isPublished) {
        const isOverrideProtected = Boolean(globalLayoutOverride || draft.layoutOverride);
        let skipHtmlWrite = false;
        if (isOverrideProtected && !draft.customHtml) {
          try {
            const existingHtml = await readFileFromDirHandle(dirHandle, `${folder}/index.html`, 'text');
            if (existingHtml && existingHtml.trim()) {
              skipHtmlWrite = true;
            }
          } catch (e) {}
        }
        if (!skipHtmlWrite) {
          const html = (typeof window.generateFullHtml === 'function')
            ? window.generateFullHtml(draft)
            : (draft.proseHtml || '');
          await writeFileToDirHandle(dirHandle, `${folder}/index.html`, html);
        }
      }

      // Related media (images within this post/page) live directly inside the post/page folder
      if (Array.isArray(draft.images)) {
        for (const img of draft.images) {
          let blob = null;
          if (img.blob instanceof Blob) {
            try {
              const ab = await img.blob.arrayBuffer();
              if (ab && ab.byteLength > 0) {
                blob = new Blob([ab], { type: img.blob.type || '' });
                img.blob = blob;
              }
            } catch (e) {
              img.blob = null;
              blob = null;
            }
          }
          if (!blob && img.dataUrl && String(img.dataUrl).startsWith('data:')) {
            blob = dataUrlToBlob(img.dataUrl);
            if (blob) img.blob = blob;
          }
          if (!blob && img.filename && window.imageRegistry && window.imageRegistry.has(img.filename)) {
            const reg = window.imageRegistry.get(img.filename);
            if (reg && reg.dataUrl && String(reg.dataUrl).startsWith('data:')) {
              blob = dataUrlToBlob(reg.dataUrl);
              if (blob) img.blob = blob;
            }
          }
          if (blob && img.filename) {
            try {
              await writeFileToDirHandle(dirHandle, `${folder}/${img.filename}`, blob);
            } catch (writeErr) {
              console.warn(`[Vault] Skipping unreadable image write for ${folder}/${img.filename}:`, writeErr);
            }
          }
        }
      }
    }

    // Prune orphaned subdirectories in blog/{drafts,published,hidden} and pages/{published,hidden}
    // that are no longer in draftsList (e.g. deleted drafts, deleted category pages, or renamed slugs)
    for (const [tierPath, validSlugs] of Object.entries(activeTierSlugs)) {
      try {
        const entries = await listSubfolderEntries(dirHandle, tierPath);
        if (Array.isArray(entries)) {
          for (const entry of entries) {
            if (entry.kind === 'directory' && !['drafts', 'published', 'hidden', 'images', 'media', 'rss'].includes(entry.name)) {
              if (!validSlugs.has(entry.name)) {
                await removeDirEntry(dirHandle, `${tierPath}/${entry.name}`);
              }
            }
          }
        }
      } catch (e) {}
    }

    // 5. RSS Feeds (feed.xml and blog/feed.xml)
    const isRssEnabled = (typeof resolveProjectRssEnabled === 'function')
      ? resolveProjectRssEnabled()
      : Boolean(window.projectConfig?.rssEnabled);
    if (isRssEnabled) {
      const publishedPosts = draftsList.filter(d => (d.type === 'post' || !d.type) && (!d.status || d.status === 'published') && !d.hidden && !d.retired);
      if (typeof window.generateRssFeedXml === 'function' && window.projectConfig) {
        const rssFeed = window.generateRssFeedXml(publishedPosts, window.projectConfig);
        await writeFileToDirHandle(dirHandle, 'feed.xml', rssFeed);
        await writeFileToDirHandle(dirHandle, 'blog/feed.xml', rssFeed);
      }
    } else {
      // Remove feed.xml from local vault so readers stop receiving feeds
      try { await dirHandle.removeEntry('feed.xml'); } catch (e) {}
      try {
        const blogHandle = await dirHandle.getDirectoryHandle('blog');
        await blogHandle.removeEntry('feed.xml');
      } catch (e) {}
    }

    // 6. Site-Wide Media in /media/ (branding logos, author images, etc.)
    const brandingSources = {};
    if (window.projectConfig?.design?.branding?.files) {
      Object.assign(brandingSources, window.projectConfig.design.branding.files);
    }
    if (window.brandingFiles) {
      Object.assign(brandingSources, window.brandingFiles);
    }
    try {
      const storedBranding = JSON.parse((localStorage.getItem('cedar_branding_files_v1') || localStorage.getItem('outpost_branding_files_v1')) || '{}');
      Object.assign(brandingSources, storedBranding);
    } catch (e) {}

    const brand = window.projectConfig?.design?.branding || {};
    delete brandingSources['images/branding/icon.png'];
    delete brandingSources['blog/images/branding/icon.png'];
    delete brandingSources['images/branding/logo.png'];
    delete brandingSources['blog/images/branding/logo.png'];
    delete brandingSources['images/branding/logo-original.png'];
    delete brandingSources['blog/images/branding/logo-original.png'];
    if (brand.generalLogo && brand.generalLogo.startsWith('data:')) {
      const bestLogo = (brand.originalLogo && brand.originalLogo.startsWith('data:') && brand.originalLogo.length >= brand.generalLogo.length)
        ? brand.originalLogo
        : brand.generalLogo;
      brandingSources['media/branding/logo.png'] = bestLogo;
      if (brand.originalLogo && brand.originalLogo.startsWith('data:')) {
        brandingSources['media/branding/logo-original.png'] = brand.originalLogo;
      }
    }
    if (brand.tabLogo && brand.tabLogo.startsWith('data:')) {
      brandingSources['media/branding/icon.png'] = brand.tabLogo;
    } else if (!brand.faviconExplicitlyRemoved && !brandingSources['media/branding/icon.png'] && brand.generalLogo && brand.generalLogo.startsWith('data:')) {
      brandingSources['media/branding/icon.png'] = brand.generalLogo;
    }

    for (const [rawPath, fileData] of Object.entries(brandingSources)) {
      // Normalize any legacy images/branding/ or blog/images/branding/ path into media/branding/
      const baseName = rawPath.split('/').pop() || 'logo.png';
      const targetMediaPath = `media/branding/${baseName}`;
      let blob = null;
      if (fileData instanceof Blob) {
        blob = fileData;
      } else if (typeof fileData === 'string' && fileData.startsWith('data:')) {
        blob = dataUrlToBlob(fileData);
      }
      if (blob) {
        await writeFileToDirHandle(dirHandle, targetMediaPath, blob);
      }
    }

    // Author Avatars -> media/authors/
    if (Array.isArray(window.projectConfig?.authors)) {
      for (const auth of window.projectConfig.authors) {
        if (auth && typeof auth === 'object' && auth.avatar && auth.avatar.startsWith('data:')) {
          const authSlug = String(auth.name || 'author').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
          const avExt = /^data:image\/gif/i.test(auth.avatar) ? 'gif' : 'jpg';
          const avBlob = dataUrlToBlob(auth.avatar);
          if (avBlob) {
            await writeFileToDirHandle(dirHandle, `media/authors/${authSlug}_avatar.${avExt}`, avBlob);
          }
        }
      }
    }

    // 7. Delete from old handle if move operation requested
    if (options.deleteFromOldHandle && options.deleteFromOldHandle !== dirHandle) {
      const entriesToRemove = ['posts', 'pages', 'blog', 'media', 'writer', 'static-writer', 'drafts', 'hidden', 'config.json', 'notes.json', 'feed.xml', 'notes.xml', 'vault.json'];
      for (const name of entriesToRemove) {
        try {
          await removeDirEntry(options.deleteFromOldHandle, name);
        } catch (err) {}
      }
    }

    return true;
  }

  async function listSubfolderEntries(dirHandle, subPath) {
    if (!dirHandle) return [];
    if (dirHandle.isServerBridge && dirHandle.path) {
      if (!isLocalServer()) return [];
      try {
        const res = await fetch(`/api/vault-list?folder=${encodeURIComponent(dirHandle.path)}&subpath=${encodeURIComponent(subPath)}`);
        if (!res.ok) return [];
        const items = await res.json();
        return Array.isArray(items) ? items : [];
      } catch (e) {
        return [];
      }
    }
    try {
      const subHandle = await resolvePathOnHandle(dirHandle, subPath, false, 'directory');
      const out = [];
      for await (const [name, entry] of subHandle.entries()) {
        out.push({ name, kind: entry.kind });
      }
      return out;
    } catch (e) {
      return [];
    }
  }

  let _isLoadingFromFolder = false;

  async function loadBlogFromFolder(dirHandle) {
    if (!dirHandle) return false;
    if (!(await isHandleAccessible(dirHandle))) {
      console.warn('[Vault] Directory handle is no longer accessible on disk (renamed or moved):', dirHandle.name);
      return false;
    }

    _isLoadingFromFolder = true;
    try {
      // 1. Read editor/config.json, cedar_config.json, writer/config.json and config.json
      let cfg = null;
      try {
        let editorCfg = null;
        let cedarCfg = null;
        let writerCfg = null;
        let rootCfg = null;
        let fileMilestones = null;
        try { editorCfg = await readFileFromDirHandle(dirHandle, 'editor/config.json', 'json'); } catch (e) {}
        try { cedarCfg = await readFileFromDirHandle(dirHandle, 'cedar_config.json', 'json'); } catch (e) {}
        try { writerCfg = await readFileFromDirHandle(dirHandle, 'writer/config.json', 'json'); } catch (e) {}
        try { rootCfg = await readFileFromDirHandle(dirHandle, 'config.json', 'json'); } catch (e) {}
        try { fileMilestones = await readFileFromDirHandle(dirHandle, 'editor/milestones.json', 'json'); } catch (e) {}
        if (!Array.isArray(fileMilestones) || fileMilestones.length === 0) {
          try {
            const wMs = await readFileFromDirHandle(dirHandle, 'writer/milestones.json', 'json');
            if (Array.isArray(wMs) && wMs.length > 0) fileMilestones = wMs;
          } catch (e) {}
        }
        if (!Array.isArray(fileMilestones) || fileMilestones.length === 0) {
          try {
            const rMs = await readFileFromDirHandle(dirHandle, 'milestones.json', 'json');
            if (Array.isArray(rMs) && rMs.length > 0) fileMilestones = rMs;
          } catch (e) {}
        }

        const parseTs = (v) => {
          if (!v) return 0;
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) return n;
          const p = Date.parse(v);
          return Number.isFinite(p) ? p : 0;
        };
        const candidates = [editorCfg, cedarCfg, writerCfg, rootCfg].filter(Boolean);
        if (candidates.length > 0) {
          candidates.sort((a, b) => parseTs(b.lastUpdated) - parseTs(a.lastUpdated));
          cfg = Object.assign({}, ...candidates.reverse());
          // Always prioritize studio config (editor/config.json > cedar_config.json > writer/config.json) over public root config.json
          const studioCfg = editorCfg || cedarCfg || writerCfg;
          if (studioCfg && typeof studioCfg === 'object') {
            if (Array.isArray(studioCfg.activityLog) && studioCfg.activityLog.length > 0) {
              cfg.activityLog = studioCfg.activityLog;
            }
            if (Array.isArray(studioCfg.categories)) {
              cfg.categories = studioCfg.categories;
            }
            if (Array.isArray(studioCfg.deletedCategories)) {
              cfg.deletedCategories = studioCfg.deletedCategories;
            }
            if (Array.isArray(studioCfg.deletedDraftIds)) {
              cfg.deletedDraftIds = studioCfg.deletedDraftIds;
            }
            if (Array.isArray(studioCfg.deletedSlugs)) {
              cfg.deletedSlugs = studioCfg.deletedSlugs;
            }
            if (studioCfg.renamedCategories && typeof studioCfg.renamedCategories === 'object') {
              cfg.renamedCategories = studioCfg.renamedCategories;
            }
            if (studioCfg.deletedCategoryPostMap && typeof studioCfg.deletedCategoryPostMap === 'object') {
              cfg.deletedCategoryPostMap = studioCfg.deletedCategoryPostMap;
            }
            if (studioCfg.createdAt) {
              cfg.createdAt = studioCfg.createdAt;
            }
            // Prefer whichever config has an author with a non-empty avatar (preferring data: URLs)
            const allAuthorCandidates = [editorCfg, cedarCfg, writerCfg, rootCfg].filter(c => c && Array.isArray(c.authors) && c.authors.length > 0);
            const withDataAvatar = allAuthorCandidates.find(c => c.authors.some(a => a && typeof a.avatar === 'string' && a.avatar.startsWith('data:')));
            const withAnyAvatar = allAuthorCandidates.find(c => c.authors.some(a => a && typeof a.avatar === 'string' && a.avatar.trim()));
            if (withDataAvatar) {
              cfg.authors = withDataAvatar.authors;
            } else if (withAnyAvatar && (!Array.isArray(cfg.authors) || !cfg.authors.some(a => a && a.avatar))) {
              cfg.authors = withAnyAvatar.authors;
            } else if (Array.isArray(studioCfg.authors) && studioCfg.authors.length > 0 && (!Array.isArray(cfg.authors) || cfg.authors.length === 0)) {
              cfg.authors = studioCfg.authors;
            }
            if (!cfg.authorAvatar && (studioCfg.authorAvatar || (rootCfg && rootCfg.authorAvatar))) {
              cfg.authorAvatar = studioCfg.authorAvatar || rootCfg.authorAvatar;
            }
            if (studioCfg.githubRepo && !cfg.githubRepo) cfg.githubRepo = studioCfg.githubRepo;
            if (studioCfg.githubBranch && !cfg.githubBranch) cfg.githubBranch = studioCfg.githubBranch;
            if (studioCfg.githubToken && !cfg.githubToken) cfg.githubToken = studioCfg.githubToken;
          }
        }

        if (cfg && typeof cfg === 'object') {
          const localCfgTs = parseTs(window.projectConfig && window.projectConfig.lastUpdated);
          const folderCfgTs = parseTs(cfg.lastUpdated);
          if (localCfgTs > folderCfgTs && window.projectConfig) {
            if (Array.isArray(window.projectConfig.categories)) cfg.categories = window.projectConfig.categories;
            if (Array.isArray(window.projectConfig.deletedCategories)) cfg.deletedCategories = window.projectConfig.deletedCategories;
            if (Array.isArray(window.projectConfig.deletedDraftIds)) cfg.deletedDraftIds = window.projectConfig.deletedDraftIds;
            if (Array.isArray(window.projectConfig.deletedSlugs)) cfg.deletedSlugs = window.projectConfig.deletedSlugs;
            if (window.projectConfig.renamedCategories && typeof window.projectConfig.renamedCategories === 'object') {
              cfg.renamedCategories = window.projectConfig.renamedCategories;
            }
            if (window.projectConfig.deletedCategoryPostMap && typeof window.projectConfig.deletedCategoryPostMap === 'object') {
              cfg.deletedCategoryPostMap = window.projectConfig.deletedCategoryPostMap;
            }
          }
          if (Array.isArray(cfg.deletedCategories) && Array.isArray(cfg.categories)) {
            const delCatsLower = new Set(cfg.deletedCategories.map(c => String(c || '').trim().toLowerCase()).filter(Boolean));
            cfg.categories = cfg.categories.filter(c => !delCatsLower.has(String(c || '').trim().toLowerCase()));
          }
          const folderDelIds = Array.isArray(cfg.deletedDraftIds) ? cfg.deletedDraftIds : [];
          const folderDelSlugs = Array.isArray(cfg.deletedSlugs) ? cfg.deletedSlugs : [];
          cfg.deletedDraftIds = folderDelIds;
          cfg.deletedSlugs = folderDelSlugs;
          try {
            localStorage.setItem('cedar_deleted_draft_ids', JSON.stringify(folderDelIds));
            localStorage.setItem('cedar_deleted_slugs', JSON.stringify(folderDelSlugs));
            if (Array.isArray(cfg.deletedCategories)) {
              localStorage.setItem('cedar_deleted_categories', JSON.stringify(cfg.deletedCategories));
            }
          } catch (e) {}

          if (cfg.design && window.projectConfig && window.projectConfig.design) {
            cfg.design = Object.assign({}, window.projectConfig.design, cfg.design);
          }
          const mergedMilestones = [];
          const seenMsIds = new Set();
          const logMilestones = Array.isArray(cfg.activityLog)
            ? cfg.activityLog.filter(a => a && a.type === 'milestone').map(a => ({
                id: (a.data && a.data.id) || a.id,
                text: (a.data && a.data.text) || a.text || '',
                date: (a.data && a.data.date) || a.date || '',
                timestamp: a.timestamp || Date.now(),
                authorName: (a.data && a.data.authorName) || a.authorName || ''
              }))
            : [];
          []
            .concat(Array.isArray(fileMilestones) ? fileMilestones : [])
            .concat(Array.isArray(editorCfg && editorCfg.milestones) ? editorCfg.milestones : [])
            .concat(Array.isArray(cedarCfg && cedarCfg.milestones) ? cedarCfg.milestones : [])
            .concat(Array.isArray(writerCfg && writerCfg.milestones) ? writerCfg.milestones : [])
            .concat(Array.isArray(cfg.milestones) ? cfg.milestones : [])
            .concat(logMilestones)
            .forEach(m => {
              if (m && m.id && m.text && !seenMsIds.has(m.id)) {
                seenMsIds.add(m.id);
                mergedMilestones.push(m);
              }
            });
          cfg.milestones = mergedMilestones;
          if (Array.isArray(cfg.activityLog)) {
            cfg.activityLog = cfg.activityLog.slice(0, 60).map(a => {
              if (!a || typeof a !== 'object') return a;
              if (!a.data || typeof a.data !== 'object') return a;
              const dCopy = Object.assign({}, a.data);
              delete dCopy.images;
              delete dCopy.tempImages;
              delete dCopy.proseHtml;
              delete dCopy.markdown;
              delete dCopy.customHtml;
              if (typeof dCopy.authorAvatar === 'string' && dCopy.authorAvatar.startsWith('data:')) delete dCopy.authorAvatar;
              if (typeof dCopy.coverImage === 'string' && dCopy.coverImage.startsWith('data:')) delete dCopy.coverImage;
              if (typeof dCopy.dataUrl === 'string' && dCopy.dataUrl.startsWith('data:')) delete dCopy.dataUrl;
              return Object.assign({}, a, { data: dCopy });
            });
          }
          if (cfg.logo) cfg.logo = unwrapVaultDataUrl(cfg.logo);
          if (cfg.authorAvatar) cfg.authorAvatar = unwrapVaultDataUrl(cfg.authorAvatar);
          if (Array.isArray(cfg.authors)) {
            cfg.authors.forEach(a => {
              if (a && typeof a === 'object' && a.avatar) a.avatar = unwrapVaultDataUrl(a.avatar);
            });
          }
          if (cfg.design && cfg.design.branding && typeof cfg.design.branding === 'object') {
            const br = cfg.design.branding;
            if (br.generalLogo) br.generalLogo = unwrapVaultDataUrl(br.generalLogo);
            if (br.originalLogo) br.originalLogo = unwrapVaultDataUrl(br.originalLogo);
            if (br.tabLogo) br.tabLogo = unwrapVaultDataUrl(br.tabLogo);
            if (br.files && typeof br.files === 'object') {
              Object.keys(br.files).forEach(k => {
                if (typeof br.files[k] === 'string') br.files[k] = unwrapVaultDataUrl(br.files[k]);
              });
            }
          }
          try {
            localStorage.setItem('cedar_milestones_v1', JSON.stringify(mergedMilestones));
            if (Array.isArray(cfg.activityLog)) {
              localStorage.setItem('cedar_activity_log', JSON.stringify(cfg.activityLog));
            }
          } catch (e) {
            try { localStorage.removeItem('cedar_activity_log'); } catch (_) {}
          }
          Object.assign(window.projectConfig, cfg);
          window.__vaultConfigHydratedAtBoot = true;

          const resolvedEditorTheme = (cfg.design && (cfg.design.customColors || cfg.design.blogTheme || cfg.design.activeTheme))
            || cfg.editorTheme
            || localStorage.getItem('cedar_theme')
            || localStorage.getItem('cedar_editor_theme')
            || 'basalt';
          window.projectConfig.editorTheme = resolvedEditorTheme;

          try {
            localStorage.setItem('cedar_editor_theme', resolvedEditorTheme);
            localStorage.setItem('cedar_theme', resolvedEditorTheme);
            if (cfg.domain) localStorage.setItem('cedar_user_domain', cfg.domain);
            if (cfg.blogPath) localStorage.setItem('cedar_user_blog_path', cfg.blogPath);
            if (cfg.layoutOverride !== undefined) {
              localStorage.setItem('cedar_layout_override', cfg.layoutOverride ? 'true' : 'false');
            }
            if (cfg.rssEnabled !== undefined) {
              localStorage.setItem('cedar_rss_enabled', cfg.rssEnabled ? 'true' : 'false');
            }
            const restoredGhRepo = (cfg.githubRepo || cfg.githubRepoUrl || '').trim();
            if (restoredGhRepo && !localStorage.getItem('cedar_github_repo')) {
              localStorage.setItem('cedar_github_repo', restoredGhRepo);
            }
            if (cfg.githubBranch && !localStorage.getItem('cedar_github_branch')) {
              localStorage.setItem('cedar_github_branch', String(cfg.githubBranch).trim());
            }
            if (cfg.githubToken && !localStorage.getItem('cedar_github_token')) {
              localStorage.setItem('cedar_github_token', String(cfg.githubToken).trim());
            }
            if (typeof window.initGitHubSyncUI === 'function') {
              setTimeout(() => window.initGitHubSyncUI(), 50);
            }
          } catch (e) {}

          if ((window.CedarFTUE || window.OutpostFTUE) && typeof (window.CedarFTUE || window.OutpostFTUE).applyLiveTheme === 'function') {
            (window.CedarFTUE || window.OutpostFTUE).applyLiveTheme(resolvedEditorTheme, false);
          }
          if (cfg.mediaPreferences && typeof window.applyMediaPreferences === 'function') {
            window.applyMediaPreferences(Boolean(cfg.mediaPreferences.roundedImages));
          }
        }
      } catch (e) {
        console.warn('[Vault] Could not parse config.json:', e);
      }

      // 2. Read editor/drafts.json (with fallback to writer/drafts.json and legacy static-writer/drafts.json)
      let loadedDrafts = null;
      try {
        loadedDrafts = await readFileFromDirHandle(dirHandle, 'editor/drafts.json', 'json');
      } catch (e) {}
      if (!Array.isArray(loadedDrafts)) {
        try {
          loadedDrafts = await readFileFromDirHandle(dirHandle, 'writer/drafts.json', 'json');
        } catch (e) {}
      }
      if (!Array.isArray(loadedDrafts)) {
        try {
          loadedDrafts = await readFileFromDirHandle(dirHandle, 'static-writer/drafts.json', 'json');
        } catch (e) {}
      }

      const hadCanonicalDrafts = Array.isArray(loadedDrafts) && loadedDrafts.length > 0;
      if (!Array.isArray(loadedDrafts)) {
        loadedDrafts = [];
      }

      // Build sets of deleted draft IDs, deleted slugs, and active/deleted categories strictly from the folder's config
      const deletedIdsSet = new Set(Array.isArray(window.projectConfig?.deletedDraftIds) ? window.projectConfig.deletedDraftIds : []);
      const deletedSlugsSet = new Set(Array.isArray(window.projectConfig?.deletedSlugs) ? window.projectConfig.deletedSlugs : []);
      const deletedCatsLowerSet = new Set(
        (Array.isArray(window.projectConfig?.deletedCategories) ? window.projectConfig.deletedCategories : [])
          .map(c => String(c || '').trim().toLowerCase())
          .filter(Boolean)
      );
      const activeCatsLowerSet = new Set(
        (Array.isArray(window.projectConfig?.categories) ? window.projectConfig.categories : [])
          .map(c => String(c || '').trim().toLowerCase())
          .filter(c => Boolean(c) && !deletedCatsLowerSet.has(c))
      );
      const renamedCatsMap = (window.projectConfig && window.projectConfig.renamedCategories && typeof window.projectConfig.renamedCategories === 'object')
        ? window.projectConfig.renamedCategories
        : {};
      const sanitizePostCategories = (postItem) => {
        if (!postItem || postItem.type === 'page' || postItem.isCategoryAggregate || String(postItem.id || '').startsWith('page_cat_')) return;
        if (postItem.tag && typeof postItem.tag === 'string') {
          const tLow = postItem.tag.trim().toLowerCase();
          if (renamedCatsMap[tLow]) postItem.tag = renamedCatsMap[tLow];
          if (deletedCatsLowerSet.has(String(postItem.tag).trim().toLowerCase())) postItem.tag = '';
        }
        if (postItem.category && typeof postItem.category === 'string') {
          const cLow = postItem.category.trim().toLowerCase();
          if (renamedCatsMap[cLow]) postItem.category = renamedCatsMap[cLow];
          if (deletedCatsLowerSet.has(String(postItem.category).trim().toLowerCase())) postItem.category = '';
        }
        if (Array.isArray(postItem.categories)) {
          const nextCats = [];
          postItem.categories.forEach(c => {
            let s = String(c || '').trim();
            if (!s) return;
            const low = s.toLowerCase();
            if (renamedCatsMap[low]) s = renamedCatsMap[low];
            if (!s || deletedCatsLowerSet.has(s.toLowerCase())) return;
            if (!nextCats.some(nc => nc.toLowerCase() === s.toLowerCase())) nextCats.push(s);
          });
          postItem.categories = nextCats;
        }
        if (!postItem.tag && Array.isArray(postItem.categories) && postItem.categories.length > 0) {
          postItem.tag = postItem.categories[0];
        }
        if (postItem.permalinkCat && typeof postItem.permalinkCat === 'string') {
          const pLow = postItem.permalinkCat.trim().toLowerCase();
          if (renamedCatsMap[pLow]) postItem.permalinkCat = renamedCatsMap[pLow];
          if (deletedCatsLowerSet.has(String(postItem.permalinkCat).trim().toLowerCase())) {
            postItem.permalinkCat = postItem.tag || 'uncategorized';
          }
        }
      };

      // Filter loadedDrafts against deleted IDs, deleted slugs, and deleted/orphaned category aggregate pages
      loadedDrafts = loadedDrafts.filter(d => {
        if (!d) return false;
        if (d.id && deletedIdsSet.has(d.id)) return false;
        if (d.slug && deletedSlugsSet.has(d.slug)) return false;
        if (d.isCategoryAggregate || String(d.id || '').startsWith('page_cat_')) {
          const catStr = String(d.categoryAggregate || d.title || '').trim().toLowerCase();
          if (deletedCatsLowerSet.has(catStr) || (activeCatsLowerSet.size > 0 && !activeCatsLowerSet.has(catStr))) {
            return false;
          }
        } else {
          sanitizePostCategories(d);
        }
        return true;
      });

      const orphanedDirsToDelete = [];

      // Reconcile per-post and per-page folders (blog/{published,drafts,hidden} & pages/{published,drafts,hidden})
      // so user-edited post/page data files are respected without resurrecting deleted drafts/categories
      const mergeFolderDraft = (dJson, fallbackSlug, forcedType, basePath) => {
        if (!dJson || typeof dJson !== 'object') return;
        if (!dJson.slug && fallbackSlug) dJson.slug = fallbackSlug;

        // Never resurrect an explicitly deleted draft ID or deleted slug
        if ((dJson.id && deletedIdsSet.has(dJson.id)) || (dJson.slug && deletedSlugsSet.has(dJson.slug)) || (fallbackSlug && deletedSlugsSet.has(fallbackSlug))) {
          if (basePath && fallbackSlug) orphanedDirsToDelete.push(`${basePath}/${fallbackSlug}`);
          return;
        }

        const isPostId = Boolean(dJson.id && String(dJson.id).startsWith('post_'));
        if (!isPostId && (dJson.isCategoryAggregate || forcedType === 'page' || (dJson.id && String(dJson.id).startsWith('page_')))) {
          dJson.type = 'page';
        } else if (isPostId || forcedType === 'post') {
          dJson.type = 'post';
        }

        // Never resurrect an auto-generated category page whose category was deleted or is no longer in projectConfig.categories
        if (dJson.isCategoryAggregate || String(dJson.id || '').startsWith('page_cat_')) {
          const catStr = String(dJson.categoryAggregate || dJson.title || '').trim().toLowerCase();
          if (deletedCatsLowerSet.has(catStr) || !activeCatsLowerSet.has(catStr)) {
            if (basePath && fallbackSlug) orphanedDirsToDelete.push(`${basePath}/${fallbackSlug}`);
            return;
          }
        } else {
          sanitizePostCategories(dJson);
        }

        const isFromPublishedTier = typeof basePath === 'string' && basePath.includes('published');
        const explicitlyUnpublished = dJson.userUnpublished === true || (dJson.id && typeof localStorage !== 'undefined' && localStorage.getItem('cedar_user_unpublished_' + dJson.id) === 'true');
        if (isFromPublishedTier && !explicitlyUnpublished) {
          dJson.status = 'published';
          dJson.everPublished = true;
        }

        const existingIdx = loadedDrafts.findIndex(existing => {
          if (!existing) return false;
          if (dJson.id && existing.id && dJson.id === existing.id) return true;
          if (dJson.slug && existing.slug && dJson.slug === existing.slug && (existing.type || 'post') === (dJson.type || 'post')) return true;
          return false;
        });

        if (existingIdx !== -1) {
          const existing = loadedDrafts[existingIdx];
          if (fallbackSlug && existing.slug && fallbackSlug !== existing.slug && basePath) {
            orphanedDirsToDelete.push(`${basePath}/${fallbackSlug}`);
            return;
          }
          const existingUnpub = existing.userUnpublished === true || (existing.id && typeof localStorage !== 'undefined' && localStorage.getItem('cedar_user_unpublished_' + existing.id) === 'true');
          const wasPublished = (existing.status === 'published' || dJson.status === 'published' || existing.everPublished || dJson.everPublished || Boolean(existing.publishedAt || dJson.publishedAt || existing.publishedDate || dJson.publishedDate || existing.publishedSlug || dJson.publishedSlug)) && !existingUnpub && !explicitlyUnpublished;
          const existingTime = Number(existing.updatedAt || existing.publishedAt || existing.createdAt || 0);
          const incomingTime = Number(dJson.updatedAt || dJson.publishedAt || dJson.createdAt || 0);
          if (incomingTime > existingTime || (isFromPublishedTier && existing.status !== 'published')) {
            const merged = Object.assign({}, existing, dJson);
            if (wasPublished) {
              merged.status = 'published';
              merged.everPublished = true;
            }
            loadedDrafts[existingIdx] = merged;
          } else if (wasPublished && existing.status !== 'published') {
            existing.status = 'published';
            existing.everPublished = true;
          }
        } else {
          if (hadCanonicalDrafts && (!isFromPublishedTier || Boolean(dJson.id))) {
            if (basePath && fallbackSlug) orphanedDirsToDelete.push(`${basePath}/${fallbackSlug}`);
            return;
          }
          if ((dJson.everPublished || dJson.publishedAt || dJson.publishedDate || dJson.publishedSlug) && !explicitlyUnpublished && dJson.status !== 'hidden') {
            dJson.status = 'published';
            dJson.everPublished = true;
          }
          loadedDrafts.push(dJson);
        }
      };

      const scanTierFolder = async (basePath, expectedType) => {
        try {
          const entries = await listSubfolderEntries(dirHandle, basePath);
          if (!Array.isArray(entries) || entries.length === 0) return;
          const isFromPublishedTier = typeof basePath === 'string' && basePath.includes('published');
          await Promise.all(entries.map(async (entry) => {
            if (entry.kind === 'directory' && !['drafts', 'published', 'hidden', 'images', 'media', 'rss'].includes(entry.name)) {
              const slug = entry.name;
              try {
                const dJson = await readFileFromDirHandle(dirHandle, `${basePath}/${slug}/draft.json`, 'json');
                if (dJson) {
                  mergeFolderDraft(dJson, slug, expectedType, basePath);
                } else if (!loadedDrafts.some(d => d.slug === slug) && (!hadCanonicalDrafts || isFromPublishedTier)) {
                  const md = await readFileFromDirHandle(dirHandle, `${basePath}/${slug}/index.md`, 'text');
                  if (md && typeof window.importContent === 'function') {
                    const parsed = window.importContent(md);
                    if (parsed) {
                      parsed.slug = slug;
                      if (expectedType) parsed.type = expectedType;
                      mergeFolderDraft(parsed, slug, expectedType, basePath);
                    }
                  }
                }
              } catch (err) {}
            }
          }));
        } catch (err) {}
      };

      await Promise.all([
        scanTierFolder('blog/published', 'post'),
        scanTierFolder('blog/drafts', 'post'),
        scanTierFolder('blog/hidden', 'post'),
        scanTierFolder('pages/published', 'page'),
        scanTierFolder('pages/hidden', 'page'),
        scanTierFolder('blog', null),
        scanTierFolder('pages', 'page'),
        scanTierFolder('drafts', null),
        scanTierFolder('hidden', null)
      ]);

      if (orphanedDirsToDelete.length > 0) {
        for (const orphanPath of orphanedDirsToDelete) {
          try { await removeDirEntry(dirHandle, orphanPath); } catch (e) {}
        }
      }

      // Guard: if the folder had neither config nor drafts, do not wipe existing in-memory drafts
      if (!cfg && loadedDrafts.length === 0) {
        return false;
      }

      // Hydrate CedarStore cleanly from the loaded folder's drafts while preserving any newer local unsynced edits
      if (Array.isArray(loadedDrafts)) {
        const existingLocal = (window.CedarStore && typeof window.CedarStore.getAllDrafts === 'function')
          ? window.CedarStore.getAllDrafts()
          : (Array.isArray(window.drafts) ? window.drafts : []);
        if (Array.isArray(existingLocal) && existingLocal.length > 0) {
          const diskById = new Map();
          loadedDrafts.forEach((d, idx) => {
            if (d && d.id) diskById.set(String(d.id), idx);
          });
          const nowTs = Date.now();
          for (const localDraft of existingLocal) {
            if (!localDraft || !localDraft.id) continue;
            if (typeof window.isDraftActuallyBlank === 'function' && window.isDraftActuallyBlank(localDraft)) continue;
            const lid = String(localDraft.id);
            const localUpdated = Number(localDraft.updatedAt || localDraft.createdAt) || 0;
            if (diskById.has(lid)) {
              const idx = diskById.get(lid);
              const diskDraft = loadedDrafts[idx];
              const diskUpdated = Number(diskDraft && (diskDraft.updatedAt || diskDraft.createdAt)) || 0;
              if (localUpdated > diskUpdated) {
                loadedDrafts[idx] = Object.assign({}, diskDraft, localDraft);
              }
            } else if (localUpdated > 0 && (nowTs - localUpdated) < 10 * 60 * 1000) {
              loadedDrafts.unshift(localDraft);
              diskById.set(lid, 0);
            }
          }
        }
        if (window.CedarStore && typeof window.CedarStore.hydrateFromList === 'function') {
          window.CedarStore.hydrateFromList(loadedDrafts);
          loadedDrafts = window.CedarStore.getAllDrafts();
        }
        window.drafts = loadedDrafts;
        window.__vaultDraftsHydratedAtBoot = true;
      }

      // Hydrate binary images from the connected folder into memory (imageRegistry, authors, mediaLibrary, drafts) and Virtual Storage
      try {
        await hydrateImagesFromFolder(dirHandle);
      } catch (imgHydrateErr) {
        console.warn('[Vault] Image hydration notice:', imgHydrateErr);
      }
    } finally {
      _isLoadingFromFolder = false;
    }

    if (typeof window.saveProjectToStorage === 'function') {
      window.saveProjectToStorage();
    }

    if (Array.isArray(window.drafts) && window.drafts.length > 0) {
      if (window.CedarStore && typeof window.CedarStore.persistToLocalStorage === 'function') {
        window.CedarStore.persistToLocalStorage(window.drafts);
      }
      if (typeof window.saveDraftsToStorage === 'function') {
        window.saveDraftsToStorage();
      }
    }

    // Refresh views and active editor canvas
    if (typeof window.hydrateCanvasImages === 'function') {
      const canvasProse = document.getElementById('rich-canvas-prose');
      if (canvasProse) window.hydrateCanvasImages(canvasProse, window.currentDraft);
    }
    if (typeof window.updateCoverPreview === 'function') window.updateCoverPreview();
    if (typeof window.updateCedarTitle === 'function') window.updateCedarTitle(); else if (typeof window.updateOutpostTitle === 'function') window.updateOutpostTitle();
    if (typeof window.renderDashboard === 'function') window.renderDashboard();
    if (typeof window.renderAllPostsGrid === 'function') window.renderAllPostsGrid();
    if (typeof window.renderStaticPages === 'function') window.renderStaticPages();
    if (typeof window.renderDerivedMediaLibrary === 'function') window.renderDerivedMediaLibrary();
    if (typeof window.renderHomeActivityStream === 'function') window.renderHomeActivityStream();
    if (typeof window.renderProjectSettings === 'function') window.renderProjectSettings();
    if (typeof window.renderTaxonomy === 'function') window.renderTaxonomy();
    if (typeof window.renderSettingsAuthorProfile === 'function') window.renderSettingsAuthorProfile();
    if (typeof window.renderDesigner === 'function') window.renderDesigner();
    if (typeof window.updateAllPreviewFrames === 'function') window.updateAllPreviewFrames();
    if (window.SheeshCloud && typeof window.SheeshCloud.pushNow === 'function') {
      window.SheeshCloud.pushNow();
    }

    return true;
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve) => {
      if (!blob || !(blob instanceof Blob)) return resolve('');
      const reader = new FileReader();
      reader.onloadend = () => {
        const raw = typeof reader.result === 'string' ? reader.result : '';
        resolve(unwrapVaultDataUrl(raw));
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });
  }

  function applyHydratedImageMap(hydratedMap) {
    if (!hydratedMap || hydratedMap.size === 0) return false;
    window.imageRegistry = window.imageRegistry || new Map();
    let configChanged = false;
    let draftsChanged = false;

    for (const [cleanName, info] of hydratedMap.entries()) {
      const regEntry = {
        filename: cleanName,
        relativePath: info.relPath.startsWith('/') ? info.relPath : '/' + info.relPath,
        blob: info.blob,
        objectUrl: info.objectUrl,
        dataUrl: info.dataUrl,
        src: info.dataUrl || info.objectUrl
      };
      const keys = [
        cleanName,
        info.relPath,
        '/' + info.relPath.replace(/^\/+/, ''),
        `blog/images/${cleanName}`,
        `/blog/images/${cleanName}`,
        `images/${cleanName}`,
        `/images/${cleanName}`,
        `media/${cleanName}`,
        `media/authors/${cleanName}`,
        `media/branding/${cleanName}`
      ];
      keys.forEach(k => {
        if (k) window.imageRegistry.set(k, regEntry);
      });
    }

    // 1. Reconcile Author Avatars & Branding in window.projectConfig
    const cfg = window.projectConfig;
    if (cfg && typeof cfg === 'object') {
      const findAuthorAvatarFromMap = (authorName, currentAvatar) => {
        if (currentAvatar && typeof currentAvatar === 'string' && !currentAvatar.startsWith('data:')) {
          const base = currentAvatar.split('/').pop().split('\\').pop();
          const direct = hydratedMap.get(base) || hydratedMap.get(base.toLowerCase());
          if (direct && direct.dataUrl) return direct;
        }
        const authSlug = (typeof window.generateSlug === 'function' ? window.generateSlug(authorName || 'author') : String(authorName || 'author').toLowerCase().replace(/[^a-z0-9]+/g, '-')) || 'author';
        const candidates = [
          `${authSlug}_avatar.gif`,
          `${authSlug}_avatar.jpg`,
          `${authSlug}_avatar.png`,
          `${authSlug}_avatar.webp`,
          `${authSlug}_avatar.jpeg`,
          'author_avatar.gif',
          'author_avatar.jpg',
          'author_avatar.png',
          'avatar.gif',
          'avatar.jpg',
          'avatar.png'
        ];
        for (const cand of candidates) {
          const hit = hydratedMap.get(cand) || hydratedMap.get(cand.toLowerCase());
          if (hit && hit.dataUrl) return hit;
        }
        for (const [, info] of hydratedMap.entries()) {
          if (info && info.dataUrl && typeof info.relPath === 'string' && info.relPath.toLowerCase().includes('media/authors/')) {
            return info;
          }
        }
        return null;
      };

      if (Array.isArray(cfg.authors) && cfg.authors.length > 0) {
        cfg.authors.forEach(auth => {
          if (!auth || typeof auth !== 'object') return;
          if (auth.avatar && typeof auth.avatar === 'string' && auth.avatar.startsWith('data:')) {
            const unwrappedAv = unwrapVaultDataUrl(auth.avatar);
            if (unwrappedAv !== auth.avatar) {
              auth.avatar = unwrappedAv;
              configChanged = true;
            }
          }
          if (!auth.avatar || !String(auth.avatar).startsWith('data:')) {
            const found = findAuthorAvatarFromMap(auth.name || cfg.defaultAuthor, auth.avatar);
            if (found && found.dataUrl) {
              if (auth.avatar && !String(auth.avatar).startsWith('data:')) auth.avatarFile = auth.avatar;
              auth.avatar = found.dataUrl;
              cfg.authorAvatar = found.dataUrl;
              configChanged = true;
            }
          } else if (!cfg.authorAvatar) {
            cfg.authorAvatar = auth.avatar;
          }
        });
      } else {
        const found = findAuthorAvatarFromMap(cfg.defaultAuthor || 'Author', cfg.authorAvatar);
        if (found && found.dataUrl) {
          cfg.authorAvatar = found.dataUrl;
          cfg.authors = [{
            name: cfg.defaultAuthor || 'Author',
            bio: '',
            avatar: found.dataUrl
          }];
          configChanged = true;
        }
      }
      if (cfg.authorAvatar && typeof cfg.authorAvatar === 'string') {
        if (cfg.authorAvatar.startsWith('data:')) {
          const unwrappedAv = unwrapVaultDataUrl(cfg.authorAvatar);
          if (unwrappedAv !== cfg.authorAvatar) {
            cfg.authorAvatar = unwrappedAv;
            configChanged = true;
          }
        } else {
          const base = cfg.authorAvatar.split('/').pop().split('\\').pop();
          const found = hydratedMap.get(base) || hydratedMap.get(base.toLowerCase());
          if (found && found.dataUrl) {
            cfg.authorAvatar = found.dataUrl;
            configChanged = true;
          }
        }
      }
      if (cfg.design && cfg.design.branding && typeof cfg.design.branding === 'object') {
        const b = cfg.design.branding;
        ['generalLogo', 'originalLogo', 'tabLogo'].forEach(prop => {
          const val = b[prop];
          if (val && typeof val === 'string') {
            if (val.startsWith('data:')) {
              const unwrapped = unwrapVaultDataUrl(val);
              if (unwrapped !== val) {
                b[prop] = unwrapped;
                configChanged = true;
              }
            } else if (val !== 'icon.png' && val !== '/icon.png') {
              const cleanRel = val.replace(/^\/+/, '');
              const base = val.split('/').pop().split('\\').pop();
              const found = hydratedMap.get(cleanRel) || hydratedMap.get(base) || hydratedMap.get(base.toLowerCase());
              if (found && found.dataUrl) {
                b[prop] = unwrapVaultDataUrl(found.dataUrl);
                configChanged = true;
              }
            }
          }
        });
        // Restore branding logo & originalLogo from media/branding/ if present on disk
        const foundOrig = hydratedMap.get('media/branding/logo-original.png')
          || hydratedMap.get('logo-original.png')
          || hydratedMap.get('media/branding/logo.png')
          || hydratedMap.get('logo.png');
        const foundLogo = hydratedMap.get('media/branding/logo.png')
          || hydratedMap.get('logo.png')
          || foundOrig;
        if (foundOrig && foundOrig.dataUrl && (String(foundOrig.relPath || '').includes('media/branding') || b.generalLogo || b.originalLogo)) {
          const cleanOrigData = unwrapVaultDataUrl(foundOrig.dataUrl);
          const cleanLogoData = unwrapVaultDataUrl((foundLogo && foundLogo.dataUrl) ? foundLogo.dataUrl : cleanOrigData);
          if (!b.originalLogo || !b.originalLogo.startsWith('data:') || cleanOrigData.length > b.originalLogo.length) {
            if (b.originalLogo !== cleanOrigData) {
              b.originalLogo = cleanOrigData;
              configChanged = true;
            }
          }
          if (!b.generalLogo || !b.generalLogo.startsWith('data:')) {
            b.generalLogo = cleanLogoData;
            cfg.logo = cleanLogoData;
            configChanged = true;
          }
          b.files = Object.assign({}, b.files || {}, {
            'media/branding/logo.png': cleanLogoData,
            'media/branding/logo-original.png': cleanOrigData
          });
          window.brandingFiles = Object.assign({}, window.brandingFiles || {}, b.files);
        }
        // Restore favicon from media/branding/icon.png if present on disk and not explicitly removed
        const foundFav = hydratedMap.get('media/branding/icon.png') || hydratedMap.get('site_favicon.png');
        if (foundFav && foundFav.dataUrl && !b.faviconExplicitlyRemoved) {
          const cleanFavData = unwrapVaultDataUrl(foundFav.dataUrl);
          if (!b.tabLogo || !b.tabLogo.startsWith('data:') || b.tabLogo === 'icon.png' || b.tabLogo === '/icon.png') {
            if (b.tabLogo !== cleanFavData) {
              b.tabLogo = cleanFavData;
              configChanged = true;
            }
          }
          b.files = Object.assign({}, b.files || {}, {
            'media/branding/icon.png': cleanFavData
          });
          window.brandingFiles = Object.assign({}, window.brandingFiles || {}, b.files);
          try {
            localStorage.setItem('cedar_branding_files_v1', JSON.stringify({ 'media/branding/icon.png': cleanFavData }));
          } catch (e) {}
        }
      }
      if (Array.isArray(cfg.mediaLibrary)) {
        cfg.mediaLibrary.forEach(m => {
          if (!m || !m.filename) return;
          const base = String(m.filename).split('/').pop().split('\\').pop();
          const found = hydratedMap.get(base) || hydratedMap.get(base.toLowerCase());
          if (found) {
            m.blob = found.blob;
            m.objectUrl = found.objectUrl;
            if (typeof found.dataUrl === 'string' && found.dataUrl.startsWith('data:')) {
              m.dataUrl = found.dataUrl;
            }
            m.src = (typeof found.dataUrl === 'string' && found.dataUrl.startsWith('data:')) ? found.dataUrl : (found.objectUrl || m.src);
          }
        });
      }
    }

    // 2. Reconcile Draft Images in window.drafts & CedarStore
    const allDrafts = (window.CedarStore && typeof window.CedarStore.getAllDrafts === 'function')
      ? window.CedarStore.getAllDrafts()
      : (Array.isArray(window.drafts) ? window.drafts : []);
    allDrafts.forEach(d => {
      if (!d) return;
      if (!Array.isArray(d.images)) d.images = [];
      const existingFnames = new Set();
      d.images.forEach(im => {
        if (!im) return;
        const fn = typeof im === 'string' ? im : (im.filename || im.relativePath || im.src || '');
        const base = String(fn).split('/').pop().split('\\').pop();
        if (base) existingFnames.add(base.toLowerCase());
        const found = hydratedMap.get(base) || hydratedMap.get(base.toLowerCase());
        if (found && typeof im === 'object') {
          im.blob = found.blob;
          im.objectUrl = found.objectUrl;
          if (typeof found.dataUrl === 'string' && found.dataUrl.startsWith('data:')) {
            im.dataUrl = found.dataUrl;
          }
          im.src = (typeof found.dataUrl === 'string' && found.dataUrl.startsWith('data:')) ? found.dataUrl : (found.objectUrl || im.src);
          draftsChanged = true;
        }
      });

      // Also self-heal any local image filenames referenced in proseHtml, markdown, or coverImage that are missing from d.images
      const refCandidates = new Set();
      const addCandidate = (raw) => {
        if (!raw || typeof raw !== 'string') return;
        const s = raw.trim();
        if (!s || s.startsWith('data:') || s.startsWith('blob:') || /^https?:\/\//i.test(s)) return;
        const base = s.split('?')[0].split('#')[0].split('/').pop().split('\\').pop();
        if (base && base !== 'img' && /\.(webp|jpg|jpeg|png|gif|svg|avif)$/i.test(base)) {
          refCandidates.add(base);
        }
      };
      addCandidate(d.coverImage);
      addCandidate(d.featuredImage);
      if (typeof d.proseHtml === 'string' && d.proseHtml) {
        const attrRegex = /\b(?:src|data-original-src|data-img-name)=["']([^"']+)["']/gi;
        let m;
        while ((m = attrRegex.exec(d.proseHtml)) !== null) {
          addCandidate(m[1]);
        }
      }
      if (typeof d.markdown === 'string' && d.markdown) {
        const mdImgRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
        let m;
        while ((m = mdImgRegex.exec(d.markdown)) !== null) {
          addCandidate(m[1]);
        }
      }
      refCandidates.forEach(base => {
        if (existingFnames.has(base.toLowerCase())) return;
        const found = hydratedMap.get(base) || hydratedMap.get(base.toLowerCase());
        if (found) {
          existingFnames.add(base.toLowerCase());
          d.images.push({
            filename: found.filename || base,
            relativePath: `/blog/images/${found.filename || base}`,
            blob: found.blob,
            objectUrl: found.objectUrl,
            dataUrl: (typeof found.dataUrl === 'string' && found.dataUrl.startsWith('data:')) ? found.dataUrl : '',
            src: (typeof found.dataUrl === 'string' && found.dataUrl.startsWith('data:')) ? found.dataUrl : (found.objectUrl || `/blog/images/${found.filename || base}`)
          });
          draftsChanged = true;
        }
      });
    });

    if (draftsChanged) {
      window.__vaultDraftsHydratedAtBoot = true;
    }

    if (configChanged && typeof window.saveProjectToStorage === 'function') {
      try { window.saveProjectToStorage(); } catch (e) {}
      if (typeof window.renderDerivedMediaLibrary === 'function') {
        try { window.renderDerivedMediaLibrary(); } catch (e) {}
      }
      if (typeof window.renderProjectSettings === 'function') {
        try { window.renderProjectSettings(); } catch (e) {}
      }
      if (typeof window.renderSettingsAuthorProfile === 'function') {
        try { window.renderSettingsAuthorProfile(); } catch (e) {}
      }
      if (typeof window.renderDesigner === 'function') {
        try { window.renderDesigner(); } catch (e) {}
      }
      if (typeof window.updateAllPreviewFrames === 'function') {
        try { window.updateAllPreviewFrames(); } catch (e) {}
      }
    }
    return configChanged || draftsChanged;
  }

  async function hydrateImagesFromFolder(dirHandle) {
    if (!dirHandle) return;
    const isImgFile = (name) => /\.(webp|jpg|jpeg|png|gif|svg|ico|avif)$/i.test(String(name || ''));
    const candidateDirs = new Set([
      'media/branding',
      'media/authors',
      'media',
      'blog/images',
      'images'
    ]);

    const allDrafts = (window.CedarStore && typeof window.CedarStore.getAllDrafts === 'function')
      ? window.CedarStore.getAllDrafts()
      : (Array.isArray(window.drafts) ? window.drafts : []);
    allDrafts.forEach(d => {
      if (d && d.slug) {
        const s = d.slug;
        if (d.type === 'page') {
          candidateDirs.add(`pages/published/${s}`);
          candidateDirs.add(`pages/hidden/${s}`);
        } else {
          candidateDirs.add(`blog/published/${s}`);
          candidateDirs.add(`blog/drafts/${s}`);
          candidateDirs.add(`blog/hidden/${s}`);
        }
      }
    });

    const filePathsToRead = [];
    const seenRelPaths = new Set();

    await Promise.all(Array.from(candidateDirs).map(async (subDir) => {
      try {
        const entries = await listSubfolderEntries(dirHandle, subDir);
        if (!Array.isArray(entries)) return;
        for (const entry of entries) {
          if (entry.kind === 'file' && isImgFile(entry.name)) {
            const relPath = `${subDir}/${entry.name}`;
            const key = relPath.toLowerCase();
            if (!seenRelPaths.has(key)) {
              seenRelPaths.add(key);
              filePathsToRead.push({ name: entry.name, relPath });
            }
          }
        }
      } catch (e) {}
    }));

    if (filePathsToRead.length === 0) return;

    const hydratedMap = new Map();
    const vStorage = window.CedarVirtualStorage || window.OutpostVirtualStorage;

    await Promise.all(filePathsToRead.map(async ({ name, relPath }) => {
      try {
        let blob = await readFileFromDirHandle(dirHandle, relPath, 'blob');
        if (!blob || !(blob instanceof Blob) || blob.size === 0) return;
        const dataUrl = await blobToDataUrl(blob);
        // Check if blob on disk had ASCII "data:" bytes and self-heal it into a binary blob
        try {
          const headBuf = await blob.slice(0, 8).arrayBuffer();
          const b = new Uint8Array(headBuf);
          if (b[0] === 100 && b[1] === 97 && b[2] === 116 && b[3] === 97 && b[4] === 58) {
            const repairedBlob = dataUrlToBlob(dataUrl);
            if (repairedBlob && repairedBlob.size > 0) {
              blob = repairedBlob;
              try { await writeFileToDirHandle(dirHandle, relPath, repairedBlob); } catch (e) {}
            }
          }
        } catch (e) {}
        const objectUrl = URL.createObjectURL(blob);
        const info = { filename: name, relPath, blob, objectUrl, dataUrl };
        hydratedMap.set(relPath, info);
        hydratedMap.set(relPath.toLowerCase(), info);
        const isPriorityMedia = relPath.startsWith('media/');
        if (isPriorityMedia || !hydratedMap.has(name)) {
          hydratedMap.set(name, info);
          hydratedMap.set(name.toLowerCase(), info);
        }

        if (vStorage && typeof vStorage.writeBlob === 'function') {
          try {
            if (!relPath.startsWith('media/')) {
              await vStorage.writeBlob(`blog/images/${name}`, blob);
            }
            await vStorage.writeBlob(relPath, blob);
          } catch (e) {}
        }
      } catch (e) {}
    }));

    applyHydratedImageMap(hydratedMap);
  }

  function isSheeshCloudSessionActive() {
    try {
      if (window.SheeshCloud && typeof window.SheeshCloud.getUser === 'function' && window.SheeshCloud.getUser()) return true;
      if (window.SheeshCloud && typeof window.SheeshCloud.hasPendingCloudIntent === 'function' && window.SheeshCloud.hasPendingCloudIntent()) return true;
      if (window.SheeshAuth && typeof window.SheeshAuth.getUser === 'function' && window.SheeshAuth.getUser()) return true;
      if (localStorage.getItem('sheesh_auth_token') || sessionStorage.getItem('sheesh_auth_token_session')) return true;
    } catch (e) {}
    return false;
  }

  async function hydrateImagesFromVirtualStorage() {
    if (isSheeshCloudSessionActive()) return false;
    const vStorage = window.CedarVirtualStorage || window.OutpostVirtualStorage;
    if (!vStorage || typeof vStorage.listFiles !== 'function' || typeof vStorage.readFile !== 'function') return false;

    let configRestoredFromVirtual = false;
    let draftsRestoredFromVirtual = false;
    let vCfg = null;

    // 1. Restore config (branding, author avatars, and newer studio state) from Virtual Vault
    try {
      const vCfgRaw = await vStorage.readFile('editor/config.json', 'json').catch(() => null)
        || await vStorage.readFile('cedar_config.json', 'json').catch(() => null);
      vCfg = typeof vCfgRaw === 'string' ? JSON.parse(vCfgRaw) : vCfgRaw;
      const cfg = window.projectConfig;
      if (vCfg && typeof vCfg === 'object' && cfg && typeof cfg === 'object') {
        const parseTs = (v) => {
          if (!v) return 0;
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) return n;
          const p = Date.parse(v);
          return Number.isFinite(p) ? p : 0;
        };
        const vTs = parseTs(vCfg.lastUpdated);
        const cTs = parseTs(cfg.lastUpdated);
        if (vTs > cTs && !Vault.isConnected()) {
          const cleanVCfg = Object.assign({}, vCfg);
          delete cleanVCfg._vaultRecoveryDrafts;
          Object.assign(cfg, cleanVCfg);
          window.__vaultConfigHydratedAtBoot = true;
          configRestoredFromVirtual = true;
        }

        if (!cfg.design) cfg.design = {};
        if (!cfg.design.branding) cfg.design.branding = {};
        const b = cfg.design.branding;
        const vb = vCfg.design && vCfg.design.branding;
        if (vb) {
          const vOrig = unwrapVaultDataUrl(vb.originalLogo || '');
          const vGen = unwrapVaultDataUrl(vb.generalLogo || '');
          const vTab = unwrapVaultDataUrl(vb.tabLogo || '');
          const bOrig = unwrapVaultDataUrl(b.originalLogo || '');
          const bGen = unwrapVaultDataUrl(b.generalLogo || '');
          const bTab = unwrapVaultDataUrl(b.tabLogo || '');
          if (bOrig !== (b.originalLogo || '')) { b.originalLogo = bOrig; configRestoredFromVirtual = true; }
          if (bGen !== (b.generalLogo || '')) { b.generalLogo = bGen; configRestoredFromVirtual = true; }
          if (bTab !== (b.tabLogo || '')) { b.tabLogo = bTab; configRestoredFromVirtual = true; }

          if ((!b.originalLogo || !b.originalLogo.startsWith('data:')) && (vOrig.startsWith('data:') || vGen.startsWith('data:'))) {
            b.originalLogo = vOrig.startsWith('data:') ? vOrig : vGen;
            configRestoredFromVirtual = true;
          }
          if ((!b.generalLogo || !b.generalLogo.startsWith('data:')) && (vGen.startsWith('data:') || vOrig.startsWith('data:'))) {
            b.generalLogo = vGen.startsWith('data:') ? vGen : vOrig;
            cfg.logo = b.generalLogo;
            configRestoredFromVirtual = true;
          }
          if ((!b.tabLogo || !b.tabLogo.startsWith('data:')) && !b.faviconExplicitlyRemoved && vTab.startsWith('data:')) {
            b.tabLogo = vTab;
            configRestoredFromVirtual = true;
          }
        }

        if (Array.isArray(vCfg.authors) && vCfg.authors.length > 0) {
          if (!Array.isArray(cfg.authors) || cfg.authors.length === 0) {
            cfg.authors = vCfg.authors.map(a => a && typeof a === 'object' ? Object.assign({}, a, { avatar: unwrapVaultDataUrl(a.avatar || '') }) : a);
            configRestoredFromVirtual = true;
          } else {
            cfg.authors.forEach(a => {
              if (!a || typeof a !== 'object') return;
              const curAv = unwrapVaultDataUrl(a.avatar || '');
              if (curAv !== (a.avatar || '')) {
                a.avatar = curAv;
                configRestoredFromVirtual = true;
              }
              if (!a.avatar || !a.avatar.startsWith('data:')) {
                const match = vCfg.authors.find(va => va && typeof va === 'object' && String(va.name || '').trim().toLowerCase() === String(a.name || '').trim().toLowerCase());
                const vAv = unwrapVaultDataUrl((match && match.avatar) || vCfg.authorAvatar || '');
                if (vAv && vAv.startsWith('data:')) {
                  a.avatar = vAv;
                  cfg.authorAvatar = vAv;
                  configRestoredFromVirtual = true;
                }
              }
            });
          }
        }
        if (vCfg.authorAvatar) {
          const vAuthAv = unwrapVaultDataUrl(vCfg.authorAvatar);
          const cAuthAv = unwrapVaultDataUrl(cfg.authorAvatar || '');
          if ((!cAuthAv || !cAuthAv.startsWith('data:')) && vAuthAv.startsWith('data:')) {
            cfg.authorAvatar = vAuthAv;
            configRestoredFromVirtual = true;
          }
        }
      }
    } catch (e) {}

    // 2. Restore drafts from editor/drafts.json (or _vaultRecoveryDrafts) in Virtual Vault if newer or fuller than localStorage
    if (!Vault.isConnected()) {
      try {
        let vDraftsRaw = await vStorage.readFile('editor/drafts.json', 'json').catch(() => null)
          || await vStorage.readFile('writer/drafts.json', 'json').catch(() => null);
        let vDrafts = typeof vDraftsRaw === 'string' ? JSON.parse(vDraftsRaw) : vDraftsRaw;
        const recoveryList = (vCfg && Array.isArray(vCfg._vaultRecoveryDrafts)) ? vCfg._vaultRecoveryDrafts : null;
        if (Array.isArray(recoveryList) && recoveryList.length > 0) {
          if (!Array.isArray(vDrafts) || vDrafts.length === 0) {
            vDrafts = recoveryList;
          } else {
            const byId = new Map(vDrafts.filter(Boolean).map(d => [d.id, d]));
            recoveryList.forEach(rd => {
              if (!rd || !rd.id) return;
              const ex = byId.get(rd.id);
              if (!ex || String(rd.markdown || '').length > String(ex.markdown || '').length || Number(rd.updatedAt || 0) > Number(ex.updatedAt || 0)) {
                byId.set(rd.id, rd);
              }
            });
            vDrafts = Array.from(byId.values());
          }
        }
        if (Array.isArray(vDrafts) && vDrafts.length > 0) {
          const currentAll = (window.CedarStore && typeof window.CedarStore.getAllDrafts === 'function')
            ? window.CedarStore.getAllDrafts()
            : (Array.isArray(window.drafts) ? window.drafts : []);
          const localById = new Map();
          currentAll.forEach(d => { if (d && d.id) localById.set(d.id, d); });
          let needsHydrate = false;
          const mergedDrafts = [...currentAll];

          const deletedIdsSet = (window.CedarStore && typeof window.CedarStore.getDeletedIdsSet === 'function')
            ? window.CedarStore.getDeletedIdsSet()
            : new Set((window.projectConfig && Array.isArray(window.projectConfig.deletedDraftIds)) ? window.projectConfig.deletedDraftIds.map(String) : []);
          const deletedCatsLower = new Set(
            ((window.projectConfig && Array.isArray(window.projectConfig.deletedCategories)) ? window.projectConfig.deletedCategories : [])
              .map(c => String(c || '').trim().toLowerCase())
              .filter(Boolean)
          );
          const activeCatsLower = new Set(
            ((window.projectConfig && Array.isArray(window.projectConfig.categories)) ? window.projectConfig.categories : [])
              .map(c => String(c || '').trim().toLowerCase())
              .filter(Boolean)
          );
          const renamedMap = (window.projectConfig && window.projectConfig.renamedCategories && typeof window.projectConfig.renamedCategories === 'object')
            ? window.projectConfig.renamedCategories
            : {};

          vDrafts.forEach(vd => {
            if (!vd || !vd.id) return;
            if (deletedIdsSet.has(String(vd.id))) return;
            const isCatPage = Boolean(vd.isCategoryAggregate || String(vd.id || '').startsWith('page_cat_'));
            if (isCatPage) {
              const catTitleLower = String(vd.categoryAggregate || vd.title || '').trim().toLowerCase();
              if (deletedCatsLower.has(catTitleLower) || !activeCatsLower.has(catTitleLower)) {
                return;
              }
            } else if (vd.type !== 'page') {
              if (vd.tag) {
                const tagLow = String(vd.tag).trim().toLowerCase();
                if (renamedMap[tagLow]) vd.tag = renamedMap[tagLow];
                if (deletedCatsLower.has(String(vd.tag).trim().toLowerCase())) vd.tag = '';
              }
              if (Array.isArray(vd.categories)) {
                vd.categories = vd.categories
                  .map(c => {
                    const cLow = String(c || '').trim().toLowerCase();
                    return renamedMap[cLow] || c;
                  })
                  .filter(c => c && !deletedCatsLower.has(String(c).trim().toLowerCase()));
              }
            }
            // Register any embedded draft images with dataUrl into window.imageRegistry
            if (Array.isArray(vd.images)) {
              window.imageRegistry = window.imageRegistry || new Map();
              vd.images.forEach(im => {
                if (im && im.filename && im.dataUrl && String(im.dataUrl).startsWith('data:')) {
                  const cleanUrl = unwrapVaultDataUrl(im.dataUrl);
                  im.dataUrl = cleanUrl;
                  im.src = cleanUrl;
                  const regEntry = {
                    filename: im.filename,
                    relativePath: im.relativePath || `/blog/images/${im.filename}`,
                    dataUrl: cleanUrl,
                    src: cleanUrl
                  };
                  window.imageRegistry.set(im.filename, regEntry);
                  window.imageRegistry.set(`blog/images/${im.filename}`, regEntry);
                  window.imageRegistry.set(`/blog/images/${im.filename}`, regEntry);
                }
              });
            }
            const localItem = localById.get(vd.id);
            if (!localItem) {
              mergedDrafts.push(vd);
              localById.set(vd.id, vd);
              needsHydrate = true;
            } else {
              const vTime = Number(vd.updatedAt || vd.createdAt || 0);
              const lTime = Number(localItem.updatedAt || localItem.createdAt || 0);
              const vMdLen = String(vd.markdown || '').trim().length;
              const lMdLen = String(localItem.markdown || '').trim().length;
              if (vTime > lTime || (vd.type === 'post' && vMdLen > lMdLen + 20)) {
                Object.assign(localItem, vd);
                if (vTime < lTime) localItem.updatedAt = Date.now();
                if (window.currentDraft && window.currentDraft.id === localItem.id) {
                  Object.assign(window.currentDraft, localItem);
                }
                needsHydrate = true;
              } else if (Array.isArray(vd.images) && vd.images.length > 0) {
                if (!Array.isArray(localItem.images)) localItem.images = [];
                let imgsMerged = false;
                vd.images.forEach(vim => {
                  if (!vim || !vim.filename) return;
                  const existing = localItem.images.find(lim => lim && lim.filename === vim.filename);
                  if (!existing) {
                    localItem.images.push(vim);
                    imgsMerged = true;
                  } else if (!existing.dataUrl && vim.dataUrl && String(vim.dataUrl).startsWith('data:')) {
                    existing.dataUrl = vim.dataUrl;
                    existing.src = vim.dataUrl;
                    imgsMerged = true;
                  }
                });
                if (imgsMerged) {
                  if (window.currentDraft && window.currentDraft.id === localItem.id) {
                    window.currentDraft.images = localItem.images;
                  }
                  needsHydrate = true;
                }
              }
            }
          });

          if (needsHydrate) {
            if (window.CedarStore && typeof window.CedarStore.hydrateFromList === 'function') {
              window.CedarStore.hydrateFromList(mergedDrafts);
              window.drafts = window.CedarStore.getAllDrafts();
              if (typeof window.CedarStore.persistToLocalStorage === 'function') {
                window.CedarStore.persistToLocalStorage(window.drafts);
              }
            } else {
              window.drafts = mergedDrafts;
            }
            if (window.currentDraft && window.currentDraft.id && window.CedarStore && typeof window.CedarStore.get === 'function') {
              const updatedCur = window.CedarStore.get(window.currentDraft.id);
              if (updatedCur) window.currentDraft = updatedCur;
            }
            window.__vaultDraftsHydratedAtBoot = true;
            draftsRestoredFromVirtual = true;
          }
        }
      } catch (e) {}
    }

    const isImgFile = (name) => /\.(webp|jpg|jpeg|png|gif|svg|ico|avif)$/i.test(String(name || ''));
    let allFiles = [];
    try {
      allFiles = await vStorage.listFiles('', true);
    } catch (e) {
      return configRestoredFromVirtual || draftsRestoredFromVirtual;
    }
    if (!Array.isArray(allFiles)) allFiles = [];

    const imgFiles = [];
    const seenRelPaths = new Set();
    for (const f of allFiles) {
      if (!f || f.kind === 'directory') continue;
      const name = f.name || String(f.path || '').split('/').pop();
      if (name && isImgFile(name)) {
        const relPath = f.path || `blog/images/${name}`;
        const key = relPath.toLowerCase();
        if (!seenRelPaths.has(key)) {
          seenRelPaths.add(key);
          imgFiles.push({ name, relPath });
        }
      }
    }

    const hydratedMap = new Map();
    if (imgFiles.length > 0) {
      await Promise.all(imgFiles.map(async ({ name, relPath }) => {
        try {
          if (window.imageRegistry && window.imageRegistry.has(relPath)) {
            const existing = window.imageRegistry.get(relPath);
            if (existing && existing.dataUrl && existing.dataUrl.startsWith('data:')) {
              const cleanExisting = unwrapVaultDataUrl(existing.dataUrl);
              if (cleanExisting === existing.dataUrl && existing.blob instanceof Blob) {
                const info = { filename: name, relPath, blob: existing.blob, objectUrl: existing.objectUrl, dataUrl: cleanExisting };
                hydratedMap.set(relPath, info);
                hydratedMap.set(relPath.toLowerCase(), info);
                const isPriorityMedia = relPath.startsWith('media/');
                if (isPriorityMedia || !hydratedMap.has(name)) {
                  hydratedMap.set(name, info);
                  hydratedMap.set(name.toLowerCase(), info);
                }
                return;
              }
            }
          }
          const blob = await vStorage.readFile(relPath, 'blob');
          if (!blob || !(blob instanceof Blob) || blob.size === 0) return;
          const objectUrl = URL.createObjectURL(blob);
          const dataUrl = await blobToDataUrl(blob);
          const info = { filename: name, relPath, blob, objectUrl, dataUrl };
          hydratedMap.set(relPath, info);
          hydratedMap.set(relPath.toLowerCase(), info);
          const isPriorityMedia = relPath.startsWith('media/');
          if (isPriorityMedia || !hydratedMap.has(name)) {
            hydratedMap.set(name, info);
            hydratedMap.set(name.toLowerCase(), info);
          }
        } catch (e) {}
      }));
    }

    const mapChanged = hydratedMap.size > 0 ? applyHydratedImageMap(hydratedMap) : false;
    if (mapChanged) {
      window.__vaultDraftsHydratedAtBoot = true;
    }
    const changed = mapChanged || configRestoredFromVirtual || draftsRestoredFromVirtual;
    if (configRestoredFromVirtual && !mapChanged && typeof window.saveProjectToStorage === 'function') {
      try { window.saveProjectToStorage(); } catch (e) {}
    }
    if (changed) {
      if (draftsRestoredFromVirtual && typeof window.syncDraftToForm === 'function' && window.currentDraft) {
        try { window.syncDraftToForm(); } catch (e) {}
      }
      if (typeof window.hydrateCanvasImages === 'function') {
        const canvasProse = document.getElementById('rich-canvas-prose');
        if (canvasProse) window.hydrateCanvasImages(canvasProse, window.currentDraft);
      }
      if (typeof window.updateCoverPreview === 'function') window.updateCoverPreview();
      if (typeof window.renderDashboard === 'function') window.renderDashboard();
      if (typeof window.renderAllPostsGrid === 'function') window.renderAllPostsGrid();
      if (typeof window.renderDerivedMediaLibrary === 'function') window.renderDerivedMediaLibrary();
      if (typeof window.renderProjectSettings === 'function') window.renderProjectSettings();
      if (typeof window.renderSettingsAuthorProfile === 'function') window.renderSettingsAuthorProfile();
      if (typeof window.renderDesigner === 'function') window.renderDesigner();
    }
    return changed;
  }

  async function resolveVisiblePath() {
    if (rootHandle && rootHandle.isServerBridge && rootHandle.path) {
      return rootHandle.path;
    }
    const folderName = rootHandle ? rootHandle.name : '';
    let savedPath = ((localStorage.getItem('cedar_vault_path') || localStorage.getItem('outpost_vault_path')) || window.projectConfig?.vaultPath || '').trim();

    if (savedPath) {
      return savedPath;
    }

    if (folderName && isLocalServer()) {
      try {
        const res = await fetch(`/api/vault-path?folder=${encodeURIComponent(folderName)}`);
        if (res.ok) {
          const data = await res.json();
          if (data && data.defaultPath) {
            localStorage.setItem('cedar_vault_path', data.defaultPath);
            if (window.projectConfig) window.projectConfig.vaultPath = data.defaultPath;
            return data.defaultPath;
          }
        }
      } catch (e) {}
    }

    return savedPath || folderName || 'In-Browser Storage (No Local Folder Linked)';
  }

  async function writeVaultFile(path, data) {
    if (_isLoadingFromFolder) {
      return true;
    }
    if (rootHandle) {
      await writeFileToDirHandle(rootHandle, path, data);
    }

    // Mirror to High-Capacity Virtual Vault (OPFS / IndexedDB)
    if ((window.CedarVirtualStorage || window.OutpostVirtualStorage) && typeof (window.CedarVirtualStorage || window.OutpostVirtualStorage).writeFile === 'function') {
      try {
        await (window.CedarVirtualStorage || window.OutpostVirtualStorage).writeFile(path, data);
      } catch (err) {
        console.warn('[Vault] Virtual Vault mirror write warning:', err);
      }
    }

    if (!rootHandle && !(window.CedarVirtualStorage || window.OutpostVirtualStorage)) {
      throw new Error('Vault is not connected.');
    }
    return true;
  }

  async function readVaultFile(path, as = 'text') {
    if (rootHandle) {
      if (rootHandle.isServerBridge) {
        return await readFileFromDirHandle(rootHandle, path, as);
      }
      try {
        const fileHandle = await resolvePathHandle(path, false, 'file');
        const file = await fileHandle.getFile();
        if (as === 'json') {
          const text = await file.text();
          return JSON.parse(text.replace(/^\uFEFF/, ''));
        } else if (as === 'blob') {
          const ab = await file.arrayBuffer();
          return new Blob([ab], { type: file.type || '' });
        } else if (as === 'arrayBuffer' || as === 'arraybuffer') {
          return await file.arrayBuffer();
        } else {
          return await file.text();
        }
      } catch (e) {
        if (e.name !== 'NotFoundError') throw e;
      }
    }

    // Fall back to High-Capacity Virtual Vault (OPFS / IndexedDB)
    if ((window.CedarVirtualStorage || window.OutpostVirtualStorage) && typeof (window.CedarVirtualStorage || window.OutpostVirtualStorage).readFile === 'function') {
      try {
        return await (window.CedarVirtualStorage || window.OutpostVirtualStorage).readFile(path, as.toLowerCase());
      } catch (e) {
        return null;
      }
    }

    if (!rootHandle) throw new Error('Vault is not connected.');
    return null;
  }

  async function listVaultDirectory(dirPath = '', recursive = false) {
    const results = [];
    const seenPaths = new Set();

    if (rootHandle) {
      if (rootHandle.isServerBridge && rootHandle.path) {
        async function scanBridge(currentPath) {
          const items = await listSubfolderEntries(rootHandle, currentPath);
          for (const item of items) {
            const entryPath = currentPath ? `${currentPath}/${item.name}` : item.name;
            results.push({
              name: item.name,
              kind: item.kind,
              path: entryPath
            });
            seenPaths.add(entryPath);
            if (recursive && item.kind === 'directory') {
              await scanBridge(entryPath);
            }
          }
        }
        await scanBridge(dirPath.replace(/^\/+|\/+$/g, ''));
      } else {
        try {
          let targetHandle = rootHandle;
          if (dirPath && dirPath !== '.' && dirPath !== '/') {
            targetHandle = await resolvePathHandle(dirPath, false, 'directory');
          }

          async function scan(handle, currentPath) {
            for await (const [name, entry] of handle.entries()) {
              const entryPath = currentPath ? `${currentPath}/${name}` : name;
              results.push({
                name,
                kind: entry.kind,
                path: entryPath
              });
              seenPaths.add(entryPath);
              if (recursive && entry.kind === 'directory') {
                await scan(entry, entryPath);
              }
            }
          }

          await scan(targetHandle, dirPath.replace(/^\/+|\/+$/g, ''));
        } catch (e) {
          if (e.name !== 'NotFoundError') {
            console.warn('[Vault] listDirectory error:', e);
          }
        }
      }
    }

    // Also include files from Virtual Vault
    if ((window.CedarVirtualStorage || window.OutpostVirtualStorage) && typeof (window.CedarVirtualStorage || window.OutpostVirtualStorage).listFiles === 'function') {
      try {
        const vFiles = await (window.CedarVirtualStorage || window.OutpostVirtualStorage).listFiles(dirPath, recursive);
        vFiles.forEach(vf => {
          if (!seenPaths.has(vf.path)) {
            seenPaths.add(vf.path);
            results.push(vf);
          }
        });
      } catch (e) {}
    }

    return results;
  }

  async function deleteVaultFile(path) {
    if (!rootHandle) return false;
    return await removeDirEntry(rootHandle, path);
  }

  // Ensures standard folder layout: editor/, writer/, blog/{drafts,published,hidden}/, pages/{published,hidden}/, media/, backups/, vault.json
  async function ensureVaultStructure() {
    if (!rootHandle) return;
    try {
      if (!rootHandle.isServerBridge) {
        await rootHandle.getDirectoryHandle('editor', { create: true });
        await rootHandle.getDirectoryHandle('writer', { create: true });

        const blogDir = await rootHandle.getDirectoryHandle('blog', { create: true });
        await blogDir.getDirectoryHandle('drafts', { create: true });
        await blogDir.getDirectoryHandle('published', { create: true });
        await blogDir.getDirectoryHandle('hidden', { create: true });

        const pagesDir = await rootHandle.getDirectoryHandle('pages', { create: true });
        await pagesDir.getDirectoryHandle('published', { create: true });
        await pagesDir.getDirectoryHandle('hidden', { create: true });
        try { await pagesDir.removeEntry('drafts', { recursive: true }); } catch (e) {}

        const mediaDir = await rootHandle.getDirectoryHandle('media', { create: true });
        mediaDir.getDirectoryHandle('branding', { create: true });
        mediaDir.getDirectoryHandle('authors', { create: true });

        await rootHandle.getDirectoryHandle('backups', { create: true });
      } else {
        await removeDirEntry(rootHandle, 'pages/drafts');
      }

      // Ensure .cfignore & .gitignore exist
      try {
        const hasCf = await readFileFromDirHandle(rootHandle, '.cfignore', 'text');
        if (!hasCf || !hasCf.includes('milestones')) {
          const cfIgnore = [
            '# Cedar Guardrails - Do NOT deploy internal, draft, milestone, or hidden assets',
            'editor/',
            'writer/',
            'static-writer/',
            'blog/drafts/',
            'blog/hidden/',
            'pages/hidden/',
            'drafts/',
            'milestones/',
            'hidden/',
            'backups/',
            'notes/',
            '*.draft.*',
            '**/draft.json',
            'drafts.json',
            'milestones.json',
            '**/milestones.json',
            'vault.json',
            'notes.json',
            'sync.json',
            '_authors_archive/',
            '_designer_archive/',
            '_legacy_archive/',
            '_notes_archive/',
            '__pycache__/'
          ].join('\n') + '\n';
          await writeFileToDirHandle(rootHandle, '.cfignore', cfIgnore);
          await writeFileToDirHandle(rootHandle, '.gitignore', cfIgnore);
        }
      } catch (e) {}

      // Read or create vault.json
      let meta = await readVaultFile(METADATA_FILE, 'json');
      if (!meta) {
        meta = {
          name: rootHandle.name || 'Cedar Vault',
          createdAt: new Date().toISOString(),
          lastSyncedAt: new Date().toISOString(),
          version: '1.0',
          site: 'Cedar'
        };
        await writeVaultFile(METADATA_FILE, meta);
      } else {
        meta.lastSyncedAt = new Date().toISOString();
        await writeVaultFile(METADATA_FILE, meta);
      }
      vaultInfo = meta;
    } catch (e) {
      console.warn('[Vault] ensureVaultStructure notice:', e);
    }
  }

  // =========================================================================
  // PUBLIC VAULT API
  // =========================================================================
  function safeVaultSetItem(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch (e) {
      try {
        localStorage.removeItem('cedar_activity_log');
        localStorage.removeItem('cedar_browser_backup_drafts');
        localStorage.removeItem('cedar_browser_backup_project');
        localStorage.removeItem('outpost_browser_backup_drafts');
        localStorage.removeItem('outpost_browser_backup_project');
        localStorage.setItem(key, val);
      } catch (_) {}
    }
  }

  const Vault = {
    isSupported() {
      const hasFsa = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
      const isLocalHost = typeof window !== 'undefined' && (
        window.location.hostname === 'localhost' ||
        window.location.hostname === '127.0.0.1' ||
        window.location.protocol === 'file:'
      );
      return hasFsa || isLocalHost;
    },

    isNativeFsaSupported() {
      return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
    },

    isConnected() {
      return rootHandle !== null;
    },

    getFolderName() {
      return rootHandle ? rootHandle.name : null;
    },

    getRootHandle() {
      return rootHandle;
    },

    createServerBridgeHandle,

    async setRootHandle(handle) {
      rootHandle = handle;
      if (handle) {
        try { localStorage.removeItem('cedar_vault_disconnected'); } catch (e) {}
        try { localStorage.removeItem('outpost_vault_disconnected'); } catch (e) {}
        if (handle.isServerBridge) {
          safeVaultSetItem('cedar_vault_mode', 'server_bridge');
          safeVaultSetItem('cedar_vault_path', handle.path);
          safeVaultSetItem('cedar_vault_name', handle.name);
          safeVaultSetItem('cedar_vault_connected', '1');
        } else {
          await saveHandleToDb(handle);
          try { localStorage.removeItem('cedar_vault_mode'); } catch (e) {}
          try { localStorage.removeItem('outpost_vault_mode'); } catch (e) {}
          if (handle.name) safeVaultSetItem('cedar_vault_name', handle.name);
          safeVaultSetItem('cedar_vault_connected', '1');
        }
        await ensureVaultStructure();
        this.emit('connected', { name: handle.name, info: vaultInfo });
      } else {
        vaultInfo = null;
        try {
          safeVaultSetItem('cedar_vault_disconnected', '1');
          try { safeVaultSetItem('outpost_vault_disconnected', '1'); } catch(e){}
          localStorage.removeItem('cedar_vault_connected');
          localStorage.removeItem('cedar_vault_path');
          localStorage.removeItem('cedar_vault_name');
          localStorage.removeItem('cedar_vault_mode');
          localStorage.removeItem('outpost_vault_connected');
          localStorage.removeItem('outpost_vault_path');
          localStorage.removeItem('outpost_vault_name');
          localStorage.removeItem('outpost_vault_mode');
        } catch (e) {}
        await removeHandleFromDb();
        this.emit('disconnected');
      }
      updateAllVaultBadges();
      return rootHandle;
    },

    async verifyPermission(fileHandle, readWrite = true) {
      if (fileHandle && fileHandle.isServerBridge) return true;
      return await verifyPermission(fileHandle, readWrite);
    },

    resolvePathOnHandle,
    writeFileToDirHandle,
    readFileFromDirHandle,
    isHandleAccessible,
    isExistingCedarFolder,
    isExistingOutpostFolder,
    copyBlogToFolder,
    loadBlogFromFolder,
    hydrateImagesFromVirtualStorage,
    resolveVisiblePath,
    removeHandleFromDb,

    getVaultInfo() {
      return vaultInfo;
    },

    async connect() {
      if (!this.isSupported()) {
        throw new Error('Native folder sync is not supported in this environment.');
      }

      if (this.isNativeFsaSupported()) {
        try {
          let handle;
          try {
            handle = await window.showDirectoryPicker({
              mode: 'readwrite',
              startIn: 'documents'
            });
          } catch (pickerErr) {
            if (pickerErr && pickerErr.name === 'AbortError') throw pickerErr;
            handle = await window.showDirectoryPicker({
              mode: 'readwrite'
            });
          }

          const hasPerm = await verifyPermission(handle, true);
          if (!hasPerm) {
            throw new Error('Permission to access directory was denied.');
          }

          await saveHandleToDb(handle);
          const hasExistingBlog = await isExistingCedarFolder(handle);
          try { localStorage.removeItem('cedar_vault_disconnected'); } catch (e) {}
          try { localStorage.removeItem('outpost_vault_disconnected'); } catch (e) {}
          if (handle && handle.name) safeVaultSetItem('cedar_vault_name', handle.name);
          safeVaultSetItem('cedar_vault_connected', '1');
          if (hasExistingBlog) {
            await loadBlogFromFolder(handle);
          }
          rootHandle = handle;
          await ensureVaultStructure();
          this.emit('connected', { name: handle.name, info: vaultInfo });
          updateAllVaultBadges();
          return handle;
        } catch (err) {
          if (err.name === 'AbortError') return null; // User cancelled
          console.error('[Vault] Connection failed:', err);
          throw err;
        }
      } else {
        // Fallback for Firefox and non-FSA environments
        if (((window.Cedar && window.Cedar.vaultSync) || (window.Outpost && window.Outpost.vaultSync)) && typeof window.Outpost.vaultSync.openServerBridgeModal === 'function') {
          ((window.Cedar.vaultSync) || (window.Outpost.vaultSync)).openServerBridgeModal('initial');
          return null;
        }
      }
    },

    async reconnectIfPossible() {
      try {
        if (isSheeshCloudSessionActive()) {
          await this.disconnect();
          return false;
        }
      } catch (_) {}

      const isExplicitlyDisconnected = localStorage.getItem('cedar_vault_disconnected') === '1';
      if (isExplicitlyDisconnected) return false;

      // 1. Try Native FSA if handle is in DB and permission is still granted
      if (this.isNativeFsaSupported()) {
        try {
          const savedHandle = await getHandleFromDb();
          if (savedHandle) {
            window.__cedarCachedSavedHandle = savedHandle;
            let permState = 'prompt';
            try {
              permState = await savedHandle.queryPermission({ mode: 'readwrite' });
            } catch (e) {}
            if (permState === 'granted') {
              const accessible = await isHandleAccessible(savedHandle);
              if (accessible) {
                await loadBlogFromFolder(savedHandle);
                rootHandle = savedHandle;
                await ensureVaultStructure();
                safeVaultSetItem('cedar_vault_connected', '1');
                safeVaultSetItem('cedar_vault_name', savedHandle.name);
                this.emit('connected', { name: savedHandle.name, info: vaultInfo });
                updateAllVaultBadges();
                return true;
              } else {
                // The folder was renamed or moved on disk — clear stale handle so we never wipe drafts
                console.warn('[Vault] Saved handle "' + savedHandle.name + '" was renamed or moved on disk.');
                await removeHandleFromDb();
                window.__cedarCachedSavedHandle = null;
                rootHandle = null;
                updateAllVaultBadges('disconnected');
                if (typeof window.showToast === 'function' && !isLocalServer()) {
                  setTimeout(() => {
                    window.showToast(`Folder "${savedHandle.name}" was renamed or moved — please re-select your blog folder.`, 5000);
                  }, 400);
                }
              }
            } else {
              // Permission requires a user gesture (e.g. after browser restart); unlock automatically on first interaction
              updateAllVaultBadges('needs-permission');
              if (!window.__cedarAutoUnlockBound) {
                window.__cedarAutoUnlockBound = true;
                const unlockOnGesture = () => {
                  window.removeEventListener('pointerdown', unlockOnGesture, true);
                  window.removeEventListener('keydown', unlockOnGesture, true);
                  window.__cedarAutoUnlockBound = false;
                  Vault.requestSavedPermission(savedHandle).catch(() => {});
                };
                window.addEventListener('pointerdown', unlockOnGesture, { capture: true, once: true });
                window.addEventListener('keydown', unlockOnGesture, { capture: true, once: true });
              }
            }
          }
        } catch (e) {
          console.warn('[Vault] Auto-reconnect native FSA failed:', e);
        }
      }

      // 2. Check stored external user Vault path (never use the Cedar application directory itself)
      if (isLocalServer()) {
        let savedPath = ((localStorage.getItem('cedar_vault_path') || localStorage.getItem('outpost_vault_path')) || window.projectConfig?.vaultPath || '').trim();
        if (savedPath && /[\\/]website[\\/]cedar[\\/]?$/i.test(savedPath)) {
          savedPath = '';
          try { localStorage.removeItem('cedar_vault_path'); } catch (e) {}
          try { localStorage.removeItem('outpost_vault_path'); } catch (e) {}
          if (window.projectConfig) delete window.projectConfig.vaultPath;
        }
        let isConn = (localStorage.getItem('cedar_vault_connected') || localStorage.getItem('outpost_vault_connected')) === '1' || Boolean(savedPath);

        if ((isConn || savedPath) && savedPath) {
          const savedName = (localStorage.getItem('cedar_vault_name') || localStorage.getItem('outpost_vault_name')) || savedPath.split(/[\\/]/).filter(Boolean).pop() || 'Vault';
          const bridgeHandle = createServerBridgeHandle(savedPath, savedName);
          if (await isHandleAccessible(bridgeHandle)) {
            await loadBlogFromFolder(bridgeHandle);
            rootHandle = bridgeHandle;
            await ensureVaultStructure();
            safeVaultSetItem('cedar_vault_connected', '1');
            safeVaultSetItem('cedar_vault_path', savedPath);
            safeVaultSetItem('cedar_vault_name', savedName);
            this.emit('connected', { name: rootHandle.name, info: vaultInfo });
            updateAllVaultBadges();
            return true;
          }
        }
      }

      return false;
    },

    async requestSavedPermission(preloadedHandle) {
      let savedHandle = preloadedHandle || window.__cedarCachedSavedHandle || null;
      let granted = false;
      // Call requestPermission synchronously on the first turn if we already have the handle so transient user activation is never lost
      if (savedHandle && typeof savedHandle.requestPermission === 'function') {
        try {
          const perm = await savedHandle.requestPermission({ mode: 'readwrite' });
          granted = (perm === 'granted');
        } catch (e) {
          granted = await verifyPermission(savedHandle, true);
        }
      } else {
        savedHandle = await getHandleFromDb();
        if (savedHandle) {
          window.__cedarCachedSavedHandle = savedHandle;
          granted = await verifyPermission(savedHandle, true);
        }
      }
      if (savedHandle && granted) {
        const accessible = await isHandleAccessible(savedHandle);
        if (!accessible) {
          await removeHandleFromDb();
          window.__cedarCachedSavedHandle = null;
          rootHandle = null;
          updateAllVaultBadges('disconnected');
          if (typeof window.showToast === 'function') {
            window.showToast(`Folder "${savedHandle.name}" was renamed or moved — please select your blog folder.`, 4500);
          }
          return false;
        }
        await loadBlogFromFolder(savedHandle);
        rootHandle = savedHandle;
        await ensureVaultStructure();
        safeVaultSetItem('cedar_vault_connected', '1');
        safeVaultSetItem('cedar_vault_name', savedHandle.name);
        this.emit('connected', { name: savedHandle.name, info: vaultInfo });
        updateAllVaultBadges();
        return true;
      }
      return false;
    },

    async disconnect() {
      rootHandle = null;
      vaultInfo = null;
      await removeHandleFromDb();
      try {
        localStorage.setItem('cedar_vault_disconnected', '1');
        try { localStorage.setItem('outpost_vault_disconnected', '1'); } catch (e) {}
        localStorage.removeItem('cedar_vault_connected');
        localStorage.removeItem('cedar_vault_path');
        localStorage.removeItem('cedar_vault_name');
        localStorage.removeItem('cedar_vault_mode');
        localStorage.removeItem('outpost_vault_connected');
        localStorage.removeItem('outpost_vault_path');
        localStorage.removeItem('outpost_vault_name');
        localStorage.removeItem('outpost_vault_mode');
      } catch (e) {}
      this.emit('disconnected');
      updateAllVaultBadges();
    },

    async readFile(path, as = 'text') {
      return await readVaultFile(path, as);
    },

    async writeFile(path, data) {
      const res = await writeVaultFile(path, data);
      this.emit('file-written', { path });
      return res;
    },

    async deleteFile(path) {
      const res = await deleteVaultFile(path);
      this.emit('file-deleted', { path });
      return res;
    },

    async listFiles(dirPath = '', recursive = false) {
      return await listVaultDirectory(dirPath, recursive);
    },

    async exportZip() {
      const filesToZip = [];

      if (rootHandle) {
        // Collect all files from the live folder recursively
        const allEntries = await listVaultDirectory('', true);
        for (const entry of allEntries) {
          if (entry.kind === 'file') {
            try {
              const data = await readVaultFile(entry.path, 'blob');
              if (data) {
                filesToZip.push({ name: entry.path, data });
              }
            } catch (e) {
              console.warn('[Vault] Skip file on export:', entry.path, e);
            }
          }
        }
      } else {
        // Fallback: bundle local browser storage (drafts, settings) into zip
        const drafts = localStorage.getItem('sheesh_static_writer_drafts_v2') || localStorage.getItem('sheesh_static_writer_drafts') || '[]';
        filesToZip.push({
          name: 'editor/drafts.json',
          data: drafts
        });
        filesToZip.push({
          name: 'writer/drafts.json',
          data: drafts
        });
        const projectRaw = localStorage.getItem('sheesh_static_writer_project_v1');
        if (projectRaw) {
          try {
            const pObj = JSON.parse(projectRaw);
            pObj.schemaVersion = pObj.schemaVersion || 150;
            pObj.buildToken = pObj.buildToken || 'v150';
            filesToZip.push({
              name: 'config.json',
              data: JSON.stringify(pObj, null, 2)
            });
          } catch (e) {
            filesToZip.push({ name: 'config.json', data: projectRaw });
          }
        }
        filesToZip.push({
          name: 'vault.json',
          data: JSON.stringify({
            name: 'Browser Local Vault',
            exportedAt: new Date().toISOString(),
            source: 'Cedar High-Capacity Virtual Vault'
          }, null, 2)
        });

        // Collect all assets and files stored in High-Capacity Virtual Vault (OPFS/IndexedDB)
        if ((window.CedarVirtualStorage || window.OutpostVirtualStorage) && typeof (window.CedarVirtualStorage || window.OutpostVirtualStorage).listFiles === 'function') {
          try {
            const vEntries = await (window.CedarVirtualStorage || window.OutpostVirtualStorage).listFiles('', true);
            for (const ve of vEntries) {
              if (ve.kind === 'file') {
                if (ve.path === 'editor/drafts.json' || ve.path === 'writer/drafts.json' || ve.path === 'static-writer/drafts.json' || ve.path === 'config.json' || ve.path === 'vault.json') {
                  continue;
                }
                try {
                  const blob = await (window.CedarVirtualStorage || window.OutpostVirtualStorage).readBlob(ve.path);
                  if (blob) {
                    filesToZip.push({ name: ve.path, data: blob });
                  }
                } catch (e) {}
              }
            }
          } catch (e) {
            console.warn('[Vault] Error collecting virtual files for export:', e);
          }
        }
      }

      if (filesToZip.length === 0) {
        filesToZip.push({
          name: 'vault.json',
          data: JSON.stringify({ name: 'Empty Vault', createdAt: new Date().toISOString() }, null, 2)
        });
      }

      const zipBytes = await createZipArchive(filesToZip);
      return new Blob([zipBytes], { type: 'application/zip' });
    },

    parseZipArchive,
    createZipArchive,

    async importZip(fileOrBlob) {
      const arrayBuf = await fileOrBlob.arrayBuffer();
      const extractedFiles = await parseZipArchive(arrayBuf);

      let importedCount = 0;
      for (const file of extractedFiles) {
        const targetFileName = file.name.replace(/^static-writer\//, 'editor/').replace(/^writer\//, 'editor/');
        if (rootHandle) {
          await writeVaultFile(targetFileName, file.data);
          importedCount++;
        }

        // Sync drafts to browser localStorage
        if (file.name.includes('drafts.json')) {
          const text = new TextDecoder().decode(file.data);
          localStorage.setItem('sheesh_static_writer_drafts_v2', text);
          if (!rootHandle) importedCount++;
        }

        // Sync project configuration to browser localStorage
        if (file.name === 'config.json' || file.name.endsWith('/config.json')) {
          const text = new TextDecoder().decode(file.data);
          try {
            const cfg = JSON.parse(text);
            localStorage.setItem('sheesh_static_writer_project_v1', text);
            if (cfg.domain) {
              localStorage.setItem('cedar_user_domain', cfg.domain);
            }
            if (!rootHandle) importedCount++;
          } catch (e) {
            console.warn('[Vault] Failed to parse config.json during import:', e);
          }
        }
      }

      this.emit('imported', { count: importedCount, total: extractedFiles.length });
      return importedCount;
    },

    // Event Bus
    on(event, callback) {
      if (!eventListeners.has(event)) eventListeners.set(event, []);
      eventListeners.get(event).push(callback);
    },

    off(event, callback) {
      if (!eventListeners.has(event)) return;
      const list = eventListeners.get(event).filter(cb => cb !== callback);
      eventListeners.set(event, list);
    },

    emit(event, data) {
      if (eventListeners.has(event)) {
        eventListeners.get(event).forEach(cb => {
          try {
            cb(data);
          } catch (e) {
            console.error(`[Vault] Event error (${event}):`, e);
          }
        });
      }
      // Also dispatch DOM CustomEvent
      window.dispatchEvent(new CustomEvent(`sheesh-vault:${event}`, { detail: data }));
    }
  };

  // =========================================================================
  // SITE-WIDE UI INJECTION (Header Badge & Control Modal)
  // =========================================================================

  function updateAllVaultBadges(statusOverride) {
    const isConnected = Vault.isConnected();
    const folderName = Vault.getFolderName();
    const badges = document.querySelectorAll('.vault-header-btn, #btn-vault-status, [data-vault-badge]');

    badges.forEach(badge => {
      const label = badge.querySelector('.vault-label') || badge.querySelector('span:not(.vault-dot)') || badge;

      if (statusOverride === 'needs-permission') {
        badge.classList.remove('connected');
        badge.classList.add('needs-permission');
        if (label && label !== badge) label.textContent = 'Unlock Storage';
        badge.title = 'Click to reconnect your saved local folder';
      } else if (isConnected) {
        badge.classList.add('connected');
        badge.classList.remove('needs-permission');
        if (label && label !== badge) label.textContent = folderName ? `Storage: ${folderName}` : 'Storage: Connected';
        badge.title = `Connected to local hard drive folder: ${folderName}`;
      } else {
        badge.classList.remove('connected', 'needs-permission');
        if (label && label !== badge) label.textContent = 'Connect Storage';
        badge.title = 'Connect a local folder or portable hard drive to sync your data';
      }
    });

    // Also update modal UI if open
    updateModalStats();

    // Notify app of vault status changes
    try {
      window.dispatchEvent(new CustomEvent('sheesh-vault-status-changed'));
    } catch (e) {}

    try {
      if (((window.Cedar && window.Cedar.vaultSync) || (window.Outpost && window.Outpost.vaultSync)) && typeof window.Outpost.vaultSync.updateSyncStatusUI === 'function') {
        ((window.Cedar.vaultSync) || (window.Outpost.vaultSync)).updateSyncStatusUI();
      }
    } catch (e) {}
  }

  async function updateModalStats() {
    const modal = document.getElementById('modal-vault-manager');
    if (!modal || modal.style.display === 'none') return;

    const statusTitle = document.getElementById('vault-modal-status-title');
    const folderPathText = document.getElementById('vault-modal-folder-name');
    const btnConnect = document.getElementById('btn-vault-modal-connect');
    const btnDisconnect = document.getElementById('btn-vault-modal-disconnect');
    const filesList = document.getElementById('vault-modal-file-list');
    const storageNotice = document.getElementById('vault-modal-storage-notice');

    if (Vault.isConnected()) {
      const folderName = Vault.getFolderName();
      if (statusTitle) statusTitle.innerHTML = `<span class="vault-dot connected"></span> Connected to Hard Drive`;
      if (folderPathText) folderPathText.textContent = `📁 ${folderName} (Active Read/Write Sync)`;
      if (btnConnect) btnConnect.textContent = 'Switch Folder';
      if (btnDisconnect) btnDisconnect.style.display = 'inline-flex';
      if (storageNotice) storageNotice.textContent = 'All changes auto-sync to your hard drive in real time.';

      // Load file list preview
      if (filesList) {
        filesList.innerHTML = '<div style="color: #94a3b8; font-size: 0.85rem; padding: 0.5rem 0;">Scanning storage structure...</div>';
        try {
          const files = await Vault.listFiles('', true);
          if (files.length === 0) {
            filesList.innerHTML = '<div style="color: #64748b; font-size: 0.85rem;">Storage initialized. No user files stored yet.</div>';
          } else {
            let html = '<div class="vault-file-tree">';
            files.slice(0, 15).forEach(f => {
              const icon = f.kind === 'directory' ? '📁' : '📄';
              html += `<div class="vault-file-item"><span>${icon} ${escapeHtml(f.path)}</span></div>`;
            });
            if (files.length > 15) {
              html += `<div class="vault-file-item more" style="color: #94a3b8;">...and ${files.length - 15} more items</div>`;
            }
            html += '</div>';
            filesList.innerHTML = html;
          }
        } catch (e) {
          filesList.innerHTML = `<div style="color: #ef4444; font-size: 0.85rem;">Could not read folder tree: ${escapeHtml(e.message)}</div>`;
        }
      }
    } else {
      if (statusTitle) statusTitle.innerHTML = `<span class="vault-dot"></span> No Folder Linked (In-Browser Storage)`;
      if (folderPathText) folderPathText.textContent = 'No local folder linked. Data is currently stored only in browser cache.';
      if (btnConnect) btnConnect.textContent = 'Select Folder on Hard Drive';
      if (btnDisconnect) btnDisconnect.style.display = 'none';
      if (storageNotice) storageNotice.textContent = 'Link a local folder (or hard drive) to enable permanent file synchronization.';
      if (filesList) {
        filesList.innerHTML = '<div style="color: #64748b; font-size: 0.85rem; padding: 0.5rem 0;">Connect a folder to see live files on your disk.</div>';
      }
    }
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }

  function injectVaultModal() {
    if (document.getElementById('modal-vault-manager')) return;

    const modalHtml = `
    <div class="modal-overlay" id="modal-vault-manager" style="display: none; z-index: 10000;">
      <div class="modal-card modal-vault-card">
        <div class="modal-header">
          <div class="vault-modal-header-title">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
            <h3 class="modal-title">Sheesh Vault — Hard Drive BYOC</h3>
          </div>
          <button type="button" class="modal-close-btn" data-close-vault-modal>&times;</button>
        </div>

        <div class="modal-body vault-modal-body">
          <!-- Connection Status Box -->
          <div class="vault-status-box">
            <div class="vault-status-header">
              <h4 id="vault-modal-status-title"><span class="vault-dot"></span> No Vault Linked</h4>
              <span class="vault-badge-pill">100% Private & Serverless</span>
            </div>
            <div class="vault-folder-display" id="vault-modal-folder-name">
              No local folder linked.
            </div>
            <p class="vault-status-subtext" id="vault-modal-storage-notice">
              Link a folder on your portable hard drive or PC to synchronize all posts, drafts, and media.
            </p>
            <div class="vault-actions-row">
              <button type="button" class="btn btn-primary" id="btn-vault-modal-connect">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
                <span>Select Folder on Hard Drive</span>
              </button>
              <button type="button" class="btn btn-danger-outline" id="btn-vault-modal-disconnect" style="display: none;">
                Disconnect
              </button>
            </div>
          </div>

          <!-- Directory Contents Preview -->
          <div class="vault-section">
            <h5 class="vault-section-title">Drive Vault Explorer</h5>
            <div class="vault-file-list-wrap" id="vault-modal-file-list">
              <div style="color: #64748b; font-size: 0.85rem;">Scanning files...</div>
            </div>
          </div>

          <!-- Universal Backup & Restore (ZIP) -->
          <div class="vault-section vault-zip-section">
            <h5 class="vault-section-title">Site-Wide Backup & Migration</h5>
            <p class="vault-section-desc">Download a complete, offline ZIP archive of your vault or restore one from another device.</p>
            <div class="vault-zip-actions">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-vault-export-zip">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
                <span>Export Local (.ZIP)</span>
              </button>
              <label class="btn btn-secondary btn-sm" style="cursor: pointer; margin: 0;">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>
                <span>Import Vault (.ZIP)</span>
                <input type="file" id="input-vault-import-zip" accept=".zip" style="display: none;">
              </label>
            </div>
          </div>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn btn-secondary" data-close-vault-modal>Close</button>
        </div>
      </div>
    </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);

    // Bind Modal Events
    const modal = document.getElementById('modal-vault-manager');
    const closeBtns = modal.querySelectorAll('[data-close-vault-modal]');
    closeBtns.forEach(b => b.addEventListener('click', () => (modal.style.display = 'none')));
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.style.display = 'none';
    });

    const btnConnect = document.getElementById('btn-vault-modal-connect');
    if (btnConnect) {
      btnConnect.addEventListener('click', async () => {
        try {
          if (!Vault.isConnected() && (await getHandleFromDb())) {
            const reconnected = await Vault.requestSavedPermission();
            if (reconnected) {
              updateModalStats();
              return;
            }
          }
          await Vault.connect();
          updateModalStats();
        } catch (err) {
          alert('Could not connect folder: ' + err.message);
        }
      });
    }

    const btnDisconnect = document.getElementById('btn-vault-modal-disconnect');
    if (btnDisconnect) {
      btnDisconnect.addEventListener('click', async () => {
        if (confirm('Disconnect this local folder from Cedar? Your files will remain safely on your hard drive.')) {
          await Vault.disconnect();
          updateModalStats();
        }
      });
    }

    const btnExportZip = document.getElementById('btn-vault-export-zip');
    if (btnExportZip) {
      btnExportZip.addEventListener('click', async () => {
        btnExportZip.disabled = true;
        btnExportZip.textContent = 'Packaging ZIP...';
        try {
          const zipBlob = await Vault.exportZip();
          const url = URL.createObjectURL(zipBlob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `sheesh-vault-backup-${new Date().toISOString().split('T')[0]}.zip`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        } catch (err) {
          alert('Failed to export storage ZIP: ' + err.message);
        } finally {
          btnExportZip.disabled = false;
          btnExportZip.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg><span>Export Local (.ZIP)</span>`;
        }
      });
    }

    const inputImportZip = document.getElementById('input-vault-import-zip');
    if (inputImportZip) {
      inputImportZip.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        if (typeof promptImportWithBackupOption === 'function') {
          promptImportWithBackupOption(file, () => {
            updateModalStats();
          });
        }
      });
    }
  }

  function openVaultModal() {
    injectVaultModal();
    const modal = document.getElementById('modal-vault-manager');
    if (modal) {
      modal.style.display = 'flex';
      updateModalStats();
    }
  }

  function bindHeaderVaultButtons() {
    const buttons = document.querySelectorAll('.vault-header-btn, #btn-vault-status, [data-open-vault]');
    buttons.forEach(btn => {
      if (btn._hasVaultClickBound) return;
      btn._hasVaultClickBound = true;
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        openVaultModal();
      });
    });
  }

  // =========================================================================
  // INIT ENGINE
  // =========================================================================
  let _initVaultPromise = null;
  async function initVault() {
    injectVaultModal();
    bindHeaderVaultButtons();
    if (!_initVaultPromise) {
      _initVaultPromise = (async () => {
        if (isSheeshCloudSessionActive()) return;
        await Vault.reconnectIfPossible();
        try {
          await hydrateImagesFromVirtualStorage();
        } catch (e) {}
      })();
    }
    await _initVaultPromise;
    bindHeaderVaultButtons();
    updateAllVaultBadges();
  }
  Vault.init = initVault;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initVault);
  } else {
    initVault();
  }

  // Export to global scope
  window.SheeshVault = Vault;
  window.initVault = initVault;
  window.openSheeshVault = openVaultModal;

})();
