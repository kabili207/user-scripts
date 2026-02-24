// ==UserScript==
// @name         FicNav
// @description  Track and organize fanfiction reading status
// @version      1.0.2
// @license      MIT
// @namespace    ficnav
// @match        https://archiveofourown.org/*
// @match        https://www.archiveofourown.org/*
// @match        https://www.fanfiction.net/*
// @run-at       document-end
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  /* ========================================================================
   * CONFIGURATION
   *
   * Edit categories, colors, and behavior here. Colors can also be
   * overridden via CSS custom properties without touching this script:
   *
   *   :root { --ficnav-read: #00ff00; }
   *
   * ======================================================================== */

  const CATEGORIES = {
    read:    { label: 'Read',    color: '#66bb6a' },
    planned: { label: 'Planned', color: '#42a5f5' },
    reading: { label: 'Reading', color: '#ffa726' },
    dropped: { label: 'Dropped', color: '#ef5350' },
  };

  const AUTHOR_STATUSES = {
    liked:    { label: 'Like',    color: '#66bb6a' },
    disliked: { label: 'Dislike', color: '#ef5350' },
  };

  /** Map old FanFictionNavigator categories -> new FicNav categories. */
  const LEGACY_MAP = {
    0: 'read',     // FIC_LIKED
    1: 'dropped',  // FIC_DISLIKED
    2: 'planned',  // FIC_MARK
    3: 'read',     // FIC_INLIBRARY
  };

  const LEGACY_AUTHOR_MAP = {
    0: 'liked',    // AUTHOR_LIKED
    1: 'disliked', // AUTHOR_DISLIKED
  };

  const STORAGE_KEY = 'ficnav_data';
  const DATA_VERSION = 1;

  /* ========================================================================
   * STORAGE
   * ======================================================================== */

  const Store = {
    _data: null,

    _defaults() {
      return {
        version: DATA_VERSION,
        settings: {
          hide: Object.fromEntries(Object.keys(CATEGORIES).map(k => [k, false])),
          hideDislikedAuthors: false,
        },
        fics: {},
        authors: {},
      };
    },

    load() {
      if (this._data) return this._data;
      const raw = GM_getValue(STORAGE_KEY, null);
      if (raw) {
        try {
          this._data = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
          this._data = this._defaults();
        }
      } else {
        this._data = this._defaults();
      }
      const d = this._defaults();
      if (!this._data.settings) this._data.settings = d.settings;
      if (!this._data.settings.hide) this._data.settings.hide = d.settings.hide;
      if (!this._data.fics) this._data.fics = {};
      if (!this._data.authors) this._data.authors = {};
      return this._data;
    },

    save() {
      GM_setValue(STORAGE_KEY, JSON.stringify(this._data));
    },

    getFic(id) {
      return this.load().fics[id] || null;
    },

    setFic(id, status, meta = {}) {
      const data = this.load();
      const now = new Date().toISOString();

      if (status === null) {
        delete data.fics[id];
      } else {
        const existing = data.fics[id];
        if (existing) {
          existing.status = status;
          existing.updatedAt = now;
          existing.history.push({ status, date: now });
          if (meta.title) existing.title = meta.title;
          if (meta.author) existing.author = meta.author;
          if (meta.url) existing.url = meta.url;
        } else {
          data.fics[id] = {
            status,
            title: meta.title || '',
            author: meta.author || '',
            url: meta.url || '',
            history: [{ status, date: now }],
            createdAt: now,
            updatedAt: now,
          };
        }
      }
      this.save();
      return data.fics[id] || null;
    },

    getAuthor(id) {
      return this.load().authors[id] || null;
    },

    setAuthor(id, status) {
      const data = this.load();
      const now = new Date().toISOString();

      if (status === null) {
        delete data.authors[id];
      } else {
        const existing = data.authors[id];
        if (existing) {
          existing.status = status;
          existing.updatedAt = now;
        } else {
          data.authors[id] = { status, createdAt: now, updatedAt: now };
        }
      }
      this.save();
    },

    settings() {
      return this.load().settings;
    },

    setSetting(key, value) {
      const s = this.load().settings;
      if (key.startsWith('hide.')) {
        s.hide[key.slice(5)] = value;
      } else {
        s[key] = value;
      }
      this.save();
    },

    exportJSON() {
      return JSON.stringify(this.load(), null, 2);
    },

    importJSON(json) {
      const obj = typeof json === 'string' ? JSON.parse(json) : json;
      if (!obj.fics || !obj.version) throw new Error('Invalid FicNav data');
      this._data = obj;
      // Ensure settings exist
      const d = this._defaults();
      if (!this._data.settings) this._data.settings = d.settings;
      if (!this._data.settings.hide) this._data.settings.hide = d.settings.hide;
      this.save();
    },

    /** Merge-import entries without overwriting existing ones. */
    mergeEntries(fics, authors = {}) {
      const data = this.load();
      let fc = 0, ac = 0;
      for (const [id, fic] of Object.entries(fics)) {
        if (!data.fics[id]) { data.fics[id] = fic; fc++; }
      }
      for (const [id, a] of Object.entries(authors)) {
        if (!data.authors[id]) { data.authors[id] = a; ac++; }
      }
      this.save();
      return { fics: fc, authors: ac };
    },
  };

  /* ========================================================================
   * SITE DETECTION
   * ======================================================================== */

  const host = location.hostname.replace('www.', '');
  let Site;

  if (host === 'archiveofourown.org') {
    Site = {
      name: 'ao3',

      /** Get fic blurbs on listing pages. */
      getBlurbs() {
        return document.querySelectorAll('li.work.blurb, li.bookmark.blurb');
      },

      /** Extract info from a blurb element. */
      blurbInfo(el) {
        const idAttr = el.id || '';
        const m = idAttr.match(/work_(\d+)|bookmark_(\d+)/);
        // For bookmarks, find the actual work link
        let workId;
        if (m && m[1]) {
          workId = m[1];
        } else {
          const link = el.querySelector('h4.heading a[href*="/works/"]');
          if (link) {
            const wm = link.href.match(/\/works\/(\d+)/);
            if (wm) workId = wm[1];
          }
        }
        if (!workId) return null;

        const titleEl = el.querySelector('h4.heading a[href*="/works/"]');
        const authorEl = el.querySelector('a[rel="author"]');

        return {
          ficId: `ao3:${workId}`,
          authorId: authorEl ? `ao3:${authorEl.textContent.trim()}` : null,
          title: titleEl ? titleEl.textContent.trim() : '',
          author: authorEl ? authorEl.textContent.trim() : '',
          url: titleEl ? titleEl.href : `https://archiveofourown.org/works/${workId}`,
          element: el,
        };
      },

      /** Get info for the current work page (if on one). */
      workPageInfo() {
        const m = location.pathname.match(/\/works\/(\d+)/);
        if (!m) return null;
        const workId = m[1];
        const titleEl = document.querySelector('h2.title');
        const authorEl = document.querySelector('a[rel="author"]');
        const metaEl = document.querySelector('dl.work.meta, .work.meta.group');

        return {
          ficId: `ao3:${workId}`,
          authorId: authorEl ? `ao3:${authorEl.textContent.trim()}` : null,
          title: titleEl ? titleEl.textContent.trim() : '',
          author: authorEl ? authorEl.textContent.trim() : '',
          url: location.href.split('?')[0].split('#')[0],
          insertTarget: metaEl,
          insertPosition: 'afterend',
        };
      },
    };
  } else if (host === 'fanfiction.net') {
    Site = {
      name: 'ffn',

      getBlurbs() {
        return document.querySelectorAll('.z-list');
      },

      blurbInfo(el) {
        const link = el.querySelector('a[href^="/s/"]');
        if (!link) return null;
        const m = link.href.match(/\/s\/(\d+)/);
        if (!m) return null;
        const storyId = m[1];

        const authorLink = el.querySelector('a[href^="/u/"]');

        return {
          ficId: `ffn:${storyId}`,
          authorId: authorLink ? `ffn:${authorLink.textContent.trim()}` : null,
          title: link.textContent.trim(),
          author: authorLink ? authorLink.textContent.trim() : '',
          url: `https://www.fanfiction.net/s/${storyId}`,
          element: el,
        };
      },

      workPageInfo() {
        const m = location.pathname.match(/\/s\/(\d+)/);
        if (!m) return null;
        const storyId = m[1];
        const profileTop = document.getElementById('profile_top');
        const titleEl = profileTop?.querySelector('b');
        const authorLink = profileTop?.querySelector('a[href^="/u/"]');

        return {
          ficId: `ffn:${storyId}`,
          authorId: authorLink ? `ffn:${authorLink.textContent.trim()}` : null,
          title: titleEl ? titleEl.textContent.trim() : '',
          author: authorLink ? authorLink.textContent.trim() : '',
          url: location.href.split('?')[0].split('#')[0],
          insertTarget: profileTop,
          insertPosition: 'afterend',
        };
      },
    };
  } else {
    return; // Unsupported site
  }

  /* ========================================================================
   * UI RENDERING
   * ======================================================================== */

  function createControls(info) {
    const bar = document.createElement('div');
    bar.className = 'ficnav-controls';

    const ficData = Store.getFic(info.ficId);
    const currentStatus = ficData?.status || null;
    const authorData = info.authorId ? Store.getAuthor(info.authorId) : null;
    const currentAuthorStatus = authorData?.status || null;

    // -- Fic status buttons --
    const ficGroup = document.createElement('span');
    ficGroup.className = 'ficnav-group';

    for (const [key, cat] of Object.entries(CATEGORIES)) {
      const btn = document.createElement('button');
      btn.className = 'ficnav-btn ficnav-btn-fic';
      btn.dataset.status = key;
      btn.textContent = cat.label;
      btn.style.setProperty('--btn-color', `var(--ficnav-${key})`);

      if (key === currentStatus) {
        btn.classList.add('ficnav-active');
      }

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const newStatus = key === currentStatus ? null : key;
        Store.setFic(info.ficId, newStatus, {
          title: info.title,
          author: info.author,
          url: info.url,
        });
        refreshEntry(info);
      });

      ficGroup.appendChild(btn);
    }
    bar.appendChild(ficGroup);

    // -- Author status buttons --
    if (info.authorId) {
      const authorRow = document.createElement('div');
      authorRow.className = 'ficnav-author-row';

      const sep = document.createElement('span');
      sep.className = 'ficnav-sep';
      sep.textContent = 'Author:';
      authorRow.appendChild(sep);

      const authorGroup = document.createElement('span');
      authorGroup.className = 'ficnav-group';

      for (const [key, st] of Object.entries(AUTHOR_STATUSES)) {
        const btn = document.createElement('button');
        btn.className = 'ficnav-btn ficnav-btn-author';
        btn.dataset.status = key;
        btn.textContent = st.label;
        btn.style.setProperty('--btn-color', `var(--ficnav-author-${key})`);

        if (key === currentAuthorStatus) {
          btn.classList.add('ficnav-active');
        }

        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const newStatus = key === currentAuthorStatus ? null : key;
          Store.setAuthor(info.authorId, newStatus);
          refreshEntry(info);
        });

        authorGroup.appendChild(btn);
      }
      authorRow.appendChild(authorGroup);
      bar.appendChild(authorRow);
    }

    return bar;
  }

  function applyVisualState(container, info) {
    // Clear old state
    for (const key of Object.keys(CATEGORIES)) {
      container.classList.remove(`ficnav-status-${key}`);
    }
    container.classList.remove('ficnav-author-liked', 'ficnav-author-disliked');

    const ficData = Store.getFic(info.ficId);
    if (ficData?.status) {
      container.classList.add(`ficnav-status-${ficData.status}`);
    }

    if (info.authorId) {
      const authorData = Store.getAuthor(info.authorId);
      if (authorData?.status) {
        container.classList.add(`ficnav-author-${authorData.status}`);
      }
    }
  }

  function applyHideClasses() {
    const settings = Store.settings();
    const root = document.documentElement;
    for (const key of Object.keys(CATEGORIES)) {
      root.classList.toggle(`ficnav-hide-${key}`, !!settings.hide[key]);
    }
    root.classList.toggle('ficnav-hide-disliked-authors', !!settings.hideDislikedAuthors);
  }

  /** Re-render a single entry's controls and visual state. */
  function refreshEntry(info) {
    const container = info.element ||
      document.querySelector(`[data-ficnav-id="${info.ficId}"]`)?.closest('.work.blurb, .bookmark.blurb, .z-list, .ficnav-work-controls');

    if (!container) return;

    // Refresh buttons
    const oldBar = container.querySelector('.ficnav-controls');
    if (oldBar) {
      const newBar = createControls(info);
      oldBar.replaceWith(newBar);
    }

    applyVisualState(container, info);
  }

  /* ========================================================================
   * PAGE PROCESSING
   * ======================================================================== */

  function processBlurbs() {
    const blurbs = Site.getBlurbs();
    for (const el of blurbs) {
      if (el.querySelector('.ficnav-controls')) continue; // Already processed

      const info = Site.blurbInfo(el);
      if (!info) continue;

      el.dataset.ficnavId = info.ficId;
      el.appendChild(createControls(info));
      applyVisualState(el, info);
    }
  }

  function processWorkPage() {
    const info = Site.workPageInfo();
    if (!info) return;
    if (document.querySelector('.ficnav-controls')) return;

    const wrapper = document.createElement('div');
    wrapper.className = 'ficnav-work-controls';
    wrapper.dataset.ficnavId = info.ficId;
    wrapper.appendChild(createControls(info));
    applyVisualState(wrapper, info);

    if (info.insertTarget) {
      info.insertTarget.insertAdjacentElement(info.insertPosition || 'afterend', wrapper);
    }
  }

  /* ========================================================================
   * EXPORT / IMPORT MODAL
   * ======================================================================== */

  function showModal(title, contentFn) {
    const overlay = document.createElement('div');
    overlay.className = 'ficnav-modal-overlay';

    const modal = document.createElement('div');
    modal.className = 'ficnav-modal';

    const header = document.createElement('div');
    header.className = 'ficnav-modal-header';
    header.innerHTML = `<strong>${title}</strong>`;
    const closeBtn = document.createElement('button');
    closeBtn.textContent = 'X';
    closeBtn.className = 'ficnav-modal-close';
    closeBtn.onclick = () => overlay.remove();
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'ficnav-modal-body';
    contentFn(body, () => overlay.remove());

    modal.appendChild(header);
    modal.appendChild(body);
    overlay.appendChild(modal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.remove();
    });
    document.body.appendChild(overlay);
  }

  function showExport() {
    showModal('Export FicNav Data', (body) => {
      const data = Store.exportJSON();
      const stats = Store.load();
      const ficCount = Object.keys(stats.fics).length;
      const authorCount = Object.keys(stats.authors).length;

      const info = document.createElement('p');
      info.textContent = `${ficCount} fics, ${authorCount} authors`;
      info.style.margin = '0 0 8px';
      body.appendChild(info);

      const ta = document.createElement('textarea');
      ta.className = 'ficnav-textarea';
      ta.value = data;
      ta.readOnly = true;
      ta.addEventListener('focus', () => ta.select());
      body.appendChild(ta);

      const actions = document.createElement('div');
      actions.className = 'ficnav-modal-actions';

      const copyBtn = document.createElement('button');
      copyBtn.className = 'ficnav-btn ficnav-btn-action';
      copyBtn.textContent = 'Copy to Clipboard';
      copyBtn.onclick = () => {
        navigator.clipboard.writeText(data).then(() => {
          copyBtn.textContent = 'Copied!';
          setTimeout(() => copyBtn.textContent = 'Copy to Clipboard', 2000);
        });
      };

      const dlBtn = document.createElement('button');
      dlBtn.className = 'ficnav-btn ficnav-btn-action';
      dlBtn.textContent = 'Download JSON';
      dlBtn.onclick = () => {
        const blob = new Blob([data], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ficnav-export-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
      };

      actions.appendChild(copyBtn);
      actions.appendChild(dlBtn);
      body.appendChild(actions);
    });
  }

  function showImport() {
    showModal('Import FicNav Data', (body, close) => {
      const warning = document.createElement('p');
      warning.textContent = 'Supports FicNav JSON and legacy FanFictionNavigator export files (.txt).';
      warning.style.cssText = 'margin: 0 0 8px; font-size: 0.9em;';
      body.appendChild(warning);

      const ta = document.createElement('textarea');
      ta.className = 'ficnav-textarea';
      ta.placeholder = 'Paste JSON here, or use the file picker below...';
      body.appendChild(ta);

      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = '.json,.txt';
      fileInput.style.margin = '8px 0';
      fileInput.addEventListener('change', () => {
        const file = fileInput.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => { ta.value = reader.result; detectFormat(); };
        reader.readAsText(file);
      });
      body.appendChild(fileInput);

      const formatInfo = document.createElement('div');
      formatInfo.style.cssText = 'font-size: 12px; margin: 4px 0 8px; min-height: 1.2em;';
      body.appendChild(formatInfo);

      ta.addEventListener('input', detectFormat);

      function detectFormat() {
        try {
          const obj = JSON.parse(ta.value);
          if (obj.version && obj.fics) {
            formatInfo.textContent = 'Detected: FicNav format';
            formatInfo.style.color = 'var(--ficnav-read)';
          } else if (obj.version === '0.2' || obj.options ||
                     obj['archiveofourown.org'] || obj['www.fanfiction.net']) {
            formatInfo.textContent = 'Detected: Legacy FanFictionNavigator format -- will convert on import';
            formatInfo.style.color = 'var(--ficnav-planned)';
          } else {
            formatInfo.textContent = 'Unknown format';
            formatInfo.style.color = 'var(--ficnav-dropped)';
          }
        } catch {
          formatInfo.textContent = ta.value.trim() ? 'Invalid JSON' : '';
          formatInfo.style.color = 'var(--ficnav-dropped)';
        }
      }

      /** Convert a legacy FFLikerAA export into FicNav format. */
      function convertLegacy(legacyDB) {
        const results = scanLegacyData(legacyDB, LEGACY_MAP);
        // Clean debug fields
        for (const fic of Object.values(results.fics)) {
          delete fic._legacyStatus;
          delete fic._legacySite;
          for (const h of fic.history) delete h._migratedFrom;
        }
        return {
          version: DATA_VERSION,
          settings: Store._defaults().settings,
          fics: results.fics,
          authors: results.authors,
        };
      }

      function parseInput() {
        const obj = JSON.parse(ta.value);
        // Is it already FicNav format?
        if (obj.version && obj.fics) return obj;
        // Is it legacy format?
        if (obj.options || obj['archiveofourown.org'] || obj['www.fanfiction.net'] || obj['ficbook.net']) {
          return convertLegacy(obj);
        }
        throw new Error('Unrecognized data format');
      }

      const actions = document.createElement('div');
      actions.className = 'ficnav-modal-actions';

      const replaceWarning = document.createElement('p');
      replaceWarning.textContent = 'Replace All overwrites your entire database. Merge only adds entries you don\'t already have.';
      replaceWarning.style.cssText = 'font-size: 11px; opacity: 0.6; margin: 0 0 4px;';
      body.appendChild(replaceWarning);

      const mergeBtn = document.createElement('button');
      mergeBtn.className = 'ficnav-btn ficnav-btn-action';
      mergeBtn.textContent = 'Merge (Keep Existing)';
      mergeBtn.onclick = () => {
        try {
          const data = parseInput();
          const result = Store.mergeEntries(data.fics || {}, data.authors || {});
          close();
          alert(`Merged: ${result.fics} new fics, ${result.authors} new authors`);
          location.reload();
        } catch (e) {
          alert('Merge failed: ' + e.message);
        }
      };

      const importBtn = document.createElement('button');
      importBtn.className = 'ficnav-btn ficnav-btn-action';
      importBtn.textContent = 'Replace All';
      importBtn.style.cssText += 'border-color: var(--ficnav-dropped) !important; color: var(--ficnav-dropped) !important;';
      importBtn.onclick = () => {
        if (!confirm('This will replace ALL existing FicNav data. Are you sure?')) return;
        try {
          const data = parseInput();
          Store.importJSON(data);
          close();
          location.reload();
        } catch (e) {
          alert('Import failed: ' + e.message);
        }
      };

      actions.appendChild(mergeBtn);
      actions.appendChild(importBtn);
      body.appendChild(actions);
    });
  }

  /* ========================================================================
   * LEGACY MIGRATION (from FanFictionNavigator)
   *
   * The old script stores everything in localStorage["FFLikerAA"] as:
   * {
   *   "options": {...},
   *   "version": "0.2",
   *   "archiveofourown.org": {
   *     "fic": { "12345": 0, "67890": 2 },
   *     "author": { "username": 0 },
   *     "community": { "id": 0 }
   *   },
   *   "www.fanfiction.net": {
   *     "fic": { "54321": 1 },
   *     "author": { "99999": 0 },
   *     "community": {}
   *   }
   * }
   *
   * Status constants: FIC_LIKED=0, FIC_DISLIKED=1, FIC_MARKED=2, FIC_INLIBRARY=3
   *                   AUTHOR_LIKED=0, AUTHOR_DISLIKED=1
   *
   * Namespace is document.location.host (e.g. "archiveofourown.org",
   * "www.fanfiction.net"). AO3 author IDs are usernames, FFN author IDs
   * are numeric user IDs.
   * ======================================================================== */

  const LEGACY_STATUS_NAMES = { 0: 'Like', 1: 'Dislike', 2: 'Mark', 3: 'InLibrary' };
  const LEGACY_AUTHOR_NAMES = { 0: 'Like', 1: 'Dislike' };

  /** Hostname -> FicNav site prefix mapping. */
  const LEGACY_HOST_PREFIX = {
    'archiveofourown.org': 'ao3',
    'www.fanfiction.net': 'ffn',
    'ficbook.net': 'ficbook',
    'author.today': 'authortoday',
  };

  function parseLegacyDB() {
    const raw = localStorage.getItem('FFLikerAA');
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function scanLegacyData(legacyDB, selectedMapping) {
    const results = { fics: {}, authors: {} };
    const now = new Date().toISOString();

    for (const [hostname, prefix] of Object.entries(LEGACY_HOST_PREFIX)) {
      const siteData = legacyDB[hostname];
      if (!siteData) continue;

      // Fics
      if (siteData.fic) {
        for (const [ficId, status] of Object.entries(siteData.fic)) {
          const mapped = selectedMapping[status];
          if (!mapped) continue;
          const key = `${prefix}:${ficId}`;
          results.fics[key] = {
            status: mapped,
            title: '',
            author: '',
            url: '',
            history: [{ status: mapped, date: now, _migratedFrom: LEGACY_STATUS_NAMES[status] }],
            createdAt: now,
            updatedAt: now,
            _legacyStatus: status,
            _legacySite: hostname,
          };
        }
      }

      // Authors
      if (siteData.author) {
        for (const [authorId, status] of Object.entries(siteData.author)) {
          const mapped = LEGACY_AUTHOR_MAP[status];
          if (!mapped) continue;
          results.authors[`${prefix}:${authorId}`] = {
            status: mapped,
            createdAt: now,
            updatedAt: now,
          };
        }
      }
    }

    return results;
  }

  function showMigration() {
    const legacyDB = parseLegacyDB();

    showModal('Migrate from FanFictionNavigator', (body, close) => {
      if (!legacyDB) {
        body.innerHTML = `
          <p><strong>No FanFictionNavigator data found.</strong></p>
          <p style="font-size:0.85em; opacity:0.8">
            Expected localStorage key "FFLikerAA" was not found on this domain.
            Migration must be run on a site where FanFictionNavigator stored data
            (e.g. archiveofourown.org). If you exported your data as a file, use
            Import instead -- the old export format is directly compatible.
          </p>
        `;
        return;
      }

      // Gather stats from the legacy DB
      const siteStats = [];
      for (const [hostname, prefix] of Object.entries(LEGACY_HOST_PREFIX)) {
        const siteData = legacyDB[hostname];
        if (!siteData) continue;
        const ficCount = siteData.fic ? Object.keys(siteData.fic).length : 0;
        const authorCount = siteData.author ? Object.keys(siteData.author).length : 0;
        if (ficCount > 0 || authorCount > 0) {
          // Break down fic statuses
          const byStatus = {};
          if (siteData.fic) {
            for (const s of Object.values(siteData.fic)) {
              byStatus[s] = (byStatus[s] || 0) + 1;
            }
          }
          siteStats.push({ hostname, prefix, ficCount, authorCount, byStatus });
        }
      }

      if (siteStats.length === 0) {
        body.innerHTML = `
          <p><strong>FFLikerAA key found but contains no fic/author data.</strong></p>
          <p style="font-size:0.85em; opacity:0.8">
            The database exists but no site namespaces with data were found.
          </p>
        `;
        return;
      }

      // Stats display
      const statsDiv = document.createElement('div');
      statsDiv.style.marginBottom = '12px';
      for (const s of siteStats) {
        const breakdown = Object.entries(s.byStatus)
          .map(([k, v]) => `${LEGACY_STATUS_NAMES[k] || '?'}: ${v}`)
          .join(', ');
        const p = document.createElement('p');
        p.style.margin = '4px 0';
        p.innerHTML = `<strong>${s.hostname}</strong>: ${s.ficCount} fics (${breakdown}), ${s.authorCount} authors`;
        statsDiv.appendChild(p);
      }
      body.appendChild(statsDiv);

      // Category mapping UI
      const mapSection = document.createElement('div');
      mapSection.style.cssText = 'margin: 12px 0; padding: 12px; background: #1a1a1a; border-radius: 6px;';
      mapSection.innerHTML = '<strong style="display:block;margin-bottom:8px">Category Mapping</strong>';

      const mappingState = { ...LEGACY_MAP }; // Mutable copy

      const catOptions = [
        { value: '', label: '(skip -- don\'t import)' },
        ...Object.entries(CATEGORIES).map(([k, v]) => ({ value: k, label: v.label })),
      ];

      for (const [legacyStatus, legacyName] of Object.entries(LEGACY_STATUS_NAMES)) {
        const row = document.createElement('div');
        row.style.cssText = 'display: flex; align-items: center; gap: 8px; margin: 4px 0;';

        const label = document.createElement('span');
        label.style.cssText = 'min-width: 80px; font-size: 13px;';
        label.textContent = `${legacyName} ->`;
        row.appendChild(label);

        const select = document.createElement('select');
        select.style.cssText = 'background: #2a2a2a; color: #e0e0e0; border: 1px solid #444; border-radius: 4px; padding: 3px 6px; font-size: 13px;';
        for (const opt of catOptions) {
          const o = document.createElement('option');
          o.value = opt.value;
          o.textContent = opt.label;
          if (opt.value === mappingState[legacyStatus]) o.selected = true;
          select.appendChild(o);
        }
        select.addEventListener('change', () => {
          mappingState[legacyStatus] = select.value || null;
          updatePreview();
        });
        row.appendChild(select);
        mapSection.appendChild(row);
      }
      body.appendChild(mapSection);

      // Preview
      const previewLabel = document.createElement('div');
      previewLabel.style.cssText = 'font-size: 12px; opacity: 0.6; margin-bottom: 4px;';
      previewLabel.textContent = 'Preview (first 50 entries):';
      body.appendChild(previewLabel);

      const preview = document.createElement('textarea');
      preview.className = 'ficnav-textarea';
      preview.readOnly = true;
      preview.style.minHeight = '120px';
      body.appendChild(preview);

      function updatePreview() {
        const results = scanLegacyData(legacyDB, mappingState);
        const ficEntries = Object.entries(results.fics);
        const previewData = {};
        for (const [id, fic] of ficEntries.slice(0, 50)) {
          previewData[id] = `${fic.status} (was: ${LEGACY_STATUS_NAMES[fic._legacyStatus]})`;
        }
        if (ficEntries.length > 50) {
          previewData['...'] = `and ${ficEntries.length - 50} more`;
        }
        preview.value = JSON.stringify(previewData, null, 2);

        importBtn.textContent = `Import ${ficEntries.length} fics, ${Object.keys(results.authors).length} authors (Merge)`;
      }

      // Actions
      const actions = document.createElement('div');
      actions.className = 'ficnav-modal-actions';

      const importBtn = document.createElement('button');
      importBtn.className = 'ficnav-btn ficnav-btn-action';
      actions.appendChild(importBtn);

      importBtn.onclick = () => {
        const results = scanLegacyData(legacyDB, mappingState);
        // Strip debug fields
        for (const fic of Object.values(results.fics)) {
          delete fic._legacyStatus;
          delete fic._legacySite;
        }
        // Clean _migratedFrom from history entries
        for (const fic of Object.values(results.fics)) {
          for (const h of fic.history) delete h._migratedFrom;
        }
        const merged = Store.mergeEntries(results.fics, results.authors);
        close();
        alert(`Migrated: ${merged.fics} fics, ${merged.authors} authors`);
        location.reload();
      };

      body.appendChild(actions);
      updatePreview();
    });
  }

  /* ========================================================================
   * SETTINGS MODAL
   * ======================================================================== */

  function showSettings() {
    showModal('FicNav Settings', (body) => {
      const settings = Store.settings();

      const section = (title) => {
        const h = document.createElement('div');
        h.textContent = title;
        h.style.cssText = 'font-weight: bold; margin: 12px 0 6px; font-size: 0.95em;';
        body.appendChild(h);
      };

      const toggle = (label, checked, onChange) => {
        const row = document.createElement('label');
        row.className = 'ficnav-setting-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = checked;
        cb.addEventListener('change', () => onChange(cb.checked));
        row.appendChild(cb);
        row.append(` ${label}`);
        body.appendChild(row);
      };

      section('Hide Categories');
      for (const [key, cat] of Object.entries(CATEGORIES)) {
        toggle(`Hide ${cat.label}`, settings.hide[key], (val) => {
          Store.setSetting(`hide.${key}`, val);
          applyHideClasses();
        });
      }

      section('Authors');
      toggle('Hide disliked authors', settings.hideDislikedAuthors, (val) => {
        Store.setSetting('hideDislikedAuthors', val);
        applyHideClasses();
      });

      // Stats
      section('Data');
      const data = Store.load();
      const statsEl = document.createElement('div');
      statsEl.style.cssText = 'font-size: 0.85em; opacity: 0.8;';
      const ficCount = Object.keys(data.fics).length;
      const authorCount = Object.keys(data.authors).length;

      const byCat = {};
      for (const key of Object.keys(CATEGORIES)) byCat[key] = 0;
      for (const fic of Object.values(data.fics)) {
        if (byCat[fic.status] !== undefined) byCat[fic.status]++;
      }
      const breakdown = Object.entries(byCat)
        .map(([k, v]) => `${CATEGORIES[k].label}: ${v}`)
        .join(', ');

      statsEl.textContent = `${ficCount} fics (${breakdown}), ${authorCount} authors`;
      body.appendChild(statsEl);
    });
  }

  /* ========================================================================
   * MENU COMMANDS + FLOATING MENU
   *
   * GM_registerMenuCommand is used when available (Tampermonkey, etc).
   * A floating menu button is always added as an on-page fallback so
   * the script is fully functional in AdGuard and other environments
   * that don't support menu commands.
   * ======================================================================== */

  // Try to register menu commands (may be unsupported in AdGuard)
  try {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('FicNav: Settings', showSettings);
      GM_registerMenuCommand('FicNav: Export Data', showExport);
      GM_registerMenuCommand('FicNav: Import Data', showImport);
      GM_registerMenuCommand('FicNav: Migrate from FanFictionNavigator', showMigration);
    }
  } catch { /* Silently ignore if unsupported */ }

  function createFloatingMenu() {
    const fab = document.createElement('div');
    fab.className = 'ficnav-fab';
    fab.textContent = 'FN';
    fab.title = 'FicNav Menu';

    const menu = document.createElement('div');
    menu.className = 'ficnav-fab-menu';
    menu.style.display = 'none';

    const items = [
      { label: 'Settings', fn: showSettings },
      { label: 'Export Data', fn: showExport },
      { label: 'Import Data', fn: showImport },
      { label: 'Migrate from FFN', fn: showMigration },
    ];

    for (const item of items) {
      const btn = document.createElement('button');
      btn.className = 'ficnav-fab-item';
      btn.textContent = item.label;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.style.display = 'none';
        item.fn();
      });
      menu.appendChild(btn);
    }

    let menuOpen = false;
    fab.addEventListener('click', (e) => {
      e.stopPropagation();
      menuOpen = !menuOpen;
      menu.style.display = menuOpen ? 'flex' : 'none';
      fab.classList.toggle('ficnav-fab-open', menuOpen);
    });

    document.addEventListener('click', () => {
      if (menuOpen) {
        menuOpen = false;
        menu.style.display = 'none';
        fab.classList.remove('ficnav-fab-open');
      }
    });

    const container = document.createElement('div');
    container.className = 'ficnav-fab-container';
    container.appendChild(menu);
    container.appendChild(fab);
    document.body.appendChild(container);
  }

  /* ========================================================================
   * STYLES
   *
   * Override colors with CSS custom properties in a userstyle:
   *   :root { --ficnav-read: #00ff00; }
   * ======================================================================== */

  function injectStyles() {
    // Generate custom property declarations from config
    let vars = ':root {\n';
    for (const [key, cat] of Object.entries(CATEGORIES)) {
      vars += `  --ficnav-${key}: ${cat.color};\n`;
    }
    for (const [key, st] of Object.entries(AUTHOR_STATUSES)) {
      vars += `  --ficnav-author-${key}: ${st.color};\n`;
    }
    vars += '}\n';

    const css = `
${vars}

/* -- Controls bar -- */
.ficnav-controls {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 0.5em 0 0.25em;
  margin: 0.25em 0 0;
  font-size: 13px;
  line-height: 1;
  clear: both;
}

.ficnav-group {
  display: inline-flex;
  gap: 3px;
}

.ficnav-author-row {
  display: flex;
  align-items: center;
  gap: 3px;
}

.ficnav-sep {
  opacity: 0.4;
  font-size: 11px;
  margin-right: 2px;
}

/* -- Buttons -- */
.ficnav-btn {
  all: unset;
  display: inline-flex;
  align-items: center;
  padding: 3px 8px;
  border-radius: 10px;
  font-size: 12px;
  cursor: pointer;
  border: 1.5px solid color-mix(in srgb, var(--btn-color) 50%, transparent);
  color: var(--btn-color);
  opacity: 0.7;
  transition: all 0.15s ease;
  user-select: none;
  box-sizing: border-box;
}

.ficnav-btn-author {
  font-size: 10.5px;
  padding: 2px 6px;
  opacity: 0.5;
}

.ficnav-btn:hover {
  opacity: 1;
  border-color: var(--btn-color);
}

.ficnav-btn.ficnav-active {
  background: var(--btn-color);
  color: #000;
  border-color: var(--btn-color);
  opacity: 1;
  font-weight: 600;
}

/* -- Fic visual state (left border + subtle tint) -- */
${Object.keys(CATEGORIES).map(key => `
.ficnav-status-${key} {
  border-left: 3px solid var(--ficnav-${key}) !important;
  background-color: color-mix(in srgb, var(--ficnav-${key}) 6%, transparent) !important;
}
`).join('')}

/* Author visual state */
.ficnav-author-liked {
  box-shadow: inset 0 -2px 0 var(--ficnav-author-liked);
}
.ficnav-author-disliked {
  opacity: 0.5;
}

/* -- Hiding -- */
${Object.keys(CATEGORIES).map(key => `
html.ficnav-hide-${key} .ficnav-status-${key}:not(.ficnav-work-controls) {
  display: none !important;
}
`).join('')}

html.ficnav-hide-disliked-authors .ficnav-author-disliked:not(.ficnav-work-controls) {
  display: none !important;
}

/* -- Work page controls -- */
.ficnav-work-controls {
  padding: 0.5em 0.75em;
  margin: 0.25em 0;
}

/* -- Modal -- */
.ficnav-modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  z-index: 100000;
  display: flex;
  align-items: center;
  justify-content: center;
}

.ficnav-modal {
  background: #2a2a2a;
  color: #e0e0e0;
  border-radius: 8px;
  width: min(90vw, 560px);
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  box-shadow: 0 8px 32px rgba(0,0,0,0.4);
}

.ficnav-modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid #444;
}

.ficnav-modal-close {
  all: unset;
  cursor: pointer;
  opacity: 0.6;
  font-size: 16px;
  padding: 4px;
}
.ficnav-modal-close:hover { opacity: 1; }

.ficnav-modal-body {
  padding: 16px;
  overflow-y: auto;
}

.ficnav-textarea {
  width: 100%;
  min-height: 150px;
  background: #1a1a1a;
  color: #e0e0e0;
  border: 1px solid #444;
  border-radius: 4px;
  padding: 8px;
  font-family: monospace;
  font-size: 12px;
  resize: vertical;
  box-sizing: border-box;
}

.ficnav-modal-actions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.ficnav-btn-action {
  padding: 6px 14px !important;
  border-radius: 6px !important;
  font-size: 13px !important;
  border: 1.5px solid #666 !important;
  color: #e0e0e0 !important;
  opacity: 1 !important;
  --btn-color: #888;
}
.ficnav-btn-action:hover {
  background: #444 !important;
}

.ficnav-setting-row {
  display: block;
  padding: 4px 0;
  cursor: pointer;
  font-size: 14px;
}
.ficnav-setting-row input {
  margin-right: 6px;
}

/* -- Light mode overrides for the modal -- */
@media (prefers-color-scheme: light) {
  .ficnav-modal { background: #fafafa; color: #222; }
  .ficnav-modal-header { border-color: #ddd; }
  .ficnav-textarea { background: #fff; color: #222; border-color: #ccc; }
  .ficnav-btn-action { color: #222 !important; border-color: #bbb !important; }
  .ficnav-btn-action:hover { background: #eee !important; }
}

/* -- Floating action button -- */
.ficnav-fab-container {
  position: fixed;
  bottom: 20px;
  right: 20px;
  z-index: 99999;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.ficnav-fab {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: #333;
  color: #e0e0e0;
  border: 1.5px solid #555;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  user-select: none;
  box-shadow: 0 2px 8px rgba(0,0,0,0.3);
  transition: all 0.15s ease;
  opacity: 0.6;
}

.ficnav-fab:hover, .ficnav-fab-open {
  opacity: 1;
  transform: scale(1.05);
}

.ficnav-fab-menu {
  flex-direction: column;
  gap: 3px;
  align-items: flex-end;
}

.ficnav-fab-item {
  all: unset;
  display: block;
  padding: 6px 12px;
  background: #2a2a2a;
  color: #e0e0e0;
  border: 1px solid #444;
  border-radius: 6px;
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
  box-shadow: 0 2px 8px rgba(0,0,0,0.3);
}

.ficnav-fab-item:hover {
  background: #444;
}

@media (prefers-color-scheme: light) {
  .ficnav-fab { background: #f0f0f0; color: #333; border-color: #ccc; }
  .ficnav-fab-item { background: #fafafa; color: #222; border-color: #ddd; }
  .ficnav-fab-item:hover { background: #eee; }
}
`;

    GM_addStyle(css);
  }

  /* ========================================================================
   * MUTATION OBSERVER (for dynamically loaded content)
   * ======================================================================== */

  function observeNewContent() {
    const observer = new MutationObserver((mutations) => {
      let shouldProcess = false;
      for (const m of mutations) {
        if (m.addedNodes.length > 0) { shouldProcess = true; break; }
      }
      if (shouldProcess) processBlurbs();
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  /* ========================================================================
   * INIT
   * ======================================================================== */

  function init() {
    injectStyles();
    applyHideClasses();
    processBlurbs();
    processWorkPage();
    createFloatingMenu();
    observeNewContent();

    console.log(`[FicNav] Loaded on ${Site.name} -- ${Object.keys(Store.load().fics).length} fics tracked`);
  }

  // Go
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();