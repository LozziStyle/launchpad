// Headline collector: reads public RSS 2.0 / Atom feeds, keeps title + short summary + link,
// tags and ranks the items with keyword rules and writes ONE encrypted file (news.enc.json).
// No dependencies (Node 18+).
//
// Everything topic-specific lives in a private config, never in this file:
//   - env NEWS_FEEDS (JSON text), else the git-ignored local file .news-feeds.json
//     { "days": 30, "max": 150, "perFeed": 40, "exclude": "regex",
//       "feeds": [ { "name": "Publisher", "url": "https://…", "max": 30, "include": "regex", "exclude": "regex",
//                    "sourceFromItem": false, "excludeSource": "regex" } ],
//       "tags":  { "<tag>": "regex", … },          (case-insensitive, matched on title + summary)
//       "boost": { "<tag>": <hours>, … }, "maxBoost": 120,
//       "weakSources": "regex", "englishOnly": true }
//     Ranking: newest first, but a tagged item counts as <boost> hours newer (capped at maxBoost).
//     Near-duplicates (same story from several publishers) are merged: a direct feed beats an aggregator,
//     an item with a summary beats one without, publishers matching weakSources lose. Non-English headlines are dropped.
//   - Key: env NEWS_KEY, else the git-ignored local file .news-key (base64 of 32 bytes).
//     Created on first local run. Never created in CI (a new key would not match the app).
// Output: { "v": 1, "iv": "<b64 12 bytes>", "ct": "<b64 AES-256-GCM ciphertext + 16-byte tag>" }
//   Plaintext: { "updated": ISO, "items": [ { id, title, source, url, date, summary, tags, score } ] }
// If the new items are identical to the existing file's items, the file is left untouched
// (so a scheduled job only commits when something changed).
// In CI the log is neutral: no feed names, URLs or headlines (CI logs of a public repo are public).
//
// Usage:
//   node news.mjs [outDir]          write <outDir>/news.enc.json (default: ../dist)
//   node news.mjs --print-secrets   print the two secret values + the commands to store them
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEY_FILE = path.join(ROOT, '.news-key');
const CONFIG_FILE = path.join(ROOT, '.news-feeds.json');
const CI = !!(process.env.CI || process.env.GITHUB_ACTIONS);
const UA = 'Mozilla/5.0 (compatible; FeedReader/1.0)';
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 5 * 1024 * 1024;
const OUT_NAME = 'news.enc.json';

// ---------- config + key ----------

export function readNewsConfig() {
  let text = process.env.NEWS_FEEDS;
  if (!text && existsSync(CONFIG_FILE)) text = readFileSync(CONFIG_FILE, 'utf8');
  if (!text) throw new Error('No feed config: set NEWS_FEEDS or create .news-feeds.json');
  let cfg;
  try { cfg = JSON.parse(text); } catch { throw new Error('Feed config is not valid JSON'); } // no snippet: may be a secret
  if (!Array.isArray(cfg.feeds) || !cfg.feeds.length) throw new Error('Feed config has no "feeds"');
  return cfg;
}

/** Returns the 32-byte key as a Buffer. Creates .news-key on the first local run. */
export function readNewsKey({ create = !CI } = {}) {
  let b64 = (process.env.NEWS_KEY || '').trim();
  if (!b64 && existsSync(KEY_FILE)) b64 = readFileSync(KEY_FILE, 'utf8').trim();
  if (!b64) {
    if (!create) throw new Error('No key: set NEWS_KEY');
    b64 = randomBytes(32).toString('base64');
    writeFileSync(KEY_FILE, b64);
  }
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error('Key must be base64 of exactly 32 bytes');
  return key;
}

// ---------- crypto (AES-256-GCM, compatible with WebCrypto: ciphertext followed by the tag) ----------

export function encryptJSON(obj, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]);
  return { v: 1, iv: iv.toString('base64'), ct: ct.toString('base64') };
}

