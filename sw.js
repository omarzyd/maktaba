// Service worker: makes the app installable, keeps the big versioned libraries (pdf.js, OCR)
// in a local cache, and always revalidates the app's own files so updates arrive immediately
// (GitHub Pages otherwise lets browsers reuse them for 10 minutes).
const CACHE = 'maktaba-vendor-v3';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith('maktaba-') && key !== CACHE) await caches.delete(key); // only our own caches
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.includes('/vendor/')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(event.request);
      if (hit) return hit;
      const res = await fetch(event.request);
      if (res.ok && res.type === 'basic') cache.put(event.request, res.clone());
      return res;
    })());
    return;
  }
  // App files (HTML, JS, CSS, manifest): ask the server every time (cheap 304 when unchanged).
  event.respondWith(fetch(event.request, { cache: 'no-cache' }));
});
