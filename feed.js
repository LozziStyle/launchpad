'use strict';
/* ==========================================================================
   For You: an endless, full-screen, swipe-up feed of short learning cards.

   - Sources: content.feed.items (written cards: fact, eli5, quiz, truefalse, number,
     compare, phrase, case, story) + cards generated from the flashcards (due reviews,
     new terms with picture) + news headlines + now and then the next roadmap item.
   - Mix: weighted random. Topic variety (no topic twice in a row if avoidable),
     no repeats until every written card was seen (then a new round starts),
     a slight preference for weak / due topics, difficulty grows with the level,
     "less of this topic" and a roadmap "focus" topic.
   - Performance: one scroll-snap container; only a window of ~5 cards around the
     current one has content, all other slots are empty boxes of screen height.
   Uses helpers from app.js (state, esc, inlineMd, linkTerms, figure, sfx, …).
   ========================================================================== */

const FEED_BATCH = 6;          // cards added when the end comes near
const FEED_WINDOW = 2;         // cards rendered before/after the current one
const FEED_SEEN_MS = 1200;     // a card counts as "seen" after this long on screen
const FEED_KIND_LABEL = {
  fact: 'Did you know?', eli5: 'Explain it simply', quiz: 'Quick quiz', truefalse: 'True or false?',
  number: 'By the numbers', compare: 'Side by side', phrase: 'Say it like a pro', case: 'Your call',
  story: 'Story', flash: 'Review', term: 'New term', news: 'Headline', next: 'Up next',
};
// Share of each source in the mix (re-normalised when a source is empty)
const FEED_MIX = [['content', 0.62], ['due', 0.14], ['term', 0.12], ['news', 0.09], ['next', 0.03]];

// ---------------------------------------------------------------- small helpers (also used by the Library)
const isDeckTopic = (t) => !!t && decks().some((d) => d.id === t);
function topicName(t) {
  if (t === 'news') return ui().news?.title || 'News';
  if (t === 'roadmap') return 'Roadmap';
  return isDeckTopic(t) ? deckById(t).name : (t || 'General');
}
function topicColor(t) {
  if (t === 'news') return '#ffb547';
  if (t === 'roadmap') return '#3ddbb0';
  return isDeckTopic(t) ? deckById(t).color : '#7c8cff';
}
const kindLabel = (x) => ui().feed?.kinds?.[x.kind] || FEED_KIND_LABEL[x.kind] || x.kind;
function feedItemTitle(x) {
  const c = x.card ? cardById(x.card) : null;
  switch (x.kind) {
    case 'eli5': return x.term || '';
    case 'quiz': case 'case': return x.q || '';
    case 'truefalse': return x.statement || '';
    case 'number': return `${x.big || ''} ${x.label || ''}`.trim();
    case 'phrase': return x.en || '';
    case 'flash': case 'term': return c?.front || '';
    case 'news': return x.news?.title || '';
    default: return x.title || x.body || '';
  }
}
function feedItemText(x) {
  const c = x.card ? cardById(x.card) : null;
  return [feedItemTitle(x), x.body, x.simple, x.analogy, x.explain, x.meaning, x.example, x.situation, x.label,
    ...(x.options || []), ...(x.slides || []), x.left?.label, x.right?.label, ...(x.left?.points || []), ...(x.right?.points || []),
    c?.back, c?.deTerm, x.news?.summary, x.de].filter(Boolean).join(' ');
}
/** Turn a stored id back into a feed item (saved list). News keep a snapshot because they expire. */
function resolveFeedItem(id, snap) {
  if (/^[ct]:/.test(id)) { const c = cardById(id.slice(2)); return c ? { id, kind: 'term', topic: c.deck, card: c.id } : null; }
  if (id.startsWith('n:')) { const n = state.news.items.find((k) => 'n:' + k.id === id) || snap; return n ? { id, kind: 'news', topic: 'news', news: n } : null; }
  return feedItems().find((x) => x.id === id) || null;
}
function savedItems() {
  return state.progress.feed.likes.slice().sort((a, b) => (b.at || 0) - (a.at || 0)).map((l) => resolveFeedItem(l.id, l.snap)).filter(Boolean);
}
const isLiked = (id) => state.progress.feed.likes.some((l) => l.id === id);