export function decryptJSON(enc, key) {
  const iv = Buffer.from(enc.iv, 'base64');
  const all = Buffer.from(enc.ct, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(all.subarray(all.length - 16));
  return JSON.parse(Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString('utf8'));
}

// ---------- text helpers ----------

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»', bull: '•',
  middot: '·', trade: '™', reg: '®', copy: '©', deg: '°', plusmn: '±', times: '×', micro: 'µ', euro: '€',
  pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', shy: '', zwnj: '', zwj: '', thinsp: ' ', ensp: ' ', emsp: ' ',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è',
  Eacute: 'É', aacute: 'á', agrave: 'à', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', ccedil: 'ç',
  ecirc: 'ê', acirc: 'â', ocirc: 'ô', icirc: 'î', ucirc: 'û', euml: 'ë', iuml: 'ï', oslash: 'ø', aring: 'å', alpha: 'α', beta: 'β' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; } catch { return ''; }
    }
    return NAMED[e] ?? NAMED[e.toLowerCase()] ?? m;
  });
}

const unCdata = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');

/** XML/HTML fragment → plain text (handles CDATA, escaped HTML and double-encoded entities). */
export function toText(s) {
  if (!s) return '';
  let t = unCdata(s);
  for (let i = 0; i < 2; i++) {
    t = t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/p>|<\/li>|<\/h\d>/gi, ' ').replace(/<[^>]*>/g, ' ');
    const d = decodeEntities(t);
    if (d === t) break;
    t = d;
  }
  return t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
}

function clip(s, n) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  const sp = cut.lastIndexOf(' ');
  return (sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.–-]+$/, '') + '…';
}

// ---------- tiny RSS/Atom parser ----------

