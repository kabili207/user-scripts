// ==UserScript==
// @name         Subscribe to Story
// @namespace    http://muffin.dev/
// @version      2.5.0
// @description  Subscribe to stories in FreshRSS and track reading progress
// @author       Amy Nagle
// @match        https://*.scribblehub.com/*
// @match        https://scribblehub.com/*
// @match        https://www.royalroad.com/*
// @match        https://archiveofourown.org/*
// @match        https://www.archiveofourown.org/*
// @icon         data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_listValues
// @grant        GM_deleteValue
// @grant        GM_addStyle
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @connect      feed.muffin.dev
// @connect      rss.openmuffin.com
// @connect      *
// @updateURL    https://raw.githubusercontent.com/kabili207/user-scripts/master/Subscribe%20to%20Story.user.js
// @downloadURL  https://raw.githubusercontent.com/kabili207/user-scripts/master/Subscribe%20to%20Story.user.js
// ==/UserScript==

// Must run under AdGuard, which supports a subset of the GM API.
// Check with tools/check-adguard-grants.sh before committing.

(function () {
    'use strict';

    const SETTINGS_KEY = 'settings';
    const AUTH_KEY = 'freshrss:auth';
    const SUBS_KEY = 'freshrss:subs';
    const STORY_PREFIX = 'story:';
    const SUBS_TTL = 60 * 60 * 1000;
    const EXPORT_VERSION = 1;
    const SYNC_KEY = 'sync:pushed';
    const SYNC_STATUS_KEY = 'sync:status';
    const META_KEY = 'sync:meta';
    const CHAPTERS_KEY = 'sync:chapters';
    const CRAWL_DELAY = 1000;
    const PUSH_DELAY = 15000;

    const DEFAULT_SETTINGS = {
        freshrssUrl: 'https://rss.openmuffin.com/',
        freshrssUser: '',
        freshrssPass: '',
        freshrssLabel: 'Stories',
        muffinUrl: 'https://feed.muffin.dev/',
        muffinToken: '',
    };

    const logError = e => console.error('[Subscribe to Story]', e);

    const STATE_TEXT = {
        idle: 'Add Feed',
        pending: 'Pending',
        added: 'Subscribed',
        failed: 'Failed, retry',
        setup: 'Set up feed',
    };

    const RSS_ICON = '<svg viewBox="0 0 8 8" width="1em" height="1em" aria-hidden="true"><circle cx="1.5" cy="6.5" r="1.5" fill="currentColor"/><path d="M0 3a5 5 0 0 1 5 5H3.5A3.5 3.5 0 0 0 0 4.5zM0 0a8 8 0 0 1 8 8H6.5A6.5 6.5 0 0 0 0 1.5z" fill="currentColor"/></svg>';

    const chapterIdIn = href => (href || '').match(/\/chapters?\/(\d+)/)?.[1] ?? null;

    // Story keys match the muffin-rss feed GUID prefix ("rr::12345"), so progress
    // can later be synced to muffin-rss without any mapping.
    //
    // chapter() describes the current chapter page, index() the story's chapter
    // list. Positions in index().order only need to be comparable within a story.
    const ADAPTERS = [
        {
            source: 'sh',
            host: /(^|\.)scribblehub\.com$/,
            storyPath: /^\/(?:story|series|read)\/(\d+)/,
            mount(node) {
                const buttons = document.querySelector('.read_buttons, .read_buttons_mb');
                if (buttons) {
                    buttons.append(node);
                    return true;
                }
                const nav = document.querySelector('.next_nav_links');
                if (nav) {
                    // The container behind the nav is white even in dark mode;
                    // its children paint their own backgrounds.
                    const row = el('div', { className: 'sts-row' }, node);
                    row.style.backgroundColor = getComputedStyle(nav).backgroundColor;
                    nav.after(row);
                    return true;
                }
                return false;
            },
            chapterUrl: (storyId, chapterId) => `https://www.scribblehub.com/read/${storyId}/chapter/${chapterId}/`,
            // JSON-LD only has an excerpt of the description, so read the page.
            metadata() {
                const title = document.querySelector('.fic_title')?.textContent.trim();
                if (!title) return null;
                return {
                    title,
                    description: plainText(document.querySelector('.wi_fic_desc')),
                    cover: usableCover(document.querySelector('.fic_image img')?.src),
                };
            },
            // SH's list feeds only carry recent chapters, so crawl the series
            // page's TOC (?toc=N, newest first). Once a crawl has finished,
            // later visits stop at the first page with nothing new.
            async backfill(ctx) {
                if (!document.querySelector('.wi_fic_table.main')) return;
                const base = location.origin + location.pathname;
                const current = Number(new URLSearchParams(location.search).get('toc')) || 1;
                const pages = Number(scriptText().match(/#pagination-mesh-toc'\)\.pagination\(\{\s*items:\s*(\d+)/)?.[1]) || 1;
                for (let page = 1; page <= pages; page++) {
                    let doc = document;
                    if (page !== current) {
                        await sleep(CRAWL_DELAY);
                        doc = await fetchDocument(`${base}?toc=${page}`);
                    }
                    const rows = [...doc.querySelectorAll('li.toc_w')].map(li => {
                        const a = li.querySelector('a.toc_a');
                        return {
                            id: chapterIdIn(a?.getAttribute('href')),
                            title: a?.textContent.trim(),
                            date: shDate(li.querySelector('.fic_date_pub')?.getAttribute('title')),
                        };
                    });
                    if (rows.length === 0) break;
                    const added = await ctx.push(rows);
                    if (added === null) return;
                    if (added === 0 && ctx.complete) break;
                }
                ctx.markComplete();
            },
            chapter() {
                const id = chapterIdIn(location.pathname);
                const content = document.getElementById('chp_raw');
                if (!id || !content) return null;
                return { id, content, prevId: chapterIdIn(document.querySelector('.prenext a.btn-prev')?.href) };
            },
            // The TOC is paged by AJAX, so only the visible page's order is known.
            index() {
                const container = document.querySelector('.wi_fic_table.main');
                if (!container) return null;
                return {
                    container,
                    complete: false,
                    order: () => Object.fromEntries([...document.querySelectorAll('li.toc_w')]
                        .map(li => [chapterIdIn(li.querySelector('a.toc_a')?.href), Number(li.getAttribute('order'))])
                        .filter(([id, pos]) => id && pos)),
                    rows: () => [...document.querySelectorAll('li.toc_w')]
                        .map(li => ({ el: li, id: chapterIdIn(li.querySelector('a.toc_a')?.href) })),
                };
            },
        },
        {
            // Supports both the old Bootstrap UI and the opt-in Tailwind UI.
            source: 'rr',
            host: /^www\.royalroad\.com$/,
            storyPath: /^\/fiction\/(\d+)/,
            mount(node) {
                // Chapter pages in both UIs have an RSS link in the bottom button row.
                const rss = document.querySelector('a[href*="/fiction/syndication/"]');
                if (rss) {
                    if (rss.parentElement.tagName === 'LI') {
                        rss.closest('ul').append(el('li', {}, node));
                    } else {
                        rss.parentElement.append(node);
                    }
                    return true;
                }
                const follow = document.getElementById('bookmark-follow')?.closest('form')?.parentElement;
                if (follow) {
                    follow.append(el('div', { className: 'sts-span-all' }, node));
                    return true;
                }
                const buttons = document.querySelector('.fic-buttons');
                if (buttons) {
                    buttons.append(el('div', { className: 'sts-row' }, node));
                    return true;
                }
                return false;
            },
            chapterUrl: (storyId, chapterId) => `https://www.royalroad.com/fiction/chapter/${chapterId}`,
            // JSON-LD is the same in both UIs. Its description is HTML, so that
            // comes from whichever UI's description block is present.
            metadata() {
                const book = readJsonLd('Book');
                if (!book?.name) return null;
                return {
                    title: book.name,
                    description: plainText(document.querySelector('.description .hidden-content, [data-rr-show-more-content]')),
                    cover: usableCover(Array.isArray(book.image) ? book.image[0] : book.image),
                };
            },
            // The story page carries every chapter with exact dates.
            async backfill(ctx) {
                const chapters = readScriptJson(/window\.chapters\s*=\s*(\[.*?\]);\s*$/m);
                if (!chapters || !document.getElementById('chapters')) return;
                const added = await ctx.push(chapters.map(c => ({ id: String(c.id), title: c.title, date: c.date })));
                if (added !== null) ctx.markComplete();
            },
            chapter() {
                const id = location.pathname.match(/^\/fiction\/\d+\/[^/]+\/chapter\/(\d+)/)?.[1];
                const content = document.querySelector('.chapter-inner.chapter-content');
                if (!id || !content) return null;
                const prev = document.querySelector('a[data-vt-direction="prev"]')
                    || [...document.querySelectorAll('.nav-buttons a')].find(a => /prev/i.test(a.textContent));
                return { id, content, prevId: chapterIdIn(prev?.getAttribute('href')) };
            },
            index() {
                const container = document.getElementById('chapters');
                if (!container) return null;
                const chapters = readScriptJson(/window\.chapters\s*=\s*(\[.*?\]);\s*$/m);
                return {
                    container,
                    complete: Boolean(chapters),
                    order: () => Object.fromEntries((chapters || []).map(c => [String(c.id), c.order])),
                    rows: () => [...container.querySelectorAll('tr[data-url]')]
                        .map(tr => ({ el: tr, id: chapterIdIn(tr.dataset.url) })),
                };
            },
        },
        {
            source: 'ao3',
            host: /(^|\.)archiveofourown\.org$/,
            storyPath: /^\/works\/(\d+)/,
            mount(node) {
                if (appendListItem('#feedback ul.actions', node)) return true;
                const heading = document.querySelector('#main h2.heading');
                if (!heading) return false;
                heading.after(el('div', { className: 'sts-row' }, node));
                return true;
            },
            chapterUrl: (storyId, chapterId) => `https://archiveofourown.org/works/${storyId}/chapters/${chapterId}`,
            metadata() {
                const title = document.querySelector('#workskin > .preface h2.title')?.textContent.trim();
                if (!title) return null;
                return { title, description: plainText(document.querySelector('#workskin > .preface .summary .userstuff')) };
            },
            // Dates are only on the navigate page, so fetch it when the jump
            // menu (or the cached single-chapter ID) lists something not yet sent.
            async backfill(ctx) {
                if (location.pathname.endsWith('/navigate')) {
                    await ctx.push(ao3NavigateChapters(document));
                    return;
                }
                const listed = [...document.querySelectorAll('select#selected_id option')].map(o => o.value);
                const ids = listed.length > 0 ? listed : Object.keys(ctx.story.order);
                if (ids.length === 0 || ids.every(id => ctx.sent.has(id))) return;
                const doc = await fetchDocument(`/works/${ctx.ident.storyId}/navigate`);
                await ctx.push(ao3NavigateChapters(doc));
            },
            // Every chapter page carries the full chapter list in its jump menu.
            // Single-chapter works have no chapter ID on the page at all, so it
            // comes from the navigate page (the same source muffin-rss uses).
            async chapter(story) {
                const chapters = document.querySelectorAll('#chapters > .chapter');
                if (chapters.length > 1) return null; // "Entire Work" view
                const options = [...document.querySelectorAll('select#selected_id option')];
                if (options.length > 0) {
                    const content = chapters[0]?.querySelector('.userstuff[role="article"]');
                    if (!content) return null;
                    return {
                        id: (options.find(o => o.selected) || options[0]).value,
                        content,
                        prevId: chapterIdIn(document.querySelector('li.chapter.previous a')?.getAttribute('href')),
                        order: Object.fromEntries(options.map((o, i) => [o.value, i])),
                    };
                }
                const content = document.querySelector('#chapters > .userstuff');
                if (!content) return null;
                const known = Object.keys(story.order);
                const order = known.length === 1 ? story.order : await ao3NavigateOrder(story.storyId);
                const ids = Object.keys(order);
                return ids.length === 1 ? { id: ids[0], content, prevId: null, order } : null;
            },
            index() {
                const container = document.querySelector('ol.chapter');
                if (!container || !location.pathname.endsWith('/navigate')) return null;
                const rows = () => [...container.querySelectorAll('li')]
                    .map(li => ({ el: li, id: chapterIdIn(li.querySelector('a')?.getAttribute('href')) }))
                    .filter(row => row.id);
                return {
                    container,
                    complete: true,
                    order: () => Object.fromEntries(rows().map((row, i) => [row.id, i])),
                    rows,
                };
            },
        },
    ];

    // Only what has to style the site's own elements lives in the page. Everything
    // the script draws goes in a shadow root (see shadowHost) so site CSS can't
    // restyle it; SH's dark mode was overriding labels and inputs.
    const PAGE_CSS = `
        :root {
            --sts-on-accent: #fff;
            --sts-idle: #337ab7;
            --sts-idle-hover: #286090;
            --sts-added: #449d44;
            --sts-failed: #c9302c;
            --sts-failed-hover: #ac2925;
            --sts-pending: #808080;
            --sts-panel-bg: light-dark(#fff, #222);
            --sts-panel-text: light-dark(#222, #ddd);
            --sts-panel-border: light-dark(#bbb, #555);
            --sts-field-bg: light-dark(#fff, #111);
            --sts-muted: light-dark(#666, #999);
            --sts-warn-bg: light-dark(#fff4d6, #3a2f12);
            --sts-warn-border: light-dark(#e0b040, #8a6d1f);
        }

        .sts-host {
            display: inline-block;
            vertical-align: middle;

            &.sts-block { display: block; }

            &.sts-floating {
                position: fixed;
                right: 12px;
                bottom: 12px;
                z-index: 10000;
            }
        }

        .sts-row {
            padding: 8px 0;
            text-align: center;
        }

        .sts-span-all {
            grid-column: 1 / -1;
        }

        .sts-read {
            opacity: .55;

            & a::before { content: "\\2713  "; }
        }

        .sts-next {
            box-shadow: inset 4px 0 var(--sts-idle);
        }
    `;

    const UI_CSS = `
        :host {
            all: initial;
            color-scheme: light dark;
            font: 14px/1.4 system-ui, sans-serif;
        }

        .sts-bar {
            display: inline-flex;
            flex-wrap: wrap;
            gap: 4px;
            align-items: center;
        }

        .sts-btn {
            display: inline-flex;
            gap: 6px;
            align-items: center;
            padding: 6px 12px;
            border: 0;
            border-radius: 4px;
            font: 600 14px/1.2 system-ui, sans-serif;
            color: var(--sts-on-accent);
            background: var(--sts-idle);
            text-decoration: none;
            cursor: pointer;

            &[hidden] { display: none; }
            &:hover { background: var(--sts-idle-hover); }
            &[data-state="added"], &[data-state="read"] { background: var(--sts-added); }
            &[data-state="added"] { cursor: default; }
            &[data-state="failed"] { background: var(--sts-failed); }
            &[data-state="failed"]:hover { background: var(--sts-failed-hover); }
            &[data-state="pending"] { background: var(--sts-pending); cursor: progress; }
        }

        .sts-banner {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            align-items: center;
            margin: 0 0 16px;
            padding: 10px 12px;
            border: 1px solid var(--sts-warn-border);
            border-radius: 6px;
            color: var(--sts-panel-text);
            background: var(--sts-warn-bg);

            & p { flex: 1 1 100%; margin: 0; }
        }

        .sts-toast {
            position: fixed;
            left: 50%;
            bottom: 60px;
            z-index: 10001;
            display: flex;
            gap: 12px;
            align-items: center;
            padding: 8px 12px;
            border: 1px solid var(--sts-panel-border);
            border-radius: 6px;
            color: var(--sts-panel-text);
            background: var(--sts-panel-bg);
            transform: translateX(-50%);
        }

        .sts-dialog {
            box-sizing: border-box;
            width: min(28rem, calc(100vw - 32px));
            max-height: calc(100dvh - 32px);
            padding: 16px;
            border: 1px solid var(--sts-panel-border);
            border-radius: 8px;
            color: var(--sts-panel-text);
            background: var(--sts-panel-bg);

            & h2 { margin: 0 0 12px; font-size: 18px; font-weight: 600; }

            & label {
                display: grid;
                gap: 2px;
                margin-bottom: 8px;
            }

            & input, & textarea {
                box-sizing: border-box;
                width: 100%;
                padding: 6px;
                border: 1px solid var(--sts-panel-border);
                border-radius: 4px;
                color: var(--sts-panel-text);
                background: var(--sts-field-bg);
                font: inherit;
            }

            & textarea { font-family: monospace; font-size: 12px; }

            & .sts-actions {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin: 8px 0;
            }

            & .sts-status { min-height: 1.4em; margin: 4px 0; color: var(--sts-muted); }
        }
    `;

    // AdGuard doesn't document how it serializes GM storage, so only strings go in.
    function load(key, fallback) {
        const raw = GM_getValue(key, null);
        if (raw === null) return fallback;
        try {
            return JSON.parse(raw);
        } catch {
            return fallback;
        }
    }

    function store(key, value) {
        GM_setValue(key, JSON.stringify(value));
    }

    function getSettings() {
        return { ...DEFAULT_SETTINGS, ...load(SETTINGS_KEY, {}) };
    }

    function hasCredentials() {
        const s = getSettings();
        return Boolean(s.freshrssUrl && s.freshrssUser && s.freshrssPass);
    }

    function storyKey({ source, storyId }) {
        return `${STORY_PREFIX}${source}::${storyId}`;
    }

    // Always re-read before writing: another tab may have changed the record.
    function getStory(ident) {
        return { read: {}, order: {}, ...load(storyKey(ident), {}), ...ident };
    }

    function updateStory(ident, mutate) {
        const story = getStory(ident);
        mutate(story);
        story.updatedAt = Date.now();
        store(storyKey(ident), story);
        schedulePush();
        return story;
    }

    // Push-only sync: the phone is the source of truth and muffin-rss replaces
    // each pushed story's progress. Only stories changed since their last push
    // are sent, tracked by the updatedAt each one had when it was pushed.
    let pushing = null;
    let pushTimer = null;

    function pushProgress() {
        pushing ??= pushChanged().finally(() => { pushing = null; });
        return pushing;
    }

    // Position saves happen on every scroll pause, so wait for a quiet spell.
    function schedulePush() {
        clearTimeout(pushTimer);
        pushTimer = setTimeout(() => pushProgress().catch(logError), PUSH_DELAY);
    }

    async function pushChanged() {
        const { muffinUrl, muffinToken } = getSettings();
        if (!muffinToken) return 0;

        const pushed = load(SYNC_KEY, {});
        const stories = {};
        for (const key of GM_listValues()) {
            if (!key.startsWith(STORY_PREFIX)) continue;
            const id = key.slice(STORY_PREFIX.length);
            const s = load(key, null);
            if (s?.updatedAt > (pushed[id] || 0)) {
                stories[id] = { read: s.read || {}, position: s.position || null, updatedAt: s.updatedAt };
            }
        }
        const count = Object.keys(stories).length;
        if (count === 0) return 0;

        try {
            const r = await request({
                // Not PUT: AdGuard on Android relays this through a page XHR to
                // local.adguard.org with the same method, and a PUT fails its preflight.
                method: 'POST',
                url: muffinUrl.replace(/\/?$/, '/') + 'api/progress',
                headers: { Authorization: 'Bearer ' + muffinToken, 'Content-Type': 'application/json' },
                data: JSON.stringify({ stories }),
            });
            if (r.status !== 200) {
                throw new Error(`muffin-rss sync failed (${r.status})`);
            }
            const result = JSON.parse(r.responseText);
            if (result.invalid.length > 0) console.warn('[Subscribe to Story] rejected by muffin-rss:', result.invalid);

            // Stale and invalid stories would be refused again, so they count as done too.
            const latest = load(SYNC_KEY, {});
            for (const id of [...result.accepted, ...result.stale, ...result.invalid]) {
                latest[id] = stories[id].updatedAt;
            }
            store(SYNC_KEY, latest);
            store(SYNC_STATUS_KEY, { at: Date.now(), message: `Pushed ${result.accepted.length} of ${count} stories` });
            return count;
        } catch (e) {
            store(SYNC_STATUS_KEY, { at: Date.now(), message: e.message });
            throw e;
        }
    }

    // The newer record wins field by field, but read chapters are unioned so an
    // import can never mark something unread.
    function mergeStory(a, b) {
        if (!a) return b;
        if (!b) return a;
        const [older, newer] = (a.updatedAt || 0) <= (b.updatedAt || 0) ? [a, b] : [b, a];
        return { ...older, ...newer, read: { ...older.read, ...newer.read } };
    }

    function exportData() {
        const stories = {};
        for (const key of GM_listValues()) {
            if (key.startsWith(STORY_PREFIX)) {
                stories[key.slice(STORY_PREFIX.length)] = load(key, null);
            }
        }
        const json = JSON.stringify({ version: EXPORT_VERSION, exportedAt: new Date().toISOString(), stories });
        return { json, count: Object.keys(stories).length };
    }

    function importData(text) {
        const data = JSON.parse(text);
        if (!data || data.version !== EXPORT_VERSION || typeof data.stories !== 'object' || !data.stories) {
            throw new Error('Not a Subscribe to Story export');
        }
        const entries = Object.entries(data.stories);
        for (const [id, incoming] of entries) {
            const key = STORY_PREFIX + id;
            store(key, mergeStory(load(key, null), incoming));
        }
        return entries.length;
    }

    function readPositions(story) {
        return Object.keys(story.read).map(id => story.order[id]).filter(pos => pos !== undefined);
    }

    // Unread chapters between the first chapter ever read and this one. Chapters
    // before the first read are ignored, so rereading an old chapter doesn't warn.
    // Returns null when this chapter's position isn't known.
    function unreadBefore(story, chapterId) {
        const here = story.order[chapterId];
        const readPos = readPositions(story);
        if (here === undefined || readPos.length === 0) return null;
        const first = Math.min(...readPos);
        return Object.keys(story.order)
            .filter(id => story.order[id] > first && story.order[id] < here && !story.read[id])
            .sort((a, b) => story.order[a] - story.order[b]);
    }

    function continueTarget(story) {
        const pos = story.position;
        if (pos && !story.read[pos.chapterId]) return pos.chapterId;
        const readPos = readPositions(story);
        if (readPos.length === 0) return null;
        const last = Math.max(...readPos);
        const ahead = Object.keys(story.order).filter(id => story.order[id] > last && !story.read[id]);
        ahead.sort((a, b) => story.order[a] - story.order[b]);
        return ahead[0] ?? null;
    }

    // Managers report network failures differently; keep whatever they give us.
    function errorDetail(r) {
        const parts = [r?.status, r?.statusText, r?.error].filter(Boolean);
        return parts.length > 0 ? ` (${parts.join(' ')})` : '';
    }

    function request(opts) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                timeout: 20000,
                ...opts,
                onload: resolve,
                onerror: r => reject(new Error(`Network error: ${opts.url}${errorDetail(r)}`)),
                ontimeout: () => reject(new Error(`Timed out: ${opts.url}`)),
            });
        });
    }

    function freshrssApi(path) {
        return getSettings().freshrssUrl.replace(/\/?$/, '/') + 'api/greader.php/' + path;
    }

    async function freshrssLogin() {
        const s = getSettings();
        const r = await request({
            method: 'POST',
            url: freshrssApi('accounts/ClientLogin'),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            data: new URLSearchParams({ Email: s.freshrssUser, Passwd: s.freshrssPass }).toString(),
        });
        const match = r.responseText.match(/^Auth=(.+)$/m);
        if (r.status !== 200 || !match) {
            throw new Error(`FreshRSS login failed (${r.status})`);
        }
        store(AUTH_KEY, match[1]);
        return match[1];
    }

    // The auth token is cached across page loads. A 401 means it went stale,
    // so log in again once and retry.
    async function freshrssRequest(method, path, form) {
        for (const isRetry of [false, true]) {
            const auth = load(AUTH_KEY, null) || await freshrssLogin();
            const headers = { Authorization: 'GoogleLogin auth=' + auth };
            const expired = r => r.status === 401 && !isRetry;
            let data;

            if (form) {
                const tok = await request({ url: freshrssApi('reader/api/0/token'), headers });
                if (expired(tok)) {
                    GM_deleteValue(AUTH_KEY);
                    continue;
                }
                if (tok.status !== 200) {
                    throw new Error(`FreshRSS token request failed (${tok.status})`);
                }
                form.set('T', tok.responseText.trim());
                headers['Content-Type'] = 'application/x-www-form-urlencoded';
                data = form.toString();
            }

            const r = await request({ method, url: freshrssApi(path), headers, data });
            if (expired(r)) {
                GM_deleteValue(AUTH_KEY);
                continue;
            }
            if (r.status !== 200) {
                throw new Error(`FreshRSS ${path} failed (${r.status})`);
            }
            return r.responseText;
        }
    }

    function normalizeFeedUrl(url) {
        return url.trim().replace(/\/+$/, '');
    }

    async function subscribedFeeds(force = false) {
        const cached = load(SUBS_KEY, null);
        if (!force && cached && Date.now() - cached.at < SUBS_TTL) {
            return cached.urls;
        }
        const data = JSON.parse(await freshrssRequest('GET', 'reader/api/0/subscription/list?output=json'));
        const urls = data.subscriptions.map(sub => normalizeFeedUrl(sub.url));
        store(SUBS_KEY, { at: Date.now(), urls });
        return urls;
    }

    async function subscribe(feedUrl) {
        const label = 'user/-/label/' + getSettings().freshrssLabel;
        const form = new URLSearchParams({ ac: 'subscribe', s: 'feed/' + feedUrl, a: label });
        const response = await freshrssRequest('POST', 'reader/api/0/subscription/edit', form);
        if (response.trim() !== 'OK') {
            throw new Error(`FreshRSS refused the subscription: ${response}`);
        }
        const cached = load(SUBS_KEY, null);
        if (cached) {
            cached.urls.push(normalizeFeedUrl(feedUrl));
            store(SUBS_KEY, cached);
        }
    }

    async function ensureFeedUrl(ident) {
        const known = getStory(ident).feedUrl;
        if (known) return known;
        const url = new URL('api/feed', getSettings().muffinUrl.replace(/\/?$/, '/'));
        url.searchParams.set('url', location.href);
        const r = await request({ url: url.href });
        if (r.status !== 200) {
            throw new Error(`muffin-rss couldn't resolve this story (${r.status})`);
        }
        const feedUrl = r.responseText.trim();
        updateStory(ident, s => { s.feedUrl = feedUrl; });
        return feedUrl;
    }

    function readJsonLd(type) {
        for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
            try {
                const data = JSON.parse(script.textContent);
                const found = (Array.isArray(data) ? data : [data]).find(item => item?.['@type'] === type);
                if (found) return found;
            } catch {
                // Not every site's JSON-LD parses; skip the bad block.
            }
        }
        return null;
    }

    // Sites substitute a placeholder when a story has no cover.
    function usableCover(url) {
        return url && /^https?:/.test(url) && !/no-?cover|noimage/i.test(url) ? url : null;
    }

    // Plain text with paragraph breaks. Walks the DOM instead of using
    // innerText, which drops line breaks for collapsed (hidden) blocks.
    function plainText(node) {
        if (!node) return null;
        const BLOCK = /^(P|DIV|LI|BLOCKQUOTE|H[1-6]|HR|UL|OL|TABLE|TR)$/;
        const parts = [];
        const walk = n => {
            for (const child of n.childNodes) {
                if (child.nodeType === Node.TEXT_NODE) {
                    parts.push(child.textContent.replace(/\s+/g, ' '));
                } else if (child.nodeName === 'BR') {
                    parts.push('\n');
                } else if (child.nodeType === Node.ELEMENT_NODE && !/^(SCRIPT|STYLE)$/.test(child.nodeName)) {
                    const block = BLOCK.test(child.nodeName);
                    if (block) parts.push('\n\n');
                    walk(child);
                    if (block) parts.push('\n\n');
                }
            }
        };
        walk(node);
        const text = parts.join('').replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        return text || null;
    }

    // Title, description and cover go to muffin-rss, which can't read some of
    // these sites itself. Sent only when they differ from the last accepted push.
    async function pushMetadata(ident, meta) {
        const { muffinUrl, muffinToken } = getSettings();
        if (!muffinToken) return;

        const story = Object.fromEntries(Object.entries({ source: ident.source, story_id: ident.storyId, ...meta })
            .filter(([, value]) => value != null));
        const id = `${ident.source}::${ident.storyId}`;
        const json = JSON.stringify(story);
        if (load(META_KEY, {})[id] === json) return;

        const r = await request({
            method: 'POST',
            url: muffinUrl.replace(/\/?$/, '/') + 'api/push/metadata',
            headers: { Authorization: 'Bearer ' + muffinToken, 'Content-Type': 'application/json' },
            data: JSON.stringify({ stories: [story] }),
        });
        if (r.status !== 200) {
            throw new Error(`muffin-rss metadata push failed (${r.status})`);
        }
        const result = JSON.parse(r.responseText).results?.[0];
        if (result?.status === 'error') {
            throw new Error(`muffin-rss rejected metadata: ${result.error}`);
        }
        // 'unknown' means muffin-rss hasn't fetched the story yet; try again next visit.
        if (result?.status === 'updated' || result?.status === 'unchanged') {
            const sent = load(META_KEY, {});
            sent[id] = json;
            store(META_KEY, sent);
        }
    }

    function readScriptJson(pattern) {
        for (const script of document.scripts) {
            const match = script.textContent.match(pattern);
            if (match) {
                try {
                    return JSON.parse(match[1]);
                } catch {
                    return null;
                }
            }
        }
        return null;
    }

    function ao3NavigateChapters(doc) {
        return [...doc.querySelectorAll('ol.chapter li')].map(li => {
            const a = li.querySelector('a');
            return {
                id: chapterIdIn(a?.getAttribute('href')),
                title: a?.textContent.trim(),
                date: li.querySelector('.datetime')?.textContent.match(/\d{4}-\d{2}-\d{2}/)?.[0],
            };
        }).filter(c => c.id);
    }

    async function ao3NavigateOrder(storyId) {
        try {
            const ids = ao3NavigateChapters(await fetchDocument(`/works/${storyId}/navigate`)).map(c => c.id);
            return Object.fromEntries(ids.map((id, i) => [id, i]));
        } catch (e) {
            console.error('[Subscribe to Story]', e);
            return {};
        }
    }

    // Cached per page view: AO3 single-chapter works need the navigate page
    // both to find their chapter ID and for the backfill.
    const documents = new Map();
    function fetchDocument(url) {
        if (!documents.has(url)) {
            documents.set(url, fetch(url).then(async r => {
                if (!r.ok) throw new Error(`Fetching ${url} failed (${r.status})`);
                return new DOMParser().parseFromString(await r.text(), 'text/html');
            }));
        }
        return documents.get(url);
    }

    function scriptText() {
        return [...document.scripts].map(s => s.textContent).join('\n');
    }

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    // SH shows absolute dates in the TOC tooltip ("Dec 4, 2026 11:31 PM", read
    // as local time) and relative ones for the last day or so ("12 hours ago").
    function shDate(text) {
        if (!text) return undefined;
        const rel = text.match(/^(an?|\d+)\s+(second|sec|minute|min|hour|day|week|month|year)s?\s+ago/i);
        if (rel) {
            const n = /^an?$/i.test(rel[1]) ? 1 : Number(rel[1]);
            const unit = { second: 1, sec: 1, minute: 60, min: 60, hour: 3600, day: 86400, week: 604800, month: 2592000, year: 31536000 }[rel[2].toLowerCase()];
            return new Date(Date.now() - n * unit * 1000).toISOString();
        }
        const parsed = new Date(text);
        return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
    }

    // Chapters already accepted by muffin-rss, so each is only sent once, and
    // whether a full backfill has ever finished for the story.
    function backfillState(id) {
        return load(CHAPTERS_KEY, {})[id] || { ids: [], complete: false };
    }

    function saveBackfillState(id, change) {
        const all = load(CHAPTERS_KEY, {});
        all[id] = { ...(all[id] || { ids: [], complete: false }), ...change(all[id] || { ids: [], complete: false }) };
        store(CHAPTERS_KEY, all);
    }

    // Returns how many chapters were new to this script, or null when muffin-rss
    // doesn't know the story yet (try again on a later visit).
    async function pushChapters(ident, chapters) {
        const { muffinUrl, muffinToken } = getSettings();
        if (!muffinToken) return null;
        const id = `${ident.source}::${ident.storyId}`;
        const sent = new Set(backfillState(id).ids);
        const fresh = chapters.filter(c => c.id && c.title && !sent.has(c.id))
            .map(({ id: cid, title, date }) => (date ? { id: cid, title, date } : { id: cid, title }));
        if (fresh.length === 0) return 0;

        const r = await request({
            method: 'POST',
            url: muffinUrl.replace(/\/?$/, '/') + 'api/push/metadata',
            headers: { Authorization: 'Bearer ' + muffinToken, 'Content-Type': 'application/json' },
            data: JSON.stringify({ stories: [{ source: ident.source, story_id: ident.storyId, chapters: fresh }] }),
        });
        if (r.status !== 200) {
            throw new Error(`muffin-rss chapter push failed (${r.status})`);
        }
        const result = JSON.parse(r.responseText).results?.[0];
        if (result?.status === 'error') throw new Error(`muffin-rss rejected chapters: ${result.error}`);
        if (result?.status === 'unknown') return null;
        saveBackfillState(id, s => ({ ids: [...new Set([...s.ids, ...fresh.map(c => c.id)])] }));
        return fresh.length;
    }

    function backfillChapters(adapter, ident) {
        if (!adapter.backfill || !getSettings().muffinToken) return;
        const id = `${ident.source}::${ident.storyId}`;
        const state = backfillState(id);
        adapter.backfill({
            ident,
            story: getStory(ident),
            sent: new Set(state.ids),
            complete: state.complete,
            push: chapters => pushChapters(ident, chapters),
            markComplete: () => saveBackfillState(id, () => ({ complete: true })),
        }).catch(logError);
    }

    function el(tag, props = {}, ...children) {
        const node = document.createElement(tag);
        Object.assign(node, props);
        node.append(...children);
        return node;
    }

    function button(text, onClick, props = {}) {
        const b = el('button', { type: 'button', className: 'sts-btn', ...props }, text);
        b.addEventListener('click', onClick);
        return b;
    }

    function appendListItem(selector, node) {
        const list = document.querySelector(selector);
        if (!list) return false;
        list.append(el('li', {}, node));
        return true;
    }

    function shadowHost(className, ...nodes) {
        const host = el('span', { className: 'sts-host ' + className });
        const root = host.attachShadow({ mode: 'open' });
        root.append(el('style', {}, UI_CSS), ...nodes);
        return host;
    }

    function createBar() {
        const icon = el('span');
        icon.innerHTML = RSS_ICON;
        const label = el('span');
        const feed = el('button', { type: 'button', className: 'sts-btn' }, icon, label);
        const gear = el('button', { type: 'button', className: 'sts-btn', title: 'Story settings' }, '⚙');
        gear.setAttribute('aria-label', 'Story settings');
        const root = el('span', { className: 'sts-bar' }, feed, gear);

        return {
            host: shadowHost('', root),
            feed,
            gear,
            state: null,
            set(state, detail = '') {
                this.state = state;
                feed.dataset.state = state;
                label.textContent = STATE_TEXT[state];
                feed.title = detail;
            },
            prepend(node) {
                root.prepend(node);
            },
        };
    }

    function showToast(text, actionText, onAction) {
        const toast = el('div', { className: 'sts-toast', role: 'status' }, text);
        const host = shadowHost('', toast);
        const timer = setTimeout(() => host.remove(), 6000);
        if (actionText) {
            toast.append(button(actionText, () => {
                clearTimeout(timer);
                host.remove();
                onAction();
            }));
        }
        document.body.append(host);
    }

    function openSettings(onSaved) {
        const s = getSettings();
        const fields = [
            ['freshrssUrl', 'FreshRSS URL', 'url'],
            ['freshrssUser', 'FreshRSS user', 'text'],
            ['freshrssPass', 'FreshRSS API password', 'password'],
            ['freshrssLabel', 'FreshRSS category', 'text'],
            ['muffinUrl', 'muffin-rss URL', 'url'],
            ['muffinToken', 'muffin-rss API token', 'password'],
        ];
        const inputs = {};
        const dialog = el('dialog', { className: 'sts-dialog' }, el('h2', {}, 'Story settings'));

        for (const [name, text, type] of fields) {
            inputs[name] = el('input', { name, type, value: s[name], autocomplete: 'off' });
            dialog.append(el('label', {}, text, inputs[name]));
        }

        const status = el('p', { className: 'sts-status' });
        const backup = el('textarea', { rows: 5, placeholder: 'Paste an export here, then press Import' });
        const lastSync = load(SYNC_STATUS_KEY, null);
        const syncLine = el('p', { className: 'sts-status' }, lastSync
            ? `${new Date(lastSync.at).toLocaleString()}: ${lastSync.message}`
            : (s.muffinToken ? 'Not pushed yet.' : 'Add an API token to push progress to muffin-rss.'));
        const report = fn => () => {
            try {
                status.textContent = fn();
            } catch (e) {
                status.textContent = e.message;
            }
        };

        dialog.append(
            el('div', { className: 'sts-actions' },
                button('Save', () => {
                    const next = {};
                    for (const [name] of fields) next[name] = inputs[name].value.trim();
                    store(SETTINGS_KEY, next);
                    GM_deleteValue(AUTH_KEY);
                    GM_deleteValue(SUBS_KEY);
                    dialog.close();
                    onSaved();
                    pushProgress().catch(logError);
                }),
                button('Close', () => dialog.close()),
            ),
            el('h2', {}, 'Backup'),
            backup,
            el('div', { className: 'sts-actions' },
                button('Export', report(() => {
                    const { json, count } = exportData();
                    backup.value = json;
                    GM_setClipboard(json, 'text');
                    return `Copied ${count} stories to the clipboard.`;
                })),
                button('Import', report(() => `Imported ${importData(backup.value)} stories.`)),
            ),
            status,
            el('h2', {}, 'Sync'),
            syncLine,
            el('div', { className: 'sts-actions' },
                button('Push all now', async () => {
                    if (!getSettings().muffinToken) {
                        syncLine.textContent = 'Save an API token first.';
                        return;
                    }
                    GM_deleteValue(SYNC_KEY);
                    syncLine.textContent = 'Pushing…';
                    try {
                        const n = await pushProgress();
                        syncLine.textContent = n ? `Pushed ${n} stories.` : 'Nothing to push.';
                    } catch (e) {
                        syncLine.textContent = e.message;
                    }
                }),
            ),
        );

        const host = shadowHost('', dialog);
        dialog.addEventListener('close', () => host.remove());
        document.body.append(host);
        dialog.showModal();
    }

    function setupFeed(ident, bar) {
        const fail = e => {
            console.error('[Subscribe to Story]', e);
            bar.set('failed', e.message);
        };

        const refresh = async () => {
            if (!hasCredentials()) return bar.set('setup');
            bar.set('pending');
            try {
                const feedUrl = normalizeFeedUrl(await ensureFeedUrl(ident));
                const subs = await subscribedFeeds();
                bar.set(subs.includes(feedUrl) ? 'added' : 'idle');
            } catch (e) {
                fail(e);
            }
        };

        bar.feed.addEventListener('click', async () => {
            if (bar.state === 'setup') return openSettings(refresh);
            if (bar.state !== 'idle' && bar.state !== 'failed') return;
            bar.set('pending');
            try {
                await subscribe(await ensureFeedUrl(ident));
                bar.set('added');
            } catch (e) {
                fail(e);
            }
        });
        bar.gear.addEventListener('click', () => openSettings(refresh));

        refresh();
    }

    // Sites hide anti-piracy text inside chapter content (RR inserts a hidden span
    // at a random spot on every load), so only count elements that render.
    function visibleBlocks(content) {
        return [...content.children].filter(node => node.getClientRects().length > 0);
    }

    function clamp01(n) {
        return Math.min(1, Math.max(0, n));
    }

    // Positions are a paragraph index plus how far into that paragraph the top of
    // the screen is, so they survive font size and orientation changes. pct is
    // the fallback when the author has edited the chapter since.
    function readPosition(content, top) {
        const blocks = visibleBlocks(content);
        const para = blocks.findIndex(b => b.getBoundingClientRect().bottom > top);
        if (para < 0) return null;
        const r = blocks[para].getBoundingClientRect();
        const c = content.getBoundingClientRect();
        return {
            para,
            offset: clamp01((top - r.top) / r.height),
            pct: clamp01((top - c.top) / c.height),
        };
    }

    // How far to scroll so the saved spot sits at the top of the scroller.
    function positionDelta(pos, content, top) {
        const target = visibleBlocks(content)[pos.para];
        if (target) {
            return target.getBoundingClientRect().top + pos.offset * target.offsetHeight - top;
        }
        const c = content.getBoundingClientRect();
        return c.top + pos.pct * c.height - top;
    }

    // Normally the document, but a layout can scroll an inner element instead.
    function scrollerFor(node) {
        for (let n = node.parentElement; n && n !== document.body; n = n.parentElement) {
            const { overflowY } = getComputedStyle(n);
            if ((overflowY === 'auto' || overflowY === 'scroll') && n.scrollHeight > n.clientHeight) return n;
        }
        return document.scrollingElement;
    }

    function scrollerTop(scroller) {
        return scroller === document.scrollingElement ? 0 : Math.max(0, scroller.getBoundingClientRect().top);
    }

    function setupChapter(adapter, ident, chapter, bar) {
        const { id, content, prevId, order } = chapter;
        if (order) updateStory(ident, s => { s.order = order; });
        let quietUntil = 0;
        let userScrolled = false;
        let settleTimer = null;

        const scroller = () => scrollerFor(content);
        const scrollQuietly = (target, to) => {
            quietUntil = Date.now() + 500;
            target.scrollTop = to;
        };

        const readButton = el('button', { type: 'button', className: 'sts-btn' });
        const paintRead = () => {
            const isRead = Boolean(getStory(ident).read[id]);
            readButton.dataset.state = isRead ? 'read' : 'unread';
            readButton.textContent = isRead ? '✓ Read' : 'Mark read';
        };
        readButton.addEventListener('click', () => {
            updateStory(ident, s => {
                if (s.read[id]) delete s.read[id];
                else s.read[id] = Date.now();
            });
            paintRead();
        });
        bar.prepend(readButton);
        paintRead();

        const story = getStory(ident);

        if (prevId && !story.read[id] && !story.read[prevId] && Object.keys(story.read).length > 0) {
            const gap = unreadBefore(story, id) ?? [prevId];
            if (gap.length > 0) showSkipWarning(adapter, ident, content, gap);
        }

        const saved = story.position;
        const finishedBefore = story.read[id] && saved?.pct > 0.9;
        if (saved?.chapterId === id && !location.hash && saved.pct > 0.02 && !finishedBefore) {
            const target = scroller();
            const startY = target.scrollTop;
            const restore = () => scrollQuietly(target,
                target.scrollTop + positionDelta(saved, content, scrollerTop(target)));
            restore();
            // Images and ads above the text shift the layout after load.
            if (document.readyState !== 'complete') {
                addEventListener('load', () => { if (!userScrolled) restore(); }, { once: true });
            }
            showToast(`Resumed at ${Math.round(saved.pct * 100)}%`, 'Undo', () => scrollQuietly(target, startY));
        }

        const onSettled = () => {
            const pos = readPosition(content, scrollerTop(scroller()));
            const reachedEnd = content.getBoundingClientRect().bottom <= innerHeight;
            updateStory(ident, s => {
                if (pos) s.position = { chapterId: id, ...pos, at: Date.now() };
                if (reachedEnd && !s.read[id]) s.read[id] = Date.now();
            });
            if (reachedEnd) paintRead();
        };

        // Only real scrolling counts, so a short chapter isn't marked read just by
        // opening it, and restoring a position doesn't mark anything. Capturing
        // catches inner scrollers; the target check skips carousels and the like.
        document.addEventListener('scroll', e => {
            if (Date.now() < quietUntil) return;
            if (e.target !== document && !e.target.contains?.(content)) return;
            userScrolled = true;
            clearTimeout(settleTimer);
            settleTimer = setTimeout(onSettled, 400);
        }, { capture: true, passive: true });
    }

    function showSkipWarning(adapter, ident, content, gap) {
        const banner = el('div', { className: 'sts-banner', role: 'alert' });
        const host = shadowHost('sts-block', banner);
        const text = gap.length === 1
            ? "You haven't read the previous chapter."
            : `You haven't read ${gap.length} earlier chapters.`;
        const goto = el('a', {
            className: 'sts-btn',
            href: adapter.chapterUrl(ident.storyId, gap[0]),
        }, gap.length === 1 ? 'Go to it' : 'Go to first unread');

        banner.append(
            el('p', {}, text),
            goto,
            button('Mark read', () => {
                const now = Date.now();
                updateStory(ident, s => { for (const cid of gap) s.read[cid] = now; });
                host.remove();
            }),
            button('Dismiss', () => host.remove()),
        );
        content.before(host);
    }

    function setupIndex(adapter, ident, index, bar) {
        const fresh = index.order();
        updateStory(ident, s => {
            s.order = index.complete ? fresh : { ...s.order, ...fresh };
        });

        const cont = el('a', { className: 'sts-btn', hidden: true }, 'Continue');
        bar.prepend(cont);

        const paint = () => {
            const story = getStory(ident);
            const next = continueTarget(story);
            cont.hidden = !next;
            if (next) cont.href = adapter.chapterUrl(ident.storyId, next);
            for (const row of index.rows()) {
                row.el.classList.toggle('sts-read', Boolean(story.read[row.id]));
                row.el.classList.toggle('sts-next', row.id === next);
            }
        };

        paint();

        // RR's table pages client-side and SH's TOC loads by AJAX. Painting only
        // toggles classes, which the childList observer ignores, so this can't loop.
        let pending = false;
        new MutationObserver(() => {
            if (pending) return;
            pending = true;
            requestAnimationFrame(() => {
                pending = false;
                updateStory(ident, s => { s.order = { ...s.order, ...index.order() }; });
                paint();
            });
        }).observe(index.container, { childList: true, subtree: true });
    }

    async function main() {
        const adapter = ADAPTERS.find(a => a.host.test(location.hostname));
        const match = adapter && location.pathname.match(adapter.storyPath);
        if (!match) return;

        GM_addStyle(PAGE_CSS);
        const ident = { source: adapter.source, storyId: match[1] };
        const bar = createBar();

        if (!adapter.mount(bar.host)) {
            bar.host.classList.add('sts-floating');
            document.body.append(bar.host);
        }

        setupFeed(ident, bar);

        const meta = adapter.metadata?.();
        if (meta) pushMetadata(ident, meta).catch(logError);

        // Leaving for another tab or app is the last reliable moment on a phone.
        pushProgress().catch(logError);
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) pushProgress().catch(logError);
        });

        const chapter = await adapter.chapter?.(getStory(ident));
        if (chapter) {
            setupChapter(adapter, ident, chapter, bar);
        } else {
            const index = adapter.index?.();
            if (index) setupIndex(adapter, ident, index, bar);
        }

        // After setup, which is where AO3 single-chapter works learn their chapter ID.
        backfillChapters(adapter, ident);
    }

    main().catch(e => console.error('[Subscribe to Story]', e));
})();
