import { useEffect, useState } from 'react';
import { db } from '../db/db';
import { clearAnnotationUndo, undoAnnotation } from '../lib/annotationUndo';
import { openSettings } from '../lib/nav';
import { toast } from '../ui/feedback';
import { openPdf, type PDFLoadingTask } from '../pdf/loader';
import { getFullTextLiveState, invalidateTranslations, stopFullText } from '../services/fulltext';
import { ensurePdfBlobDownloaded } from '../services/sync';
import { resolveInitialViewMode, useReader } from '../store/reader';
import { useSettings } from '../store/settings';
import { getReaderSnapshot, getWarmPdf, saveReaderSnapshot, setWarmPdf, useTabs } from '../store/tabs';
import { useTheme } from '../theme/runtime';
import { Icon } from '../ui/Icon';
import { Pane } from '../ui/Pane';
import { usePaneWidth } from '../ui/usePaneWidth';
import { OutlineSidebar } from './OutlineSidebar';
import { PdfSearchBar } from './PdfSearchBar';
import { PdfView } from './PdfView';
import { setImmersed } from './reader/immersed';
import { ReaderBar } from './reader/ReaderBar';
import { SelectionBar } from './reader/SelectionBar';
import { ToolStrip } from './reader/ToolStrip';
import { SidePanel } from './SidePanel';