// ---------------------------------------------------------------- the mix
function feedState() {
  return (state.feed ??= { items: [], idx: 0, ui: {}, focus: null, combo: 0, raf: 0, timer: 0 });
}
function userTier() { const i = levelInfo(totalXP()).index; return i < 3 ? 1 : i < 6 ? 2 : 3; }
/** 0..1 per deck: share of due / lapsed cards, plus wrong answers in the feed. */
function topicWeakness() {
  const w = {}, today = todayStr(), P = state.progress;
  for (const d of decks()) {
    let seen = 0, weak = 0;
    for (const c of cardsInDeck(d.id)) {
      const cs = P.cards[c.id]; if (!cs) continue;
      seen++; if (cs.due <= today || (cs.box <= 1 && cs.lapses)) weak++;
    }
    w[d.id] = Math.min(1, (seen ? weak / seen : 0) + (P.feed.wrong[d.id] || 0) * 0.06);
  }
  return w;
}
function weightedPick(list, wf) {
  let tot = 0;
  const ws = list.map((x) => { const w = Math.max(0, wf(x)); tot += w; return w; });
  if (!list.length) return null;
  if (!tot) return list[Math.floor(Math.random() * list.length)];
  let r = Math.random() * tot;
  for (let i = 0; i < list.length; i++) { r -= ws[i]; if (r <= 0) return list[i]; }
  return list[list.length - 1];
}
function feedPools(F) {
  const P = state.progress, today = todayStr();
  const queued = new Set(F.items.map((x) => x.id));
  const written = feedItems().filter((x) => x && x.id && x.kind && FEED_KIND_LABEL[x.kind] && !queued.has(x.id));
  let seen = new Set(P.feed.seen);
  let content = written.filter((x) => !seen.has(x.id));
  if (!content.length && written.length) {
    // every written card was seen: start a new round (cards still on screen stay excluded)
    const writtenIds = new Set(feedItems().map((x) => x.id));
    P.feed.seen = P.feed.seen.filter((id) => !writtenIds.has(id) || queued.has(id));
    saveProgress();
    seen = new Set(P.feed.seen);
    content = written.filter((x) => !seen.has(x.id));
  }
  const due = cards().filter((c) => { const cs = P.cards[c.id]; return cs && cs.due <= today && !queued.has('c:' + c.id); })
    .map((c) => ({ id: 'c:' + c.id, kind: 'flash', topic: c.deck, card: c.id }));
  const term = cards().filter((c) => !P.cards[c.id] && !seen.has('t:' + c.id) && !queued.has('t:' + c.id))
    .map((c) => ({ id: 't:' + c.id, kind: 'term', topic: c.deck, card: c.id, pic: !!(c.image || c.photo) }));
  const news = state.news.items.filter((n) => !seen.has('n:' + n.id) && !queued.has('n:' + n.id)).slice(0, 40)
    .map((n) => ({ id: 'n:' + n.id, kind: 'news', topic: 'news', news: n }));
  const nx = nextItems(1)[0];
  const next = nx && !queued.has('r:' + nx.it.id) ? [{ id: 'r:' + nx.it.id, kind: 'next', topic: 'roadmap', item: nx.it.id }] : [];
  return { content, due, term, news, next };
}
function generateFeed(F, n) {
  const pools = feedPools(F);
  const ctx = { tier: userTier(), weak: topicWeakness(), less: state.progress.feed.less, focus: F.focus };
  const out = [];
  for (let k = 0; k < n; k++) {
    const recent = [...F.items, ...out].slice(-15);
    const last = recent[recent.length - 1], prev = recent[recent.length - 2];
    const mix = FEED_MIX.filter(([src]) => {
      if (!pools[src].length) return false;
      if (src === 'next') return !recent.some((x) => x.kind === 'next') && recent.length >= 8;
      if (src === 'news') return last?.kind !== 'news';
      if (src === 'due' && ctx.focus) return pools.due.some((x) => x.topic === ctx.focus);
      return true;
    });
    if (!mix.length) break;
    const src = weightedPick(mix, ([, w]) => w)[0];
    const list = ctx.focus && src === 'due' ? pools.due.filter((x) => x.topic === ctx.focus) : pools[src];
    const pick = weightedPick(list, (x) => {
      let w = 1;
      const t = x.topic;
      if (isDeckTopic(t)) {
        if (ctx.less[t]) w *= 0.12;
        if (ctx.focus) w *= t === ctx.focus ? 8 : 0.4;
        w *= 1 + (ctx.weak[t] || 0) * 0.8;
        if (t === last?.topic) w *= 0.12; else if (t === prev?.topic) w *= 0.5;
      }
      if (x.kind === last?.kind) w *= 0.5;
      if (x.level) { const d = x.level - ctx.tier; w *= d <= 0 ? (d < -1 ? 0.6 : 1) : d === 1 ? 0.3 : 0.06; }
      if (x.kind === 'term' && x.pic) w *= 2;     // new terms with a picture first
      return w;
    });
    if (!pick) break;
    out.push(pick);
    pools[src].splice(pools[src].indexOf(pick), 1);
  }
  return out;
}

