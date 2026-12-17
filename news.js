'use strict';
/* ==========================================================================
   News tab: daily public headlines.
   ./news.enc.json (same origin) = { v, iv, ct }: AES-256-GCM, raw key = content.newsKey (base64).
   Plaintext: { updated, items: [ { id, title, source, url, date, summary, tags, score } ] }.
   Items arrive already ranked; within a day that order is kept.
   Tag labels and wording come from ui.json ("news"), not from this file.
   ========================================================================== */

async function loadNews(force = false) {
  const key = state.content?.newsKey;
  if (!key) { state.news = { status: 'nokey', items: [], updated: null }; return; }
  if (state.news.status === 'loading') return;
  const before = state.news;
  state.news = { ...before, status: 'loading' };
  if (state.route.name === 'news') render();
  try {
    const r = await fetch('./news.enc.json', { cache: force ? 'reload' : 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const enc = await r.json();
    const k = await crypto.subtle.importKey('raw', b64dec(key), 'AES-GCM', false, ['decrypt']);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64dec(enc.iv) }, k, b64dec(enc.ct));
    const data = JSON.parse(new TextDecoder().decode(pt));
    const items = (data.items || []).filter((x) => x && x.id && x.title)
      .map((x) => ({ ...x, id: String(x.id), tags: Array.isArray(x.tags) ? x.tags.map(String) : [] }));
    state.news = { status: items.length ? 'ok' : 'empty', items, updated: data.updated || null };
    if (force) toast(items.length ? 'News updated' : 'No headlines right now', items.length ? 'good' : '');
  } catch {
    state.news = { status: 'error', items: before.items || [], updated: before.updated || null };
    if (force) toast('Could not load the news', 'bad');
  }
  if (state.route.name === 'news') render(); else renderNav();
}
const newsTime = (n) => { const t = Date.parse(n.date); return Number.isNaN(t) ? 0 : t; };
function newsNewCount() {
  const last = state.progress?.news?.lastVisit;
  if (!last || state.news.status !== 'ok') return 0;
  const t = Date.parse(last);
  return state.news.items.filter((n) => newsTime(n) > t).length;
}
function markNewsVisited() {
  if (!state.progress) return;
  state.progress.news.lastVisit = new Date().toISOString();
  state.newsSince = null;
  saveProgress();
}
document.addEventListener('visibilitychange', () => { if (document.hidden && state.route.name === 'news') markNewsVisited(); });

