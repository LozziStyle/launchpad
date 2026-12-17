/* Service worker: makes Launchpad work offline after the first visit.
   Strategy: network first for everything (so new publishes and the daily news.enc.json show up
   immediately), cache only as the offline fallback.
   The build replaces mxs34lm8 with a timestamp, so every publish gets a fresh cache. */
const CACHE = 'launchpad-v2-__BUILD__';
const SHELL = ['./', './index.html', './styles.css', './app.js', './feed.js', './learn.js', './news.js', './manifest.webmanifest',
  './data.enc.json', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); } return res; })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
  );
});
