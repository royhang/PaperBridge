import { lazy, Suspense, useEffect, useState } from 'react';
import { LibraryPage } from './components/library/LibraryPage';
import { TabBar } from './components/TabBar';
import { listCollectionsSorted } from './db/db';
import { desktop } from './lib/desktop';
import type { SettingsSection } from './lib/nav';
import { resolveIsDark, resolvePdfTheme } from './lib/theme';
import { importPdfBytes, saveConnectorItem, type ConnectorSavePayload } from './library/service';
import { initAutoSync } from './services/sync';
import { useSettings } from './store/settings';
import { usePdfExport } from './store/pdfExport';
import { useReader } from './store/reader';
import { useTabs } from './store/tabs';

const NotesOverview = lazy(() => import('./components/library/NotesOverview').then((m) => ({ default: m.NotesOverview })));
const PdfExportDialog = lazy(() => import('./components/PdfExportDialog').then((m) => ({ default: m.PdfExportDialog })));
const Reader = lazy(() => import('./components/Reader').then((m) => ({ default: m.Reader })));
const SettingsDialog = lazy(() => import('./components/SettingsDialog').then((m) => ({ default: m.SettingsDialog })));

function applyHash(hash: string) {
  const docMatch = hash.match(/^#\/doc\/([^/?]+)(?:\?(.*))?/);
  if (docMatch) {
    const id = decodeURIComponent(docMatch[1]);
    const page = Number(new URLSearchParams(docMatch[2] ?? '').get('page')) || undefined;
    useTabs.getState().openDoc(id, { page });
    return true;
  }
  if (hash.startsWith('#/notes')) {
    useTabs.getState().activateNotes();
    return true;
  }
  if (hash === '#/' || hash === '#') {
    useTabs.getState().activateLibrary();
    return true;
  }
  return false;
}

export default function App() {
  const active = useTabs((s) => s.active);
  const lastDocId = useTabs((s) => s.lastDocId);
  const focusMode = useReader((s) => s.focusMode);
  const theme = useSettings((s) => s.theme);
  const pdfTheme = useSettings((s) => s.pdfTheme);
  const fontSize = useSettings((s) => s.readerFontSize);
  const [settingsOpen, setSettingsOpen] = useState<SettingsSection | null>(null);
  const exportDialogDocId = usePdfExport((s) => s.dialogDocId);

  // Sync URL hash with multi-tab workspace on mount and browser Back/Forward
  useEffect(() => {
    if (location.hash) applyHash(location.hash);
    const onHash = () => {
      if (!applyHash(location.hash)) useTabs.getState().activateLibrary();
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const el = document.documentElement;
    if (theme === 'system') el.removeAttribute('data-theme');
    else el.setAttribute('data-theme', theme);
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const applyDerived = () => {
      const dark = resolveIsDark(theme, !!mq?.matches);
      // Dark mode automatically applies eye-comfort night paper to PDFs unless user overrides
      const resolvedPdf = resolvePdfTheme(pdfTheme, dark);
      el.setAttribute('data-pdf-theme', resolvedPdf);
      // Keep iPadOS / iOS / Android status bar seamlessly matched to the app chrome color
      const chromeColor = dark ? '#14161a' : '#eaedf2';
      desktop()?.setChromeTheme?.(dark, chromeColor);
      document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => {
        m.removeAttribute('media');
        m.content = chromeColor;
      });
    };
    applyDerived();
    mq?.addEventListener?.('change', applyDerived);
    return () => mq?.removeEventListener?.('change', applyDerived);
  }, [theme, pdfTheme]);

  useEffect(() => {
    document.documentElement.style.setProperty('--reader-font', `${fontSize}px`);
  }, [fontSize]);

  // Update browser/window title for Library & Notes tabs
  useEffect(() => {
    if (active.kind === 'library') document.title = 'PaperBridge · 我的文库';
    else if (active.kind === 'notes') document.title = 'PaperBridge · 全部笔记';
  }, [active]);

  // Global Zotero-like tab shortcuts: Alt+1 (Library), Alt+2..9 (doc tabs), Alt+[/] (prev/next), Alt+W (close tab)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const st = useTabs.getState();

      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (e.key === '1') {
          e.preventDefault();
          st.activateLibrary();
          return;
        }
        const digit = Number(e.key);
        if (digit >= 2 && digit <= 9) {
          const target = st.tabs[digit - 2];
          if (target) {
            e.preventDefault();
            st.activateDoc(target.docId);
          }
          return;
        }
        if (e.key === '[' || e.key === ']') {
          const order: ({ kind: 'library' } | { kind: 'notes' } | { kind: 'doc'; docId: string })[] = [
            { kind: 'library' },
            { kind: 'notes' },
            ...st.tabs.map((t) => ({ kind: 'doc' as const, docId: t.docId })),
          ];
          const curIdx = order.findIndex((o) =>
            o.kind === st.active.kind && (o.kind !== 'doc' || (st.active.kind === 'doc' && o.docId === st.active.docId)),
          );
          const next = order[(curIdx + (e.key === ']' ? 1 : order.length - 1)) % order.length];
          if (next) {
            e.preventDefault();
            if (next.kind === 'library') st.activateLibrary();
            else if (next.kind === 'notes') st.activateNotes();
            else st.activateDoc(next.docId);
          }
          return;
        }
        if (e.key.toLowerCase() === 'w' && st.active.kind === 'doc') {
          e.preventDefault();
          st.closeTab(st.active.docId);
          return;
        }
      }

      // Desktop client: Ctrl/Cmd+W closes active doc tab instead of closing the app window
      if (desktop() && (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'w' && st.active.kind === 'doc') {
        e.preventDefault();
        st.closeTab(st.active.docId);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Desktop client: PDFs opened from the OS & browser connector requests (127.0.0.1:23129)
  useEffect(() => {
    const d = desktop();
    d?.onOpenFiles?.(async (files) => {
      const opened: { id: string; title: string }[] = [];
      for (const f of files) {
        try {
          const data = f.data.slice().buffer as ArrayBuffer;
          const res = await importPdfBytes(data, f.name);
          opened.push({ id: res.docId, title: res.title });
        } catch (e) {
          console.warn('open failed', f.name, e);
        }
      }
      opened.forEach((o, i) => {
        useTabs.getState().openDoc(o.id, { title: o.title, background: i < opened.length - 1 });
      });
    });
    d?.onConnectorRequest?.(async (action, payload) => {
      if (action === 'collections') {
        const collections = await listCollectionsSorted();
        return { collections };
      }
      if (action === 'save') {
        return saveConnectorItem(payload as ConnectorSavePayload);
      }
      throw new Error(`Unknown connector action: ${action}`);
    });
  }, []);

  useEffect(() => {
    initAutoSync();
  }, []);

  useEffect(() => {
    const open = (e: Event) => setSettingsOpen(((e as CustomEvent).detail as SettingsSection) ?? 'providers');
    window.addEventListener('open-settings', open);
    return () => window.removeEventListener('open-settings', open);
  }, []);

  // Android APK hardware/gesture back button handler
  useEffect(() => {
    const w = window as unknown as { __pbAndroidBack?: () => boolean };
    w.__pbAndroidBack = () => {
      if (exportDialogDocId) {
        usePdfExport.getState().closeDialog();
        return true;
      }
      if (settingsOpen) {
        setSettingsOpen(null);
        return true;
      }
      const r = useReader.getState();
      if (r.focusMode) {
        r.setFocusMode(false);
        return true;
      }
      if (r.sideOpen && useTabs.getState().active.kind === 'doc' && window.innerWidth <= 900) {
        r.toggleSide();
        return true;
      }
      const tabs = useTabs.getState();
      if (tabs.active.kind !== 'library') {
        tabs.activateLibrary();
        return true;
      }
      return false;
    };
    return () => {
      delete w.__pbAndroidBack;
    };
  }, [settingsOpen, exportDialogDocId]);

  const mountedDocId = active.kind === 'doc' ? active.docId : lastDocId;
  const hideTabBar = active.kind === 'doc' && focusMode;

  return (
    <div className="app-shell">
      {!hideTabBar && <TabBar />}
      <div className="app-stage">
        {/* Keep Library mounted so scroll position, search, and selection persist across tab switches */}
        <div className="stage-pane" style={{ display: active.kind === 'library' ? 'flex' : 'none' }}>
          <LibraryPage />
        </div>
        {active.kind === 'notes' && (
          <div className="stage-pane">
            <Suspense fallback={<div className="center-msg"><span className="spinner" /> 加载笔记…</div>}>
              <NotesOverview />
            </Suspense>
          </div>
        )}
        {/* Keep active/recent Reader mounted while peeking at Library/Notes so translation keeps running */}
        {mountedDocId && (
          <div className="stage-pane" style={{ display: active.kind === 'doc' ? 'flex' : 'none' }}>
            <Suspense fallback={<div className="center-msg"><span className="spinner" /> 加载阅读器…</div>}>
              <Reader key={mountedDocId} docId={mountedDocId} active={active.kind === 'doc'} />
            </Suspense>
          </div>
        )}
      </div>
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsDialog initial={settingsOpen} onClose={() => setSettingsOpen(null)} />
        </Suspense>
      )}
      {exportDialogDocId && (
        <Suspense fallback={null}>
          <PdfExportDialog docId={exportDialogDocId} onClose={() => usePdfExport.getState().closeDialog()} />
        </Suspense>
      )}
    </div>
  );
}
