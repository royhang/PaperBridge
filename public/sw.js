// PaperBridge minimal PWA Service Worker (enables iPadOS/Android WebAPK installation
// and fast repeat loads for hashed static assets, while keeping HTML & API always fresh).
// Stamped with the release version at build time by vite.config.ts.
const CACHE_NAME = 'paperbridge-assets-v2';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          // Only prune older app asset caches — preserve independent caches like paperbridge-fonts-v1 (~15 MB CJK font).
          keys
            .filter((k) => k.startsWith('paperbridge-assets-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept sync API or CORS proxy traffic
  if (url.pathname.startsWith('/api/') || url.pathname === '/proxy' || url.pathname === '/health') return;

  // Bypass cache explicitly for PWA live version checks
  if (url.searchParams.has('pb_check')) {
    event.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }

  // Content-hashed build assets (/assets/*) can be served cache-first.
  // Note: /fonts/* is cached exclusively by src/pdfout/fonts.ts (paperbridge-fonts-v1) to avoid storing 15 MB twice.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) void cache.put(req, res.clone());
        return res;
      }),
    );
    return;
  }

  // Navigation / index.html / manifest: network-first bypassing HTTP disk cache, with offline fallback
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('/index.html')) {
    event.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            void caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(async () => {
          const cached = await caches.match(req);
          return cached || Response.error();
        }),
    );
  }
});
