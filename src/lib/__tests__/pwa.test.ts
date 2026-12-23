import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { extractIndexBundle } from '../pwa';

const swSource = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
const manifestSource = readFileSync(resolve(process.cwd(), 'public/manifest.webmanifest'), 'utf8');
const indexHtmlSource = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');

function createSwHarness(options?: {
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  cachesImpl?: {
    keys?: () => Promise<string[]>;
    delete?: (key: string) => Promise<boolean>;
    open?: (name: string) => Promise<{
      match: (req: RequestInfo | URL, opts?: CacheQueryOptions) => Promise<Response | undefined>;
      put: (req: RequestInfo | URL, res: Response) => Promise<void>;
    }>;
    match?: (req: RequestInfo | URL, opts?: CacheQueryOptions) => Promise<Response | undefined>;
  };
}) {
  const listeners = new Map<string, Array<(event: any) => void>>();
  const skipWaiting = vi.fn().mockResolvedValue(undefined);
  const claim = vi.fn().mockResolvedValue(undefined);
  const selfMock = {
    location: { origin: 'https://example.com' },
    registration: { scope: 'https://example.com/' },
    skipWaiting,
    clients: { claim },
    addEventListener(type: string, cb: (event: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
  };

  const defaultCache = {
    match: vi.fn().mockResolvedValue(undefined),
    put: vi.fn().mockResolvedValue(undefined),
  };
  const cachesMock = {
    keys: options?.cachesImpl?.keys ?? vi.fn().mockResolvedValue([]),
    delete: options?.cachesImpl?.delete ?? vi.fn().mockResolvedValue(true),
    open: options?.cachesImpl?.open ?? vi.fn().mockResolvedValue(defaultCache),
    match: options?.cachesImpl?.match ?? vi.fn().mockResolvedValue(undefined),
  };
  const fetchMock = vi.fn(options?.fetchImpl ?? (async () => new Response('ok', { status: 200 })));

  const runner = new Function('self', 'caches', 'fetch', 'Request', 'Response', 'URL', swSource);
  runner(selfMock, cachesMock, fetchMock, Request, Response, URL);

  async function dispatchFetch(req: Request): Promise<{ response: Response | undefined; waitUntilCalls: Promise<unknown>[] }> {
    let responsePromise: Promise<Response> | undefined;
    const waitUntilCalls: Promise<unknown>[] = [];
    const event = {
      request: req,
      respondWith(p: Promise<Response>) {
        responsePromise = p;
      },
      waitUntil(p: Promise<unknown>) {
        waitUntilCalls.push(p);
      },
    };
    for (const cb of listeners.get('fetch') ?? []) cb(event);
    const response = responsePromise ? await responsePromise : undefined;
    await Promise.all(waitUntilCalls);
    return { response, waitUntilCalls };
  }

  async function dispatchActivate(): Promise<void> {
    const waits: Promise<unknown>[] = [];
    const event = {
      waitUntil(p: Promise<unknown>) {
        waits.push(p);
      },
    };
    for (const cb of listeners.get('activate') ?? []) cb(event);
    await Promise.all(waits);
  }

  return { listeners, skipWaiting, claim, cachesMock, defaultCache, fetchMock, dispatchFetch, dispatchActivate };
}

describe('extractIndexBundle', () => {
  it('extracts Vite entry bundle from built HTML or relative script src', () => {
    const builtHtml = '<!doctype html><html><head><script type="module" crossorigin src="./assets/index-DymbvjG1.js"></script></head></html>';
    expect(extractIndexBundle(builtHtml)).toBe('assets/index-DymbvjG1.js');

    const subpathHtml = '<script type="module" src="/PaperBridge/assets/index-XyZ999.js"></script>';
    expect(extractIndexBundle(subpathHtml)).toBe('assets/index-XyZ999.js');

    expect(extractIndexBundle('./assets/index-AbC123.js')).toBe('assets/index-AbC123.js');
  });

  it('returns null for dev HTML without built index bundle', () => {
    const devHtml = '<script type="module" src="/src/main.tsx"></script>';
    expect(extractIndexBundle(devHtml)).toBeNull();
  });
});

describe('public/sw.js (iPadOS standalone safety)', () => {
  it('keeps the version stamp placeholder expected by vite.config.ts', () => {
    expect(swSource).toMatch(/paperbridge-assets-v\d+/);
    expect(swSource).not.toContain("fetch(req, { cache: 'no-cache' })");
  });

  it('fetches navigation requests without a RequestInit object and caches HTML via waitUntil', async () => {
    const html = '<!doctype html><title>PaperBridge</title>';
    const harness = createSwHarness({
      fetchImpl: async () => new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    });
    const navReq = {
      method: 'GET',
      mode: 'navigate',
      url: 'https://example.com/',
    } as unknown as Request;

    const { response: res, waitUntilCalls } = await harness.dispatchFetch(navReq);
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe(html);
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
    expect(harness.fetchMock.mock.calls[0]).toHaveLength(1);
    expect(harness.fetchMock.mock.calls[0][0]).toBe(navReq);
    expect(waitUntilCalls).toHaveLength(1);
    expect(harness.defaultCache.put).toHaveBeenCalledTimes(2);
  });

  it('does not cache non-HTML or non-shell navigation responses as index.html', async () => {
    const harness = createSwHarness({
      fetchImpl: async () => new Response('%PDF-1.7', { status: 200, headers: { 'Content-Type': 'application/pdf' } }),
    });
    const pdfNav = {
      method: 'GET',
      mode: 'navigate',
      url: 'https://example.com/docs/paper.pdf',
    } as unknown as Request;

    const { response: res } = await harness.dispatchFetch(pdfNav);
    expect(res?.status).toBe(200);
    expect(harness.defaultCache.put).not.toHaveBeenCalled();

    const pdfAtRoot = {
      method: 'GET',
      mode: 'navigate',
      url: 'https://example.com/',
    } as unknown as Request;
    await harness.dispatchFetch(pdfAtRoot);
    expect(harness.defaultCache.put).not.toHaveBeenCalled();

    const otherAppHarness = createSwHarness({
      fetchImpl: async () => new Response('<html>other</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    });
    const otherAppNav = {
      method: 'GET',
      mode: 'navigate',
      url: 'https://example.com/other-app/index.html',
    } as unknown as Request;
    await otherAppHarness.dispatchFetch(otherAppNav);
    expect(otherAppHarness.defaultCache.put).not.toHaveBeenCalled();
  });

  it('falls back to current-version cached index.html on navigation failure and survives CacheStorage errors', async () => {
    const cachedHtml = '<!doctype html><title>Cached</title>';
    const scopedCache = {
      match: vi.fn(async (input: RequestInfo | URL) =>
        String(input) === 'https://example.com/index.html'
          ? new Response(cachedHtml, { status: 200 })
          : undefined,
      ),
      put: vi.fn().mockResolvedValue(undefined),
    };
    const fallbackHarness = createSwHarness({
      fetchImpl: async () => {
        throw new TypeError('Load failed');
      },
      cachesImpl: {
        open: vi.fn().mockResolvedValue(scopedCache),
      },
    });
    const navReq = { method: 'GET', mode: 'navigate', url: 'https://example.com/' } as unknown as Request;
    const { response: hit } = await fallbackHarness.dispatchFetch(navReq);
    expect(hit?.status).toBe(200);
    expect(await hit?.text()).toBe(cachedHtml);
    expect(fallbackHarness.cachesMock.open).toHaveBeenCalledWith('paperbridge-assets-v2');
    expect(fallbackHarness.cachesMock.match).not.toHaveBeenCalled();

    const brokenCacheHarness = createSwHarness({
      fetchImpl: async () => {
        throw new TypeError('Load failed');
      },
      cachesImpl: {
        open: vi.fn(async () => {
          throw new TypeError('Internal error');
        }),
      },
    });
    const { response: errRes } = await brokenCacheHarness.dispatchFetch(navReq);
    expect(errRes?.type).toBe('error');
  });

  it('falls back to network on /assets/* when CacheStorage throws WebKit Internal error', async () => {
    const harness = createSwHarness({
      fetchImpl: async () => new Response('console.log(1)', { status: 200 }),
      cachesImpl: {
        open: vi.fn(async () => {
          throw new TypeError('Internal error');
        }),
      },
    });
    const assetReq = new Request('https://example.com/assets/index-abc123.js', { method: 'GET' });
    const { response: res } = await harness.dispatchFetch(assetReq);
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe('console.log(1)');
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bypasses cache for pb_check using URL string and no-store', async () => {
    const harness = createSwHarness({
      fetchImpl: async () => new Response('<html></html>', { status: 200 }),
    });
    const checkReq = new Request('https://example.com/index.html?pb_check=123', { method: 'GET' });
    await harness.dispatchFetch(checkReq);
    expect(harness.fetchMock).toHaveBeenCalledWith('https://example.com/index.html?pb_check=123', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
  });

  it('prunes old paperbridge-assets caches on activate while preserving paperbridge-fonts-v1', async () => {
    const deleted: string[] = [];
    const harness = createSwHarness({
      cachesImpl: {
        keys: vi.fn().mockResolvedValue([
          'paperbridge-assets-2.3.2',
          'paperbridge-assets-v2',
          'paperbridge-fonts-v1',
          'other-cache',
        ]),
        delete: vi.fn(async (k: string) => {
          deleted.push(k);
          return true;
        }),
      },
    });
    await harness.dispatchActivate();
    expect(deleted).toEqual(['paperbridge-assets-2.3.2']);
    expect(harness.claim).toHaveBeenCalledTimes(1);
  });
});

describe('index.html boot recovery invariants', () => {
  const headScript = indexHtmlSource.match(/<title>[\s\S]*?<\/title>\s*<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  const bodyScript = indexHtmlSource.match(/<div id="root">[\s\S]*?<\/div>\s*<\/div>\s*<script>([\s\S]*?)<\/script>/)?.[1] ?? '';

  function runBootScripts() {
    vi.useFakeTimers();
    const listeners = new Map<string, Array<(ev: any) => void>>();
    const storage = new Map<string, string>();
    const replace = vi.fn();
    const reload = vi.fn();
    const unregisterOwn = vi.fn().mockResolvedValue(true);
    const unregisterOther = vi.fn().mockResolvedValue(true);
    const deletedCaches: string[] = [];

    const windowMock: any = {
      location: { href: 'https://example.com/paperbridge/', pathname: '/paperbridge/', search: '', hash: '' },
      history: { replaceState: vi.fn() },
      sessionStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
      caches: {
        keys: vi.fn().mockResolvedValue(['paperbridge-assets-2.3.3', 'paperbridge-fonts-v1']),
        delete: vi.fn(async (k: string) => {
          deletedCaches.push(k);
          return true;
        }),
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener(type: string, cb: (ev: any) => void) {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      },
      removeEventListener(type: string, cb: (ev: any) => void) {
        const list = listeners.get(type) ?? [];
        listeners.set(type, list.filter((x) => x !== cb));
      },
    };
    windowMock.location.replace = replace;
    windowMock.location.reload = reload;

    const navigatorMock = {
      serviceWorker: {
        getRegistrations: vi.fn().mockResolvedValue([
          { scope: 'https://example.com/paperbridge/', active: { scriptURL: 'https://example.com/paperbridge/sw.js' }, unregister: unregisterOwn },
          { scope: 'https://example.com/paperbridge/', active: { scriptURL: 'https://example.com/paperbridge/other.js' }, unregister: unregisterOther },
          { scope: 'https://example.com/other-app/', active: { scriptURL: 'https://example.com/paperbridge/sw.js' }, unregister: unregisterOther },
          { scope: 'https://example.com/other-app/', active: { scriptURL: 'https://example.com/other-app/sw.js' }, unregister: unregisterOther },
        ]),
      },
    };

    const makeEl = (tag: string) => {
      const el: any = {
        tagName: tag.toUpperCase(),
        children: [] as any[],
        textContent: '',
        className: '',
        id: '',
        type: '',
        disabled: false,
        firstChild: null,
        appendChild(c: any) {
          el.children.push(c);
          el.firstChild = el.children[0] ?? null;
        },
        removeChild(c: any) {
          el.children = el.children.filter((x: any) => x !== c);
          el.firstChild = el.children[0] ?? null;
        },
        addEventListener: vi.fn(),
      };
      return el;
    };
    const rootEl = makeEl('div');
    const docMock = {
      getElementById: (id: string) => (id === 'root' ? rootEl : null),
      createElement: makeEl,
    };

    new Function('window', 'document', 'navigator', 'URL', headScript)(windowMock, docMock, navigatorMock, URL);
    return {
      windowMock,
      docMock,
      rootEl,
      listeners,
      storage,
      replace,
      reload,
      unregisterOwn,
      unregisterOther,
      deletedCaches,
      runBody: () => new Function('window', 'document', 'navigator', 'URL', bodyScript)(windowMock, docMock, navigatorMock, URL),
    };
  }

  it('registers early error capture in <head> before module/stylesheet tags and buffers errors', () => {
    expect(headScript.length).toBeGreaterThan(0);
    expect(bodyScript.length).toBeGreaterThan(0);
    const ctx = runBootScripts();
    for (const cb of ctx.listeners.get('error') ?? []) {
      cb({ message: 'early boot error', filename: 'index.js' });
    }
    expect(ctx.windowMock.__pbEarlyErrors).toEqual(['early boot error (index.js)']);
  });

  it('cancels pending auto-reload and destructive cleanup if React mounts before recovery executes', async () => {
    const ctx = runBootScripts();
    ctx.runBody();
    ctx.windowMock.__pbBootErrorHandler('transient error');
    ctx.windowMock.__pbMarkMounted();
    await Promise.resolve();
    await Promise.resolve();
    vi.runAllTimers();
    expect(ctx.replace).not.toHaveBeenCalled();
    expect(ctx.deletedCaches).toEqual([]);
    expect(ctx.unregisterOwn).not.toHaveBeenCalled();
    expect(ctx.unregisterOther).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('renders fatal error card via __pbShowFatalError even after mount', () => {
    const ctx = runBootScripts();
    ctx.runBody();
    ctx.windowMock.__pbMarkMounted();
    ctx.windowMock.__pbShowFatalError('boom stack');
    expect(ctx.rootEl.children.length).toBe(1);
    const card = ctx.rootEl.children[0].children[0];
    expect(card.children[2].textContent).toBe('boom stack');
    vi.useRealTimers();
  });

  it('unregisters only PaperBridge SW scope and preserves paperbridge-fonts-v1', async () => {
    const ctx = runBootScripts();
    ctx.runBody();
    ctx.windowMock.__pbRecoverAndReload(true);
    await vi.waitFor(() => expect(ctx.replace).toHaveBeenCalledTimes(1));
    expect(ctx.unregisterOwn).toHaveBeenCalledTimes(1);
    expect(ctx.unregisterOther).not.toHaveBeenCalled();
    expect(ctx.deletedCaches).toEqual(['paperbridge-assets-2.3.3']);
    vi.useRealTimers();
  });

  it('shows timeout card without clearing caches or auto-reloading on 7s timeout', () => {
    const ctx = runBootScripts();
    ctx.runBody();
    vi.advanceTimersByTime(7000);
    expect(ctx.replace).not.toHaveBeenCalled();
    expect(ctx.unregisterOwn).not.toHaveBeenCalled();
    expect(ctx.deletedCaches).toEqual([]);
    expect(ctx.rootEl.children.length).toBe(1);
    vi.useRealTimers();
  });
});

describe('public/manifest.webmanifest', () => {
  it('uses standalone display without display_override', () => {
    const manifest = JSON.parse(manifestSource) as Record<string, unknown>;
    expect(manifest.display).toBe('standalone');
    expect(manifest.display_override).toBeUndefined();
    expect(manifest.id).toBe('./');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
  });
});
