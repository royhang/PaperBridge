import { useEffect, useRef, useState } from 'react';
import { db, uid, type HighlightColor } from '../db/db';
import { inkStrokeLayer } from '../lib/ink';
import { isTouchTabletOrMobile } from '../lib/perf';
import { nextPdfTheme, resolvePdfTheme, useResolvedDark } from '../lib/theme';
import { openPdf, type PDFLoadingTask } from '../pdf/loader';
import { getFullTextLiveState, invalidateTranslations, pauseFullText, resumeFullText, runFullText, stopFullText } from '../services/fulltext';
import { ensurePdfBlobDownloaded } from '../services/sync';
import { usePdfExport } from '../store/pdfExport';
import { resolveInitialViewMode, useReader } from '../store/reader';
import { useSettings } from '../store/settings';
import { getReaderSnapshot, getWarmPdf, saveReaderSnapshot, setWarmPdf, useTabs } from '../store/tabs';
import { openSettings } from '../lib/nav';
import { Icon } from './Icon';
import { OutlineSidebar } from './OutlineSidebar';
import { PdfSearchBar } from './PdfSearchBar';
import { PdfView } from './PdfView';
import { SidePanel } from './SidePanel';

export function Reader({ docId, active = true }: { docId: string; active?: boolean }) {
  const [error, setError] = useState('');
  const [loadMsg, setLoadMsg] = useState('');
  const pdf = useReader((s) => (s.docId === docId ? s.pdf : null));
  const title = useReader((s) => (s.docId === docId ? s.title : ''));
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
        if (!blob) throw new Error('这个条目还没有 PDF。请回到「我的文库」，在右侧详情面板中「获取 PDF」或「附加 PDF」。');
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
      if (!cancelled) setLoadMsg('');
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
      const snap = baseSnap
        ? live
          ? { ...baseSnap, pageStates: live.pageStates, pageDiags: live.pageDiags, paraStates: live.paraStates }
          : baseSnap
        : live
          ? {
              currentPage: clamped,
              scale: stNow.scale,
              fitWidth: stNow.fitWidth,
              viewMode: initialViewMode,
              sideTab: stNow.sideTab,
              sideOpen: stNow.sideOpen,
              pageStates: live.pageStates,
              pageDiags: live.pageDiags,
              paraStates: live.paraStates,
              transVersion: stNow.transVersion,
            }
          : undefined;
      stNow.open(docId, doc.title, loaded, clamped, snap, initialViewMode);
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
          fitWidth: st.fitWidth,
          viewMode: st.viewMode,
          sideTab: st.sideTab,
          sideOpen: st.sideOpen,
          pageStates: st.pageStates,
          pageDiags: st.pageDiags,
          paraStates: st.paraStates,
          transVersion: st.transVersion,
        });
        useTabs.getState().updateTab(docId, { page: st.currentPage });
      }
      if (!stillOpen) stopFullText(docId);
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

  if (error)
    return (
      <div className="library">
        <div className="error-box">{error}</div>
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn" onClick={() => useTabs.getState().activateLibrary()}>
            返回我的文库
          </button>
          <button className="btn ghost" onClick={() => useTabs.getState().closeTab(docId)}>
            关闭此标签页
          </button>
        </div>
      </div>
    );

  return (
    <div className="reader">
      <Toolbar active={active} />
      <InkToolbar docId={docId} />
      <CropBanner />
      {fullTextError && (
        <div
          className="error-box"
          role="alert"
          style={{ margin: '6px 12px 0', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
        >
          <span style={{ flex: 1, minWidth: 0 }}>{fullTextError}</span>
          {/尚未配置|401|403|Key|模型|端点|认证|权限/i.test(fullTextError) && (
            <button className="btn sm primary" onClick={() => openSettings('providers')}>
              去设置
            </button>
          )}
          <button
            className="icon-btn sm-ico"
            aria-label="关闭提示"
            title="关闭提示"
            onClick={() => useReader.getState().setFullTextError('')}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      <div className="reader-body">
        <OutlineSidebar />
        <PdfSearchBar />
        {pdf ? (
          <PdfView />
        ) : (
          <div className="viewer" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
            <span className="spinner" />
            {loadMsg && (
              <div className="hint" style={{ marginTop: 10 }}>
                {loadMsg}
              </div>
            )}
          </div>
        )}
        <SidePanel />
      </div>
      {active && <SelectionToolbar />}
    </div>
  );
}

function Toolbar({ active }: { active: boolean }) {
  const docId = useReader((s) => s.docId);
  const title = useReader((s) => s.title);
  const pdf = useReader((s) => s.pdf);
  const scale = useReader((s) => s.scale);
  const setScale = useReader((s) => s.setScale);
  const fitWidth = useReader((s) => s.fitWidth);
  const setFitWidth = useReader((s) => s.setFitWidth);
  const page = useReader((s) => s.currentPage);
  const scrollTo = useReader((s) => s.scrollTo);
  const sideOpen = useReader((s) => s.sideOpen);
  const toggleSide = useReader((s) => s.toggleSide);
  const outlineOpen = useReader((s) => s.outlineOpen);
  const toggleOutline = useReader((s) => s.toggleOutline);
  const searchOpen = useReader((s) => s.searchOpen);
  const openSearch = useReader((s) => s.openSearch);
  const closeSearch = useReader((s) => s.closeSearch);
  const viewMode = useReader((s) => s.viewMode);
  const setViewMode = useReader((s) => s.setViewMode);
  const inkTool = useReader((s) => s.inkTool);
  const setInkTool = useReader((s) => s.setInkTool);
  const cropMode = useReader((s) => s.cropMode);
  const toggleCropMode = useReader((s) => s.toggleCropMode);
  const focusMode = useReader((s) => s.focusMode);
  const toggleFocusMode = useReader((s) => s.toggleFocusMode);
  const theme = useSettings((s) => s.theme);
  const pdfTheme = useSettings((s) => s.pdfTheme);
  const isDark = useResolvedDark(theme);
  const resolvedPdf = resolvePdfTheme(pdfTheme, isDark);
  const setSettings = useSettings((s) => s.set);
  const pagesDone = useReader((s) => Object.values(s.pageStates).filter((p) => p.status === 'done' || p.status === 'skipped').length);
  const running = useReader((s) => s.fullTextRunning);
  const paused = useReader((s) => s.fullTextPaused);
  const [pageInput, setPageInput] = useState('');
  const exportJob = usePdfExport((s) => (docId ? s.jobs[docId] : undefined));
  const n = pdf?.numPages ?? 0;

  const go = (p: number) => scrollTo(Math.max(0, Math.min(n - 1, p)));

  // keyboard shortcuts (only while this reader tab is visible)
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const st = useReader.getState();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (!document.querySelector('.overlay')) {
          e.preventDefault();
          st.openSearch();
        }
        return;
      }
      if (e.key === 'Escape') {
        if (st.cropDraft) {
          e.preventDefault();
          st.setCropDraft(null);
          return;
        }
        if (st.cropMode) {
          e.preventDefault();
          st.setCropMode(false);
          return;
        }
        if (st.searchOpen) {
          e.preventDefault();
          st.closeSearch();
          return;
        }
        if (st.focusMode) {
          st.setFocusMode(false);
          if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        }
        st.setSelection(null);
        st.setPinnedSelection(null);
        window.getSelection()?.removeAllRanges();
        return;
      }
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        st.setScale(st.scale * 1.1);
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        st.setScale(st.scale / 1.1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  return (
    <div className="toolbar">
      <button
        className="icon-btn"
        title="返回我的文库 (Alt+1)"
        onClick={() => {
          useReader.getState().setFocusMode(false);
          if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
          useTabs.getState().activateLibrary();
        }}
      >
        <Icon name="back" size={16} />
      </button>
      <div className="doc-title" title={title}>
        {title}
      </div>
      <div className="spacer" />
      <button
        className={`icon-btn${outlineOpen ? ' active' : ''}`}
        title="目录大纲"
        aria-label="目录大纲"
        disabled={!pdf}
        onClick={toggleOutline}
      >
        <Icon name="list" size={16} />
      </button>
      <button
        className={`icon-btn${searchOpen ? ' active' : ''}`}
        title="页内搜索 (Ctrl/Cmd+F)"
        aria-label="页内搜索"
        disabled={!pdf}
        onClick={() => (searchOpen ? closeSearch() : openSearch())}
      >
        <Icon name="search" size={16} />
      </button>
      <button className="icon-btn hide-sm" title="上一页" onClick={() => go(page - 1)}>
        <Icon name="up" size={16} />
      </button>
      <input
        className="page-input"
        value={pageInput || String(page + 1)}
        onFocus={(e) => {
          setPageInput(String(page + 1));
          e.target.select();
        }}
        onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ''))}
        onBlur={() => setPageInput('')}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            go(Number(pageInput) - 1);
            (e.target as HTMLInputElement).blur();
          }
        }}
        aria-label="页码"
      />
      <span className="muted" style={{ fontSize: 12.5 }}>/ {n}</span>
      <button className="icon-btn hide-sm" title="下一页" onClick={() => go(page + 1)}>
        <Icon name="down" size={16} />
      </button>
      <div className="sep" />
      <button className="icon-btn hide-phone" title="缩小 (Ctrl -)" onClick={() => setScale(scale / 1.1)}>
        <Icon name="minus" size={16} />
      </button>
      <button className="btn ghost sm hide-sm" title="重置缩放 (130%)" onClick={() => setScale(1.3)} style={{ minWidth: 48 }}>
        {Math.round(scale * 100)}%
      </button>
      <button className="icon-btn hide-phone" title="放大 (Ctrl +)" onClick={() => setScale(scale * 1.1)}>
        <Icon name="plus" size={16} />
      </button>
      <button
        className={`icon-btn hide-sm${fitWidth ? ' active' : ''}`}
        title={fitWidth ? '已开启适应页面宽度（展开目录或拖动侧栏时自动同步；再次点击或缩放可取消）' : '适应页面宽度（展开目录或拖动侧栏时自动同步）'}
        aria-pressed={fitWidth}
        onClick={() => setFitWidth(!fitWidth)}
      >
        <Icon name="fit" size={15} />
      </button>
      <div className="sep" />
      {!running ? (
        <button
          className="btn sm primary"
          title="翻译全文：保留原排版生成译文页面（从当前页开始），并排显示在原文旁边"
          onClick={() => {
            if (viewMode === 'original') setViewMode(window.innerWidth < 760 ? 'translated' : 'dual');
            void runFullText();
          }}
        >
          <Icon name="translate" size={14} />
          <span className="hide-sm">全文翻译</span>
        </button>
      ) : (
        <>
          <button
            className={`btn sm${paused ? ' primary' : ''}`}
            title={paused ? '继续翻译剩余页面' : '暂停翻译（保留已译进度，完成当前进行中的段落后暂停）'}
            onClick={() => (paused ? resumeFullText() : pauseFullText())}
          >
            <Icon name={paused ? 'play' : 'pause'} size={14} />
            <span className="hide-sm">{paused ? `继续 ${pagesDone}/${n}` : `暂停 ${pagesDone}/${n}`}</span>
          </button>
          <button className="icon-btn" title="停止翻译任务" onClick={() => stopFullText()}>
            <Icon name="stop" size={14} />
          </button>
        </>
      )}
      <div className="view-switch" role="group" aria-label="显示方式">
        {(
          [
            ['original', '原文', '只看原文'],
            ['dual', '双栏', '原文与译文左右对照（保留排版）'],
            ['translated', '译文', '只看译文（保留排版）'],
          ] as const
        ).map(([m, label, tip]) => (
          <button key={m} className={viewMode === m ? 'active' : ''} title={tip} onClick={() => setViewMode(m)}>
            {label}
          </button>
        ))}
      </div>
      <button
        className={`icon-btn${cropMode ? ' active' : ''}`}
        title="框选图表提问（截图 PDF 中的架构图、表格、曲线，一键发给多模态 AI 解读）"
        aria-label="框选图表提问"
        disabled={!pdf}
        onClick={toggleCropMode}
      >
        <Icon name="crop" size={16} />
      </button>
      <button
        className={`icon-btn${inkTool !== 'none' ? ' active' : ''}`}
        title="手写批注（支持 Apple Pencil / 三星 S-Pen / 华为 M-Pencil / 小米笔压感与防误触）"
        onClick={() => setInkTool(inkTool === 'none' ? 'pen' : 'none')}
      >
        <Icon name="edit" size={16} />
      </button>
      <button
        className={`btn ghost sm pdf-paper-btn${pdfTheme !== 'auto' ? ' active' : ''}${resolvedPdf === 'parchment' ? ' parchment' : ''}`}
        title={
          resolvedPdf === 'original'
            ? 'PDF 纸色：原始白底（点击切换为羊皮纸模式）'
            : resolvedPdf === 'parchment'
              ? 'PDF 纸色：羊皮纸模式（复古护眼纸感，点击切换为柔光护眼）'
              : resolvedPdf === 'dim'
                ? 'PDF 纸色：柔光护眼（保留照片原色，点击切换为暗夜反色）'
                : 'PDF 纸色：暗夜反色（点击切换为原始白底）'
        }
        aria-label="切换 PDF 纸色"
        onClick={() => setSettings({ pdfTheme: nextPdfTheme(pdfTheme, isDark) })}
      >
        <Icon
          name={resolvedPdf === 'original' ? 'sun' : resolvedPdf === 'parchment' ? 'book' : resolvedPdf === 'dim' ? 'half' : 'moon'}
          size={14}
        />
        <span className="hide-sm">
          {resolvedPdf === 'original' ? '白底' : resolvedPdf === 'parchment' ? '羊皮纸' : resolvedPdf === 'dim' ? '柔光' : '暗夜'}
        </span>
      </button>
      <button
        className={`icon-btn${focusMode ? ' active' : ''}`}
        title={focusMode ? '退出沉浸阅读 (Esc)' : '沉浸阅读（隐藏顶部标签栏并最大化视野）'}
        onClick={() => {
          const next = !focusMode;
          toggleFocusMode();
          if (next) {
            if (document.documentElement.requestFullscreen) {
              void document.documentElement.requestFullscreen().catch(() => {});
            }
          } else if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => {});
          }
        }}
      >
        <Icon name={focusMode ? 'minimize' : 'maximize'} size={15} />
      </button>
      <button
        className={`icon-btn${exportJob?.status === 'running' ? ' active' : ''}`}
        title={
          exportJob?.status === 'running'
            ? `后台导出 PDF 中（${Math.round(exportJob.frac * 100)}%）— 点击查看`
            : '下载 / 导出 PDF（原文或译文）'
        }
        disabled={!pdf}
        onClick={() => docId && usePdfExport.getState().openDialog(docId)}
      >
        {exportJob?.status === 'running' ? <span className="spinner" /> : <Icon name="download" size={16} />}
      </button>
      <button className={`icon-btn${sideOpen ? ' active' : ''}`} title="右侧工具栏" onClick={toggleSide}>
        <Icon name="sidebar" size={16} />
      </button>
    </div>
  );
}

