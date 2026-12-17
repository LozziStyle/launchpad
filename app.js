'use strict';
/* ==========================================================================
   Launchpad: a private learning PWA

   How data flows:
   - Content (roadmap, flashcards, briefs) lives in /content as JSON/Markdown.
     At build time it is encrypted (AES-GCM, key from PBKDF2 of the password)
     into data.enc.json. The browser decrypts it after you enter the password.
   - On the PC, `npm run dev` serves the app at http://localhost:5173 together
     with a small API. The app detects that and switches into DEV MODE: no
     password, and you can tick off / skip / edit / add roadmap items and cards.
     Those edits are saved straight into /content and ship with the next publish.
   - Quiz progress (spaced repetition, XP, streak) is stored per device in
     localStorage, so the phone keeps its own learning history.
   ========================================================================== */

// ---------------------------------------------------------------- constants
const KEY_KEY = 'lp.key.v1';
const USER_KEY = 'lp.user.v1';   // which identity unlocked this device: 'owner' or an opaque slot id
// Progress is stored per identity. The owner keeps the original key, so nothing changes for the main user.
const progressKey = () => { const u = localStorage.getItem(USER_KEY) || 'owner'; return u === 'owner' ? 'lp.progress.v1' : `lp.progress.v1.${u}`; };
const ROADMAP_XP = 40;                       // XP per completed roadmap item
const BRIEF_XP = 15;                         // XP for reading a brief (once)
const BOX_INTERVALS = [0, 1, 2, 4, 8, 16, 32]; // Leitner boxes: days until next review
const MASTERED_BOX = 4;                      // box >= 4 counts as "mastered"
const SESSION_SIZE = 15;
const SPEED_SECONDS = 60;
// Topic-specific wording (level names, drill vocabulary, second-language labels) is not in this file:
// it ships inside the encrypted content (content/ui.json), so the public code stays generic.
const ui = () => (state.content && state.content.ui) || {};
const GENERIC_LEVELS = [
  [0, 'Starter'], [150, 'Learner'], [400, 'Practitioner'], [800, 'Skilled'], [1400, 'Advanced'],
  [2200, 'Proficient'], [3300, 'Expert'], [4700, 'Master'], [6500, 'Champion'], [9000, 'Legend'],
];
const levels = () => ui().levels || GENERIC_LEVELS;
const QUIZ_MODES = [
  ['flash', 'Flashcards', 'Flip & self-rate'],
  ['mcq', 'Multiple choice', 'Pick the right answer'],
  ['type', 'Type it', 'Definition → English term'],
  ['vocab', 'Vocab → EN', 'Translated term → English'],
  ['speed', 'Speed round', `${SPEED_SECONDS}s sprint`],
];
// Roadmap item types. Everything is completed inside the app; external links are optional "read more".
const TYPES = {
  page:     { label: 'Page',     hint: 'Read in app' },
  exercise: { label: 'Exercise', hint: 'Interactive' },
  quiz:     { label: 'Quiz',     hint: 'Quiz session' },
  drill:    { label: 'Drill',    hint: 'Write & get feedback' },
  feed:     { label: 'Feed',     hint: 'Swipe cards' },
  reflect:  { label: 'Reflect',  hint: 'Think & write' },
  // legacy types (older roadmap files)
  brief:    { label: 'Brief',    hint: 'Read in app' },
  read:     { label: 'Read',     hint: 'Article' },
  watch:    { label: 'Watch',    hint: 'Video' },
  course:   { label: 'Course',   hint: 'Online course' },
  do:       { label: 'Task',     hint: 'Hands-on' },
};
const FEED_COUNT_DEFAULT = 10;
// Items done outside the app (article, video, course, hands-on task): tracked with a one-tap button
const EXTERNAL_TYPES = ['read', 'watch', 'course', 'do'];
const markLabel = (it) => ({ read: 'Mark as read', watch: 'Mark as watched' }[it.type] || 'Mark as done');
const EPOCH_KEY = 'lp.epoch.v1';          // last progress reset applied on this device (see roadmap.meta.progressEpoch)
const PENDING_KEY = 'lp.pendingRes.v1';   // { id, at }: an external link was opened, ask "did you finish it?" on return               // feed items of a topic needed for a "feed" roadmap item
const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);

// ---------------------------------------------------------------- tiny helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const todayStr = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); return todayStr(new Date(y, m - 1, d + n)); };
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00') - new Date(a + 'T00:00')) / 864e5);
const fmtDate = (s) => s ? new Date(s + 'T00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const uid = (p) => p + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function hashStr(s) { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function seeded(seed) { let s = seed >>> 0; return () => ((s = Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9 >>> 0) / 4294967296); }
const b64enc = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64dec = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ---------------------------------------------------------------- app state
const state = {
  dev: false,              // true when served by the local dev server
  content: null,           // { roadmap, cards, briefs }
  progress: null,          // device-local progress (see loadProgress)
  route: { name: 'feed', params: [] },
  openItem: null,          // expanded roadmap item id
  collapsed: new Set(),    // collapsed roadmap phases
  roadmapFilter: 'all',
  quizSetup: { deck: 'all', mode: 'flash' },
  session: null,           // running quiz session
  glossary: { q: '', deck: 'all', tab: 'terms' },
  drillDraft: {},          // unsaved drill answers
  drillResult: {},         // feedback of the last check per drill
  modal: null,
  devCards: { deck: 'all', q: '' },
  deOn: false,             // show German twins (roadmap, exercises)
  feed: null,              // For You feed runtime state (see feed.js)
  ex: null,                // running exercise (see learn.js)
  news: { status: 'idle', items: [], updated: null },
  newsSince: null,         // "new since last visit" snapshot for the News tab
};

// ================================================================ progress
function loadProgress() {
  let p = null;
  try { p = JSON.parse(localStorage.getItem(progressKey())); } catch { /* ignore */ }
  if (!p || p.v !== 1) p = { v: 1 };
  p.cards ??= {};          // cardId -> { box, due, reps, lapses, last }
  p.xp ??= 0;              // XP earned on this device (quiz, briefs)
  p.days ??= {};           // 'YYYY-MM-DD' -> { reviews, correct, xp, newSeen }
  p.briefsRead ??= {};     // briefId -> date
  p.speedBest ??= 0;
  p.drills ??= {};         // drillId -> { last, best, date, attempts }
  p.seenDone ??= null;     // roadmap items already celebrated on this device
  p.done ??= {};           // roadmap itemId -> date, completed on THIS device (merged with roadmap.json "done")
  p.quizDone ??= {};       // deck key -> date of the last finished quiz session
  p.exercises ??= {};      // exerciseId -> { done, best, attempts }
  p.writes ??= {};         // exerciseId -> text written in a "write" exercise
  p.feed ??= {};
  p.feed.seen ??= [];      // feed item ids seen in the current cycle (no repeats until all seen)
  p.feed.topics ??= {};    // topic -> number of feed items viewed
  p.feed.likes ??= [];     // saved feed items: [{ id, at }]
  p.feed.less ??= {};      // topic -> true ("less of this")
  p.feed.wrong ??= {};     // topic -> wrong answers in the feed (weak topics come up a bit more)
  p.feed.bestCombo ??= 0;
  p.news ??= { lastVisit: null };
  p.logoStage ??= null;    // last logo stage shown (to celebrate an evolution)
  // lang: 'tap' = translation on tap, 'auto' = open automatically on wrong answers, 'off'
  p.settings = { dailyCards: 20, newPerDay: 10, sound: true, lang: 'tap', ...(p.settings || {}) };
  return p;
}
const saveProgress = () => localStorage.setItem(progressKey(), JSON.stringify(state.progress));
function dayStats(d = todayStr()) {
  return (state.progress.days[d] ??= { reviews: 0, correct: 0, xp: 0, newSeen: 0, feed: 0 });
}

// ================================================================ content helpers
const phases = () => state.content.roadmap.phases;
function eachItem(fn) { for (const ph of phases()) for (const it of ph.items) fn(it, ph); }
function findItem(id) { let r = null; eachItem((it, ph) => { if (it.id === id) r = { it, ph }; }); return r; }
/** Done = ticked in roadmap.json (dev mode on the PC) OR completed on this device. */
const isDone = (it) => !!(it.done || state.progress.done[it.id]);
const doneDate = (it) => state.progress.done[it.id] || it.doneAt || null;
function roadmapStats() {
  let total = 0, done = 0;
  eachItem((it) => { if (!it.skipped) { total++; if (isDone(it)) done++; } });
  return { total, done };
}
function nextItems(n) {
  const out = [];
  eachItem((it, ph) => { if (!isDone(it) && !it.skipped && out.length < n) out.push({ it, ph }); });
  return out;
}
const cards = () => state.content.cards.cards;
const decks = () => state.content.cards.decks;
const deckById = (id) => (Array.isArray(id) ? { id: id.join('+'), name: id.map((x) => deckById(x).name).join(' + '), color: deckById(id[0]).color }
  : decks().find((d) => d.id === id) || { id, name: id, color: '#7c8cff' });
const cardById = (id) => cards().find((c) => c.id === id);
/** deck: 'all', one deck id, or an array of deck ids */
const inDeck = (c, deck) => deck === 'all' || (Array.isArray(deck) ? deck.includes(c.deck) : c.deck === deck);
const cardsInDeck = (deck) => deck === 'all' ? cards() : cards().filter((c) => inDeck(c, deck));
const deckKey = (deck) => (Array.isArray(deck) ? [...deck].sort().join('+') : String(deck));
const feedItems = () => state.content.feed?.items || [];
const exercises = () => state.content.exercises?.exercises || [];
const exerciseById = (id) => exercises().find((x) => x.id === id);

function totalXP() { return state.progress.xp + roadmapStats().done * ROADMAP_XP; }
function levelInfo(xp) {
  let i = 0;
  const LV = levels();
  while (i + 1 < LV.length && xp >= LV[i + 1][0]) i++;
  const cur = LV[i][0], next = LV[i + 1]?.[0];
  return { index: i, num: i + 1, name: LV[i][1], cur, next, pct: next ? (xp - cur) / (next - cur) : 1 };
}
function activeDays() {
  const set = new Set(Object.keys(state.progress.days).filter((d) => state.progress.days[d].reviews > 0));
  eachItem((it) => { const d = isDone(it) && doneDate(it); if (d) set.add(d); });
  Object.values(state.progress.briefsRead).forEach((d) => set.add(d));
  Object.keys(state.progress.days).forEach((d) => { if (state.progress.days[d].feed > 0) set.add(d); });
  return set;
}
function streak() {
  const days = activeDays();
  let d = todayStr(), n = 0;
  if (!days.has(d)) d = addDays(d, -1);   // today not done yet: streak still alive from yesterday
  while (days.has(d)) { n++; d = addDays(d, -1); }
  return n;
}
function deckStats(deck) {
  const list = cardsInDeck(deck), today = todayStr();
  let fresh = 0, learning = 0, mastered = 0, due = 0;
  for (const c of list) {
    const cs = state.progress.cards[c.id];
    if (!cs) { fresh++; continue; }
    if (cs.box >= MASTERED_BOX) mastered++; else learning++;
    if (cs.due <= today) due++;
  }
  return { total: list.length, fresh, learning, mastered, due };
}
function newRemaining() { return Math.max(0, state.progress.settings.newPerDay - dayStats().newSeen); }

// ================================================================ spaced repetition
/** Which cards a quiz mode can use: typed modes need a typeable term / a translated term. */
function modeFilter(mode) {
  if (mode === 'type') return (c) => !c.noType;
  if (mode === 'vocab') return (c) => !!c.deTerm;
  return () => true;
}
function buildQueue(deck, size = SESSION_SIZE, pred = () => true) {
  const today = todayStr();
  const list = cardsInDeck(deck).filter(pred);
  const due = list
    .filter((c) => state.progress.cards[c.id] && state.progress.cards[c.id].due <= today)
    .sort((a, b) => {
      const A = state.progress.cards[a.id], B = state.progress.cards[b.id];
      return A.due < B.due ? -1 : A.due > B.due ? 1 : A.box - B.box;
    })
    .map((c) => c.id);
  const fresh = list.filter((c) => !state.progress.cards[c.id]).map((c) => c.id).slice(0, newRemaining());
  const queue = [...due.slice(0, size)];
  for (const id of fresh) { if (queue.length >= size) break; queue.push(id); }
  return shuffle(queue);
}
/** q: 0 = again, 1 = good, 2 = easy */
function gradeCard(id, q) {
  const today = todayStr(), ds = dayStats();
  let cs = state.progress.cards[id];
  if (!cs) { cs = state.progress.cards[id] = { box: 0, due: today, reps: 0, lapses: 0 }; ds.newSeen++; }
  if (q === 0) { cs.box = 0; cs.lapses++; } else cs.box = Math.min(cs.box + q, BOX_INTERVALS.length - 1);
  cs.due = addDays(today, BOX_INTERVALS[cs.box]);
  cs.reps++; cs.last = today;
  ds.reviews++; if (q > 0) ds.correct++;
}
function addXP(n) { state.progress.xp += n; dayStats().xp += n; }
function checkLevelUp(show = true) {
  const lv = levelInfo(totalXP()).index;
  const prev = state.progress.lastLevel ?? lv;
  state.progress.lastLevel = Math.max(prev, lv);
  const stage = logoStageIndex(lv), prevStage = state.progress.logoStage ?? stage;
  state.progress.logoStage = Math.max(prevStage, stage);
  saveProgress();
  if (lv > prev && show) { setTimeout(() => showLevelUp(lv, stage > prevStage), 350); return true; }
  return false;
}

// ================================================================ roadmap completion (works on every device)
/** Mark a roadmap item as done. Dev mode (PC) writes roadmap.json; elsewhere it is stored on this device. */
function completeItem(it, { anchor = null, quiet = false } = {}) {
  if (!it || isDone(it)) return false;
  const today = todayStr();
  if (state.dev) { it.done = true; it.doneAt = today; it.skipped = false; devSave('roadmap'); }
  else state.progress.done[it.id] = today;
  (state.progress.seenDone ||= []).push(it.id);
  saveProgress();
  if (!quiet) {
    const r = anchor?.getBoundingClientRect?.();
    confetti(r ? { x: r.left + r.width / 2, y: r.top + r.height / 2, count: 60, power: 7 } : { count: 70 });
    sfx('done'); toast(`+${ROADMAP_XP} XP · ${it.title}`, 'good');
  }
  setTimeout(() => checkLevelUp(), quiet ? 0 : 400);
  return true;
}
/** Complete every open roadmap item that matches (e.g. all items pointing at this exercise). */
function completeWhere(pred, opts) {
  let n = 0;
  eachItem((it) => { if (!it.skipped && !isDone(it) && pred(it)) { if (completeItem(it, { ...opts, quiet: n > 0 })) n++; } });
  return n;
}
function uncompleteItem(it) {
  if (state.dev) { it.done = false; it.doneAt = null; devSave('roadmap'); }
  delete state.progress.done[it.id];
  saveProgress();
}
/** Items of type "feed" are done once enough feed items of their topic were viewed. */
function checkFeedItems() {
  const t = state.progress.feed.topics;
  completeWhere((it) => it.type === 'feed' && it.topic && (t[it.topic] || 0) >= (it.count || FEED_COUNT_DEFAULT));
}

// ================================================================ crypto (unlock)
async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base,
    { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
}
async function decryptBundle(key, enc) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64dec(enc.iv) }, key, b64dec(enc.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function tryStoredKey(enc) {
  const raw = localStorage.getItem(KEY_KEY);
  if (!raw) return null;
  try {
    const key = await crypto.subtle.importKey('raw', b64dec(raw), 'AES-GCM', false, ['decrypt']);
    return await decryptBundle(key, enc);
  } catch {
    localStorage.removeItem(KEY_KEY);  // password changed since: ask again
    return null;
  }
}
/** Owner: content key derived directly from the password. Extra users (optional): unwrap their key slot. */
async function unlockWithPassword(password, enc) {
  try {
    const key = await deriveKey(password, b64dec(enc.salt), enc.iter);
    const content = await decryptBundle(key, enc);
    return { content, raw: await crypto.subtle.exportKey('raw', key), user: 'owner' };
  } catch { /* not the owner password: try the slots */ }
  for (const slot of enc.slots || []) {
    try {
      const kek = await deriveKey(password, b64dec(slot.salt), enc.iter);
      const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64dec(slot.iv) }, kek, b64dec(slot.wk));
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
      return { content: await decryptBundle(key, enc), raw, user: slot.id };
    } catch { /* next slot */ }
  }
  throw new Error('wrong password');
}
function showLock(enc) {
  const lock = $('#lock');
  lock.hidden = false;
  $('#lock-gem').innerHTML = gemSVG(84);
  $('#lock-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('#lock-btn'), err = $('#lock-error');
    btn.disabled = true; btn.textContent = 'Unlocking…'; err.hidden = true;
    try {
      const { content, raw, user } = await unlockWithPassword($('#lock-pw').value, enc);
      localStorage.setItem(USER_KEY, user);
      if ($('#lock-remember').checked) localStorage.setItem(KEY_KEY, b64enc(raw));
      lock.classList.add('leaving');
      setTimeout(() => { lock.hidden = true; startApp(content); }, 280);
    } catch {
      err.hidden = false;
      $('#lock-form').classList.remove('shake'); void $('#lock-form').offsetWidth; $('#lock-form').classList.add('shake');
      btn.disabled = false; btn.textContent = 'Unlock';
      $('#lock-pw').select();
    }
  };
}