export function Reader({ docId, active = true }: { docId: string; active?: boolean }) {
  const [error, setError] = useState('');
  const [loadMsg, setLoadMsg] = useState('');
  const pdf = useReader((s) => (s.docId === docId ? s.pdf : null));
  const title = useReader((s) => (s.docId === docId ? s.title : ''));
  const readerDocId = useReader((s) => s.docId);
  const readerSideTab = useReader((s) => s.sideTab);
  const fullTextError = useReader((s) => (s.docId === docId ? s.fullTextError : ''));
  const pendingPage = useTabs((s) => (s.pendingPage?.docId === docId ? s.pendingPage : null));

  // Warm the CJK font cache only after the foreground PDF is loaded,
  // so the ~15 MB font download never competes with on-demand cloud PDF fetching.
  useEffect(() => {
    if (!pdf) return;
    const run = () => void import('../pdfout/fonts').then((m) => m.prefetchCjkFont());
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 8000 });
      return () => cancelIdleCallback(id);
    }
    const t = setTimeout(run, 3000);
    return () => clearTimeout(t);
  }, [pdf]);

  useEffect(() => {
    let cancelled = false;
    let freshTask: PDFLoadingTask | null = null;
    (async () => {
      setLoadMsg('');
      const doc = await db.docs.get(docId);
      if (!doc || doc.deletedAt) {
        useTabs.getState().closeTab(docId);
        return;
      }
      let loaded = getWarmPdf(docId)?.pdf;
      if (!loaded) {
        let blob = await db.blobs.get(docId);
        if (!blob && doc.hasPdf && doc.hash) {
          setLoadMsg('正在从云端获取 PDF…');
          await ensurePdfBlobDownloaded(docId, {
            priority: 'foreground',
            onProgress: (loadedBytes, totalBytes) => {
              if (cancelled) return;
              if (totalBytes > 0) {
                const pct = Math.min(100, Math.round((loadedBytes / totalBytes) * 100));
                setLoadMsg(`正在从云端下载 PDF… ${(loadedBytes / 1048576).toFixed(1)} / ${(totalBytes / 1048576).toFixed(1)} MB (${pct}%)`);
              } else if (loadedBytes > 0) {
                setLoadMsg(`正在从云端下载 PDF… ${(loadedBytes / 1048576).toFixed(1)} MB`);
              }
            },
          });
          if (cancelled) return;
          blob = await db.blobs.get(docId);
        }
        if (!blob) throw new Error('当前条目暂无 PDF 附件，请返回文库并在详情面板中下载或附加 PDF。');
        if (!cancelled) setLoadMsg('正在解析 PDF…');
        const bytes = await blob.blob.arrayBuffer();
        if (cancelled) return;
        freshTask = openPdf(bytes);
        loaded = await freshTask.promise;
        if (cancelled) {
          void freshTask.destroy();
          return;
        }
        setWarmPdf(docId, freshTask, loaded);
      }
      if (cancelled) return;
      setLoadMsg('');
      const baseSnap = getReaderSnapshot(docId);
      const live = getFullTextLiveState(docId);
      const jump = useTabs.getState().consumePendingPage(docId);
      const start = jump ? jump - 1 : (baseSnap?.currentPage ?? doc.lastPage);
      const clamped = Math.max(0, Math.min(start, loaded.numPages - 1));
      const cachedCount = !baseSnap?.viewMode && !doc.lastViewMode ? await db.translations.where('docId').equals(docId).count() : 0;
      if (cancelled) return;
      const initialViewMode = resolveInitialViewMode({
        snapshotViewMode: baseSnap?.viewMode,
        savedViewMode: doc.lastViewMode,
        cachedTranslationsCount: cachedCount,
        isNarrowScreen: window.innerWidth < 760,
      });
      const stNow = useReader.getState();
      const savedSideTab = useTabs.getState().tabs.find((t) => t.docId === docId)?.sideTab;
      const snap = baseSnap
        ? live
          ? { ...baseSnap, pageStates: live.pageStates, pageDiags: live.pageDiags, paraStates: live.paraStates }
          : baseSnap
        : live
          ? {
              currentPage: clamped,
              scale: stNow.scale,
              fit: stNow.fit,
              viewMode: initialViewMode,
              sideTab: savedSideTab ?? stNow.sideTab,
              sideOpen: stNow.sideOpen,
              pageStates: live.pageStates,
              pageDiags: live.pageDiags,
              paraStates: live.paraStates,
              transVersion: stNow.transVersion,
            }
          : undefined;
      stNow.open(docId, doc.title, loaded, clamped, snap, initialViewMode, savedSideTab);
      useTabs.getState().updateTab(docId, { title: doc.title, page: clamped });
      if (useTabs.getState().active.kind === 'doc') document.title = `${doc.title} · PaperBridge`;
      const openedAt = Date.now();
      await db.docs.update(docId, {
        lastOpenedAt: openedAt,
        updatedAt: openedAt,
        ...(doc.status === 'unread' ? { status: 'reading' as const } : {}),
      });
    })().catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));

    return () => {
      cancelled = true;
      const st = useReader.getState();
      const stillOpen = useTabs.getState().tabs.some((t) => t.docId === docId);
      // Preserve reading & translated page state when switching to another tab (if this tab is still open)
      if (st.docId === docId && stillOpen) {
        saveReaderSnapshot(docId, {
          currentPage: st.currentPage,
          scale: st.scale,
          fit: st.fit,
          viewMode: st.viewMode,
          sideTab: st.sideTab,
          sideOpen: st.sideOpen,
          setAside: st.setAside,
          pageStates: st.pageStates,
          pageDiags: st.pageDiags,
          paraStates: st.paraStates,
          transVersion: st.transVersion,
        });
        useTabs.getState().updateTab(docId, { page: st.currentPage });
      }
      if (!stillOpen) {
        stopFullText(docId);
        clearAnnotationUndo(docId);
      }
      if (st.docId === docId) st.close();
      if (freshTask && !getWarmPdf(docId)) void freshTask.destroy();
    };
  }, [docId]);

  // Handle jump-to-page requests when this Reader is already mounted (e.g. clicking a note from Library/Notes)
  useEffect(() => {
    if (!pendingPage || !pdf) return;
    const p = useTabs.getState().consumePendingPage(docId);
    if (p && p > 0) {
      useReader.getState().scrollTo(Math.max(0, Math.min(p - 1, pdf.numPages - 1)));
    }
  }, [pendingPage, pdf, docId]);

  // Persist the active side panel tab per open tab so reload lands back in Q&A / sub-session.
  useEffect(() => {
    if (readerDocId !== docId) return;
    const curTab = useTabs.getState().tabs.find((t) => t.docId === docId);
    if (curTab && curTab.sideTab !== readerSideTab) {
      useTabs.getState().updateTab(docId, { sideTab: readerSideTab });
    }
  }, [docId, readerDocId, readerSideTab]);

  // Keep window title synced when switching back to this tab
  useEffect(() => {
    if (active && title) document.title = `${title} · PaperBridge`;
  }, [active, title]);

  // Translation-affecting settings changed → stop the run and re-read the cache.
  useEffect(
    () =>
      useSettings.subscribe((s, prev) => {
        const cfg = s.providers.find((p) => p.id === s.translateProviderId);
        const prevCfg = prev.providers.find((p) => p.id === prev.translateProviderId);
        if (
          s.translateProviderId !== prev.translateProviderId ||
          s.sourceLang !== prev.sourceLang ||
          s.targetLang !== prev.targetLang ||
          s.prompts.translateSystem !== prev.prompts.translateSystem ||
          JSON.stringify(cfg) !== JSON.stringify(prevCfg)
        )
          invalidateTranslations();
      }),
    [],
  );

  // persist reading position (debounced so fast scrolling doesn't trigger extra syncs)
  const currentPage = useReader((s) => s.currentPage);
  useEffect(() => {
    if (!pdf) return;
    const t = setTimeout(() => void db.docs.update(docId, { lastPage: currentPage }), 2000);
    return () => clearTimeout(t);
  }, [currentPage, pdf, docId]);

  useReaderKeys(active);
  // 用系统的办法退出了全屏，沉浸也跟着退
  useEffect(() => {
    const onChange = () => !document.fullscreenElement && setImmersed(false);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const outlineOpen = useReader((s) => s.outlineOpen);
  const sideOpen = useReader((s) => s.sideOpen);
  const immersed = useReader((s) => s.focusMode);
  const tinted = useTheme((s) => !!s.reader);
  const outline = usePaneWidth({ key: 'paperbridge.outlineWidth', min: 180, max: 420, initial: 240, edge: 'right', onDrag: setResizing });
  const side = usePaneWidth({
    key: 'paperbridge.sideWidth',
    min: 300,
    // 论文至少留出 400px
    max: () => window.innerWidth - (outlineOpen ? outline.width : 0) - 400,
    initial: () => Math.min(420, Math.round(window.innerWidth * 0.32)),
    edge: 'left',
    onDrag: setResizing,
  });

  if (error) {
    return (
      <div className="reader-fail">
        <div className="note-box err">
          <Icon name="err" />
          <div>{error}</div>
        </div>
        <div className="line">
          <button type="button" className="btn primary" onClick={() => useTabs.getState().activateLibrary()}>
            返回文库
          </button>
          <button type="button" className="btn" onClick={() => useTabs.getState().closeTab(docId)}>
            关闭这一篇
          </button>
        </div>
      </div>
    );
  }

  const { setOutlineOpen, toggleSide, setFullTextError } = useReader.getState();
  return (
    <div
      className="reader"
      data-scope={tinted ? 'reader' : undefined}
      data-lead={outlineOpen || undefined}
      data-trail={sideOpen || undefined}
      data-immersed={immersed || undefined}
      style={{ '--lead-w': `${outline.width}px`, '--trail-w': `${side.width}px` } as React.CSSProperties}
    >
      <ReaderBar />
      <Pane side="lead" label="目录" className="toc" open={outlineOpen} width={outline.width} dragging={outline.dragging} paneRef={outline.paneRef} onDismiss={() => setOutlineOpen(false)}>
        <OutlineSidebar />
        <div {...outline.handle} />
      </Pane>
      <div className="desk">
        {pdf ? (
          <PdfView />
        ) : (
          <div className="desk-wait">
            <span className="spin" />
            {loadMsg && <p className="hint">{loadMsg}</p>}
          </div>
        )}
        <ToolStrip />
        <PdfSearchBar />
        {fullTextError && (
          <div className="desk-note note-box err" role="alert">
            <Icon name="err" />
            <div>
              {fullTextError}
              {/尚未配置|401|403|Key|模型|端点|认证|权限/i.test(fullTextError) && (
                <button type="button" className="btn sm" onClick={() => openSettings('providers')}>
                  去设置
                </button>
              )}
            </div>
            <button type="button" className="tool sm" aria-label="关闭提示" onClick={() => setFullTextError('')}>
              <Icon name="close" size="sm" />
            </button>
          </div>
        )}
      </div>
      <Pane side="trail" label="右栏" className="side" open={sideOpen} width={side.width} dragging={side.dragging} paneRef={side.paneRef} onDismiss={toggleSide}>
        <SidePanel />
        <div {...side.handle} />
      </Pane>
      {immersed && (
        <button type="button" className="unimmerse tool" aria-label="退出沉浸阅读" data-tip="退出沉浸阅读 (Esc)" onClick={() => setImmersed(false)}>
          <Icon name="minimize" />
        </button>
      )}
      {active && <SelectionBar />}
    </div>
  );
}

const setResizing = (on: boolean) => useReader.getState().setSideResizing(on);

function useReaderKeys(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const st = useReader.getState();
      const cmd = e.ctrlKey || e.metaKey;
      if (e.isComposing || document.querySelector('.scrim')) return;
      if (cmd && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        st.openSearch();
        return;
      }
      if (e.key === 'Escape') {
        if (document.querySelector('.pop')) return;
        if (st.cropDraft) st.setCropDraft(null);
        else if (st.cropMode) st.setCropMode(false);
        else if (st.searchOpen) st.closeSearch();
        else if (st.inkTool !== 'none') st.setInkTool('none');
        else {
          // 选着字的时候，先只放开选中的
          if (window.getSelection()?.isCollapsed ?? true) setImmersed(false);
          st.setSelection(null);
          st.setPinnedSelection(null);
          window.getSelection()?.removeAllRanges();
          return;
        }
        e.preventDefault();
        return;
      }
      const target = e.target as HTMLElement;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable || !cmd) return;
      if (!e.shiftKey && e.key.toLowerCase() === 'z' && st.docId) {
        // CropLayer owns Ctrl/Cmd+Z while cropping or annotating a crop box.
        if (st.cropMode || st.cropDraft) return;
        e.preventDefault();
        void undoAnnotation(st.docId).then((msg) => {
          if (msg) toast(msg, 'undo');
        });
        return;
      }
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        st.setScale(st.scale * 1.1);
      } else if (e.key === '-') {
        e.preventDefault();
        st.setScale(st.scale / 1.1);
      } else if (e.key === '0') {
        e.preventDefault();
        st.setFit('auto');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);
}