// ---------------------------------------------------------------- view
function viewFeed() {
  return `<div id="feed" class="feed">
    <header class="feed-top" id="feed-top">${feedChrome()}</header>
    <div class="feed-scroll" id="feed-scroll" tabindex="-1"></div>
  </div>`;
}
function feedChrome() {
  const F = feedState(), lv = levelInfo(totalXP()), st = streak();
  return `<button class="lvl-chip big" data-action="open-stats" aria-label="Level and stats">${logoHTML(38)}
      <span class="lvl-text"><b>Lv ${lv.num} · ${esc(lv.name)}</b><i class="mini-bar"><i style="width:${(lv.pct * 100).toFixed(1)}%"></i></i></span></button>
    <span class="feed-mid">${F.focus ? `<button class="focus-chip" data-action="feed-unfocus" style="--c:${topicColor(F.focus)}">${esc(topicName(F.focus))} ${ICON.x}</button>` : ''}</span>
    <span class="streak-pill ${F.combo >= 3 ? 'hot' : ''}" title="${F.combo >= 2 ? 'Combo' : 'Day streak'}">${ICON.flame}<b id="feed-combo">${F.combo >= 2 ? `×${F.combo}` : st}</b></span>
    <a class="icon-btn glass" href="#/settings" aria-label="Settings">${ICON.gear}</a>`;
}
function updateFeedChrome() { const el = $('#feed-top'); if (el) el.innerHTML = feedChrome(); }