function fmtNewsDate(iso) {
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return '';
  if (todayStr(d) === todayStr()) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
function newsDayLabel(day) {
  const t = todayStr();
  if (day === t) return 'Today';
  if (day === addDays(t, -1)) return 'Yesterday';
  if (!day) return 'Undated';
  return new Date(day + 'T00:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });
}
const newsTagLabel = (t) => ui().news?.tags?.[t] || (t ? t[0].toUpperCase() + t.slice(1) : t);

function viewNews() {
  const N = ui().news || {}, S = state.news;
  if (state.newsSince === null) state.newsSince = state.progress.news.lastVisit || '';
  const since = state.newsSince ? Date.parse(state.newsSince) : null;
  const tag = state.newsTag || 'all';
  // tags by frequency
  const freq = {};
  for (const n of S.items) for (const t of n.tags) freq[t] = (freq[t] || 0) + 1;
  const tags = Object.keys(freq).sort((a, b) => freq[b] - freq[a]);
  const list = S.items.filter((n) => tag === 'all' || n.tags.includes(tag));
  const fresh = since ? S.items.filter((n) => newsTime(n) > since).length : 0;
  // group by day (newest day first), keep the ranking within a day
  const groups = new Map();
  for (const n of list) { const day = newsTime(n) ? todayStr(new Date(newsTime(n))) : ''; if (!groups.has(day)) groups.set(day, []); groups.get(day).push(n); }
  const days = [...groups.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

  let body;
  if (!S.items.length) {
    const msg = S.status === 'loading' || S.status === 'idle' ? 'Loading headlines…'
      : S.status === 'nokey' ? (N.noKey || 'News is not set up for this build yet.')
      : S.status === 'error' ? (N.error || 'Could not load the news. Check your connection and try again.')
      : (N.empty || 'No headlines right now. Check back later.');
    body = `<div class="empty news-empty">${S.status === 'loading' ? '<span class="spinner"></span>' : ICON.news}<p>${esc(msg)}</p>
      ${S.status !== 'loading' && S.status !== 'nokey' ? `<button class="btn ghost" data-action="news-refresh">${ICON.refresh} Try again</button>` : ''}</div>`;
  } else {
    body = days.map((day) => `<h2 class="news-day">${esc(newsDayLabel(day))}</h2><div class="list">${groups.get(day).map((n) => newsCard(n, since)).join('')}</div>`).join('')
      || `<div class="empty">No headlines with this tag.</div>`;
  }
  return `
  <div class="ptr" id="ptr">${ICON.refresh}</div>
  <header class="page-head"><div><p class="eyebrow">${esc(N.eyebrow || 'Daily headlines')}</p><h1>${esc(N.title || 'News')}</h1>
    <p class="muted small">${S.updated ? `Updated ${esc(fmtNewsDate(S.updated))}` : ''}${fresh ? ` · <b class="new-count">${fresh} new since your last visit</b>` : ''}</p></div>
    <div class="head-tools"><button class="icon-btn ${S.status === 'loading' ? 'spin' : ''}" data-action="news-refresh" aria-label="Refresh">${ICON.refresh}</button><a class="icon-btn" href="#/settings" aria-label="Settings">${ICON.gear}</a></div>
  </header>
  ${N.intro ? `<p class="muted small news-intro">${esc(N.intro)}</p>` : ''}
  ${tags.length ? `<div class="chips">${[['all', N.all || 'All'], ...tags.map((t) => [t, newsTagLabel(t)])].map(([id, label]) =>
    `<button class="chip ${tag === id ? 'on' : ''}" data-action="news-tag" data-tag="${esc(id)}">${esc(label)}${id !== 'all' ? ` <span class="seg-n">${freq[id]}</span>` : ''}</button>`).join('')}</div>` : ''}
  ${body}`;
}
function newsCard(n, since) {
  const isNew = since && newsTime(n) > since;
  return `<article class="news-card ${isNew ? 'is-new' : ''}" data-action="open-news" data-url="${esc(n.url || '')}">
    <div class="news-meta">${isNew ? '<span class="new-badge">New</span>' : ''}<span>${esc(n.source || '')}</span>${n.date ? `<span>· ${esc(fmtNewsDate(n.date))}</span>` : ''}</div>
    <h3 class="news-title">${esc(n.title)}</h3>
    ${n.summary ? `<p class="news-sum">${linkTerms(esc(n.summary))}</p>` : ''}
    <div class="news-foot">${n.tags.slice(0, 3).map((t) => `<span class="tag">${esc(newsTagLabel(t))}</span>`).join('')}<span class="news-open">${ICON.ext}</span></div>
  </article>`;
}
Object.assign(actions, {
  'news-refresh': () => loadNews(true),
  'news-tag': (el) => { state.newsTag = el.dataset.tag; render(); },
  'open-news': (el, e) => {
    if (e.target.closest('.gl-term')) return;
    const url = el.dataset.url;
    if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
  },
});

// Pull to refresh (news tab, at the top of the page)
(() => {
  let y0 = null, dy = 0;
  document.addEventListener('touchstart', (e) => { y0 = state.route.name === 'news' && scrollY <= 0 && !state.modal ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (y0 === null) return;
    dy = e.touches[0].clientY - y0;
    const p = $('#ptr'); if (!p) return;
    const k = clamp(dy / 90, 0, 1);
    p.style.transform = `translate(-50%, ${Math.min(dy, 110) * 0.6}px) rotate(${k * 270}deg)`;
    p.style.opacity = k;
    p.classList.toggle('ready', dy > 90);
  }, { passive: true });
  document.addEventListener('touchend', () => {
    const p = $('#ptr');
    if (p) { p.style.transform = ''; p.style.opacity = ''; p.classList.remove('ready'); }
    if (y0 !== null && dy > 90) loadNews(true);
    y0 = null; dy = 0;
  }, { passive: true });
})();