// ================================================================ boot
async function boot() {
  renderBackground();
  // 1) Dev mode: local dev server serves plaintext content through its API
  if (IS_LOCAL) {
    try {
      const r = await fetch('/api/content', { cache: 'no-store' });
      if (r.ok) { state.dev = true; return startApp(await r.json()); }
    } catch { /* not the dev server: fall through */ }
  }
  // 2) Published mode: fetch and decrypt
  let enc;
  try {
    const r = await fetch('data.enc.json', { cache: 'no-cache' });
    enc = await r.json();
  } catch {
    document.body.insertAdjacentHTML('beforeend', '<p class="fatal">Content not found. Run a build first.</p>');
    return;
  }
  const content = await tryStoredKey(enc);
  if (content) startApp(content); else showLock(enc);
}

function startApp(content) {
  state.content = normalizeContent(content);
  // One-time fresh start: when roadmap.meta.progressEpoch changes, this device's progress is cleared once
  const epoch = state.content.roadmap.meta?.progressEpoch;
  let freshStart = false;
  if (epoch && localStorage.getItem(EPOCH_KEY) !== epoch) {
    for (const k of [progressKey(), PENDING_KEY]) localStorage.removeItem(k);
    localStorage.setItem(EPOCH_KEY, epoch);
    freshStart = true;
  }
  state.progress = loadProgress();   // after unlock, so the right identity's progress is loaded
  if (freshStart) { state.progress.seenDone = []; saveProgress(); }
  $('#app').hidden = false;
  document.body.classList.toggle('dev', state.dev);
  installLogoStyles();
  state.route = parseRoute();
  if (state.route.name === 'today') { state.route = { name: 'feed', params: [] }; state.modal = { kind: 'stats' }; history.replaceState(null, '', '#/feed'); }
  // phases that are fully done start collapsed
  for (const ph of phases()) if (ph.items.length && ph.items.every((i) => isDone(i) || i.skipped)) state.collapsed.add(ph.id);
  render();
  loadNews();                        // in the background: News tab + headlines in the feed
  setTimeout(checkPendingResource, 900);
  celebrateSyncedProgress();
  checkLevelUp(false);
  if (!state.dev && 'serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

/** On the phone: celebrate roadmap items that were ticked off on the PC since the last visit. */
function celebrateSyncedProgress() {
  const doneIds = [];
  eachItem((it) => { if (isDone(it)) doneIds.push(it.id); });
  const p = state.progress;
  if (p.seenDone === null || state.dev) { p.seenDone = doneIds; saveProgress(); return; }
  const fresh = doneIds.filter((id) => !p.seenDone.includes(id));
  p.seenDone = doneIds; saveProgress();
  if (fresh.length) {
    setTimeout(() => {
      confetti({ count: 70 });
      toast(`+${fresh.length * ROADMAP_XP} XP · ${fresh.length} roadmap item${fresh.length > 1 ? 's' : ''} completed`, 'good');
      checkLevelUp();
    }, 500);
  }
}

// ================================================================ routing
/** Older bundles had images as plain SVG strings; now each image is { svg?, src?, title?, howToRead?, howToReadDe? }. */
function normalizeContent(c) {
  const imgs = c.images || {};
  for (const k of Object.keys(imgs)) if (typeof imgs[k] === 'string') imgs[k] = { svg: imgs[k] };
  c.images = imgs;
  c.feed ??= { items: [] };
  if (Array.isArray(c.feed)) c.feed = { items: c.feed };
  c.exercises ??= { exercises: [] };
  if (Array.isArray(c.exercises)) c.exercises = { exercises: c.exercises };
  c.ui ??= {};
  return c;
}
function parseRoute() {
  const [name, ...params] = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  return { name: name || 'feed', params };
}
window.addEventListener('hashchange', () => {
  const prev = state.route.name;
  state.route = parseRoute();
  if (state.modal && ['stats', 'term', 'saved', 'finish'].includes(state.modal.kind)) state.modal = null;
  if (state.route.name === 'today') { state.modal = { kind: 'stats' }; history.replaceState(null, '', '#/feed'); state.route = { name: 'feed', params: [] }; }
  if (prev === 'news' && state.route.name !== 'news') markNewsVisited();
  render();
  window.scrollTo(0, 0);
});
const go = (path) => { location.hash = '#/' + path; };

function render() {
  if (!state.content) return;
  const r = state.route;
  const views = {
    feed: viewFeed, roadmap: viewRoadmap, quiz: viewQuiz, library: viewLibrary, glossary: viewLibrary,
    drills: viewDrills, drill: () => viewDrill(r.params[0]), news: viewNews,
    exercises: viewExercises, ex: () => viewExercise(r.params[0]),
    brief: () => viewBrief(r.params[0]), settings: viewSettings,
    dev: () => (state.dev ? viewDev() : viewFeed()),
  };
  const name = views[r.name] ? (r.name === 'dev' && !state.dev ? 'feed' : r.name) : 'feed';
  document.body.classList.toggle('feed-mode', name === 'feed');
  // The feed keeps its own DOM (scroll position, lazy cards) across re-renders
  if (name === 'feed' && $('#feed')) updateFeedChrome();
  else {
    $('#view').innerHTML = views[name]();
    if (name === 'feed') initFeed();
    if (name === 'brief') initBrief(r.params[0]);
  }
  renderNav();
  renderModal();
  const typed = $('#typed');
  if (typed && !state.session?.answered && matchMedia('(pointer: fine)').matches) typed.focus({ preventScroll: true });
}

function renderNav() {
  const tabs = [
    ['feed', 'For You', ICON.spark], ['roadmap', 'Roadmap', ICON.roadmap],
    ['quiz', 'Quiz', ICON.quiz], ['news', 'News', ICON.news], ['library', 'Library', ICON.book],
  ];
  if (state.dev) tabs.push(['dev', 'Dev', ICON.code]);
  const cur = { brief: 'roadmap', drills: 'quiz', drill: 'quiz', exercises: 'quiz', ex: 'quiz', glossary: 'library', settings: '' }[state.route.name] ?? state.route.name;
  const fresh = newsNewCount();
  $('#nav').innerHTML = tabs.map(([id, label, icon]) =>
    `<a href="#/${id}" class="tab ${cur === id ? 'active' : ''}">${icon}<span>${label}</span>${id === 'news' && fresh && cur !== 'news' ? `<i class="tab-badge">${fresh > 9 ? '9+' : fresh}</i>` : ''}</a>`).join('');
}

/** Compact header tools on the main tabs: logo/level (opens the stats sheet) and the settings gear. */
function headTools() {
  const lv = levelInfo(totalXP());
  return `<div class="head-tools">
    <button class="lvl-chip" data-action="open-stats" aria-label="Level and stats">${logoHTML(30)}<span>Lv ${lv.num}</span></button>
    <a class="icon-btn" href="#/settings" aria-label="Settings">${ICON.gear}</a></div>`;
}

// ================================================================ stats sheet (the old "Today" page)
function viewToday() {
  const meta = state.content.roadmap.meta;
  const today = todayStr();
  const xp = totalXP(), lv = levelInfo(xp);
  const rs = roadmapStats();
  const ds = state.progress.days[today] || { reviews: 0 };
  const goal = state.progress.settings.dailyCards;
  const st = streak();
  const all = deckStats('all');
  const dueNow = all.due + Math.min(all.fresh, newRemaining());
  let doneToday = 0; eachItem((it) => { if (isDone(it) && doneDate(it) === today) doneToday++; });
  const dailyGoal = meta.dailyGoal || 3;
  const next = nextItems(dailyGoal);
  const stage = logoStage(lv.index);

  let countdown = '';
  if (meta.startDate) {
    const d = daysBetween(today, meta.startDate);
    countdown = d > 0 ? `<b>${d}</b> day${d === 1 ? '' : 's'} to Day 1` : d === 0 ? '<b>Day 1</b> is today. Good luck!' : `Day <b>${1 - d}</b> in the role`;
  }
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;

  // Term of the day: deterministic pick per date
  const pool = cards();
  const tod = pool[hashStr(today) % pool.length];

  return `
  <div class="sheet-grip"></div>
  <div class="stats-hero">
    <div class="stats-logo">${logoHTML(150, { big: true })}</div>
    <p class="eyebrow">${esc(greet)} · Level ${lv.num}</p>
    <h1>${esc(lv.name)}</h1>
    ${stage ? `<p class="muted small">${esc(stage.name || '')}${stage.caption ? ` · ${esc(stage.caption)}` : ''}</p>` : ''}
    <div class="bar"><i style="--w:${(lv.pct * 100).toFixed(1)}%"></i></div>
    <div class="muted small">${xp} XP · ${lv.next ? `${lv.next - xp} XP to ${esc(levels()[lv.index + 1][1])}` : 'Max level reached'}</div>
    ${countdown ? `<p class="muted countdown">${countdown}</p>` : ''}
  </div>

  ${isIOS && !standalone && !state.dev ? `<div class="hint-card">Tip: tap <b>Share</b> → <b>Add to Home Screen</b> to install Launchpad as an app.</div>` : ''}

  <section class="rings">
    ${ringTile(rs.total ? rs.done / rs.total : 0, `${rs.done}<small>/${rs.total}</small>`, 'Roadmap', 'var(--accent)')}
    ${ringTile(goal ? ds.reviews / goal : 0, `${ds.reviews}<small>/${goal}</small>`, 'Cards today', 'var(--violet)')}
    ${ringTile(Math.min(st / 7, 1), `${st}`, st === 1 ? 'Day streak' : 'Days streak', 'var(--amber)')}
  </section>

  <section class="section">
    <div class="section-head">
      <h2>Up next</h2>
      <span class="muted small">${doneToday}/${dailyGoal} done today</span>
    </div>
    ${next.length ? `<div class="list">${next.map(({ it, ph }) => nextRow(it, ph)).join('')}</div>`
      : `<div class="empty">Roadmap complete. You're ready. 🚀</div>`}
  </section>

  <section class="section">
    <button class="cta" data-action="quick-review">
      <div>
        <div class="cta-title">Daily review</div>
        <div class="cta-sub">${dueNow ? `${dueNow} card${dueNow === 1 ? '' : 's'} waiting` : 'All caught up. Practice anyway?'}</div>
      </div>
      <span class="cta-arrow">${ICON.play}</span>
    </button>
  </section>

  ${tod ? `
  <section class="section">
    <div class="section-head"><h2>Term of the day</h2><span class="deck-pill" style="--c:${deckById(tod.deck).color}">${esc(deckById(tod.deck).name)}</span></div>
    <details class="card tod">
      <summary><span class="tod-term">${esc(tod.front)}</span><span class="muted small">${tod.image || tod.photo ? 'Tap: meaning + picture' : 'Tap to reveal'}</span></summary>
      <p>${esc(tod.back)}</p>${tod.more ? `<p class="muted">${esc(tod.more)}</p>` : ''}
      ${pics(tod)}
      ${deBlock(tod, false)}
    </details>
  </section>` : ''}
  <div class="btn-row sheet-foot"><a class="btn ghost" href="#/settings">${ICON.gear} Settings</a><button class="btn ghost" data-action="close-modal">Close</button></div>
  `;
}
function ringTile(pct, value, label, color) {
  return `<div class="ring-tile">${ring(pct, color)}<div class="ring-value">${value}</div><div class="ring-label">${label}</div></div>`;
}
function ring(pct, color) {
  const C = 2 * Math.PI * 19;
  const off = C * (1 - clamp(pct, 0, 1));
  return `<svg class="ring" viewBox="0 0 44 44"><circle class="ring-bg" cx="22" cy="22" r="19"/>
    <circle class="ring-fg" cx="22" cy="22" r="19" style="stroke:${color};stroke-dasharray:${C.toFixed(2)};stroke-dashoffset:${off.toFixed(2)};--c:${C.toFixed(2)}"/></svg>`;
}
function nextRow(it, ph) {
  const t = TYPES[it.type] || TYPES.do;
  return `<button class="row" data-action="open-item" data-id="${esc(it.id)}">
    <span class="type-dot t-${esc(it.type)}"></span>
    <span class="row-main"><span class="row-title">${esc(it.title)}</span>
      <span class="row-sub">${esc(ph.title)} · ${t.label}${it.minutes ? ` · ${it.minutes} min` : ''}</span></span>
    <span class="chev">${ICON.chev}</span></button>`;
}

// ================================================================ view: Roadmap
function viewRoadmap() {
  const rs = roadmapStats();
  const f = state.roadmapFilter;
  let current = null;
  for (const ph of phases()) if (ph.items.some((i) => !isDone(i) && !i.skipped)) { current = ph.id; break; }
  return `
  <header class="page-head">
    <div><p class="eyebrow">Learning path</p><h1>Roadmap</h1>
      <p class="muted">${rs.done} of ${rs.total} done · ${Math.round(rs.total ? rs.done / rs.total * 100 : 0)}%</p></div>
    ${headTools()}
  </header>
  <div class="bar big"><i style="--w:${rs.total ? rs.done / rs.total * 100 : 0}%"></i></div>
  <div class="seg-row">
    <div class="seg">
      ${['all', 'open', 'done'].map((k) => `<button class="${f === k ? 'on' : ''}" data-action="rm-filter" data-f="${k}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}
    </div>
    ${deToggle()}
  </div>
  ${state.dev ? `<p class="dev-note">Dev mode: tick, skip, edit and reorder items here. Changes are saved to <code>content/roadmap.json</code>.</p>` : ''}
  ${phases().map((ph, pi) => phaseBlock(ph, pi, ph.id === current)).join('')}
  ${state.dev ? `<button class="btn ghost wide" data-action="add-phase">+ Add phase</button>` : ''}
  `;
}
/** Page-level switch that shows the German twins under the English text. */
function deToggle() {
  if (state.progress.settings.lang === 'off') return '';
  return `<button class="de-toggle ${state.deOn ? 'on' : ''}" data-action="toggle-de" aria-pressed="${state.deOn}">${langFlag()} <span>${state.deOn ? 'On' : 'Off'}</span></button>`;
}
/** English text plus, when the German switch is on, its German twin below. */
function twin(en, de, fmt = inlineMd) {
  if (!en && !de) return '';
  const showDe = de && state.deOn && state.progress.settings.lang !== 'off';
  return `${en ? fmt(en) : ''}${showDe ? `<div class="de-twin">${langFlag()} ${fmt(de)}</div>` : ''}`;
}
function phaseBlock(ph, pi, isCurrent) {
  const f = state.roadmapFilter;
  const visible = ph.items.filter((it) => {
    if (it.skipped && !state.dev) return false;
    if (f === 'open') return !isDone(it) && !it.skipped;
    if (f === 'done') return isDone(it);
    return true;
  });
  const active = ph.items.filter((i) => !i.skipped);
  const done = active.filter(isDone).length;
  const collapsed = state.collapsed.has(ph.id);
  const devTools = state.dev ? `<div class="phase-tools">
      <button class="mini" data-action="add-item" data-phase="${ph.id}" title="Add item">+ Item</button>
      <button class="mini" data-action="edit-phase" data-phase="${ph.id}" title="Rename">✎</button>
      <button class="mini" data-action="move-phase" data-phase="${ph.id}" data-dir="-1" title="Move up">↑</button>
      <button class="mini" data-action="move-phase" data-phase="${ph.id}" data-dir="1" title="Move down">↓</button>
      <button class="mini danger" data-action="delete-phase" data-phase="${ph.id}" title="Delete phase">✕</button>
    </div>` : '';
  const showDe = state.deOn && ph.subtitleDe && state.progress.settings.lang !== 'off';
  return `<section class="phase ${isCurrent ? 'current' : ''} ${collapsed ? 'collapsed' : ''}">
    <div class="phase-head">
      <button class="phase-toggle" data-action="toggle-phase" data-phase="${ph.id}">
        ${ring(active.length ? done / active.length : 0, done === active.length && active.length ? 'var(--accent)' : 'var(--violet)')}
        <span class="phase-titles"><span class="phase-num">Phase ${pi + 1}${isCurrent ? ' · <em>current</em>' : ''}</span>
          <span class="phase-title">${esc(ph.title)}</span>
          ${ph.subtitle ? `<span class="muted small">${esc(ph.subtitle)}</span>` : ''}
          ${showDe ? `<span class="de-twin small">${esc(ph.subtitleDe)}</span>` : ''}</span>
        <span class="phase-count">${done}/${active.length}</span>
      </button>
      ${devTools}
    </div>
    ${collapsed ? '' : `<ol class="timeline">${visible.map((it) => nodeRow(it, ph)).join('') || '<li class="empty small">Nothing here.</li>'}</ol>`}
  </section>`;
}
/** The in-app action of a roadmap item: open the page, start the exercise / quiz / drill, swipe the feed. */
function itemAction(it) {
  const t = it.type;
  const briefOk = it.brief && state.content.briefs[it.brief];
  if ((t === 'page' || t === 'brief' || (!t && briefOk)) && briefOk) return `<a class="btn primary" href="#/brief/${esc(it.brief)}">${ICON.book} Open page</a>`;
  if ((t === 'exercise' || t === 'reflect' || t === 'do') && it.exercise) {
    const x = exerciseById(it.exercise);
    return x ? `<a class="btn primary" href="#/ex/${esc(it.exercise)}">${ICON.play} ${t === 'reflect' ? 'Start writing' : 'Start exercise'}</a>`
      : `<p class="muted small">Exercise "${esc(it.exercise)}" is not available yet.</p>`;
  }
  if (t === 'quiz' && it.deck) {
    const n = cardsInDeck(it.deck).length;
    return `<button class="btn primary" data-action="item-quiz" data-id="${esc(it.id)}">${ICON.play} Start quiz · ${esc(deckById(it.deck).name)}</button>${n ? '' : '<p class="muted small">No cards in this deck yet.</p>'}`;
  }
  if (t === 'drill' && it.drill) {
    const d = (state.content.drills || []).find((x) => x.id === it.drill);
    return d ? `<a class="btn primary" href="#/drill/${esc(it.drill)}">${ICON.play} Open drill</a>` : `<p class="muted small">Drill "${esc(it.drill)}" is not available yet.</p>`;
  }
  if (t === 'feed' && it.topic) {
    const need = it.count || FEED_COUNT_DEFAULT, have = Math.min(state.progress.feed.topics[it.topic] || 0, need);
    return `<div class="feed-goal"><div class="bar"><i style="--w:${(have / need * 100).toFixed(1)}%"></i></div><span class="muted small">${have}/${need} cards</span></div>
      <button class="btn primary" data-action="item-feed" data-id="${esc(it.id)}">${ICON.spark} Swipe ${esc(deckById(it.topic).name)} cards</button>`;
  }
  // External learning (article, video, course, hands-on task): the links are the main action
  if (EXTERNAL_TYPES.includes(t)) {
    const res = (it.resources || []).filter((r) => r.url);
    const icon = t === 'watch' ? ICON.play : ICON.ext;
    return `${briefOk ? `<a class="btn ghost" href="#/brief/${esc(it.brief)}">${ICON.book} Open page</a>` : ''}
      ${res.map((r) => `<a class="btn primary res-btn" data-action="open-res" data-id="${esc(it.id)}" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${icon}<span>${esc(r.label || r.url)}</span></a>`).join('')}`;
  }
  if (briefOk) return `<a class="btn primary" href="#/brief/${esc(it.brief)}">${ICON.book} Open page</a>`;
  return '';
}
function nodeRow(it, ph) {
  const t = TYPES[it.type] || TYPES.do;
  const open = state.openItem === it.id;
  const done = isDone(it);
  const res = (it.resources || []).filter((r) => r.url);
  const localDone = !!state.progress.done[it.id];
  const details = open ? `<div class="node-details">
      ${it.description ? `<div class="node-desc">${twin(it.description, it.descriptionDe)}</div>` : ''}
      ${it.descriptionDe && !state.deOn && state.progress.settings.lang !== 'off' ? `<details class="de"><summary>${langFlag()} ${esc(ui().lang?.deBlock || 'Auf Deutsch')}</summary><p>${inlineMd(it.descriptionDe)}</p></details>` : ''}
      <div class="node-actions">${itemAction(it)}</div>
      ${res.length && !EXTERNAL_TYPES.includes(it.type) ? `<div class="read-more"><span class="muted small">Source / read more:</span>${res.map((r) => `<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.label || r.url)} ${ICON.ext}</a>`).join('')}</div>` : ''}
      <div class="node-done-row">
        ${done ? `<span class="muted small">${ICON.check} Completed${doneDate(it) ? ` ${fmtDate(doneDate(it))}` : ''}</span>${localDone && !it.done ? `<button class="mini" data-action="item-undo" data-id="${esc(it.id)}">Undo</button>` : ''}`
          : `<button class="btn ${EXTERNAL_TYPES.includes(it.type) ? 'mark-big' : 'ghost small-btn'}" data-action="item-mark" data-id="${esc(it.id)}">${ICON.check} ${markLabel(it)}</button>`}
      </div>
    </div>` : '';
  const tools = state.dev ? `<div class="node-tools">
      <button class="mini ${it.done ? 'on' : ''}" data-action="item-done" data-id="${it.id}" title="Done">✓</button>
      <button class="mini ${it.skipped ? 'on' : ''}" data-action="item-skip" data-id="${it.id}" title="Skip / take out of plan">⤼</button>
      <button class="mini" data-action="edit-item" data-id="${it.id}" title="Edit">✎</button>
      <button class="mini" data-action="move-item" data-id="${it.id}" data-dir="-1" title="Up">↑</button>
      <button class="mini" data-action="move-item" data-id="${it.id}" data-dir="1" title="Down">↓</button>
      <button class="mini danger" data-action="delete-item" data-id="${it.id}" title="Delete">✕</button>
    </div>` : '';
  return `<li class="node ${done ? 'done' : ''} ${it.skipped ? 'skipped' : ''} ${open ? 'open' : ''} ${it.priority === 'stretch' ? 'stretch' : ''}" id="it-${esc(it.id)}">
    <button class="node-mark" data-action="toggle-item" data-id="${esc(it.id)}" aria-label="${done ? 'Completed' : 'Open'}">${done ? ICON.check : ''}</button>
    <div class="node-body">
      <button class="node-head" data-action="toggle-item" data-id="${esc(it.id)}">
        <span class="node-title">${esc(it.title)}</span>
        <span class="node-meta"><span class="type-tag t-${esc(it.type)}">${t.label}</span>
          ${it.minutes ? `<span>${it.minutes} min</span>` : ''}
          ${it.priority === 'stretch' ? '<span class="stretch-tag">stretch</span>' : ''}
          ${it.skipped ? '<span class="skip-tag">skipped</span>' : ''}
          ${(it.tags || []).slice(0, 3).map((g) => `<span class="tag">${esc(g)}</span>`).join('')}</span>
      </button>
      ${details}
    </div>
    ${tools}
  </li>`;
}

/** Back from an external link (article, video, course)? Offer to mark the item done. */
function checkPendingResource() {
  let p = null;
  try { p = JSON.parse(localStorage.getItem(PENDING_KEY)); } catch { /* ignore */ }
  if (!p || !state.content) return;
  const f = findItem(p.id);
  const age = Date.now() - p.at;
  if (!f || isDone(f.it) || age > 3 * 864e5) { localStorage.removeItem(PENDING_KEY); return; }
  if (age < 20000 || (state.modal && state.modal.kind !== 'finish')) return;   // just left, or busy with something else
  state.modal = { kind: 'finish', id: p.id }; renderModal();
}
function finishPromptHTML(id) {
  const f = findItem(id); if (!f) return '';
  const verb = { read: 'reading', watch: 'watching' }[f.it.type] || 'working on';
  return `<div class="sheet-grip"></div>
    <p class="eyebrow">Welcome back</p><h2>Did you finish ${verb} it?</h2>
    <p class="muted">${esc(f.it.title)}</p>
    <div class="finish-btns"><button class="btn primary wide big" data-action="finish-yes" data-id="${esc(id)}">${ICON.check} Yes, ${esc(markLabel(f.it).toLowerCase())} · +${ROADMAP_XP} XP</button>
    <button class="btn ghost wide" data-action="finish-later">Not yet</button></div>`;
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(checkPendingResource, 400); });

// ================================================================ view: Brief (an in-app page)
function viewBrief(id) {
  const b = state.content.briefs[id];
  if (!b) return `<div class="empty">Page not found.</div>`;
  const read = state.progress.briefsRead[id];
  const linked = []; eachItem((it) => { if (it.brief === id) linked.push(it); });
  const openLinked = linked.filter((it) => !isDone(it) && !it.skipped);
  return `
  <header class="page-head brief-head">
    <button class="icon-btn" data-action="back" aria-label="Back">${ICON.back}</button>
    <div class="muted small">${b.minutes ? `${b.minutes} min read` : 'Page'}</div>
  </header>
  <article class="prose">${briefHTML(b.md)}</article>
  <div class="brief-foot" id="brief-foot">
    ${read ? `<p class="muted small">${ICON.check} Read on ${fmtDate(read)}</p>` : `<button class="btn primary wide" data-action="brief-read" data-id="${esc(id)}">Mark as read · +${BRIEF_XP} XP</button>`}
    ${read && openLinked.length ? `<button class="btn ghost wide" data-action="brief-read" data-id="${esc(id)}">Complete roadmap item</button>` : ''}
  </div>`;
}
/** Markdown of a brief with glossary links, one linking scope per ## section. */
function briefHTML(md) {
  return markdown(md).split(/(?=<h2>)/).map((sec) => linkTerms(sec)).join('');
}
/** Reading to the end of a page (after a short while) marks it as read automatically. */
let briefObserver = null;
function initBrief(id) {
  briefObserver?.disconnect();
  if (!state.content.briefs[id] || state.progress.briefsRead[id]) return;
  const t0 = Date.now(), foot = $('#brief-foot');
  if (!foot || !('IntersectionObserver' in window)) return;
  briefObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    if (Date.now() - t0 < 15000 && document.documentElement.scrollHeight > innerHeight * 1.5) return; // skimmed past: wait
    if (state.route.name !== 'brief' || state.route.params[0] !== id) return;
    briefObserver.disconnect();
    markBriefRead(id, foot);
  }, { threshold: 0.6 });
  briefObserver.observe(foot);
}
function markBriefRead(id, anchor) {
  const fresh = !state.progress.briefsRead[id];
  if (fresh) { state.progress.briefsRead[id] = todayStr(); addXP(BRIEF_XP); }
  saveProgress();
  const n = completeWhere((it) => it.brief === id && ['page', 'brief', undefined, ''].includes(it.type || ''), { anchor });
  if (fresh && !n) {
    const r = anchor?.getBoundingClientRect();
    confetti(r ? { x: r.left + r.width / 2, y: r.top, count: 50, power: 7 } : { count: 50 }); sfx('done');
    toast(`+${BRIEF_XP} XP · page read`, 'good');
  }
  if (state.route.name === 'brief') render();
  checkLevelUp();
}

// ================================================================ view: Quiz
function viewQuiz() {
  const s = state.session;
  if (s && s.done) return viewSummary(s);
  if (s) return viewSession(s);
  const setup = state.quizSetup;
  const all = deckStats('all');
  const dueNow = all.due + Math.min(all.fresh, newRemaining());
  const vm = ui().lang?.vocabMode;
  const modes = QUIZ_MODES.map((m) => (m[0] === 'vocab' && vm ? ['vocab', ...vm] : m));
  return `
  <header class="page-head"><div><p class="eyebrow">Spaced repetition</p><h1>Quiz</h1>
    <p class="muted">${all.mastered} of ${all.total} terms mastered</p></div>${headTools()}</header>
  ${quizTabs('cards')}

  <button class="cta" data-action="quick-review">
    <div><div class="cta-title">Daily review</div>
    <div class="cta-sub">${dueNow ? `${all.due} due · ${Math.min(all.fresh, newRemaining())} new` : 'All caught up. Practice anyway?'}</div></div>
    <span class="cta-arrow">${ICON.play}</span>
  </button>

  <h2 class="h2">Mode</h2>
  <div class="modes">
    ${modes.map(([id, name, sub]) => `<button class="mode ${setup.mode === id ? 'on' : ''}" data-action="set-mode" data-mode="${id}">
      <span class="mode-name">${name}</span><span class="muted small">${sub}</span></button>`).join('')}
  </div>
  ${setup.mode === 'speed' && state.progress.speedBest ? `<p class="muted small center">Best: ${state.progress.speedBest} correct</p>` : ''}

  <h2 class="h2">Deck</h2>
  <div class="decks">
    ${[{ id: 'all', name: 'All decks', color: '#e8ecf6' }, ...decks()].map((d) => deckTile(d, setup.deck === d.id)).join('')}
  </div>
  <div class="sticky-start"><button class="btn primary wide big" data-action="start-quiz">Start ${esc(modes.find((m) => m[0] === setup.mode)[1].toLowerCase())}</button></div>
  `;
}
function deckTile(d, on) {
  const st = deckStats(d.id);
  const w = (n) => st.total ? (n / st.total * 100).toFixed(1) : 0;
  return `<button class="deck ${on ? 'on' : ''}" data-action="set-deck" data-deck="${esc(d.id)}" style="--c:${d.color}">
    <span class="deck-name">${esc(d.name)}</span>
    <span class="muted small">${st.total} cards${st.due ? ` · <b class="due">${st.due} due</b>` : ''}</span>
    <span class="stack"><i class="m" style="width:${w(st.mastered)}%"></i><i class="l" style="width:${w(st.learning)}%"></i></span>
  </button>`;
}
function currentCard() { const s = state.session; return cardById(s.queue[s.idx]); }
function viewSession(s) {
  const c = currentCard();
  if (!c) { finishSession(); return viewSummary(state.session); }
  const deck = deckById(c.deck);
  const progressPct = s.mode === 'speed' ? 100 : (s.idx / s.queue.length) * 100;
  const top = `<div class="session-top">
      <button class="icon-btn" data-action="quit" aria-label="End session">${ICON.x}</button>
      ${s.mode === 'speed'
        ? `<div class="bar speed"><i id="speed-bar" style="--w:${progressPct}%"></i></div><span class="pill" id="speed-time">${Math.ceil((s.endsAt - Date.now()) / 1000)}s</span>`
        : `<div class="bar"><i style="--w:${progressPct}%"></i></div><span class="muted small">${s.idx + 1}/${s.queue.length}</span>`}
      <span class="combo ${s.combo >= 3 ? 'hot' : ''}" id="combo">${s.combo >= 2 ? `×${s.combo}` : ''}</span>
    </div>`;

  if (s.mode === 'type' || s.mode === 'vocab') return top + viewTyped(s, c, deck);

  if (s.mode === 'flash') {
    return `${top}
    <div class="flip-wrap" key="${s.idx}">
      <div class="flip-card ${s.flipped ? 'flipped' : ''}" data-action="flip">
        <div class="face front">
          <span class="deck-pill" style="--c:${deck.color}">${esc(deck.name)}</span>
          <div class="term">${esc(c.front)}</div>
          <div class="muted small tap">Tap to reveal</div>
        </div>
        <div class="face back">
          <span class="deck-pill" style="--c:${deck.color}">${esc(c.front)}</span>
          <div class="answer">${esc(c.back)}</div>
          ${c.more ? `<div class="more">${esc(c.more)}</div>` : ''}
          ${pics(c, 'compact')}
          ${deBlock(c, false)}
        </div>
      </div>
    </div>
    <div class="grade-row ${s.flipped ? 'show' : ''}" id="grade-row">
      <button class="grade again" data-action="grade" data-q="0">Again<small>reset</small></button>
      <button class="grade good" data-action="grade" data-q="1">Good<small>${intervalLabel(c.id, 1)}</small></button>
      <button class="grade easy" data-action="grade" data-q="2">Easy<small>${intervalLabel(c.id, 2)}</small></button>
    </div>`;
  }

  // Multiple choice and speed round
  const a = s.answered;
  return `${top}
  <div class="q-card" key="${s.idx}">
    <span class="deck-pill" style="--c:${deck.color}">${esc(deck.name)}</span>
    <div class="term">${esc(c.front)}</div>
  </div>
  <div class="options">
    ${s.options.map((o, i) => {
      let cls = '';
      if (a) { if (o.id === c.id) cls = 'correct'; else if (o.id === a.choice) cls = 'wrong'; else cls = 'dim'; }
      return `<button class="opt ${cls}" data-action="mcq" data-id="${esc(o.id)}" ${a ? 'disabled' : ''}><span class="opt-key">${'ABCD'[i]}</span><span>${esc(o.text)}</span></button>`;
    }).join('')}
  </div>
  ${a && !a.ok && s.mode !== 'speed' ? `<div class="explain">${c.more ? `<p>${esc(c.more)}</p>` : ''}${pics(c, 'compact')}${deBlock(c, state.progress.settings.lang === 'auto')}<button class="btn primary wide" data-action="next">Continue</button></div>` : ''}`;
}
/** Illustration from content/images (inline SVG, already in the encrypted bundle). */
function figure(name, caption = '', cls = '', kind = 'img') {
  if (!name) return '';
  // kind 'img' = illustration from content/images (.webp preferred over .svg), 'photo' = photo from content/photos
  const im = kind === 'img' ? state.content.images?.[name] : null, ph = kind === 'photo' ? state.content.photos?.[name] : null;
  if (!(im && (im.src || im.svg)) && !ph) return '';
  const cap = caption ? `<figcaption>${inlineMd(caption)}</figcaption>` : '';
  if (im) {
    const pic = im.src ? `<img src="${im.src}" alt="${esc(im.title || name.replace(/-/g, ' '))}" decoding="async">` : im.svg;
    return `<figure class="fig ${im.src ? 'raster' : ''} ${cls}" data-action="zoom-fig" data-img="${esc(name)}" title="Tap to enlarge">${pic}${cap}</figure>`;
  }
  return `<figure class="fig photo ${cls}" data-action="zoom-fig" title="Tap to enlarge"><img src="${ph.src}" alt="${esc(ph.alt)}" loading="lazy" decoding="async">${cap}
    <figcaption class="credit">Photo: ${esc(ph.artist)} · ${esc(ph.license)} · Wikimedia Commons</figcaption></figure>`;
}
/** A card's photo (real object) and illustration (how it works), if it has them. */
const pics = (c, cls = '') => figure(c.photo, '', cls, 'photo') + figure(c.image, '', cls, 'img');
/** Small language badge; label and colours come from the encrypted ui.json. */
const langFlag = () => `<span class="de-flag" style="${esc(ui().lang?.flagStyle || '')}">${esc(ui().lang?.flag || 'L2')}</span>`;
/** Collapsible explanation in the second language (English stays primary; translation on demand). */
function deBlock(c, open) {
  if (!c.de || state.progress.settings.lang === 'off') return '';
  const L = ui().lang || {};
  return `<details class="de" ${open ? 'open' : ''}><summary>${langFlag()} ${esc(L.explain || 'Explain in my language')}</summary>
    <p>${esc(c.de)}</p>${c.deTerm && !c.de.toLowerCase().includes(c.deTerm.toLowerCase()) ? `<p class="de-term">${esc(L.term || 'Term')}: <b>${esc(c.deTerm)}</b></p>` : ''}</details>`;
}
/** "Type it" (definition → English term) and "Vocab" (translated term → English term). */
function viewTyped(s, c, deck) {
  const a = s.answered;
  const prompt = s.mode === 'vocab'
    ? `<div class="prompt-label">What's the English term?</div><div class="term">${esc(c.deTerm)}</div>`
    : `<div class="prompt-label">Which English term is this?</div><div class="answer">${esc(c.back)}</div>`;
  let result = '';
  if (a) {
    const correctTerm = `<b class="big-answer">${esc(c.front)}</b>`;
    if (a.result === 'correct') result = `<div class="verdict ok">${ICON.check} Correct</div>`;
    else if (a.result === 'almost') result = `<div class="verdict almost">Almost: watch the spelling. ${correctTerm}</div>`;
    else result = `<div class="verdict bad">The answer is ${correctTerm}</div>${a.input ? `<div class="you-wrote">You wrote: <s>${esc(a.input)}</s></div>` : ''}`;
    if (a.result !== 'correct') {
      result += `<div class="explain-en">${s.mode === 'vocab' ? `<p>${esc(c.back)}</p>` : ''}${c.more ? `<p class="muted">${esc(c.more)}</p>` : ''}</div>`;
      result += pics(c, 'compact');
      result += deBlock(c, a.result === 'wrong' && state.progress.settings.lang === 'auto');
    }
  }
  return `
  <div class="q-card" key="${s.idx}">
    <span class="deck-pill" style="--c:${deck.color}">${esc(deck.name)}</span>
    ${prompt}
  </div>
  <form data-form="typed" class="typed-form" autocomplete="off">
    <input id="typed" class="typed-input ${a ? a.result : ''}" value="${a ? esc(a.input) : ''}" placeholder="Type in English…"
      autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off" enterkeyhint="${a ? 'next' : 'done'}" ${a ? 'readonly' : ''}>
    <button class="btn primary">${a ? 'Continue' : 'Check'}</button>
  </form>
  ${a ? `<div class="typed-result">${result}</div>` : `<button class="btn ghost wide" data-action="typed-skip">I don't know</button>`}`;
}
function intervalLabel(id, q) {
  const cs = state.progress.cards[id];
  const box = Math.min((cs ? cs.box : 0) + q, BOX_INTERVALS.length - 1);
  const d = BOX_INTERVALS[box];
  return d === 1 ? '1 day' : `${d} days`;
}
function viewSummary(s) {
  const acc = s.total ? s.correct / s.total : 0;
  const missed = [...new Set(s.missed)].map(cardById).filter(Boolean);
  const msg = s.mode === 'speed'
    ? (s.newBest ? 'New personal best!' : `Best: ${state.progress.speedBest}`)
    : acc >= 0.9 ? 'Outstanding.' : acc >= 0.75 ? 'Strong session.' : acc >= 0.5 ? 'Solid. Keep going.' : 'Every miss is a future hit.';
  return `
  <div class="summary">
    <div class="summary-ring">${ring(acc, acc >= 0.75 ? 'var(--accent)' : 'var(--violet)')}<div class="summary-pct">${Math.round(acc * 100)}<small>%</small></div></div>
    <h1>${esc(msg)}</h1>
    <div class="stats">
      <div><b>${s.correct}/${s.total}</b><span>correct</span></div>
      <div><b>${s.maxCombo}</b><span>best combo</span></div>
      <div><b>+${s.xp}</b><span>XP</span></div>
    </div>
    ${missed.length ? `<h2 class="h2 left">Review these</h2><div class="list">${missed.map((c) =>
      `<details class="card gl-item"><summary>${esc(c.front)}</summary><p>${esc(c.back)}</p></details>`).join('')}</div>` : ''}
    <div class="summary-actions">
      <button class="btn primary wide big" data-action="again">Another round</button>
      <button class="btn ghost wide" data-action="close-session">Done</button>
    </div>
  </div>`;
}

// ================================================================ view: Case drills
function quizTabs(cur) {
  return `<div class="seg"><a class="${cur === 'cards' ? 'on' : ''}" href="#/quiz">Cards</a><a class="${cur === 'exercises' ? 'on' : ''}" href="#/exercises">Exercises</a><a class="${cur === 'drills' ? 'on' : ''}" href="#/drills">Case drills</a></div>`;
}
function viewDrills() {
  const list = state.content.drills || [];
  return `
  <header class="page-head"><div><p class="eyebrow">${esc(ui().drills?.eyebrow || 'Practice')}</p><h1>Case drills</h1>
    <p class="muted">${esc(ui().drills?.intro || 'Answer in English. Get feedback on structure, numbers and tone.')}</p></div>${headTools()}</header>
  ${quizTabs('drills')}
  <div class="list">${list.map((d) => {
    const p = state.progress.drills[d.id];
    return `<a class="row" href="#/drill/${esc(d.id)}">
      <span class="drill-score ${p ? (p.best >= 0.8 ? 'good' : 'mid') : ''}"><span>${p ? Math.round(p.best * 100) : '–'}</span></span>
      <span class="row-main"><span class="row-title">${esc(d.title)}</span><span class="row-sub">${esc(d.skill)}${p ? ` · ${p.attempts} attempt${p.attempts > 1 ? 's' : ''}` : ''}</span></span>
      <span class="chev">${ICON.chev}</span></a>`;
  }).join('') || '<div class="empty">No drills yet.</div>'}</div>`;
}
function viewDrill(id) {
  const d = (state.content.drills || []).find((x) => x.id === id);
  if (!d) return `<div class="empty">Drill not found.</div>`;
  const text = state.drillDraft[id] ?? state.progress.drills[id]?.last ?? '';
  const res = state.drillResult[id];
  return `
  <header class="page-head brief-head">
    <button class="icon-btn" data-action="back" aria-label="Back">${ICON.back}</button>
    <div><p class="eyebrow">${esc(d.skill)}</p><h1>${esc(d.title)}</h1></div>
  </header>
  <section class="card drill-case"><p class="prompt-label">Situation</p><p>${linkTerms(esc(d.situation))}</p>
    <p class="prompt-label">Your task</p><p class="drill-task">${linkTerms(esc(d.task))}</p>
    ${(d.de || d.situationDe || d.taskDe) && state.progress.settings.lang !== 'off' ? `<details class="de"><summary>${langFlag()} ${esc(ui().lang?.deBlock || 'Auf Deutsch')}</summary>
      ${d.de || d.situationDe ? `<p>${esc(d.de || d.situationDe)}</p>` : ''}${d.taskDe ? `<p><b>${esc(ui().lang?.task || 'Aufgabe')}:</b> ${esc(d.taskDe)}</p>` : ''}</details>` : ''}</section>
  <textarea id="drill-text" class="drill-text" rows="8" placeholder="Write your answer in English…" spellcheck="true" data-drill="${esc(id)}">${esc(text)}</textarea>
  <div class="drill-bar"><span class="muted small" id="drill-words">${wordCount(text)} words</span>
    <button class="btn primary" data-action="drill-check" data-id="${esc(id)}">Get feedback</button></div>
  ${res ? drillFeedback(d, res) : ''}`;
}
const wordCount = (t) => (t.trim().match(/\S+/g) || []).length;

// Heuristic feedback: trains the habits you want (answer first, numbers, confident tone, problem before tool)
const DEFICIT = ["not an expert", "i'm new", "i am new", "i'm not sure", "i am not sure", "i don't know", "sorry", "i'm just", "i am just", "no experience", "i lack"];
const HEDGES = ['maybe', 'perhaps', 'i think', 'i guess', 'kind of', 'sort of', 'probably', 'hopefully', 'somehow'];
function analyzeDrill(d, text) {
  const t = text.toLowerCase().replace(/[’`]/g, "'");
  const sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  const firstTwo = sentences.slice(0, 2).join(' ');
  // Drills that ask for a stance rather than a formal recommendation add their own keywords (recWords)
  const recWords = ['recommend', 'propose', 'suggest', 'we should', 'my advice', 'no-go', 'go with', ...(d.recWords || [])];
  const recRe = new RegExp(`(^|[^a-z])(${recWords.join('|')})`);
  const NUMWORDS = /\b(one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|hundred|half|double)\b/g;
  const numbers = (text.match(/\d+([.,]\d+)?/g) || []).length + (t.match(NUMWORDS) || []).length;
  const words = wordCount(text);
  const D = ui().drills || {}, DE = D.de || {};
  const deficitHits = [...DEFICIT, ...(D.deficit || [])].filter((w, i, a) => a.indexOf(w) === i && t.includes(w));
  const hedgeHits = HEDGES.filter((w) => new RegExp(`\\b${w}\\b`).test(t));
  const checks = [
    { ok: recRe.test(t), label: d.recWords ? 'Clear position' : 'Clear recommendation', tip: d.recWords ? 'Take a clear position and say what you will do.' : 'Say what you recommend: "I recommend…", "Go, provided that…".', de: DE.rec },
    { ok: recRe.test(firstTwo) || /\d/.test(sentences[0] || ''), label: 'Answer first', tip: 'Lead with the conclusion (your recommendation or the key number) in the first or second sentence, then the reasons.', de: DE.first },
    { ok: numbers >= (d.minNumbers ?? 2), label: `Numbers (${numbers}/${d.minNumbers ?? 2})`, tip: 'Quantify: amounts, months, percentages. Numbers make you credible.', de: DE.numbers },
    { ok: deficitHits.length === 0, label: 'Confident framing', tip: deficitHits.length ? `Drop: "${deficitHits.join('", "')}". Talk about what you bring and what you'll do.` : '', de: DE.framing },
    { ok: hedgeHits.length <= 1, label: 'Few hedges', tip: hedgeHits.length > 1 ? `Too many hedges: ${hedgeHits.join(', ')}.` : '', de: DE.hedges },
    { ok: words >= 40 && words <= 200, label: `Length (${words} words)`, tip: words < 40 ? 'Too short to be convincing. Add the reason and the condition.' : (D.lengthTipLong || 'Too long. Cut to 4–6 sentences.'), de: DE.length },
  ];
  if (d.toolTrap) {
    const tools = (D.toolWords || ['tool', 'software']).join('|');
    const problemFirst = /decision|requirement|problem|understand|need/.test(t) && !new RegExp(`^[^.!?]*\\b(buy|implement|introduce|go for)\\b[^.!?]*\\b(${tools})\\b`).test(t);
    checks.push({ ok: problemFirst, label: 'Problem before tool', tip: 'First the decisions and data needed, then the tool.', de: DE.tool });
  }
  const keyPoints = d.keyPoints.map((k) => ({ label: k.label, ok: k.any.some((w) => t.includes(w.toLowerCase())) }));
  const all = [...checks, ...keyPoints];
  return { checks, keyPoints, score: all.filter((x) => x.ok).length / all.length };
}
function drillFeedback(d, res) {
  const row = (c) => `<li class="${c.ok ? 'ok' : 'bad'}"><span class="fb-mark">${c.ok ? ICON.check : ICON.x}</span><span><b>${esc(c.label)}</b>
    ${!c.ok && c.tip ? `<span class="fb-tip">${esc(c.tip)}</span>` : ''}${!c.ok && c.de && state.progress.settings.lang !== 'off' ? `<span class="fb-de">${langFlag()} ${esc(c.de)}</span>` : ''}</span></li>`;
  return `<section class="drill-feedback">
    <div class="drill-result"><div class="summary-ring small-ring">${ring(res.score, res.score >= 0.8 ? 'var(--accent)' : 'var(--violet)')}<div class="summary-pct">${Math.round(res.score * 100)}</div></div>
      <div><h2>${res.score >= 0.8 ? 'Strong answer.' : res.score >= 0.5 ? 'Good start. Sharpen it.' : 'Rework it with the tips below.'}</h2>
      <p class="muted small">Automatic check, not a grade. Compare with the model answer.</p></div></div>
    <h3 class="h3">Delivery</h3><ul class="fb">${res.checks.map(row).join('')}</ul>
    <h3 class="h3">Content</h3><ul class="fb">${res.keyPoints.map(row).join('')}</ul>
    <details class="card model"><summary>Show model answer</summary><p>${esc(d.model)}</p></details>
  </section>`;
}

// ================================================================ view: Library (terms and briefs)
const LIB_TABS = [['terms', 'Terms'], ['briefs', 'Pages'], ['saved', 'Saved']];
function viewLibrary() {
  const g = state.glossary;
  if (!LIB_TABS.some(([id]) => id === g.tab)) g.tab = 'terms';
  return `
  <header class="page-head"><div><p class="eyebrow">Reference</p><h1>Library</h1>
    <p class="muted">Terms, pages and your saved cards. The search covers all.</p></div>${headTools()}</header>
  <input class="search" id="gl-q" type="search" placeholder="Search terms, pages, saved…" value="${esc(g.q)}" autocomplete="off">
  <div id="lib-seg">${libSeg()}</div>
  ${g.tab === 'terms' ? `<div class="chips">
    ${[{ id: 'all', name: 'All' }, ...decks()].map((d) =>
      `<button class="chip ${g.deck === d.id ? 'on' : ''}" data-action="gl-deck" data-deck="${esc(d.id)}" ${d.color ? `style="--c:${d.color}"` : ''}>${esc(d.name)}</button>`).join('')}
  </div>` : ''}
  <div id="gl-list">${libList()}</div>`;
}
/** Everything that matches the search, per section. Search also matches the translated term. */
function libMatches() {
  const g = state.glossary, q = g.q.trim().toLowerCase();
  const hit = (...parts) => !q || parts.join(' ').toLowerCase().includes(q);
  return {
    // a hit in the term itself (English or German name) ranks above a hit in the explanation
    terms: cardsInDeck(g.deck).filter((c) => hit(c.front, c.back, c.more, c.deTerm, c.de))
      .map((c) => [q && [c.front, c.deTerm, ...(c.accept || [])].join(' ').toLowerCase().includes(q) ? 0 : 1, c])
      .sort((a, b) => a[0] - b[0] || a[1].front.localeCompare(b[1].front)).map(([, c]) => c),
    briefs: Object.entries(state.content.briefs).filter(([, b]) => hit(b.title, b.md)),
    saved: savedItems().filter((x) => hit(feedItemText(x))),
  };
}
function libSeg() {
  const m = libMatches(), cur = state.glossary.tab;
  return `<div class="seg">${LIB_TABS.map(([id, label]) =>
    `<button class="${cur === id ? 'on' : ''}" data-action="lib-tab" data-tab="${id}">${label} <span class="seg-n">${m[id].length}</span></button>`).join('')}</div>`;
}
function libList() {
  const g = state.glossary, m = libMatches();
  if (g.tab === 'saved') {
    if (!m.saved.length) return `<div class="empty">${g.q ? 'No saved card matches.' : 'Nothing saved yet. Tap ♥ on a card in For You to keep it here.'}</div>`;
    return `<div class="list">${m.saved.map((x) => `<button class="row" data-action="open-saved" data-id="${esc(x.id)}">
      <span class="saved-kind" style="--c:${topicColor(x.topic)}">${esc(kindLabel(x))}</span>
      <span class="row-main"><span class="row-title">${esc(feedItemTitle(x))}</span><span class="row-sub">${esc(topicName(x.topic))}</span></span>
      <span class="chev">${ICON.chev}</span></button>`).join('')}</div>`;
  }
  if (g.tab === 'briefs') {
    if (!m.briefs.length) return `<div class="empty">No page matches.</div>`;
    return `<div class="list">${m.briefs.map(([id, b]) => `<a class="row" href="#/brief/${esc(id)}">
      <span class="node ${state.progress.briefsRead[id] ? 'done' : ''}">${state.progress.briefsRead[id] ? ICON.check : ICON.book}</span>
      <span class="row-main"><span class="row-title">${esc(b.title)}</span><span class="row-sub">${b.minutes ? `${b.minutes} min read` : 'Brief'}${state.progress.briefsRead[id] ? ' · read' : ''}</span></span>
      <span class="chev">${ICON.chev}</span></a>`).join('')}</div>`;
  }
  if (!m.terms.length) return `<div class="empty">No term matches.${m.briefs.length ? ' Check the Pages tab above.' : ''}</div>`;
  return termList(m.terms);
}
function termList(list) {
  return `<div class="list">${list.map((c) => {
    const cs = state.progress.cards[c.id];
    const lvl = !cs ? 'new' : cs.box >= MASTERED_BOX ? 'mastered' : 'learning';
    return `<details class="card gl-item"><summary><span class="dot ${lvl}" title="${lvl}"></span>${esc(c.front)}${c.image || c.photo ? `<span class="has-img" title="Has a picture">${ICON.image}</span>` : ''}</summary>
      <p>${esc(c.back)}</p>${c.more ? `<p class="muted">${esc(c.more)}</p>` : ''}
      ${pics(c)}
      ${deBlock(c, false)}
      <span class="deck-pill" style="--c:${deckById(c.deck).color}">${esc(deckById(c.deck).name)}</span></details>`;
  }).join('')}</div>`;
}

// ================================================================ view: Settings (device)
function viewSettings() {
  const s = state.progress.settings;
  const opt = (vals, cur) => vals.map((v) => `<option ${v === cur ? 'selected' : ''}>${v}</option>`).join('');
  return `
  <header class="page-head brief-head">
    <button class="icon-btn" data-action="back" aria-label="Back">${ICON.back}</button>
    <div><h1>Settings</h1><p class="muted small">Stored on this device only</p></div>
  </header>
  <div class="card form-card">
    <label class="field"><span>Daily card goal</span><select data-setting="dailyCards">${opt([10, 15, 20, 30, 50], s.dailyCards)}</select></label>
    <label class="field"><span>New cards per day</span><select data-setting="newPerDay">${opt([5, 10, 15, 20, 30], s.newPerDay)}</select></label>
    <label class="field"><span>${esc(ui().lang?.setting || 'Explanations in my language')}</span><select data-setting="lang">
      ${[['tap', 'On tap (recommended)'], ['auto', 'Open automatically when wrong'], ['off', 'Off (English only)']].map(([v, l]) => `<option value="${v}" ${s.lang === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <label class="field row-field"><span>Sound effects</span><input type="checkbox" data-setting="sound" ${s.sound ? 'checked' : ''}></label>
  </div>
  <h2 class="h2">For You feed</h2>
  <div class="card form-card">
    ${Object.keys(state.progress.feed.less).length ? `<p class="muted small">Showing less of: ${Object.keys(state.progress.feed.less).map((t) => esc(topicName(t))).join(', ')}</p>
      <div class="btn-row"><button class="btn ghost" data-action="reset-less">Show all topics again</button></div>` : '<p class="muted small">All topics are mixed in. Use the eye button on a card to see less of a topic.</p>'}
    <p class="muted small">${state.progress.feed.seen.length} ${state.progress.feed.seen.length === 1 ? 'card' : 'cards'} seen in this round · best combo ${state.progress.feed.bestCombo}</p>
  </div>
  <h2 class="h2">Backup</h2>
  <div class="card form-card">
    <p class="muted small">Quiz progress lives on this device. Copy it to move it to another device.</p>
    <div class="btn-row"><button class="btn ghost" data-action="export-progress">Copy progress</button>
    <button class="btn ghost" data-action="import-progress">Paste progress</button></div>
  </div>
  <h2 class="h2">Danger zone</h2>
  <div class="card form-card">
    <div class="btn-row">
      ${state.dev ? '' : `<button class="btn ghost" data-action="lock">Lock app</button>`}
      <button class="btn ghost danger" data-action="reset-progress">Reset quiz progress</button>
    </div>
  </div>
  ${Object.keys(state.content.photos || {}).length ? `<details class="card gl-item credits"><summary>Photo credits</summary><ul>${Object.entries(state.content.photos).map(([k, ph]) =>
    `<li><b>${esc(k)}</b>: ${esc(ph.artist)}, ${esc(ph.license)}, <a href="${esc(ph.source)}" target="_blank" rel="noopener noreferrer">Wikimedia Commons</a></li>`).join('')}</ul></details>` : ''}
  <p class="muted small center">${cards().length} cards · ${feedItems().length} feed items · ${exercises().length} exercises · ${Object.keys(state.content.briefs).length} pages · ${Object.keys(state.content.images || {}).length + Object.keys(state.content.photos || {}).length} pictures · built ${esc(state.content.builtAt || 'live (dev)')}</p>`;
}

// ================================================================ view: Dev (PC only)
function viewDev() {
  const meta = state.content.roadmap.meta;
  const dc = state.devCards, q = dc.q.trim().toLowerCase();
  const list = cardsInDeck(dc.deck).filter((c) => !q || (c.front + ' ' + c.back).toLowerCase().includes(q));
  return `
  <header class="page-head"><div><p class="eyebrow">PC only</p><h1>Dev</h1>
    <p class="muted">Edit content, then build & publish. <span id="save-state" class="save-state"></span></p></div></header>

  <div class="dev-grid">
  <section class="card form-card">
    <h2>Program</h2>
    <label class="field"><span>Title</span><input data-meta="title" value="${esc(meta.title || '')}"></label>
    <label class="field"><span>Subtitle</span><input data-meta="subtitle" value="${esc(meta.subtitle || '')}"></label>
    <label class="field"><span>Start date (Day 1)</span><input type="date" data-meta="startDate" value="${esc(meta.startDate || '')}"></label>
    <label class="field"><span>Roadmap items per day</span><input type="number" min="1" max="10" data-meta="dailyGoal" value="${esc(meta.dailyGoal || 3)}"></label>
  </section>

  <section class="card form-card">
    <h2>Publish</h2>
    <p class="muted small">Encrypts the content into <code>dist/</code> and pushes it to GitHub Pages (if set up). The password comes from <code>.secret</code>.</p>
    <div class="btn-row">
      <button class="btn ghost" data-action="dev-build">Build</button>
      <button class="btn primary" data-action="dev-publish">Build & publish</button>
    </div>
    <pre class="log" id="dev-log"></pre>
  </section>
  </div>

  <section class="card form-card">
    <div class="section-head"><h2>Flashcards (${cards().length})</h2><button class="btn primary" data-action="add-card">+ Card</button></div>
    <div class="btn-row">
      <select data-devcards="deck"><option value="all">All decks</option>${decks().map((d) => `<option value="${esc(d.id)}" ${dc.deck === d.id ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select>
      <input class="search" data-devcards="q" placeholder="Filter…" value="${esc(dc.q)}">
    </div>
    <table class="dev-table">
      <thead><tr><th>Term</th><th>Answer</th><th>Deck</th><th></th></tr></thead>
      <tbody>${list.map((c) => `<tr>
        <td><b>${esc(c.front)}</b></td><td>${esc(c.back)}</td><td><span class="deck-pill" style="--c:${deckById(c.deck).color}">${esc(deckById(c.deck).name)}</span></td>
        <td class="nowrap"><button class="mini" data-action="edit-card" data-id="${esc(c.id)}">✎</button><button class="mini danger" data-action="delete-card" data-id="${esc(c.id)}">✕</button></td>
      </tr>`).join('')}</tbody>
    </table>
  </section>

  <section class="card form-card">
    <h2>Briefs</h2>
    <p class="muted small">Briefs are Markdown files in <code>content/briefs/</code>. Edit them in VS Code; reload to see changes.</p>
    <ul class="res">${Object.entries(state.content.briefs).map(([id, b]) => `<li><a href="#/brief/${esc(id)}">${ICON.book}<span>${esc(b.title)} <span class="muted">(${esc(id)}.md)</span></span></a></li>`).join('')}</ul>
  </section>`;
}

// ================================================================ modal (dev forms)
let shownModal = null;
// Bottom sheets: drag down to close (from the grip, or anywhere once the sheet is scrolled to the top)
const sheetDrag = { el: null, y0: 0, t0: 0, dy: 0, active: false };
document.addEventListener('touchstart', (e) => {
  const sheet = e.target.closest?.('.sheet');
  if (!sheet || e.touches.length !== 1) return;
  if (!e.target.closest('.sheet-grip') && sheet.scrollTop > 0) return;   // let the sheet scroll its content first
  Object.assign(sheetDrag, { el: sheet, y0: e.touches[0].clientY, t0: Date.now(), dy: 0, active: false });
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  const d = sheetDrag; if (!d.el) return;
  d.dy = e.touches[0].clientY - d.y0;
  if (!d.active) {
    if (d.dy < 6) { if (d.dy < -6) d.el = null; return; }   // upward: normal scrolling
    d.active = true; d.el.classList.add('dragging');
  }
  e.preventDefault();
  d.el.style.transform = `translateY(${Math.max(0, d.dy)}px)`;
}, { passive: false });
document.addEventListener('touchend', () => {
  const d = sheetDrag, el = d.el; sheetDrag.el = null;
  if (!el || !d.active) return;
  el.classList.remove('dragging'); el.classList.add('settle');
  const fast = d.dy / Math.max(1, Date.now() - d.t0) > 0.6;
  if (d.dy > Math.min(140, el.offsetHeight * 0.3) || (fast && d.dy > 40)) {
    el.style.transform = `translateY(${el.offsetHeight + 40}px)`;
    el.parentElement?.classList.add('closing');
    setTimeout(() => actions['close-modal'](), 200);
  } else {
    el.style.transform = '';
    setTimeout(() => el.classList.remove('settle'), 240);
  }
});

function renderModal() {
  const m = state.modal, root = $('#modal-root');
  if (!m) { if (shownModal || !root.querySelector('.levelup')) root.innerHTML = ''; shownModal = null; return; }
  if (m === shownModal && root.firstChild) return;   // already on screen: keep inputs, scroll and animations
  shownModal = m;
  let body = '';
  if (m.kind === 'stats' || m.kind === 'term' || m.kind === 'saved' || m.kind === 'finish') {
    const inner = m.kind === 'stats' ? viewToday() : m.kind === 'term' ? termPopHTML(m.id) : m.kind === 'finish' ? finishPromptHTML(m.id) : savedPopHTML(m.id);
    root.innerHTML = `<div class="modal sheet-modal" data-action="modal-bg"><div class="sheet ${m.kind}-sheet">${inner}</div></div>`;
    return;
  }
  if (m.kind === 'item') {
    const found = m.id ? findItem(m.id) : null;
    const it = found ? found.it : { title: '', type: 'page', minutes: 20, priority: 'core', tags: [], description: '', resources: [], brief: '' };
    const phaseId = found ? found.ph.id : m.phase;
    body = `<form class="modal-card" data-form="item">
      <h2>${found ? 'Edit item' : 'New item'}</h2>
      <label class="field"><span>Title</span><input name="title" required value="${esc(it.title)}"></label>
      <div class="field-row">
        <label class="field"><span>Type</span><select name="type">${Object.entries(TYPES).map(([k, v]) => `<option value="${k}" ${it.type === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
        <label class="field"><span>Minutes</span><input name="minutes" type="number" min="0" value="${esc(it.minutes || '')}"></label>
        <label class="field"><span>Priority</span><select name="priority"><option value="core" ${it.priority !== 'stretch' ? 'selected' : ''}>Core</option><option value="stretch" ${it.priority === 'stretch' ? 'selected' : ''}>Stretch</option></select></label>
      </div>
      <label class="field"><span>Phase</span><select name="phase">${phases().map((p) => `<option value="${p.id}" ${p.id === phaseId ? 'selected' : ''}>${esc(p.title)}</option>`).join('')}</select></label>
      <label class="field"><span>Tags (comma separated)</span><input name="tags" value="${esc((it.tags || []).join(', '))}"></label>
      <label class="field"><span>Brief</span><select name="brief"><option value="">(none)</option>${Object.entries(state.content.briefs).map(([id, b]) => `<option value="${esc(id)}" ${it.brief === id ? 'selected' : ''}>${esc(b.title)}</option>`).join('')}</select></label>
      <div class="field-row two">
        <label class="field"><span>Exercise id (exercise / reflect)</span><input name="exercise" list="ex-ids" value="${esc(it.exercise || '')}"></label>
        <label class="field"><span>Drill id</span><input name="drill" value="${esc(it.drill || '')}"></label>
      </div>
      <datalist id="ex-ids">${exercises().map((x) => `<option value="${esc(x.id)}">${esc(x.title)}</option>`).join('')}</datalist>
      <div class="field-row">
        <label class="field"><span>Quiz deck(s), comma separated</span><input name="deck" value="${esc([].concat(it.deck || []).join(', '))}"></label>
        <label class="field"><span>Feed topic</span><input name="topic" value="${esc(it.topic || '')}"></label>
        <label class="field"><span>Feed count</span><input name="count" type="number" min="1" value="${esc(it.count || '')}"></label>
      </div>
      <label class="field"><span>Description</span><textarea name="description" rows="4">${esc(it.description)}</textarea></label>
      <label class="field"><span>Description in my language</span><textarea name="descriptionDe" rows="3">${esc(it.descriptionDe || '')}</textarea></label>
      <label class="field"><span>Sources / read more: one per line, "Label | https://…"</span><textarea name="resources" rows="4">${esc((it.resources || []).map((r) => `${r.label} | ${r.url}`).join('\n'))}</textarea></label>
      <div class="btn-row end"><button type="button" class="btn ghost" data-action="close-modal">Cancel</button><button class="btn primary">Save</button></div>
    </form>`;
  } else if (m.kind === 'card') {
    const c = m.id ? cardById(m.id) : { deck: state.devCards.deck !== 'all' ? state.devCards.deck : decks()[0].id, front: '', back: '', more: '' };
    body = `<form class="modal-card" data-form="card">
      <h2>${m.id ? 'Edit card' : 'New card'}</h2>
      <label class="field"><span>Deck</span><select name="deck">${decks().map((d) => `<option value="${esc(d.id)}" ${c.deck === d.id ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select></label>
      <label class="field"><span>Front (term / question)</span><input name="front" required value="${esc(c.front)}"></label>
      <label class="field"><span>Back (short answer, 1–2 sentences)</span><textarea name="back" rows="3" required>${esc(c.back)}</textarea></label>
      <label class="field"><span>More (optional detail / example)</span><textarea name="more" rows="3">${esc(c.more || '')}</textarea></label>
      <label class="field"><span>Explanation in my language (shown on demand)</span><textarea name="de" rows="2">${esc(c.de || '')}</textarea></label>
      <div class="field-row two">
        <label class="field"><span>Term in my language (enables Vocab mode)</span><input name="deTerm" value="${esc(c.deTerm || '')}"></label>
        <label class="field"><span>Also accept (comma separated)</span><input name="accept" value="${esc((c.accept || []).join(', '))}"></label>
      </div>
      <div class="field-row two">
        <label class="field"><span>Illustration (content/images)</span><select name="image"><option value="">(none)</option>${Object.keys(state.content.images || {}).map((k) => `<option ${c.image === k ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></label>
        <label class="field"><span>Photo (content/photos)</span><select name="photo"><option value="">(none)</option>${Object.keys(state.content.photos || {}).map((k) => `<option ${c.photo === k ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></label>
      </div>
      <label class="check left"><input type="checkbox" name="noType" ${c.noType ? 'checked' : ''}> Not suitable for "Type it" (answer is not a single term)</label>
      <div class="btn-row end"><button type="button" class="btn ghost" data-action="close-modal">Cancel</button><button class="btn primary">Save</button></div>
    </form>`;
  }
  root.innerHTML = `<div class="modal" data-action="modal-bg">${body}</div>`;
}

// ================================================================ dev: saving to the local API
let saveTimers = {};
function devSave(kind) {
  if (!state.dev) return;
  clearTimeout(saveTimers[kind]);
  const el = $('#save-state'); if (el) el.textContent = 'Saving…';
  saveTimers[kind] = setTimeout(async () => {
    const body = kind === 'roadmap' ? state.content.roadmap : state.content.cards;
    if (kind === 'cards') termIndex = null;
    try {
      const r = await fetch('/api/' + kind, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(await r.text());
      const s = $('#save-state'); if (s) s.textContent = 'Saved ✓';
    } catch (e) { toast('Save failed: ' + e.message, 'bad'); }
  }, 250);
}
async function devRun(endpoint) {
  const log = $('#dev-log');
  log.textContent = 'Running…';
  try {
    const r = await fetch('/api/' + endpoint, { method: 'POST' });
    const j = await r.json();
    log.textContent = j.log || JSON.stringify(j, null, 2);
    if (j.ok) { toast(endpoint === 'publish' ? 'Published 🚀' : 'Build ready', 'good'); if (endpoint === 'publish') confetti(); }
    else toast('Failed. See log.', 'bad');
  } catch (e) { log.textContent = String(e); }
}

// ================================================================ actions (event delegation)
const actions = {
  back: () => (history.length > 1 ? history.back() : go('feed')),
  'open-item': (el) => {
    const f = findItem(el.dataset.id); if (!f) return;
    const it = f.it;
    state.modal = null; renderModal();
    if (['page', 'brief'].includes(it.type) && it.brief && state.content.briefs[it.brief]) return go('brief/' + it.brief);
    if (['exercise', 'reflect'].includes(it.type) && exerciseById(it.exercise)) return go('ex/' + it.exercise);
    if (it.type === 'drill' && (state.content.drills || []).some((d) => d.id === it.drill)) return go('drill/' + it.drill);
    state.openItem = it.id; state.collapsed.delete(f.ph.id);
    if (state.route.name === 'roadmap') render(); else go('roadmap');
    setTimeout(() => document.getElementById('it-' + it.id)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 80);
  },
  'open-res': (el) => { localStorage.setItem(PENDING_KEY, JSON.stringify({ id: el.dataset.id, at: Date.now() })); },
  'finish-yes': (el) => {
    const f = findItem(el.dataset.id);
    localStorage.removeItem(PENDING_KEY);
    state.modal = null; shownModal = null; $('#modal-root').innerHTML = '';
    if (f && completeItem(f.it)) render();
  },
  'finish-later': () => { localStorage.removeItem(PENDING_KEY); actions['close-modal'](); },
  'item-mark': (el) => { const f = findItem(el.dataset.id); if (f && completeItem(f.it, { anchor: el })) render(); },
  'item-undo': (el) => { const f = findItem(el.dataset.id); if (f) { uncompleteItem(f.it); render(); } },
  'item-quiz': (el) => {
    const f = findItem(el.dataset.id); if (!f) return;
    startSession(f.it.mode || 'mcq', f.it.deck, true);
    if (state.session) state.session.itemId = f.it.id;
  },
  'item-feed': (el) => { const f = findItem(el.dataset.id); if (f) setFeedFocus(f.it.topic); },
  'toggle-de': () => { state.deOn = !state.deOn; render(); },
  'open-stats': () => { state.modal = { kind: 'stats' }; renderModal(); },
  'term-pop': (el, e) => { e.stopPropagation(); state.modal = { kind: 'term', id: el.dataset.card }; renderModal(); },
  'open-saved': (el) => { state.modal = { kind: 'saved', id: el.dataset.id }; renderModal(); },
  'reset-less': () => { state.progress.feed.less = {}; saveProgress(); resetFeedQueue(); render(); toast('All topics are back in your feed', 'good'); },
  'toggle-item': (el) => { state.openItem = state.openItem === el.dataset.id ? null : el.dataset.id; render(); },
  'toggle-phase': (el) => { const id = el.dataset.phase; state.collapsed.has(id) ? state.collapsed.delete(id) : state.collapsed.add(id); render(); },
  'rm-filter': (el) => { state.roadmapFilter = el.dataset.f; render(); },

  // ---- roadmap editing (dev)
  'item-done': (el) => {
    const f = findItem(el.dataset.id); if (!f) return;
    const it = f.it;
    it.done = !isDone(it); it.doneAt = it.done ? todayStr() : null;
    if (it.done) it.skipped = false; else delete state.progress.done[it.id];
    state.progress.seenDone = state.progress.seenDone || [];
    if (it.done) {
      state.progress.seenDone.push(it.id);
      const r = el.getBoundingClientRect();
      confetti({ x: r.left + r.width / 2, y: r.top + r.height / 2, count: 60, power: 7 });
      sfx('done'); toast(`+${ROADMAP_XP} XP · ${it.title}`, 'good');
    }
    saveProgress(); devSave('roadmap'); render(); checkLevelUp();
  },
  'item-skip': (el) => { const f = findItem(el.dataset.id); f.it.skipped = !f.it.skipped; if (f.it.skipped) { f.it.done = false; f.it.doneAt = null; } devSave('roadmap'); render(); },
  'delete-item': (el) => {
    const f = findItem(el.dataset.id);
    if (!confirm(`Delete "${f.it.title}"? (Use ⤼ skip to keep it but take it out of the plan.)`)) return;
    f.ph.items.splice(f.ph.items.indexOf(f.it), 1); devSave('roadmap'); render();
  },
  'move-item': (el) => {
    const f = findItem(el.dataset.id), arr = f.ph.items, i = arr.indexOf(f.it), j = i + Number(el.dataset.dir);
    if (j >= 0 && j < arr.length) { [arr[i], arr[j]] = [arr[j], arr[i]]; devSave('roadmap'); render(); }
  },
  'edit-item': (el) => { state.modal = { kind: 'item', id: el.dataset.id }; renderModal(); },
  'add-item': (el) => { state.modal = { kind: 'item', phase: el.dataset.phase }; renderModal(); },
  'add-phase': () => {
    const title = prompt('Phase title'); if (!title) return;
    phases().push({ id: uid('ph'), title, subtitle: '', items: [] }); devSave('roadmap'); render();
  },
  'edit-phase': (el) => {
    const ph = phases().find((p) => p.id === el.dataset.phase);
    const title = prompt('Phase title', ph.title); if (title === null) return;
    const sub = prompt('Subtitle', ph.subtitle || ''); ph.title = title; ph.subtitle = sub || ''; devSave('roadmap'); render();
  },
  'move-phase': (el) => {
    const arr = phases(), i = arr.findIndex((p) => p.id === el.dataset.phase), j = i + Number(el.dataset.dir);
    if (j >= 0 && j < arr.length) { [arr[i], arr[j]] = [arr[j], arr[i]]; devSave('roadmap'); render(); }
  },
  'delete-phase': (el) => {
    const arr = phases(), i = arr.findIndex((p) => p.id === el.dataset.phase);
    if (!confirm(`Delete phase "${arr[i].title}" and its ${arr[i].items.length} items?`)) return;
    arr.splice(i, 1); devSave('roadmap'); render();
  },
  'close-modal': () => { state.modal = null; shownModal = null; $('#modal-root').innerHTML = ''; },
  'modal-bg': (el, e) => { if (e.target === el) actions['close-modal'](); },

  // ---- cards editing (dev)
  'add-card': () => { state.modal = { kind: 'card' }; renderModal(); },
  'edit-card': (el) => { state.modal = { kind: 'card', id: el.dataset.id }; renderModal(); },
  'delete-card': (el) => {
    const c = cardById(el.dataset.id); if (!confirm(`Delete card "${c.front}"?`)) return;
    cards().splice(cards().indexOf(c), 1); devSave('cards'); render();
  },
  'dev-build': () => devRun('build'),
  'dev-publish': () => devRun('publish'),

  // ---- briefs
  'brief-read': (el) => markBriefRead(el.dataset.id, el),

  // ---- quiz
  'quick-review': () => { state.modal = null; shownModal = null; $('#modal-root').innerHTML = ''; state.quizSetup.mode = 'flash'; state.quizSetup.deck = 'all'; startSession('flash', 'all', true); },
  'set-mode': (el) => { state.quizSetup.mode = el.dataset.mode; render(); },
  'set-deck': (el) => { state.quizSetup.deck = el.dataset.deck; render(); },
  'start-quiz': () => startSession(state.quizSetup.mode, state.quizSetup.deck, true),
  flip: (el, e) => {
    if (e.target.closest('details')) return;   // tapping the translation must not flip the card
    const s = state.session; if (!s || s.mode !== 'flash') return;
    s.flipped = !s.flipped;
    el.classList.toggle('flipped', s.flipped);
    $('#grade-row')?.classList.toggle('show', s.flipped);
    sfx('flip');
  },
  grade: (el) => {
    const s = state.session, c = currentCard(), q = Number(el.dataset.q);
    gradeCard(c.id, q); s.total++;
    let xp;
    if (q > 0) { s.correct++; s.combo++; s.maxCombo = Math.max(s.maxCombo, s.combo); xp = 10 + 2 * Math.min(s.combo - 1, 5); sfx('correct'); }
    else { s.combo = 0; s.missed.push(c.id); xp = 2; requeue(s, c.id); sfx('wrong'); }
    s.xp += xp; addXP(xp); saveProgress();
    floatXP(el, xp); comboPop(s);
    nextQuestion();
  },
  mcq: (el) => {
    const s = state.session; if (!s || s.answered) return;
    const c = currentCard(), ok = el.dataset.id === c.id;
    s.answered = { choice: el.dataset.id, ok }; s.total++;
    let xp = 0;
    if (ok) { s.correct++; s.combo++; s.maxCombo = Math.max(s.maxCombo, s.combo); xp = s.mode === 'speed' ? 5 + Math.min(s.combo - 1, 5) : 10 + 2 * Math.min(s.combo - 1, 5); sfx('correct'); }
    else { s.combo = 0; s.missed.push(c.id); sfx('wrong'); }
    if (s.mode !== 'speed') { gradeCard(c.id, ok ? 1 : 0); if (!ok) requeue(s, c.id); }
    if (xp) { s.xp += xp; addXP(xp); }
    saveProgress();
    const idx = s.idx;
    render();
    const btn = $(`.opt[data-id="${CSS.escape(el.dataset.id)}"]`);
    if (xp && btn) floatXP(btn, xp);
    comboPop(s);
    if (ok || s.mode === 'speed') setTimeout(() => { if (state.session === s && s.idx === idx && !s.done) nextQuestion(); }, ok ? (s.mode === 'speed' ? 280 : 650) : 900);
  },
  next: () => nextQuestion(),
  'drill-check': (el) => {
    const id = el.dataset.id, d = state.content.drills.find((x) => x.id === id);
    const text = $('#drill-text').value;
    if (wordCount(text) < 5) return toast('Write your answer first');
    const res = analyzeDrill(d, text);
    state.drillResult[id] = res;
    const today = todayStr(), p = state.progress.drills[id] || { best: 0, attempts: 0 };
    const firstToday = p.date !== today;
    Object.assign(p, { last: text, best: Math.max(p.best, res.score), date: today, attempts: p.attempts + 1 });
    state.progress.drills[id] = p;
    delete state.drillDraft[id];
    if (firstToday) { const xp = Math.round(10 + 20 * res.score); addXP(xp); dayStats(); toast(`+${xp} XP · drill done`, 'good'); }
    saveProgress(); render();
    completeWhere((it) => it.type === 'drill' && it.drill === id);
    sfx(res.score >= 0.8 ? 'level' : 'done');
    if (res.score >= 0.8) confetti({ count: 120 });
    setTimeout(() => $('.drill-feedback')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
    checkLevelUp();
  },
  'typed-skip': () => evaluateTyped(''),
  // Pictures: tap opens a full-screen view (rotate the phone for an even bigger one)
  'zoom-fig': (el, e) => {
    if (e.target.closest('a, .gl-term')) return;
    const box = document.createElement('div');
    box.className = 'lightbox'; box.dataset.action = 'close-lightbox';
    const meta = el.dataset.img ? state.content.images?.[el.dataset.img] : null;
    const L = ui().lang || {};
    const cap = meta && (meta.title || meta.howToRead) ? `<div class="lightbox-cap" data-stop="1">
        ${meta.title ? `<h3>${esc(meta.title)}</h3>` : ''}
        ${meta.howToRead ? `<p class="prompt-label">How to read this</p><p>${inlineMd(meta.howToRead)}</p>` : ''}
        ${meta.howToReadDe && state.progress.settings.lang !== 'off' ? `<details class="de"><summary>${langFlag()} ${esc(L.deBlock || 'Auf Deutsch')}</summary><p>${inlineMd(meta.howToReadDe)}</p></details>` : ''}
      </div>` : '';
    box.innerHTML = `<div class="lightbox-pic">${el.querySelector('svg, img').outerHTML}</div>${cap}<div class="lightbox-hint">Tap the picture to close · turn your phone for a bigger view</div>`;
    document.body.appendChild(box);
  },
  'close-lightbox': (el, e) => { if (e.target.closest('[data-stop]')) return; el.remove(); },
  'copy-code': async (el) => {
    const code = el.parentElement.querySelector('code');
    try { await navigator.clipboard.writeText(code.textContent); } catch {
      const r = document.createRange(); r.selectNodeContents(code);
      getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand('copy');
    }
    el.textContent = 'Copied ✓'; setTimeout(() => { el.textContent = 'Copy'; }, 1500);
  },
  quit: () => { const s = state.session; if (s.total > 0) finishSession(); else { stopSpeedTimer(); state.session = null; } render(); },
  again: () => { const s = state.session; startSession(s.mode, s.deck, false); },
  'close-session': () => { state.session = null; render(); },

  // ---- glossary
  'gl-deck': (el) => { state.glossary.deck = el.dataset.deck; render(); },
  'lib-tab': (el) => { state.glossary.tab = el.dataset.tab; render(); },

  // ---- settings
  'export-progress': async () => {
    const txt = JSON.stringify(state.progress);
    try { await navigator.clipboard.writeText(txt); toast('Progress copied to clipboard', 'good'); }
    catch { prompt('Copy this text:', txt); }
  },
  'import-progress': () => {
    const txt = prompt('Paste progress text:'); if (!txt) return;
    try { const p = JSON.parse(txt); if (p.v !== 1) throw 0; localStorage.setItem(progressKey(), txt); state.progress = loadProgress(); toast('Progress imported', 'good'); render(); }
    catch { toast('That does not look like progress data', 'bad'); }
  },
  'reset-progress': () => {
    if (!confirm('Reset all quiz progress, XP and streak on this device?')) return;
    localStorage.removeItem(progressKey()); state.progress = loadProgress(); state.progress.seenDone = []; saveProgress(); render();
  },
  lock: () => { localStorage.removeItem(KEY_KEY); localStorage.removeItem(USER_KEY); location.reload(); },
};
document.addEventListener('click', (e) => {
  let el = e.target.closest('[data-action]');
  if (!el) return;
  // a linked term inside an answer button: the tap answers (the term stays tappable elsewhere)
  if (el.dataset.action === 'term-pop') {
    const host = el.parentElement?.closest('[data-action]');
    if (host && host.tagName === 'BUTTON' && !host.disabled) el = host;
  }
  const fn = actions[el.dataset.action];
  if (fn) { if (el.tagName === 'BUTTON') e.preventDefault(); fn(el, e); }
});
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'gl-q') { state.glossary.q = t.value; $('#lib-seg').innerHTML = libSeg(); $('#gl-list').innerHTML = libList(); }
  if (t.id === 'drill-text') { state.drillDraft[t.dataset.drill] = t.value; $('#drill-words').textContent = `${wordCount(t.value)} words`; }
  if (t.dataset.devcards === 'q') {
    state.devCards.q = t.value;
    const pos = t.selectionStart; render(); const n = $('[data-devcards="q"]'); n.focus(); n.setSelectionRange(pos, pos);
  }
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.setting) {
    const k = t.dataset.setting;
    state.progress.settings[k] = t.type === 'checkbox' ? t.checked : (isNaN(Number(t.value)) ? t.value : Number(t.value));
    saveProgress();
  }
  if (t.dataset.meta) {
    const k = t.dataset.meta;
    state.content.roadmap.meta[k] = k === 'dailyGoal' ? Number(t.value) : t.value;
    devSave('roadmap');
  }
  if (t.dataset.devcards === 'deck') { state.devCards.deck = t.value; render(); }
});
document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(form));
  if (form.dataset.form === 'typed') return submitTyped();
  if (form.dataset.form === 'ex-step') return exSubmitStep(fd);
  if (form.dataset.form === 'item') saveItemForm(fd);
  if (form.dataset.form === 'card') saveCardForm(fd);
  state.modal = null; render();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.modal) actions['close-modal']();
  // Keyboard shortcuts in a quiz session (desktop): space = flip, 1/2/3 = grade or pick
  const s = state.session;
  if (!s || s.done || state.route.name !== 'quiz' || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
  if (s.mode === 'flash') {
    if (e.key === ' ') { e.preventDefault(); $('.flip-card')?.click(); }
    if (s.flipped && ['1', '2', '3'].includes(e.key)) $(`.grade[data-q="${Number(e.key) - 1}"]`)?.click();
  } else if (['1', '2', '3', '4'].includes(e.key)) $$('.opt')[Number(e.key) - 1]?.click();
  else if (e.key === 'Enter') $('[data-action="next"]')?.click();
});

function saveItemForm(fd) {
  const resources = fd.resources.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [a, b] = l.includes('|') ? l.split('|').map((x) => x.trim()) : ['', l];
    return { label: a || b, url: b };
  });
  const data = {
    title: fd.title.trim(), type: fd.type, minutes: Number(fd.minutes) || 0, priority: fd.priority,
    tags: fd.tags.split(',').map((t) => t.trim()).filter(Boolean), brief: fd.brief || '',
    description: fd.description.trim(), resources,
  };
  // optional fields: only stored when filled in
  const deckList = fd.deck.split(',').map((x) => x.trim()).filter(Boolean);
  const extra = { exercise: fd.exercise.trim(), drill: fd.drill.trim(), topic: fd.topic.trim(), count: Number(fd.count) || 0,
    deck: deckList.length > 1 ? deckList : deckList[0] || '', descriptionDe: fd.descriptionDe.trim() };
  const target = phases().find((p) => p.id === fd.phase);
  const m = state.modal;
  const applyExtra = (it) => { for (const [k, v] of Object.entries(extra)) { if (v) it[k] = v; else delete it[k]; } };
  if (m.id) {
    const f = findItem(m.id);
    Object.assign(f.it, data); applyExtra(f.it);
    if (f.ph !== target) { f.ph.items.splice(f.ph.items.indexOf(f.it), 1); target.items.push(f.it); }
  } else {
    const it = { id: uid('it'), ...data, done: false, doneAt: null, skipped: false }; applyExtra(it);
    target.items.push(it);
  }
  devSave('roadmap');
}
function saveCardForm(fd) {
  const m = state.modal;
  const data = { deck: fd.deck, front: fd.front.trim(), back: fd.back.trim() };
  if (fd.more.trim()) data.more = fd.more.trim();
  if (fd.de.trim()) data.de = fd.de.trim();
  if (fd.deTerm.trim()) data.deTerm = fd.deTerm.trim();
  const accept = fd.accept.split(',').map((x) => x.trim()).filter(Boolean);
  if (accept.length) data.accept = accept;
  if (fd.noType) data.noType = true;
  if (fd.image) data.image = fd.image;
  if (fd.photo) data.photo = fd.photo;
  if (m.id) { const c = cardById(m.id); for (const k of ['more', 'de', 'deTerm', 'accept', 'noType', 'image', 'photo']) delete c[k]; Object.assign(c, data); }
  else cards().unshift({ id: uid('c'), ...data });
  devSave('cards');
}

// ================================================================ quiz session engine
let speedTimer = null;
function startSession(mode, deck, navigate) {
  stopSpeedTimer();
  const base = { mode, deck, idx: 0, correct: 0, total: 0, combo: 0, maxCombo: 0, xp: 0, missed: [], requeued: {}, reviewsBefore: dayStats().reviews };
  if (mode === 'speed') {
    const pool = shuffle(cardsInDeck(deck).map((c) => c.id));  // speed round uses all cards
    if (pool.length < 4) return toast('Need at least 4 cards for a speed round', 'bad');
    state.session = { ...base, queue: pool, endsAt: Date.now() + SPEED_SECONDS * 1000 };
    speedTimer = setInterval(tickSpeed, 100);
  } else {
    const pred = modeFilter(mode);
    let queue = buildQueue(deck, SESSION_SIZE, pred);
    if (!queue.length) { // nothing due: free practice with the weakest cards
      queue = cardsInDeck(deck).filter(pred).map((c) => c.id)
        .sort((a, b) => (state.progress.cards[a]?.box ?? 0) - (state.progress.cards[b]?.box ?? 0) || Math.random() - 0.5)
        .slice(0, 10);
      toast('Nothing due. Practising your weakest cards.');
    }
    if (!queue.length) return toast('No cards in this deck', 'bad');
    state.session = { ...base, queue };
  }
  prepareQuestion();
  if (navigate && state.route.name !== 'quiz') go('quiz'); else render();
}
function prepareQuestion() {
  const s = state.session;
  s.flipped = false; s.answered = null;
  if (s.mode !== 'flash') {
    const c = currentCard();
    let pool = cardsInDeck(c.deck).filter((x) => x.id !== c.id && x.back !== c.back);
    if (pool.length < 3) pool = cards().filter((x) => x.id !== c.id && x.back !== c.back);
    s.options = shuffle([c, ...shuffle(pool).slice(0, 3)]).map((x) => ({ id: x.id, text: x.back }));
  }
}
function requeue(s, id) {
  if ((s.requeued[id] || 0) < 2) { s.requeued[id] = (s.requeued[id] || 0) + 1; s.queue.push(id); }
}
// ---- typed answers: tolerant matching (case, punctuation, articles, small typos)
function normAnswer(s) {
  return String(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\b(the|a|an|to)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
function answerVariants(c) {
  const v = new Set([c.front, ...(c.accept || [])]);
  const m = c.front.match(/^(.*?)\s*\(([^)]+)\)\s*$/);   // "Earned value (EV)" accepts both parts
  if (m) { v.add(m[1]); v.add(m[2]); }
  return [...v].map(normAnswer).filter(Boolean);
}
function levenshtein(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length];
}
function checkAnswer(input, c) {
  const a = normAnswer(input);
  if (!a) return 'wrong';
  let almost = false;
  for (const v of answerVariants(c)) {
    if (a === v) return 'correct';
    const tol = v.length <= 5 ? 0 : v.length <= 10 ? 1 : 2;   // acronyms & tcodes must be exact
    if (levenshtein(a, v) <= tol) almost = true;
  }
  return almost ? 'almost' : 'wrong';
}
function evaluateTyped(input) {
  const s = state.session; if (!s || s.done || s.answered) return;
  const c = currentCard(), result = input.trim() ? checkAnswer(input, c) : 'wrong';
  s.answered = { result, input }; s.total++;
  let xp = 0;
  if (result !== 'wrong') {
    s.correct++; s.combo++; s.maxCombo = Math.max(s.maxCombo, s.combo);
    xp = (result === 'correct' ? 14 : 10) + 2 * Math.min(s.combo - 1, 5);
    gradeCard(c.id, 1); sfx('correct');
  } else {
    s.combo = 0; s.missed.push(c.id); gradeCard(c.id, 0); requeue(s, c.id); sfx('wrong');
  }
  if (xp) { s.xp += xp; addXP(xp); }
  saveProgress(); render();
  const inp = $('#typed'); if (inp) { inp.focus({ preventScroll: true }); if (xp) floatXP(inp, xp); }
  comboPop(s);
}
function submitTyped() {
  const s = state.session; if (!s || s.done) return;
  if (s.answered) { nextQuestion(); $('#typed')?.focus({ preventScroll: true }); return; }
  const v = $('#typed').value;
  if (v.trim()) evaluateTyped(v);
}
function nextQuestion() {
  const s = state.session; if (!s || s.done) return;
  s.idx++;
  if (s.mode === 'speed') { if (s.idx >= s.queue.length) s.queue.push(...shuffle(s.queue.slice(0, s.queue.length))); }
  else if (s.idx >= s.queue.length) { finishSession(); render(); return; }
  prepareQuestion(); render();
}
function tickSpeed() {
  const s = state.session;
  if (!s || s.mode !== 'speed' || s.done) return stopSpeedTimer();
  const left = s.endsAt - Date.now();
  const bar = $('#speed-bar'), t = $('#speed-time');
  if (bar) bar.style.setProperty('--w', `${clamp(left / (SPEED_SECONDS * 1000), 0, 1) * 100}%`);
  if (t) { t.textContent = `${Math.max(0, Math.ceil(left / 1000))}s`; t.classList.toggle('urgent', left < 10000); }
  if (left <= 0) { finishSession(); if (state.route.name === 'quiz') render(); }
}
function stopSpeedTimer() { clearInterval(speedTimer); speedTimer = null; }
function finishSession() {
  const s = state.session; if (!s || s.done) return;
  s.done = true; stopSpeedTimer();
  const p = state.progress;
  if (s.mode === 'speed' && s.correct > p.speedBest) { s.newBest = p.speedBest > 0 || s.correct > 0; p.speedBest = s.correct; }
  // A real session (not quit after one card) completes roadmap "quiz" items for that deck
  if (s.total >= Math.min(5, s.queue.length)) {
    p.quizDone[deckKey(s.deck)] = todayStr();
    setTimeout(() => completeWhere((it) => it.type === 'quiz' && it.deck && (it.id === s.itemId || deckKey(it.deck) === deckKey(s.deck))), 600);
  }
  saveProgress();
  const goal = p.settings.dailyCards, after = dayStats().reviews;
  const acc = s.total ? s.correct / s.total : 0;
  setTimeout(() => {
    if (s.reviewsBefore < goal && after >= goal) { confetti({ count: 140 }); sfx('level'); toast('Daily goal reached! 🎯', 'good'); }
    else if ((acc >= 0.8 && s.total >= 5) || s.newBest) { confetti({ count: 100 }); sfx('done'); }
    checkLevelUp();
  }, 250);
}

// ================================================================ effects: confetti, toasts, sound
const fx = { canvas: null, ctx: null, parts: [], raf: 0 };
const FX_COLORS = ['#3ddbb0', '#7c8cff', '#ffb547', '#e8ecf6', '#2ec4b6', '#b18cff'];
function confetti({ x = innerWidth / 2, y = innerHeight * 0.35, count = 90, power = 10 } = {}) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) count = Math.round(count / 4);
  if (!fx.canvas) {
    fx.canvas = document.createElement('canvas'); fx.canvas.className = 'fx-canvas';
    document.body.appendChild(fx.canvas); fx.ctx = fx.canvas.getContext('2d');
  }
  const dpr = devicePixelRatio || 1;
  fx.canvas.width = innerWidth * dpr; fx.canvas.height = innerHeight * dpr;
  fx.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (let i = 0; i < count; i++) {
    const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.6;
    const v = power * (0.45 + Math.random() * 0.8);
    const r = 4 + Math.random() * 7;
    // each particle is an irregular triangle "shard" (low-poly confetti)
    const pts = [0, 1, 2].map((k) => { const ang = k * 2.1 + Math.random() * 0.8; return [Math.cos(ang) * r, Math.sin(ang) * r]; });
    fx.parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.3,
      pts, color: FX_COLORS[i % FX_COLORS.length], life: 1, decay: 0.006 + Math.random() * 0.008 });
  }
  if (!fx.raf) fx.raf = requestAnimationFrame(fxLoop);
}
function fxLoop() {
  const { ctx, parts } = fx;
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    p.vy += 0.22; p.vx *= 0.985; p.vy *= 0.985; p.x += p.vx; p.y += p.vy; p.rot += p.vr; p.life -= p.decay;
    if (p.life <= 0 || p.y > innerHeight + 40) { parts.splice(i, 1); continue; }
    ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
    ctx.globalAlpha = clamp(p.life * 1.4, 0, 1); ctx.fillStyle = p.color;
    ctx.beginPath(); ctx.moveTo(...p.pts[0]); ctx.lineTo(...p.pts[1]); ctx.lineTo(...p.pts[2]); ctx.closePath(); ctx.fill();
    ctx.restore();
  }
  fx.raf = parts.length ? requestAnimationFrame(fxLoop) : 0;
  if (!parts.length) ctx.clearRect(0, 0, innerWidth, innerHeight);
}
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`; el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.classList.add('out'), 2600);
  setTimeout(() => el.remove(), 3000);
}
function floatXP(anchor, xp) {
  const r = anchor.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'float-xp'; el.textContent = `+${xp} XP`;
  el.style.left = `${r.left + r.width / 2}px`; el.style.top = `${r.top}px`;
  document.body.appendChild(el); setTimeout(() => el.remove(), 900);
}
function comboPop(s) {
  if (s.combo >= 3 && [3, 5, 10, 15, 20].includes(s.combo)) {
    const el = document.createElement('div');
    el.className = 'combo-pop'; el.textContent = `${s.combo}× combo!`;
    document.body.appendChild(el); setTimeout(() => el.remove(), 1100);
    if (s.combo >= 5) confetti({ count: 30 + s.combo * 2, power: 8 });
  }
}
function showLevelUp(index, evolved = false) {
  const LV = levels();
  const [, name] = LV[index];
  const st = logoStage(index);
  state.modal = null; shownModal = null;
  $('#modal-root').innerHTML = `<div class="modal levelup" data-action="modal-bg"><div class="modal-card center">
    <div class="levelup-gem ${evolved ? 'evolve' : ''}">${logoHTML(evolved ? 170 : 120, { big: true, stage: logoStageIndex(index) })}</div>
    ${evolved && st ? `<p class="eyebrow evolved">Evolved!</p><h2>${esc(st.name || '')}</h2>
      ${st.caption ? `<p class="muted small">${esc(st.caption)}</p>` : ''}
      ${st.nameDe && state.progress.settings.lang !== 'off' ? `<p class="de-twin small">${langFlag()} ${esc(st.nameDe)}</p>` : ''}` : ''}
    <p class="eyebrow">Level up · ${index + 1}</p><h1>${esc(name)}</h1>
    <p class="muted">${index + 1 < LV.length ? `Next: ${esc(LV[index + 1][1])} at ${LV[index + 1][0]} XP` : 'You made it to the top.'}</p>
    <button class="btn primary wide" data-action="close-modal">Continue</button></div></div>`;
  confetti({ count: evolved ? 220 : 160, power: 12 }); sfx('level');
  if (evolved) setTimeout(() => confetti({ count: 120, power: 9, y: innerHeight * 0.3 }), 500);
}
let audioCtx = null;
function sfx(kind) {
  if (!state.progress?.settings.sound) return;
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const seq = { correct: [880, 1318], wrong: [196, 165], done: [659, 880, 1318], level: [523, 659, 784, 1047, 1318], flip: [1400] }[kind] || [];
    const t0 = audioCtx.currentTime, step = kind === 'flip' ? 0 : 0.075, vol = kind === 'flip' ? 0.025 : 0.08;
    seq.forEach((f, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = t0 + i * step;
      o.type = kind === 'wrong' ? 'triangle' : 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + (kind === 'flip' ? 0.06 : 0.28));
      o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.32);
    });
  } catch { /* audio not available */ }
}

// ================================================================ visuals: low-poly background & gem
function renderBackground() {
  const W = 1000, H = 1800, cols = 7, rows = 13, rnd = seeded(7);
  const pts = [];
  for (let r = 0; r <= rows; r++) {
    pts.push([]);
    for (let c = 0; c <= cols; c++) {
      const jx = c === 0 || c === cols ? 0 : (rnd() - 0.5) * (W / cols) * 0.7;
      const jy = r === 0 || r === rows ? 0 : (rnd() - 0.5) * (H / rows) * 0.7;
      pts[r].push([c * W / cols + jx, r * H / rows + jy]);
    }
  }
  let polys = '';
  const shade = (y, k) => {
    const t = y / H, l = 8 + (1 - t) * 8 + k * 4.5;       // lighter at the top, random facet shading
    return `hsl(${228 + k * 6} 45% ${l.toFixed(1)}%)`;
  };
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const a = pts[r][c], b = pts[r][c + 1], d = pts[r + 1][c], e = pts[r + 1][c + 1];
    const tris = (r + c) % 2 ? [[a, b, e], [a, e, d]] : [[a, b, d], [b, e, d]];
    for (const t of tris) {
      const cy = (t[0][1] + t[1][1] + t[2][1]) / 3;
      polys += `<polygon points="${t.map((p) => p.map((v) => v.toFixed(0)).join(',')).join(' ')}" fill="${shade(cy, rnd())}"/>`;
    }
  }
  $('#bg').innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice">${polys}</svg><div class="bg-glow"></div>`;
}
function gemSVG(size) {
  // A faceted crystal: each facet a flat-shaded triangle
  const f = [
    ['50,6 20,30 50,30', '#5af0c8'], ['50,6 50,30 80,30', '#2ec4b6'],
    ['20,30 50,30 50,94', '#7c8cff'], ['50,30 80,30 50,94', '#5563d9'],
    ['20,30 6,30 50,94', '#4a56c4'], ['80,30 94,30 50,94', '#3a44a8'],
    ['50,6 6,30 20,30', '#8ff7dc'], ['50,6 80,30 94,30', '#22a79c'],
  ];
  return `<svg class="gem" width="${size}" height="${size}" viewBox="0 0 100 100">${f.map(([p, c]) => `<polygon points="${p}" fill="${c}"/>`).join('')}</svg>`;
}