function initFeed() {
  const F = feedState(), sc = $('#feed-scroll');
  if (!F.items.length) F.items = generateFeed(F, 8);
  if (!F.items.length) { sc.innerHTML = `<section class="fslot"><div class="fcard"><div class="fc-body"><div class="fc-inner"><h2 class="fc-title">Nothing to show yet</h2><p class="fc-text">Add cards or feed items to the content.</p></div></div></div></section>`; return; }
  sc.innerHTML = F.items.map((_, i) => `<section class="fslot" data-i="${i}"></section>`).join('');
  F.idx = clamp(F.idx, 0, F.items.length - 1);
  sc.scrollTop = F.idx * sc.clientHeight;
  renderFeedWindow();
  sc.addEventListener('scroll', onFeedScroll, { passive: true });
  armFeedSeen();
}
function onFeedScroll() {
  const F = feedState();
  if (F.raf) return;
  F.raf = requestAnimationFrame(() => {
    F.raf = 0;
    const sc = $('#feed-scroll'); if (!sc || !sc.clientHeight) return;
    const i = clamp(Math.round(sc.scrollTop / sc.clientHeight), 0, F.items.length - 1);
    if (i !== F.idx) setFeedIndex(i);
  });
}
function setFeedIndex(i) {
  const F = feedState();
  F.idx = i;
  if (F.idx >= F.items.length - 4) appendFeed(FEED_BATCH);
  renderFeedWindow();
  armFeedSeen();
}
function appendFeed(n) {
  const F = feedState(), sc = $('#feed-scroll');
  const more = generateFeed(F, n);
  const from = F.items.length;
  F.items.push(...more);
  if (sc) sc.insertAdjacentHTML('beforeend', more.map((_, k) => `<section class="fslot" data-i="${from + k}"></section>`).join(''));
}
/** Drop the upcoming cards (after the current one) and refill, e.g. after "less of this" or a new focus. */
function truncateFeed(from) {
  const F = feedState();
  if (F.items.length <= from) return;
  F.items.length = from;
  for (const k of Object.keys(F.ui)) if (Number(k) >= from) delete F.ui[k];
  const sc = $('#feed-scroll');
  if (sc) $$('.fslot', sc).forEach((el) => { if (Number(el.dataset.i) >= from) el.remove(); });
  appendFeed(FEED_BATCH);
  renderFeedWindow();
}
function resetFeedQueue() { if (state.feed) truncateFeed(state.feed.idx + 1); }
function setFeedFocus(topic) {
  const F = feedState();
  F.focus = topic || null;
  if (F.items.length) truncateFeed(F.idx + 1);
  if (state.route.name !== 'feed') go('feed'); else updateFeedChrome();
  if (topic) toast(`Focus: ${topicName(topic)} · swipe up`, 'good');
}
function renderFeedWindow() {
  const F = feedState(), sc = $('#feed-scroll'); if (!sc) return;
  for (const el of sc.children) {
    const i = Number(el.dataset.i);
    const near = Math.abs(i - F.idx) <= FEED_WINDOW;
    if (near && !el.dataset.r) { el.innerHTML = feedCardHTML(F.items[i], i); el.dataset.r = '1'; }
    else if (!near && el.dataset.r) { el.innerHTML = ''; delete el.dataset.r; }
  }
}
/** Bring the feedback into view inside the card (the card body scrolls when the content is long). */
function revealInCard(i, sel) {
  const slot = i < 0 ? $('.saved-card') : $(`.fslot[data-i="${i}"]`);
  const body = slot?.querySelector('.fc-body'), el = slot?.querySelector(sel);
  if (!body || !el) return;
  const over = el.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
  if (over > 0) body.scrollTo({ top: body.scrollTop + over + 12, behavior: 'smooth' });
}
function rerenderFeedSlot(i) {
  if (i < 0) { const box = $('.saved-card'); if (box) box.innerHTML = feedCardHTML(feedState().items[i], i); return; }
  const el = $(`#feed-scroll .fslot[data-i="${i}"]`);
  if (el && el.dataset.r) el.innerHTML = feedCardHTML(feedState().items[i], i);
}
/** After a short while on screen the card counts as seen (topic counts for roadmap "feed" items). */
function armFeedSeen() {
  const F = feedState();
  clearTimeout(F.timer);
  const i = F.idx;
  F.timer = setTimeout(() => { if (state.route.name === 'feed' && F.idx === i) markFeedSeen(F.items[i]); }, FEED_SEEN_MS);
}
function markFeedSeen(x) {
  if (!x) return;
  const P = state.progress;
  if (P.feed.seen.includes(x.id)) return;
  P.feed.seen.push(x.id);
  P.feed.topics[x.topic] = (P.feed.topics[x.topic] || 0) + 1;
  dayStats().feed = (dayStats().feed || 0) + 1;
  addXP(1);
  saveProgress();
  checkFeedItems();
}