function CropBanner() {
  const cropMode = useReader((s) => s.cropMode);
  const setCropMode = useReader((s) => s.setCropMode);
  if (!cropMode) return null;
  return (
    <div className="crop-banner" role="status">
      <Icon name="crop" size={14} />
      <span>框选图表模式：在 PDF 上拖拽框选 Figure 架构图、实验表格或曲线区域，松开后一键发给多模态 AI（Esc 退出）</span>
      <div className="spacer" />
      <button type="button" className="btn ghost sm" onClick={() => setCropMode(false)}>
        退出框选
      </button>
    </div>
  );
}

const PEN_COLORS = [
  { hex: '#e11d48', label: '红笔' },
  { hex: '#2563eb', label: '蓝笔' },
  { hex: '#111827', label: '黑笔' },
  { hex: '#16a34a', label: '绿笔' },
  { hex: '#9333ea', label: '紫笔' },
];

const HL_COLORS = [
  { hex: '#facc15', label: '黄荧光' },
  { hex: '#4ade80', label: '绿荧光' },
  { hex: '#60a5fa', label: '蓝荧光' },
  { hex: '#f472b6', label: '粉荧光' },
];

const PEN_WIDTHS = [
  { v: 1.5, label: '细' },
  { v: 2.2, label: '中' },
  { v: 3.6, label: '粗' },
];