const esc = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Inner XML of the first <tag …>…</tag> (tag may carry a namespace prefix, e.g. dc:date). */
function inner(xml, tag) {
  const m = xml.match(new RegExp(`<${esc(tag)}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc(tag)}>`, 'i'));
  return m ? m[1] : '';
}
function attr(tagText, name) {
  const m = tagText.match(new RegExp(`\\s${esc(name)}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3] ?? '') : '';
}
function blocks(xml, tag) {
  return xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'gi')) || [];
}

function atomLink(entry) {
  const links = entry.match(/<link\b[^>]*>/gi) || [];
  let best = '';
  for (const l of links) {
    const rel = attr(l, 'rel') || 'alternate';
    const href = attr(l, 'href');
    if (!href) continue;
    if (rel === 'alternate' && (!attr(l, 'type') || /html/i.test(attr(l, 'type')))) return href;
    best ||= href;
  }
  return best;
}

function parseDate(s) {
  s = toText(s);
  if (!s) return null;
  let t = Date.parse(s);
  if (Number.isNaN(t)) t = Date.parse(s.replace(/\s+[A-Z]{2,5}$/, ' GMT')); // unknown zone abbreviation
  return Number.isNaN(t) ? null : new Date(t);
}

/** Returns [{ title, url, date|null, summary, source, sourceUrl }]. */
export function parseFeed(xml) {
  xml = xml.replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  const isAtom = !/<item[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  for (const b of isAtom ? blocks(xml, 'entry') : blocks(xml, 'item')) {
    const title = toText(inner(b, 'title'));
    let url = isAtom ? atomLink(b) : toText(inner(b, 'link'));
    if (!url) {
      const guid = b.match(/<guid\b([^>]*)>([\s\S]*?)<\/guid>/i);
      if (guid && !/isPermaLink\s*=\s*["']false/i.test(guid[1])) url = toText(guid[2]);
    }
    if (!url && !isAtom) url = atomLink(b);
    const date = parseDate(inner(b, 'pubDate') || inner(b, 'published') || inner(b, 'updated') || inner(b, 'dc:date') || inner(b, 'dc:created'));
    const summary = toText(inner(b, 'description') || inner(b, 'summary') || inner(b, 'content:encoded') || inner(b, 'content'));
    const source = toText(inner(b, 'source'));
    const sourceUrl = attr((b.match(/<source\b[^>]*>/i) || [''])[0], 'url');   // Google News: <source url="publisher site">
    if (title && /^https?:\/\//i.test(url)) out.push({ title, url: url.trim(), date, summary, source, sourceUrl });
  }
  return out;
}

// ---------- fetching ----------

async function fetchText(url) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5' },
        redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_BYTES) throw new Error('too large');
      const head = buf.subarray(0, 300).toString('latin1');
      const label = (head.match(/encoding=["']([\w.-]+)["']/i) || [])[1]
        || ((r.headers.get('content-type') || '').match(/charset=([\w.-]+)/i) || [])[1] || 'utf-8';
      try { return new TextDecoder(label).decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
    } catch (e) {
      lastErr = e;
      if (e.status && e.status < 500) break;   // 4xx: no point in retrying
      await new Promise((res) => setTimeout(res, 1500));
    }
  }
  throw lastErr;
}

/** Error text that never contains a host name or URL (safe for public logs). */
const safeError = (e) => e?.status ? `HTTP ${e.status}` : (e?.name === 'TimeoutError' ? 'timeout' : (e?.cause?.code || e?.code || 'error'));

// ---------- pipeline ----------

function normUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|mc_|fbclid|gclid|ref$|cmpid|src$)/i.test(k)) x.searchParams.delete(k);
    return (x.host.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '') + (x.search || '')).toLowerCase();
  } catch { return u.toLowerCase(); }
}
const normTitle = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const rx = (s) => { if (!s) return null; try { return new RegExp(s, 'i'); } catch { return null; } };

// ---------- language + near-duplicate detection ----------

const EN_WORDS = new Set('the a an of to in for on and with as at by from is are was were be has have its it this that new after over into than how why what will can could may not but or more first'.split(' '));
const FOREIGN_WORDS = new Set(('der die das und mit für von zu im ist ein eine nicht auf bei den dem des '
  + 'el la los las del por para con una por que es en un se al lo como más '
  + 'il le di che per della delle gli dei nel sul una sono '
  + 'les du une est pour avec dans sur pas qui au aux ces '
  + 'em uma com não dos das pelo pela são ao na no').split(' '));
/** Rough check that a headline is English: mostly Latin letters and more English than foreign function words. */
export function looksEnglish(text) {
  const letters = text.match(/\p{L}/gu) || [];
  if (!letters.length) return false;
  const latin = letters.filter((c) => /[a-zA-ZÀ-ɏ]/.test(c)).length;
  if (latin / letters.length < 0.8) return false;
  const words = text.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  let en = 0, fo = 0;
  for (const w of words) { if (EN_WORDS.has(w)) en++; else if (FOREIGN_WORDS.has(w)) fo++; }
  return !(fo >= 2 && fo > en);
}
const STOP = new Set([...EN_WORDS, 'says', 'said', 'amid', 'about', 'up', 'out', 'two', 'three', 'ltd', 'inc', 'co', 'corp', 'plc', 'ag', 'us', 'usa', 'u']);
/** Title → set of 5-letter word stems without stopwords (prefix stemming: launches/launch → launc). */
export function titleTokens(t) {
  const words = t.toLowerCase().replace(/(\w)\.(\w)\./g, '$1$2').replace(/['’]s\b/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));
  const set = new Set(words.map((w) => w.slice(0, 5)));
  set.first = words[0]?.slice(0, 5) || '';   // usually the subject of the headline (a company or product)
  return set;
}
/** Similarity of two headlines; returns true when they very likely report the same event. */
function makeSameStory(items) {
  const toks = items.map((i) => titleTokens(i.title));
  const df = new Map();
  for (const s of toks) for (const w of s) df.set(w, (df.get(w) || 0) + 1);
  const n = items.length, idf = (w) => Math.log(1 + n / (df.get(w) || 1)), rare = Math.max(6, n * 0.04);
  const weight = (s) => { let x = 0; for (const w of s) x += idf(w); return x; };
  return (i, j) => {
    const a = toks[i], b = toks[j];
    const dt = Math.abs((Date.parse(items[i].date) || 0) - (Date.parse(items[j].date) || 0)) / 864e5;
    if (dt > 5) return false;
    let shared = 0, sw = 0, sharedRare = 0;
    for (const w of a) if (b.has(w)) { shared++; sw += idf(w); if (df.get(w) <= rare) sharedRare++; }
    if (shared < 2) return false;
    const sim = sw / Math.min(weight(a), weight(b));
    if (sim >= 0.62 && Math.min(a.size, b.size) >= 3) return true;
    // looser rule: different publishers, close in time, sharing a rare word such as a company or product name
    if (dt > 2.5 || items[i].source === items[j].source) return false;
    if (sim >= 0.4 && sharedRare >= 1 && Math.min(a.size, b.size) >= 4) return true;
    // same rare subject first ("Xenon soars…" / "Xenon bounces back…") plus another rare word in common
    return a.first && a.first === b.first && df.get(a.first) <= rare * 1.5 && sharedRare >= 2;
  };
}
/**
 * Removes near-duplicate stories (the same event from different sources, e.g. two headlines about one approval).
 * Items are visited best first (quality(item), higher wins); an item is dropped if it matches one already kept.
 */
export { makeSameStory };
export function dedupeStories(items, { quality = () => 0 } = {}) {
  const same = makeSameStory(items);
  const order = items.map((_, k) => k).sort((a, b) => quality(items[b]) - quality(items[a]));
  const kept = [];
  for (const k of order) if (!kept.some((j) => same(k, j))) kept.push(k);
  const keep = new Set(kept);
  return items.filter((_, k) => keep.has(k));
}

/**
 * Collects all feeds and returns { updated, items } plus per-feed stats.
 * prevItems (optional): items of the previous run, used to keep the "first seen" date of undated items.
 */
export async function collect(cfg, { prevItems = [], log = () => {} } = {}) {
  const now = Date.now();
  const days = cfg.days ?? 30, max = cfg.max ?? 150, perFeed = cfg.perFeed ?? 40;
  const since = now - days * 864e5;
  const globalEx = rx(cfg.exclude);
  const tagRules = Object.entries(cfg.tags || {}).map(([tag, re]) => [tag, rx(re)]).filter(([, r]) => r);
  const boost = cfg.boost || {}, maxBoost = cfg.maxBoost ?? 120;
  const prevDate = new Map(prevItems.map((i) => [i.id, i.date]));

  const results = await Promise.all(cfg.feeds.map(async (f, i) => {
    const label = CI ? `feed ${i + 1}` : `${f.name}`;
    try {
      const raw = parseFeed(await fetchText(f.url));
      const inc = rx(f.include), ex = rx(f.exclude), exSrc = rx(f.excludeSource);
      let items = raw.filter((it) => {
        const text = `${it.title} ${it.summary}`;
        return (!inc || inc.test(text)) && !(ex && ex.test(text)) && !(globalEx && globalEx.test(text))
          && !(exSrc && it.source && exSrc.test(it.source));
      });
      items.sort((a, b) => (b.date?.getTime() || now) - (a.date?.getTime() || now));
      items = items.slice(0, f.max ?? perFeed);
      log(`  ${label}: ok, ${raw.length} read, ${items.length} kept`);
      return { feed: f, items, ok: true, read: raw.length };
    } catch (e) {
      log(`  ${label}: failed (${safeError(e)})`);
      return { feed: f, items: [], ok: false, error: safeError(e) };
    }
  }));

  const seenUrl = new Set(), seenTitle = new Set(), all = [];
  const weakSrc = rx(cfg.weakSources), englishOnly = cfg.englishOnly !== false;
  for (const [feedIdx, { feed, items }] of results.entries()) {   // config order: earlier feeds win exact duplicates
    for (const it of items) {
      let title = it.title, source = feed.name;
      if (feed.sourceFromItem && it.source) {
        source = it.source;
        const suffix = ` - ${it.source}`;
        if (title.endsWith(suffix)) title = title.slice(0, -suffix.length).trim();
      }
      if (englishOnly && !looksEnglish(title)) continue;
      if (!looksEnglish(source) && !/^[ -~]+$/.test(source)) {   // publisher name in another script: show the web address
        for (const u of [it.sourceUrl, it.url]) {
          try { const h = new URL(u).hostname.replace(/^www./, ''); if (!/news.google./.test(h)) { source = h; break; } } catch { /* try next */ }
        }
      }
      const nu = normUrl(it.url), nt = normTitle(title);
      if (seenUrl.has(nu) || (nt.length > 12 && seenTitle.has(nt))) continue;
      seenUrl.add(nu); seenTitle.add(nt);
      const id = createHash('sha1').update(nu).digest('hex').slice(0, 12);
      let t = it.date ? it.date.getTime() : (prevDate.has(id) ? Date.parse(prevDate.get(id)) : now);
      if (!Number.isFinite(t) || t > now) t = now;
      if (t < since) continue;
      let summary = it.summary;
      if (normTitle(summary).startsWith(nt) || normTitle(summary) === normTitle(`${it.title} ${it.source}`)) summary = summary.slice(it.title.length).trim();
      if (normTitle(summary).length < 15) summary = '';
      const text = `${title} ${summary}`;
      const tags = tagRules.filter(([, r]) => r.test(text)).map(([tag]) => tag);
      const score = Math.min(maxBoost, tags.reduce((s, tag) => s + (Number(boost[tag]) || 0), 0));
      all.push({ id, title: clip(title, 200), source: clip(source, 60), url: it.url, date: new Date(t).toISOString(),
        summary: clip(summary, 300), tags, score, _rank: t + score * 36e5,
        // which copy of a story to keep: a direct feed beats an aggregator, a summary helps, weak publishers lose
        _q: (feed.sourceFromItem ? 0 : 4) + (summary ? 2 : 0) - (weakSrc && weakSrc.test(source) ? 5 : 0) - feedIdx * 0.01 });
    }
  }
  const unique = dedupeStories(all, { quality: (i) => i._q });
  unique.sort((a, b) => b._rank - a._rank);
  const items = unique.slice(0, max).map(({ _rank, _q, ...rest }) => rest);
  return { data: { updated: new Date(now).toISOString(), items }, results };
}

/** Collect, encrypt and write <outDir>/news.enc.json. Returns a short neutral summary. */
export async function generateNews({ outDir, cfg = readNewsConfig(), key = readNewsKey(), log = () => {} } = {}) {
  const file = path.join(outDir, OUT_NAME);
  let prev = null;
  if (existsSync(file)) { try { prev = decryptJSON(JSON.parse(readFileSync(file, 'utf8')), key); } catch { prev = null; } }
  const { data, results } = await collect(cfg, { prevItems: prev?.items || [], log });
  const okFeeds = results.filter((r) => r.ok).length;
  if (!okFeeds || !data.items.length) {
    const e = new Error(`No items (${okFeeds}/${results.length} feeds reachable); existing file left unchanged`);
    e.results = results;
    throw e;
  }
  const summary = { file, count: data.items.length, feedsOk: okFeeds, feedsTotal: results.length, results, data };
  if (prev && JSON.stringify(prev.items) === JSON.stringify(data.items)) return { ...summary, changed: false };
  mkdirSync(outDir, { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(encryptJSON(data, key)));
  renameSync(tmp, file);
  return { ...summary, changed: true };
}

// ---------- CLI ----------

function printSecrets() {
  const key = readNewsKey({ create: true }).toString('base64');
  const cfg = JSON.stringify(readNewsConfig());
  let repo = '<owner>/<repo>';
  try {
    const origin = execFileSync('git', ['-C', path.join(ROOT, 'dist'), 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = origin.match(/github\.com[/:]([^/]+\/[^/.]+?)(\.git)?$/);
    if (m) repo = m[1];
  } catch { /* no dist repo yet */ }
  console.log('Secret NEWS_KEY:\n' + key + '\n');
  console.log('Secret NEWS_FEEDS:\n' + cfg + '\n');
  console.log('Store both as repository secrets of the published repo (run in the project folder):');
  console.log(`  gh secret set NEWS_KEY --repo ${repo} < .news-key`);
  console.log(`  gh secret set NEWS_FEEDS --repo ${repo} < .news-feeds.json`);
  console.log('Re-run the second command whenever .news-feeds.json changes. Changing the key also needs a new app build.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  try {
    if (args.includes('--print-secrets')) printSecrets();
    else {
      const outDir = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(ROOT, 'dist'));
      console.log('Collecting…');
      const r = await generateNews({ outDir, log: (s) => console.log(s) });
      console.log(`${r.changed ? 'Wrote' : 'Unchanged'}: ${r.count} items from ${r.feedsOk}/${r.feedsTotal} feeds`
        + (CI ? '' : ` → ${r.file}`));
    }
  } catch (e) {
    console.error(CI ? `Failed: ${e.message.split('\n')[0].slice(0, 200)}` : e.message);
    process.exit(1);
  }
}
