// App shell cache + push notifications for Price Watch. Prices are never cached.
const PREFIX = 'pricewatch-', CACHE = PREFIX + 'v3';
const SHELL = ['./', 'index.html', 'base.css', 'watch.css', 'secure.js', 'import.js', 'app.js', 'worker/watch-worker.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  // only our own old caches: Port Monitor shares this origin
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith(PREFIX) && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.open(CACHE).then(async c => (await c.match(e.request, { ignoreSearch: true })) || (e.request.mode === 'navigate' ? c.match('index.html') : Response.error())))
  );
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch { /* show a generic message */ }
  e.waitUntil(self.registration.showNotification(d.title || 'Price Watch', {
    body: d.body || 'มีราคาถึงเป้า', tag: d.tag, icon: 'icons/icon-192.png', data: { symbol: d.symbol || '' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const symbol = e.notification.data && e.notification.data.symbol;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find(c => c.url.startsWith(self.registration.scope));
    if (w) { await w.focus(); w.postMessage({ open: symbol }); return; }
    await self.clients.openWindow(self.registration.scope + (symbol ? '#t=' + encodeURIComponent(symbol) : ''));
  })());
});
