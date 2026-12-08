/* ShiftPay Service Worker — Cache-First для статики.
 * ВАЖЛИВО: після кожної зміни файлів застосунку збільшуй CACHE_VERSION,
 * інакше телефони продовжать показувати стару версію.
 * Усі шляхи відносні — працює в підпапці GitHub Pages (https://user.github.io/repo/).
 */
const CACHE_VERSION = 'shiftpay-v1.0.0';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.addAll(ASSETS)));
  // не робимо skipWaiting автоматично: застосунок покаже банер «Оновити»
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;                 // POST до Apps Script — завжди в мережу
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;  // сторонні запити (Google) не кешуємо

  // Навігація (відкриття застосунку) — завжди index.html з кешу
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match('./index.html').then((cached) => cached || fetch(req))
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((c) => c.put(req, copy));
        }
        return res;
      });
    })
  );
});