function InkToolbar({ docId }: { docId: string }) {
  const inkTool = useReader((s) => s.inkTool);
  const setInkTool = useReader((s) => s.setInkTool);
  const penColor = useReader((s) => s.penColor);
  const setPenColor = useReader((s) => s.setPenColor);
  const hlColor = useReader((s) => s.hlColor);
  const setHlColor = useReader((s) => s.setHlColor);
  const penWidth = useReader((s) => s.penWidth);
  const setPenWidth = useReader((s) => s.setPenWidth);
  const pencilOnly = useReader((s) => s.pencilOnly);
  const setPencilOnly = useReader((s) => s.setPencilOnly);
  const currentPage = useReader((s) => s.currentPage);
  const viewMode = useReader((s) => s.viewMode);

  if (inkTool === 'none') return null;

  const pageInksForView = async () => {
    const rows = await db.inks.where('[docId+pageIndex]').equals([docId, currentPage]).sortBy('createdAt');
    if (viewMode === 'original') return rows.filter((r) => inkStrokeLayer(r) === 'original');
    if (viewMode === 'translated') return rows.filter((r) => inkStrokeLayer(r) === 'translated');
    return rows;
  };

  const undoLast = async () => {
    const rows = await pageInksForView();
    const last = rows[rows.length - 1];
    if (last) await db.inks.delete(last.id);
  };

  const clearPage = async () => {
    const rows = await pageInksForView();
    if (!rows.length) return;
    const scope = viewMode === 'original' ? '原文' : viewMode === 'translated' ? '译文' : '（原文与译文）';
    if (!confirm(`清空第 ${currentPage + 1} 页${scope}的全部 ${rows.length} 条手写笔迹？`)) return;
    await db.inks.bulkDelete(rows.map((r) => r.id));
  };

  const palette = inkTool === 'highlighter' ? HL_COLORS : PEN_COLORS;
  const activeColor = inkTool === 'highlighter' ? hlColor : penColor;
  const pickColor = inkTool === 'highlighter' ? setHlColor : setPenColor;

  return (
    <div className="ink-bar" role="toolbar" aria-label="手写批注工具栏">
      <div className="filter-group">
        <button className={`filter-pill${inkTool === 'pen' ? ' active' : ''}`} onClick={() => setInkTool('pen')}>
          <Icon name="edit" size={13} /> 钢笔
        </button>
        <button className={`filter-pill${inkTool === 'highlighter' ? ' active' : ''}`} onClick={() => setInkTool('highlighter')}>
          <Icon name="highlight" size={13} /> 荧光笔
        </button>
        <button className={`filter-pill${inkTool === 'eraser' ? ' active' : ''}`} onClick={() => setInkTool('eraser')}>
          <Icon name="eraser" size={13} /> 橡皮
        </button>
      </div>

      {inkTool !== 'eraser' && (
        <>
          <span className="filter-sep" />
          <div className="row" style={{ gap: 5 }}>
            {palette.map((c) => (
              <button
                key={c.hex}
                className={`ink-dot${activeColor === c.hex ? ' active' : ''}`}
                style={{ background: c.hex }}
                title={c.label}
                onClick={() => pickColor(c.hex)}
              />
            ))}
          </div>
        </>
      )}

      {inkTool === 'pen' && (
        <>
          <span className="filter-sep" />
          <div className="filter-group">
            {PEN_WIDTHS.map((w) => (
              <button key={w.v} className={`filter-pill${penWidth === w.v ? ' active' : ''}`} onClick={() => setPenWidth(w.v)}>
                {w.label}
              </button>
            ))}
          </div>
        </>
      )}

      <span className="filter-sep" />
      <button
        className={`filter-pill${pencilOnly ? ' active' : ''}`}
        title="开启后仅手写笔（Apple Pencil / S-Pen / M-Pencil / 小米笔）落笔书写，手掌和手指可自由翻页缩放（防误触）"
        onClick={() => setPencilOnly(!pencilOnly)}
      >
        {pencilOnly ? '✓ 仅手写笔（防误触）' : '手指/鼠标可写'}
      </button>

      <div className="spacer" />
      <button className="btn ghost sm" title="撤销当前页最后一笔" onClick={() => void undoLast()}>
        <Icon name="undo" size={13} /> 撤销
      </button>
      <button className="btn ghost sm" title="清空当前页手写笔迹" onClick={() => void clearPage()}>
        清空本页
      </button>
      <button className="icon-btn sm-ico" title="退出手写模式（恢复划词翻译）" onClick={() => setInkTool('none')}>
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

const COLORS: HighlightColor[] = ['yellow', 'green', 'blue', 'pink', 'purple'];

function SelectionToolbar() {
  const sel = useReader((s) => s.selection);
  const docId = useReader((s) => s.docId);
  const startJob = useReader((s) => s.startJob);
  const setSelection = useReader((s) => s.setSelection);
  const handoffTo = useReader((s) => s.handoffTo);
  const action = useSettings((s) => s.selectionAction);
  const ref = useRef<HTMLDivElement>(null);
  const actedForRef = useRef<typeof sel>(null);
  if (!sel || !docId || action === 'none') return null;

  const done = () => {
    setSelection(null);
    window.getSelection()?.removeAllRanges();
  };

  const runOnce = (fn: () => void) => {
    if (actedForRef.current === sel) return;
    actedForRef.current = sel;
    fn();
  };

  const bindTap = (fn: () => void) => ({
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      runOnce(fn);
    },
    onClick: (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      runOnce(fn);
    },
  });

  const highlight = (color: HighlightColor) => {
    const snap = { pageIndex: sel.pageIndex, layer: sel.layer, rects: sel.rects, quote: sel.text };
    done();
    const now = Date.now();
    void db.notes.add({
      id: uid(),
      docId,
      pageIndex: snap.pageIndex,
      ...(snap.layer === 'translated' ? { layer: 'translated' as const } : {}),
      rects: snap.rects,
      quote: snap.quote,
      color,
      comment: '',
      createdAt: now,
      updatedAt: now,
    });
  };

  // On touch (iPadOS / Android), place the toolbar clearly BELOW the selection teardrop handle grab zone
  // so it never collides with either the native Copy/Search callout above or the bottom blue drag handle.
  const isTouch = isTouchTabletOrMobile();
  const placeBelow = isTouch && sel.anchor.bottom !== undefined && sel.anchor.bottom < window.innerHeight - 108;
  const top = placeBelow
    ? Math.min(window.innerHeight - 64, sel.anchor.bottom! + 28)
    : Math.max(88, sel.anchor.y - (isTouch ? 18 : 0));
  const left = window.innerWidth < 460 ? window.innerWidth / 2 : Math.min(Math.max(sel.anchor.x, 168), window.innerWidth - 168);
  return (
    <div
      ref={ref}
      className={`sel-toolbar${placeBelow ? ' below' : ''}`}
      style={{ left, top }}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => e.preventDefault()}
      onTouchStart={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
    >
      <button className="btn" {...bindTap(() => (startJob(sel.text, 'translate', sel.pageIndex, sel.rects, sel.layer), done()))}>
        <Icon name="translate" size={15} /> 翻译
      </button>
      <button className="btn" {...bindTap(() => (startJob(sel.text, 'explain', sel.pageIndex, sel.rects, sel.layer), done()))}>
        <Icon name="sparkle" size={15} /> 解释
      </button>
      <div className="sep" style={{ width: 1, height: 18, background: 'var(--border)', margin: '0 4px' }} />
      {sel.multiPage ? (
        <span className="hint" style={{ padding: '0 4px' }} title="跨页选区无法高亮，请分页选择">
          跨页无法高亮
        </span>
      ) : (
        COLORS.map((c) => <button key={c} className={`swatch ${c}`} title="高亮" aria-label={`高亮 ${c}`} {...bindTap(() => highlight(c))} />)
      )}
      <div className="sep" style={{ width: 1, height: 18, background: 'var(--border)', margin: '0 4px' }} />
      <button
        className="btn"
        title="加入术语表"
        {...bindTap(() => {
          handoffTo('glossary', sel.text, { pageIndex: sel.pageIndex, rects: sel.rects, layer: sel.layer });
          done();
        })}
      >
        术语
      </button>
      <button
        className="btn"
        title="就此提问"
        {...bindTap(() => {
          handoffTo('chat', sel.text, { pageIndex: sel.pageIndex, rects: sel.rects, layer: sel.layer });
          done();
        })}
      >
        提问
      </button>
      <button
        className="icon-btn"
        title="复制"
        {...bindTap(() => {
          void navigator.clipboard.writeText(sel.text);
          done();
        })}
      >
        <Icon name="copy" size={15} />
      </button>
    </div>
  );
}
