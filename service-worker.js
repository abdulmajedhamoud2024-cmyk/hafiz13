const CACHE_NAME = 'rafiq-al-hafiz-v6-cache-2';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './muadh-logo.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS_TO_CACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function fetchRealAppHtml(request) {
  const res = await fetch(request, { cache: 'no-store' });
  if (!res || !res.ok) return null;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('text/html')) return null;
  const clone = res.clone();
  const txt = await clone.text();
  if (!txt.includes('رفيق الحافظ') && txt.includes('SERVICE WAKING UP')) {
    return null;
  }
  const cache = await caches.open(CACHE_NAME);
  await cache.put('./index.html', res.clone());
  return res;
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = event.request.url;
  if (
    url.includes('firebaseio.com') ||
    url.includes('firebasedatabase.app') ||
    url.includes('api.telegram.org') ||
    url.includes('workers.dev') ||
    url.includes('googleapis.com') ||
    url.includes('/api/')
  ) {
    return;
  }
  const isHtmlNav = event.request.mode === 'navigate' || url.endsWith('/') || url.includes('index.html');
  if (isHtmlNav) {
    event.respondWith((async () => {
      const cached = await caches.match('./index.html') || await caches.match('./');
      const netPromise = fetchRealAppHtml(event.request).catch(() => null);
      if (!cached) {
        const netRes = await netPromise;
        return netRes || fetch(event.request);
      }
      const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(null), 2200));
      const fastNet = await Promise.race([netPromise, timeoutPromise]);
      if (fastNet) return fastNet;
      event.waitUntil(netPromise);
      return cached;
    })());
    return;
  }
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const copy = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return networkResponse;
      }).catch(() => caches.match('./index.html'));
    })
  );
});
