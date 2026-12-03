// Network first, cache fallback: always fresh when online, still opens offline on the bike.
const CACHE = 'adv390-v53';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'core.mjs', 'triplog.mjs', 'tripstore.mjs', 'designs.mjs', 'manifest.webmanifest', 'icon.svg', 'bike-rear.png'];
// The trip server's answers must be live, and map tiles would fill the cache without end: neither is cached.
const PASS = url => url.pathname.includes('/api/') || url.hostname.endsWith('tile.openstreetmap.org');

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(names => Promise.all(names.filter(n => n !== CACHE).map(n => caches.delete(n))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || PASS(new URL(event.request.url))) return;
  event.respondWith(fetch(event.request).then(response => {
    if (response.ok || response.type === 'opaque') {
      const copy = response.clone();
      caches.open(CACHE).then(cache => cache.put(event.request, copy));
    }
    return response;
  }).catch(() => caches.match(event.request, { ignoreSearch: true })));
});
