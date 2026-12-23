// PaperBridge minimal PWA Service Worker (enables iPadOS/Android WebAPK installation
// and fast repeat loads for hashed static assets, while keeping HTML & API always fresh).
// Stamped with the release version at build time by vite.config.ts.
const CACHE_NAME = 'paperbridge-assets-v2';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        // Only prune older app asset caches — preserve independent caches like paperbridge-fonts-v1 (~15 MB CJK font).
        await Promise.all(
          keys
            .filter((k) => k.startsWith('paperbridge-assets-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        );
      } catch {
        /* ignore CacheStorage errors so activation still completes */
      }
      try {
        await self.clients.claim();
      } catch {
        /* ignore claim errors */
      }
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept sync API or CORS proxy traffic
  if (url.pathname.startsWith('/api/') || url.pathname === '/proxy' || url.pathname === '/health') return;

  // Bypass cache explicitly for PWA live version checks without passing init alongside a navigate Request
  if (url.searchParams.has('pb_check')) {
    event.respondWith(fetch(req.url, { cache: 'no-store', credentials: 'same-origin' }));
    return;
  }

  // Content-hashed build assets (/assets/*) can be served cache-first.
  // Note: /fonts/* is cached exclusively by src/pdfout/fonts.ts (paperbridge-fonts-v1) to avoid storing 15 MB twice.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        try {
          const cache = await caches.open(CACHE_NAME);
          const hit = await cache.match(req);
          if (hit) return hit;
        } catch {
          /* WebKit CacheStorage error — bypass cache cleanly */
        }
        const res = await fetch(req);
        if (res && res.ok && !res.redirected) {
          try {
            const copy = res.clone();
            void caches
              .open(CACHE_NAME)
              .then((c) => c.put(req, copy))
              .catch(() => {});
          } catch {
            /* ignore clone/cache errors */
          }
        }
        return res;
      })(),
    );
    return;
  }

  // Navigation / index.html: network-first with offline fallback.
  // Never pass a RequestInit object with a navigate-mode Request (throws TypeError in WebKit/iPadOS standalone).
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('/index.html')) {
    event.respondWith(
      (async () => {
        const fallbackUrl = new URL('./index.html', self.registration.scope).href;
        try {
          const res = await fetch(req);
          if (res && res.ok && !res.redirected) {
            try {
              const copy1 = res.clone();
              const canonicalPathUrl = `${url.origin}${url.pathname}`;
              const copy2 = canonicalPathUrl !== fallbackUrl ? res.clone() : null;
              void caches
                .open(CACHE_NAME)
                .then(async (cache) => {
                  await cache.put(new Request(fallbackUrl), copy1);
                  if (copy2) await cache.put(new Request(canonicalPathUrl), copy2);
                })
                .catch(() => {});
            } catch {
              /* ignore clone/cache errors */
            }
          }
          return res;
        } catch {
          try {
            const byUrl = await caches.match(req.url, { ignoreSearch: true });
            if (byUrl) return byUrl;
            const byFallback = await caches.match(fallbackUrl);
            if (byFallback) return byFallback;
          } catch {
            /* ignore CacheStorage failure */
          }
          return Response.error();
        }
      })(),
    );
  }
});