// ---------------------------------------------------------------- cards
function feedDe(x) {
  if (x.kind === 'flash' || x.kind === 'term') { const c = cardById(x.card); return c && (c.de || c.deTerm) ? { term: c.deTerm, text: c.de } : null; }
  if (x.kind === 'next') { const f = findItem(x.item); return f?.it.descriptionDe ? { text: f.it.descriptionDe } : null; }
  return x.de ? { text: x.de } : null;
}
// Big decorative badge for cards without a picture, so short text cards do not float in an empty frame
const KIND_ICON = {
  fact: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>',
  eli5: '<path d="M4 5h16v11H10l-5 4v-4H4z"/><path d="M8 9.5h8M8 12.5h5"/>',
  quiz: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.4a2.5 2.5 0 1 1 3.4 2.4c-.6.3-1 .9-1 1.6v.5"/><path d="M12 17h.01"/>',
  truefalse: '<path d="m3.5 9 3 3 5-6"/><path d="m14 13 6 6M20 13l-6 6"/>',
  phrase: '<path d="M10 7H6.5a1 1 0 0 0-1 1v3.5a1 1 0 0 0 1 1H9V13c0 1.8-1.2 3.4-3.5 4"/><path d="M18.5 7H15a1 1 0 0 0-1 1v3.5a1 1 0 0 0 1 1h2.5V13c0 1.8-1.2 3.4-3.5 4"/>',
  story: '<path d="M4 4h6a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H4z"/><path d="M20 4h-6a3 3 0 0 0-1 .2M20 4v14h-7"/>',
  compare: '<path d="M4 8h14l-3.5-3.5M20 16H6l3.5 3.5"/>',
  news: '<rect x="3" y="4" width="15" height="16" rx="2"/><path d="M18 8h2a1 1 0 0 1 1 1v9a2 2 0 0 1-4 0M7 8h7M7 12h7M7 16h4"/>',
  next: '<path d="M5 12h13M13 6l6 6-6 6"/>',
  term: '<path d="M12 3c.6 3.6 2.4 5.4 6 6-3.6.6-5.4 2.4-6 6-.6-3.6-2.4-5.4-6-6 3.6-.6 5.4-2.4 6-6z"/>',
};
const plainLen = (h) => h.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').length;
function feedCardHTML(x, i) {
  if (!x) return '';
  const F = feedState(), u = (F.ui[i] ??= {});
  const de = state.progress.settings.lang === 'off' ? null : feedDe(x);
  const exclude = x.card ? new Set([x.card]) : null;
  const body = linkTerms(feedBody(x, i, u), { exclude });
  const liked = isLiked(x.id);
  const src = x.source?.url ? `<a class="fc-src" href="${esc(x.source.url)}" target="_blank" rel="noopener noreferrer">Source: ${esc(x.source.label || 'link')} ${ICON.ext}</a>` : '';
  // size class from the unanswered card, so the layout does not jump when the answer appears
  const noFig = !/<figure/.test(body), len = noFig ? plainLen(u.answered != null ? feedBody(x, i, {}) : body) : 999;
  const hero = noFig && KIND_ICON[x.kind] && (len < 260 || x.kind === 'story') ? `<div class="fc-hero" aria-hidden="true">${svgI(KIND_ICON[x.kind])}</div>` : '';
  return `<article class="fcard k-${esc(x.kind)}${noFig ? ' nofig' : ''}${noFig && len < 420 ? ' roomy' : ''}" style="--c:${topicColor(x.topic)}">
    <div class="fc-meta"><span class="deck-pill" style="--c:${topicColor(x.topic)}">${esc(topicName(x.topic))}</span><span class="fc-kind">${esc(kindLabel(x))}</span>${x.level ? `<span class="fc-level">${'◆'.repeat(clamp(x.level, 1, 3))}</span>` : ''}</div>
    <div class="fc-body"><div class="fc-inner">${hero}${body}
      ${de && u.de ? `<div class="fc-de">${langFlag()} ${de.term ? `<b>${esc(de.term)}</b>` : ''}${de.text ? `<p>${inlineMd(de.text)}</p>` : ''}</div>` : ''}
    </div></div>
    <div class="fc-foot">
      <button class="rail-btn ${liked ? 'on' : ''}" data-action="feed-like" data-i="${i}" aria-pressed="${liked}">${ICON.heart}<span>${liked ? 'Saved' : 'Save'}</span></button>
      ${de ? `<button class="rail-btn ${u.de ? 'on' : ''}" data-action="feed-de" data-i="${i}" aria-pressed="${!!u.de}">${langFlag()}<span>${esc(ui().lang?.short || 'Deutsch')}</span></button>` : ''}
      ${isDeckTopic(x.topic) ? `<button class="rail-btn ${state.progress.feed.less[x.topic] ? 'on' : ''}" data-action="feed-less" data-i="${i}">${ICON.eyeOff}<span>Less</span></button>` : ''}
      ${src}
    </div>
  </article>`;
}
const fcOpts = (x, i, u, opts) => `<div class="fc-opts">${opts.map(([k, label], n) => {
  let cls = '';
  if (u.answered != null) {
    const right = x.kind === 'truefalse' ? String(!!x.answer) === k : Number(k) === Number(x.answer);
    cls = right ? 'correct' : k === u.answered ? 'wrong' : 'dim';
  }
  return `<button class="fc-opt ${cls}" data-action="feed-answer" data-i="${i}" data-k="${k}" ${u.answered != null ? 'disabled' : ''}>${x.kind === 'truefalse' ? '' : `<span class="opt-key">${'ABCD'[n]}</span>`}<span>${inlineMd(label)}</span></button>`;
}).join('')}</div>${u.answered != null ? `<div class="fc-explain ${u.ok ? 'ok' : 'bad'}"><b>${u.ok ? 'Correct!' : 'Not quite.'}</b> ${inlineMd(x.explain || '')}</div>` : ''}`;
function feedBody(x, i, u) {
  const fig = x.image ? figure(x.image, '', 'fc-fig') : '';
  switch (x.kind) {
    case 'fact':
      return `<h2 class="fc-title">${inlineMd(x.title || '')}</h2><p class="fc-text">${inlineMd(x.body || '')}</p>${fig}`;
    case 'eli5':
      return `<h2 class="fc-term">${esc(x.term || '')}</h2><p class="fc-text">${inlineMd(x.simple || '')}</p>
        ${x.analogy ? `<div class="fc-analogy"><span class="prompt-label">Think of it like…</span><p>${inlineMd(x.analogy)}</p></div>` : ''}${fig}`;
    case 'quiz':
      return `<h2 class="fc-q">${inlineMd(x.q || '')}</h2>${fig}${fcOpts(x, i, u, (x.options || []).map((o, k) => [String(k), o]))}`;
    case 'case':
      return `<div class="fc-situation"><span class="prompt-label">Situation</span><p>${inlineMd(x.situation || '')}</p></div>
        <h2 class="fc-q">${inlineMd(x.q || '')}</h2>${fcOpts(x, i, u, (x.options || []).map((o, k) => [String(k), o]))}`;
    case 'truefalse':
      return `<h2 class="fc-q">${inlineMd(x.statement || '')}</h2>${fig}<div class="tf-wrap">${fcOpts(x, i, u, [['true', 'True'], ['false', 'False']])}</div>`;
    case 'number':
      return `<div class="fc-big">${esc(x.big || '')}</div><p class="fc-biglabel">${inlineMd(x.label || '')}</p><p class="fc-text">${inlineMd(x.body || '')}</p>${fig}`;
    case 'compare': {
      const side = (s) => `<div class="cmp"><h3>${esc(s?.label || '')}</h3><ul>${(s?.points || []).map((p) => `<li>${inlineMd(p)}</li>`).join('')}</ul></div>`;
      return `<h2 class="fc-title">${inlineMd(x.title || '')}</h2><div class="fc-compare">${side(x.left)}<div class="cmp-vs">vs</div>${side(x.right)}</div>${fig}`;
    }
    case 'phrase':
      return `<blockquote class="fc-phrase">“${esc(x.en || '')}”</blockquote>
        ${x.meaning ? `<p class="fc-text"><b>Meaning:</b> ${inlineMd(x.meaning)}</p>` : ''}
        ${x.example ? `<p class="fc-example">${inlineMd(x.example)}</p>` : ''}`;
    case 'story': {
      const slides = x.slides || [], cur = clamp(u.slide || 0, 0, Math.max(0, slides.length - 1));
      return `<div class="story-bar">${slides.map((_, k) => `<i class="${k <= cur ? 'on' : ''}"></i>`).join('')}</div>
        <h2 class="fc-title">${inlineMd(x.title || '')}</h2>
        <div class="story-slide" data-action="story-step" data-i="${i}" data-d="1"><p>${inlineMd(slides[cur] || '')}</p>${cur === 0 && fig ? fig : ''}</div>
        <div class="story-nav"><button class="icon-btn" data-action="story-step" data-i="${i}" data-d="-1" ${cur ? '' : 'disabled'} aria-label="Previous">${ICON.back}</button>
          <span class="muted small">${cur + 1} / ${slides.length}${cur < slides.length - 1 ? ' · tap to continue' : ''}</span>
          <button class="icon-btn" data-action="story-step" data-i="${i}" data-d="1" ${cur < slides.length - 1 ? '' : 'disabled'} aria-label="Next">${ICON.chev}</button></div>`;
    }
    case 'flash': {
      const c = cardById(x.card); if (!c) return '';
      if (!u.flipped) return `<button class="fc-flash" data-action="feed-flip" data-i="${i}"><span class="prompt-label">Do you remember?</span><span class="fc-term">${esc(c.front)}</span><span class="muted small">Tap to reveal</span></button>`;
      return `<h2 class="fc-term">${esc(c.front)}</h2><p class="fc-text">${esc(c.back)}</p>${c.more ? `<p class="fc-more">${esc(c.more)}</p>` : ''}${onePic(c)}
        ${u.graded == null ? `<div class="grade-row show fc-grades">
          <button class="grade again" data-action="feed-grade" data-i="${i}" data-q="0">Again<small>reset</small></button>
          <button class="grade good" data-action="feed-grade" data-i="${i}" data-q="1">Good<small>${intervalLabel(c.id, 1)}</small></button>
          <button class="grade easy" data-action="feed-grade" data-i="${i}" data-q="2">Easy<small>${intervalLabel(c.id, 2)}</small></button></div>`
          : `<p class="fc-done">${ICON.check} Next review ${fmtDate(state.progress.cards[c.id]?.due)}</p>`}`;
    }
    case 'term': {
      const c = cardById(x.card); if (!c) return '';
      return `<h2 class="fc-term">${esc(c.front)}</h2><p class="fc-text">${esc(c.back)}</p>${c.more ? `<p class="fc-more">${esc(c.more)}</p>` : ''}${onePic(c)}
        ${u.added == null ? `<div class="fc-actions"><button class="btn ghost" data-action="feed-term" data-i="${i}" data-q="1">I knew it</button><button class="btn primary" data-action="feed-term" data-i="${i}" data-q="0">New to me · review it</button></div>`
          : `<p class="fc-done">${ICON.check} ${u.added ? 'Nice. Next check in a few days.' : 'Added to your reviews.'}</p>`}`;
    }
    case 'news': {
      const n = x.news;
      return `<p class="prompt-label">${esc(n.source || '')}${n.date ? ` · ${esc(fmtNewsDate(n.date))}` : ''}</p>
        <h2 class="fc-title">${esc(n.title)}</h2>${n.summary ? `<p class="fc-text">${esc(n.summary)}</p>` : ''}
        ${n.url ? `<a class="btn ghost" href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">Read the article ${ICON.ext}</a>` : ''}`;
    }
    case 'next': {
      const f = findItem(x.item); if (!f) return '';
      const t = TYPES[f.it.type] || TYPES.do;
      return `<p class="prompt-label">${esc(f.ph.title)} · ${t.label}${f.it.minutes ? ` · ${f.it.minutes} min` : ''}</p>
        <h2 class="fc-title">${esc(f.it.title)}</h2>${f.it.description ? `<p class="fc-text">${inlineMd(f.it.description)}</p>` : ''}
        ${isDone(f.it) ? `<p class="fc-done">${ICON.check} Done</p>` : `<button class="btn primary" data-action="open-item" data-id="${esc(f.it.id)}">${ICON.play} Let's go</button>`}`;
    }
    default: return '';
  }
}