// ================================================================ evolving logo (sprite sheets from the encrypted bundle)
// content.logo = { frameSize, frames, fps, stages: [{ src (data URI), minLevel, name, nameDe, caption }] }
// Each stage is a horizontal sprite sheet (a 360° turn). Without logo data the faceted gem is used.
const logoData = () => (state.content?.logo?.stages?.length ? state.content.logo : null);
function logoStageIndex(levelIdx) {
  const L = logoData(); if (!L) return 0;
  let k = 0; L.stages.forEach((st, i) => { if ((st.minLevel ?? 0) <= levelIdx) k = i; });
  return k;
}
const logoStage = (levelIdx) => logoData()?.stages[logoStageIndex(levelIdx)] || null;
/** The big data URIs go into one <style> element once, so re-renders don't copy them around. */
function installLogoStyles() {
  const L = logoData(); if (!L) return;
  L.stages.sort((a, b) => (a.minLevel ?? 0) - (b.minLevel ?? 0));
  let el = $('#logo-styles');
  if (!el) { el = document.createElement('style'); el.id = 'logo-styles'; document.head.appendChild(el); }
  el.textContent = L.stages.map((st, i) => `.logo-s${i}{background-image:url("${st.src}")}`).join('\n');
}
function logoHTML(size, { stage = null, big = false } = {}) {
  const L = logoData();
  if (!L) return `<span class="logo logo-gem ${big ? 'big' : ''}" style="--s:${size}px">${gemSVG(size)}</span>`;
  const k = stage ?? logoStageIndex(levelInfo(totalXP()).index);
  const n = L.frames || 1;
  return `<span class="logo ${big ? 'big' : ''}" style="--s:${size}px"><span class="logo-strip logo-s${k}"
    data-n="${n}" data-s="${size}" style="background-size:${n * size}px ${size}px"></span></span>`;
}

