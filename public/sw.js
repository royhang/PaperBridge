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
            const writePromise = caches
              .open(CACHE_NAME)
              .then((c) => c.put(req, copy))
              .catch(() => {});
            event.waitUntil(writePromise);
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
  // Avoid passing a RequestInit object with a navigate-mode Request (potential WebKit/iPadOS standalone incompatibility).
  const scopeUrl = new URL('./', self.registration.scope);
  const scopePath = scopeUrl.pathname;
  const indexUrl = new URL('./index.html', self.registration.scope).href;
  const indexPath = new URL(indexUrl).pathname;
  const isAppShellPath =
    url.pathname === scopePath ||
    url.pathname === indexPath ||
    url.pathname === '/' ||
    url.pathname.endsWith('/index.html');

  if (req.mode === 'navigate' || isAppShellPath) {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          const contentType = (res && res.headers ? res.headers.get('content-type') || '' : '').toLowerCase();
          const isHtml = contentType.includes('text/html');
          if (res && res.ok && !res.redirected && isAppShellPath && isHtml) {
            try {
              const copy1 = res.clone();
              const canonicalPathUrl = `${url.origin}${url.pathname}`;
              const copy2 = canonicalPathUrl !== indexUrl ? res.clone() : null;
              const writePromise = caches
                .open(CACHE_NAME)
                .then(async (cache) => {
                  await cache.put(new Request(indexUrl), copy1);
                  if (copy2) await cache.put(new Request(canonicalPathUrl), copy2);
                })
                .catch(() => {});
              event.waitUntil(writePromise);
            } catch {
              /* ignore clone/cache errors */
            }
          }
          return res;
        } catch {
          if (isAppShellPath) {
            try {
              const cache = await caches.open(CACHE_NAME);
              const byUrl = await cache.match(req.url, { ignoreSearch: true });
              if (byUrl) return byUrl;
              const byFallback = await cache.match(indexUrl);
              if (byFallback) return byFallback;
            } catch {
              /* ignore CacheStorage failure */
            }
          }
          return Response.error();
        }
      })(),
    );
  }
});
