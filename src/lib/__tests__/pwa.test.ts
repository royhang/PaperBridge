import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { extractIndexBundle } from '../pwa';

const swSource = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
const manifestSource = readFileSync(resolve(process.cwd(), 'public/manifest.webmanifest'), 'utf8');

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

  async function dispatchFetch(req: Request): Promise<Response | undefined> {
    let responsePromise: Promise<Response> | undefined;
    const event = {
      request: req,
      respondWith(p: Promise<Response>) {
        responsePromise = p;
      },
    };
    for (const cb of listeners.get('fetch') ?? []) cb(event);
    return responsePromise ? await responsePromise : undefined;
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

  it('fetches navigation requests without a RequestInit object', async () => {
    const html = '<!doctype html><title>PaperBridge</title>';
    const harness = createSwHarness({
      fetchImpl: async () => new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    });
    const navReq = {
      method: 'GET',
      mode: 'navigate',
      url: 'https://example.com/',
    } as unknown as Request;

    const res = await harness.dispatchFetch(navReq);
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe(html);
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
    expect(harness.fetchMock.mock.calls[0]).toHaveLength(1);
    expect(harness.fetchMock.mock.calls[0][0]).toBe(navReq);
  });

  it('falls back to cached index.html on navigation failure and survives CacheStorage errors', async () => {
    const cachedHtml = '<!doctype html><title>Cached</title>';
    const fallbackHarness = createSwHarness({
      fetchImpl: async () => {
        throw new TypeError('Load failed');
      },
      cachesImpl: {
        match: vi.fn(async (input: RequestInfo | URL) =>
          String(input) === 'https://example.com/index.html'
            ? new Response(cachedHtml, { status: 200 })
            : undefined,
        ),
      },
    });
    const navReq = { method: 'GET', mode: 'navigate', url: 'https://example.com/' } as unknown as Request;
    const hit = await fallbackHarness.dispatchFetch(navReq);
    expect(hit?.status).toBe(200);
    expect(await hit?.text()).toBe(cachedHtml);

    const brokenCacheHarness = createSwHarness({
      fetchImpl: async () => {
        throw new TypeError('Load failed');
      },
      cachesImpl: {
        match: vi.fn(async () => {
          throw new TypeError('Internal error');
        }),
      },
    });
    const errRes = await brokenCacheHarness.dispatchFetch(navReq);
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
    const res = await harness.dispatchFetch(assetReq);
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
