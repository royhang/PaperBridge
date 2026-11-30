import { create } from 'zustand';
import { desktop } from './desktop';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface PwaStore {
  canInstall: boolean;
  installed: boolean;
  webUpdateReady: boolean;
  checkingWebUpdate: boolean;
  promptInstall: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
  checkWebUpdate: () => Promise<'update' | 'latest' | 'skipped'>;
  applyWebUpdate: () => Promise<void>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let initialized = false;
let lastWebCheckAt = 0;
const AUTO_CHECK_MIN_MS = 60_000;
const AUTO_CHECK_INTERVAL_MS = 5 * 60_000;

/** Extract the Vite entry bundle identifier (e.g. `assets/index-AbC123.js`) from HTML or script src. */
export function extractIndexBundle(htmlOrSrc: string): string | null {
  const m = /assets\/index-[^"'?\s<>]+\.js/.exec(htmlOrSrc);
  return m ? m[0] : null;
}

function currentIndexBundle(): string | null {
  if (typeof document === 'undefined') return null;
  const src = document.querySelector<HTMLScriptElement>('script[src*="assets/index-"]')?.getAttribute('src');
  return src ? extractIndexBundle(src) : null;
}

function isStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean(window.matchMedia?.('(display-mode: fullscreen)').matches) ||
    (navigator as { standalone?: boolean }).standalone === true
  );
}

export const usePwaInstall = create<PwaStore>((set) => ({
  canInstall: false,
  installed: isStandaloneMode(),
  webUpdateReady: false,
  checkingWebUpdate: false,
  promptInstall: async () => {
    if (!deferredPrompt) return 'unavailable';
    const ev = deferredPrompt;
    deferredPrompt = null;
    set({ canInstall: false });
    await ev.prompt();
    const { outcome } = await ev.userChoice;
    if (outcome === 'accepted') set({ installed: true });
    return outcome;
  },
  checkWebUpdate: async () => {
    if (typeof window === 'undefined' || desktop() || import.meta.env.DEV) return 'skipped';
    const current = currentIndexBundle();
    if (!current) return 'skipped';
    set({ checkingWebUpdate: true });
    try {
      const res = await fetch(`./index.html?pb_check=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return 'skipped';
      const remote = extractIndexBundle(await res.text());
      if (remote && remote !== current) {
        set({ webUpdateReady: true });
        return 'update';
      }
      return 'latest';
    } catch {
      return 'skipped';
    } finally {
      lastWebCheckAt = Date.now();
      set({ checkingWebUpdate: false });
    }
  },
  applyWebUpdate: async () => {
    if (typeof window === 'undefined') return;
    try {
      const reg = await navigator.serviceWorker?.getRegistration?.();
      await reg?.update().catch(() => {});
    } catch {
      /* ignore */
    }
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(
          keys.map(async (k) => {
            const c = await caches.open(k);
            const reqs = await c.keys();
            await Promise.all(
              reqs
                .filter((r) => {
                  const p = new URL(r.url).pathname;
                  return p === '/' || p.endsWith('/') || p.endsWith('/index.html');
                })
                .map((r) => c.delete(r)),
            );
          }),
        );
      }
    } catch {
      /* ignore */
    }
    window.location.reload();
  },
}));

function maybeAutoCheckWebUpdate() {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  if (Date.now() - lastWebCheckAt < AUTO_CHECK_MIN_MS) return;
  void usePwaInstall.getState().checkWebUpdate();
}

export function initPwa() {
  if (initialized || typeof window === 'undefined' || desktop()) return;
  initialized = true;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    usePwaInstall.setState({ canInstall: true });
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    usePwaInstall.setState({ canInstall: false, installed: true });
  });

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      void navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
        /* ignore registration errors on unsupported origins */
      });
    });
  }

  if (!import.meta.env.DEV) {
    window.addEventListener('load', () => {
      window.setTimeout(() => maybeAutoCheckWebUpdate(), 3000);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') maybeAutoCheckWebUpdate();
    });
    window.addEventListener('pageshow', (e) => {
      if ((e as PageTransitionEvent).persisted) maybeAutoCheckWebUpdate();
    });
    window.setInterval(() => maybeAutoCheckWebUpdate(), AUTO_CHECK_INTERVAL_MS);
  }
}