// ================================================================ glossary links: known card terms in text
// The first occurrence of a card term per block becomes a tap target with a popover
// (English definition + translated term + explanation). Not inside links, code, pictures or buttons.
let termIndex = null;
const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'meta', 'link', 'source', 'wbr', 'area', 'col', 'embed', 'param', 'track']);
const SKIP_TAGS = new Set(['a', 'code', 'pre', 'button', 'svg', 'figure', 'h1', 'textarea', 'select', 'script', 'style', 'summary', 'label']);
function buildTermIndex() {
  const map = new Map();
  for (const c of cards()) {
    const f = String(c.front || '').trim();
    if (!f || f.length > 40 || /[?!]|\bvs\b/i.test(f)) continue;
    let vs = [f];
    const m = f.match(/^(.*?)\s*\(([^)]+)\)\s*$/);           // "Earned value (EV)" -> both parts
    if (m) vs = [m[1], m[2]];
    vs = vs.flatMap((v) => v.split(/\s+\/\s+/)).map((v) => v.trim());
    for (const v of vs) {
      if (v.length < 2 || v.split(/\s+/).length > 4) continue;
      const acro = /[A-Z]/.test(v) && v === v.toUpperCase();   // acronyms only match in capitals
      const key = esc(v).toLowerCase();
      if (!map.has(key)) map.set(key, { id: c.id, acro, html: esc(v) });
    }
  }
  const alts = [...map.keys()].sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  termIndex = { map, re: alts.length ? new RegExp(`(^|[^\\w&#-])(${alts.join('|')})(s|es)?(?![\\w-])`, 'gi') : null };
  return termIndex;
}
function linkTerms(html, { exclude = null, used = new Set() } = {}) {
  if (!state.content || !html) return html;
  const idx = termIndex || buildTermIndex(); if (!idx.re) return html;
  const parts = String(html).split(/(<[^>]*>)/);
  const stack = []; let skip = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]; if (!p) continue;
    if (p[0] === '<') {
      const m = p.match(/^<(\/?)([a-zA-Z][\w-]*)/); if (!m) continue;
      const name = m[2].toLowerCase();
      if (m[1]) {
        while (stack.length) { const top = stack.pop(); if (top.sk) skip--; if (top.name === name) break; }
      } else if (!VOID_TAGS.has(name) && !p.endsWith('/>')) {
        const sk = SKIP_TAGS.has(name) || /class="[^"]*\b(de|de-twin|gl-term|no-terms)\b/.test(p);
        stack.push({ name, sk }); if (sk) skip++;
      }
      continue;
    }
    if (skip) continue;
    parts[i] = p.replace(idx.re, (all, pre, term, plural = '') => {
      const e = idx.map.get(term.toLowerCase());
      if (!e || used.has(e.id) || (exclude && exclude.has(e.id)) || (e.acro && term !== e.html)) return all;
      used.add(e.id);
      return `${pre}<span class="gl-term" data-action="term-pop" data-card="${esc(e.id)}">${term}${plural}</span>`;
    });
  }
  return parts.join('');
}
function termPopHTML(id) {
  const c = cardById(id); if (!c) return '<p class="muted">Term not found.</p>';
  const d = deckById(c.deck), L = ui().lang || {};
  return `<div class="sheet-grip"></div>
    <span class="deck-pill" style="--c:${d.color}">${esc(d.name)}</span>
    <h2 class="pop-term">${esc(c.front)}</h2>
    <p class="pop-def">${esc(c.back)}</p>${c.more ? `<p class="muted small">${esc(c.more)}</p>` : ''}
    ${pics(c, 'compact')}
    ${(c.deTerm || c.de) && state.progress.settings.lang !== 'off' ? `<div class="pop-de">${langFlag()} ${c.deTerm ? `<b>${esc(c.deTerm)}</b>` : `<b>${esc(L.explain || '')}</b>`}${c.de ? `<p>${esc(c.de)}</p>` : ''}</div>` : ''}
    <div class="btn-row sheet-foot"><button class="btn ghost wide" data-action="close-modal">Close</button></div>`;
}