/** One picture per feed card (the explaining illustration first, else the photo), so the card fits the screen. */
const onePic = (c) => figure(c.image, '', 'compact fc-fig', 'img') || figure(c.photo, '', 'compact fc-fig', 'photo');

// ---------------------------------------------------------------- interactions
/** XP, combo and sounds for an answer in the feed. */
function feedScore(ok, anchor, x, xpOk = null) {
  const F = feedState(), P = state.progress;
  let xp;
  if (ok) { F.combo++; xp = xpOk ?? 8 + 2 * Math.min(F.combo - 1, 5); sfx('correct'); }
  else { F.combo = 0; xp = 1; sfx('wrong'); if (isDeckTopic(x.topic)) P.feed.wrong[x.topic] = (P.feed.wrong[x.topic] || 0) + 1; }
  P.feed.bestCombo = Math.max(P.feed.bestCombo, F.combo);
  addXP(xp); markFeedSeen(x); saveProgress();
  if (anchor) floatXP(anchor, xp);
  comboPop({ combo: F.combo });
  updateFeedChrome();
  checkLevelUp();
}
const feedItemAt = (el) => { const i = Number(el.dataset.i); return { i, x: feedState().items[i], u: (feedState().ui[i] ??= {}) }; };
Object.assign(actions, {
  'feed-answer': (el) => {
    const { i, x, u } = feedItemAt(el); if (!x || u.answered != null) return;
    const k = el.dataset.k;
    u.answered = k;
    u.ok = x.kind === 'truefalse' ? (k === 'true') === !!x.answer : Number(k) === Number(x.answer);
    feedScore(u.ok, el, x);
    rerenderFeedSlot(i);
    revealInCard(i, '.fc-explain');
  },
  'feed-flip': (el) => { const { i, u } = feedItemAt(el); u.flipped = true; sfx('flip'); rerenderFeedSlot(i); },
  'feed-grade': (el) => {
    const { i, x, u } = feedItemAt(el); if (!x || u.graded != null) return;
    const q = Number(el.dataset.q);
    gradeCard(x.card, q); u.graded = q;
    feedScore(q > 0, el, x, q > 0 ? 6 + Math.min(feedState().combo, 5) : null);
    rerenderFeedSlot(i);
  },
  'feed-term': (el) => {
    const { i, x, u } = feedItemAt(el); if (!x || u.added != null) return;
    const knew = el.dataset.q === '1', P = state.progress, today = todayStr();
    if (knew) gradeCard(x.card, 1);
    else if (!P.cards[x.card]) { P.cards[x.card] = { box: 0, due: today, reps: 0, lapses: 0 }; dayStats().newSeen++; }
    u.added = knew;
    addXP(3); floatXP(el, 3); sfx(knew ? 'correct' : 'flip');
    markFeedSeen(x); saveProgress();
    rerenderFeedSlot(i);
  },
  'story-step': (el, e) => {
    if (e.target.closest('.gl-term, a, .fig')) return;
    const { i, x, u } = feedItemAt(el); if (!x) return;
    const n = (x.slides || []).length;
    const next = clamp((u.slide || 0) + Number(el.dataset.d), 0, Math.max(0, n - 1));
    if (next === (u.slide || 0)) return;
    u.slide = next; sfx('flip'); rerenderFeedSlot(i);
  },
  'feed-like': (el) => {
    const { i, x } = feedItemAt(el); if (!x) return;
    const L = state.progress.feed.likes, k = L.findIndex((l) => l.id === x.id);
    if (k >= 0) { L.splice(k, 1); toast('Removed from Saved'); }
    else {
      L.push({ id: x.id, at: Date.now(), ...(x.kind === 'news' ? { snap: x.news } : {}) });
      toast('Saved to Library', 'good'); sfx('flip');
    }
    saveProgress(); rerenderFeedSlot(i);
  },
  'feed-de': (el) => { const { i, u } = feedItemAt(el); u.de = !u.de; rerenderFeedSlot(i); },
  'feed-less': (el) => {
    const { i, x } = feedItemAt(el); if (!x) return;
    const L = state.progress.feed.less;
    if (L[x.topic]) { delete L[x.topic]; toast(`${topicName(x.topic)} is back to normal`); }
    else { L[x.topic] = true; toast(`Less ${topicName(x.topic)} from now on`); }
    saveProgress();
    truncateFeed(feedState().idx + 1);
    rerenderFeedSlot(i);
  },
  'feed-unfocus': () => setFeedFocus(null),
});
/** Library → Saved: show the card in a sheet (answers can be tried there again). */
function savedPopHTML(id) {
  const l = state.progress.feed.likes.find((k) => k.id === id);
  const x = resolveFeedItem(id, l?.snap);
  if (!x) return '<p class="muted">This card is no longer available.</p>';
  // the sheet uses its own slot index so it never clashes with the feed
  const F = feedState(), i = -1; F.items[i] = x; delete F.ui[i];
  return `<div class="sheet-grip"></div><div class="saved-card">${feedCardHTML(x, i)}</div>
    <div class="btn-row sheet-foot"><button class="btn ghost wide" data-action="close-modal">Close</button></div>`;
}
// Desktop: arrow keys / j k move through the feed
document.addEventListener('keydown', (e) => {
  if (state.route.name !== 'feed' || state.modal || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
  const sc = $('#feed-scroll'); if (!sc) return;
  const d = { ArrowDown: 1, j: 1, PageDown: 1, ArrowUp: -1, k: -1, PageUp: -1 }[e.key];
  if (d) { e.preventDefault(); sc.scrollTo({ top: (feedState().idx + d) * sc.clientHeight, behavior: 'smooth' }); }
});
