// PBOS service worker: makes the app installable and opens instantly.
// The app shell is cached; /api is NEVER cached: balances and sessions
// always come from the bank, and offline means "can't reach the bank".
const VERSION = 'pbos-shell-v6';
const SHELL = ['/', '/index.html', '/css/app.css', '/js/app.js', '/js/paylink.js', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api')) return;
  // network first, so a new version shows up at once; the cache when offline.
  // no-cache: ask the server every time (a cheap 304 when nothing changed)
  // instead of trusting the browser's HTTP cache for up to an hour.
  const req = e.request.mode === 'navigate' ? e.request : new Request(e.request, { cache: 'no-cache' });
  e.respondWith(fetch(req).then((r) => {
    if (r.ok) caches.open(VERSION).then((c) => c.put(e.request, r.clone()));
    return r;
  }).catch(() => caches.match(e.request).then((m) => m ?? caches.match('/index.html'))));
});