// ================================================================ markdown (small, safe subset)
function inlineMd(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\[([^\]]+)\]\((#\/[\w\/-]+)\)/g, '<a href="$2">$1</a>');
}
function markdown(md) {
  const lines = md.replace(/\r/g, '').split('\n');
  let out = '', i = 0;
  const para = [];
  const flush = () => { if (para.length) { out += `<p>${inlineMd(para.join(' '))}</p>`; para.length = 0; } };
  while (i < lines.length) {
    const l = lines[i];
    // German help block:  :::de … :::  -> collapsed toggle (label from ui.json)
    if (/^:::\s*de\s*$/i.test(l.trim())) {
      flush(); const buf = []; i++;
      while (i < lines.length && !/^:::\s*$/.test(lines[i].trim())) buf.push(lines[i++]);
      i++;
      if (state.progress?.settings.lang !== 'off') {
        out += `<details class="de de-block"><summary>${langFlag()} ${esc(ui().lang?.deBlock || 'Auf Deutsch')}</summary><div class="de-body">${markdown(buf.join('\n'))}</div></details>`;
      }
      continue;
    }
    if (/^```/.test(l)) {
      flush(); const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      out += `<div class="code-wrap"><button class="mini copy-btn" data-action="copy-code">Copy</button><pre><code>${esc(buf.join('\n'))}</code></pre></div>`; i++; continue;
    }
    let m;
    if ((m = l.match(/^(#{1,4})\s+(.*)/))) { flush(); out += `<h${m[1].length}>${inlineMd(m[2])}</h${m[1].length}>`; i++; continue; }
    if (/^\s*[-*]\s+/.test(l)) {
      flush(); out += '<ul>';
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) out += `<li>${inlineMd(lines[i++].replace(/^\s*[-*]\s+/, ''))}</li>`;
      out += '</ul>'; continue;
    }
    if (/^\s*\d+\.\s+/.test(l)) {
      flush(); out += '<ol>';
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) out += `<li>${inlineMd(lines[i++].replace(/^\s*\d+\.\s+/, ''))}</li>`;
      out += '</ol>'; continue;
    }
    if (/^>\s?/.test(l)) {
      flush(); const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      out += `<blockquote>${inlineMd(buf.join(' '))}</blockquote>`; continue;
    }
    if (/^\|/.test(l)) {
      flush(); const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((x) => x.trim());
      const body = rows.filter((r) => !/^\|[\s:|-]+\|$/.test(r));
      out += `<div class="table-wrap"><table><thead><tr>${cells(body[0]).map((c) => `<th>${inlineMd(c)}</th>`).join('')}</tr></thead><tbody>${
        body.slice(1).map((r) => `<tr>${cells(r).map((c) => `<td>${inlineMd(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
      continue;
    }
    // Illustration on its own line: ![caption](img:name)
    if ((m = l.match(/^!\[([^\]]*)\]\((img|photo):([\w-]+)\)\s*$/))) { flush(); out += figure(m[3], m[1], '', m[2]); i++; continue; }
    if (/^---+$/.test(l.trim())) { flush(); out += '<hr>'; i++; continue; }
    if (!l.trim()) { flush(); i++; continue; }
    para.push(l.trim()); i++;
  }
  flush();
  return out;
}

// ================================================================ icons (inline SVG, stroke style)
const svgI = (d) => `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON = {
  today: svgI('<path d="M12 3 4 8v8l8 5 8-5V8z"/><path d="M12 3v18M4 8l16 8M20 8 4 16"/>'),
  roadmap: svgI('<circle cx="6" cy="6" r="2"/><circle cx="18" cy="12" r="2"/><circle cx="6" cy="18" r="2"/><path d="M8 6h6a4 4 0 0 1 0 8H10a4 4 0 0 0 0 8"/>'),
  quiz: svgI('<rect x="3" y="6" width="13" height="15" rx="2"/><path d="M8 3h11a2 2 0 0 1 2 2v12"/>'),
  image: svgI('<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m21 16-5-5-8 8"/>'),
  book: svgI('<path d="M4 4h6a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H4z"/><path d="M20 4h-6a3 3 0 0 0-1 .2"/><path d="M20 4v14h-6"/>'),
  code: svgI('<path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/>'),
  sliders: svgI('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>'),
  play: svgI('<path d="M8 5v14l11-7z"/>'),
  chev: svgI('<path d="m9 6 6 6-6 6"/>'),
  back: svgI('<path d="m15 6-6 6 6 6"/>'),
  x: svgI('<path d="M6 6l12 12M18 6 6 18"/>'),
  check: svgI('<path d="m5 12 5 5 9-11"/>'),
  ext: svgI('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
  spark: svgI('<path d="M12 3c.6 3.6 2.4 5.4 6 6-3.6.6-5.4 2.4-6 6-.6-3.6-2.4-5.4-6-6 3.6-.6 5.4-2.4 6-6z"/><path d="M19 15c.3 1.6 1 2.3 2.5 2.5-1.5.3-2.2 1-2.5 2.5-.3-1.5-1-2.2-2.5-2.5 1.5-.2 2.2-.9 2.5-2.5z"/>'),
  news: svgI('<rect x="3" y="4" width="15" height="16" rx="2"/><path d="M18 8h2a1 1 0 0 1 1 1v9a2 2 0 0 1-4 0M7 8h7M7 12h7M7 16h4"/>'),
  gear: svgI('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  heart: svgI('<path d="M12 20s-7-4.4-9.2-9A5 5 0 0 1 12 6a5 5 0 0 1 9.2 5c-2.2 4.6-9.2 9-9.2 9z"/>'),
  eyeOff: svgI('<path d="M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 9 6 9 6a16 16 0 0 1-2.6 3.2M6.6 6.6C4.3 8.1 3 12 3 12s4 6 9 6a8.6 8.6 0 0 0 4.3-1.2M9.9 10a3 3 0 0 0 4.1 4.1"/>'),
  refresh: svgI('<path d="M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4"/>'),
  flame: svgI('<path d="M12 21c-4 0-7-2.7-7-6.5 0-3.4 2.6-5.6 4-8.5.5 2 1.7 3 3 3.5-.3-2.5.7-5.2 3-6.5-.2 3 3 5 3 9.3 0 4.6-2.6 8.7-6 8.7z"/>'),
};

window.addEventListener('error', (e) => { if (state.dev) toast('JS error: ' + e.message, 'bad'); });
// feed.js, learn.js and news.js load after this file and add their views and actions; start once all are in.
document.addEventListener('DOMContentLoaded', boot);


// ================================================================ logo motion
// Small logos (headers) stand still on the front view. The big one sways: a slow, subtle sway (about ±30° around the front view, short pause at each end) instead of a full spin.
// Driven by a timer that sets the sprite frame, so it runs the same in every browser.
const LOGO_SWAY = [0, 1, 2, 3, 3, 2, 1, 0, -1, -2, -3, -3, -2, -1];
let logoStep = 0;
setInterval(() => {
  if (document.hidden) return;
  logoStep = (logoStep + 1) % LOGO_SWAY.length;
  for (const el of document.querySelectorAll('.logo.big .logo-strip[data-n]')) {   // only the big logo (stats sheet, level-up) moves
    const n = +el.dataset.n, s = +el.dataset.s, f = ((LOGO_SWAY[logoStep] % n) + n) % n;
    el.style.backgroundPosition = `${-f * s}px 0`;
  }
}, 260);
