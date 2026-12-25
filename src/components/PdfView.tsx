import { useLiveQuery } from 'dexie-react-hooks';
import 'pdfjs-dist/web/pdf_viewer.css';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { db, type InkStroke, type InkTarget, type NoteRecord } from '../db/db';
import { openPdf, pdfjs, sharedWorker, type PDFDocumentProxy } from '../pdf/loader';
import { ensureTranslatedPageRendered, hydratePageFromCache, pageParagraphs, resumeFullText, runFullText, touchRenderedPage } from '../services/fulltext';
import type { Paragraph } from '../pdf/types';
import { useReader } from '../store/reader';
import { useSettings } from '../store/settings';
import { cleanSelectedText } from '../lib/text';
import { computeFitPreviewTransform, computeFitWidthScale } from '../lib/fitWidth';
import { inkStrokeLayer } from '../lib/ink';
import { computeCanvasDpr, viewerRootMargin } from '../lib/perf';
import { noteLayer, resolveSelectionTarget } from '../lib/selection';
import type { PdfSearchMatch } from '../lib/pdfSearch';
import { InkLayer } from './InkLayer';
import { CropLayer } from './CropLayer';
import { ErrorBoundary } from './ErrorBoundary';

interface Size {
  w: number;
  h: number;
}

const PAGE_GAP = 14;
const EMPTY_NOTES: NoteRecord[] = [];
const EMPTY_INKS: InkStroke[] = [];

function releaseCanvasHolder(holder: HTMLElement | null) {
  if (!holder) return;
  for (const c of holder.querySelectorAll('canvas')) {
    c.width = c.height = 0;
  }
  holder.replaceChildren();
}


export function PdfView() {
  const pdf = useReader((s) => s.pdf)!;
  const docId = useReader((s) => s.docId)!;
  const scale = useReader((s) => s.scale);
  const setScale = useReader((s) => s.setScale);
  const fitWidth = useReader((s) => s.fitWidth);
  const sideResizing = useReader((s) => s.sideResizing);
  const outlineOpen = useReader((s) => s.outlineOpen);
  const sideOpen = useReader((s) => s.sideOpen);
  const applyFitScale = useReader((s) => s.applyFitScale);
  const setCurrentPage = useReader((s) => s.setCurrentPage);
  const setSelection = useReader((s) => s.setSelection);
  const scrollTarget = useReader((s) => s.scrollTarget);
  const containerRef = useRef<HTMLDivElement>(null);
  const pagesElRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<(HTMLDivElement | null)[]>([]);
  const transPageRefs = useRef<(HTMLDivElement | null)[]>([]);
  /** one row per page (original and/or translation) — used for scrolling and page tracking */
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const viewMode = useReader((s) => s.viewMode);
  const [sizes, setSizes] = useState<Size[]>([]);
  const [sizesReady, setSizesReady] = useState(false);

  // Page sizes at scale 1 (needed up front for layout / scroll positions).
  // Probe large docs in batches of 8 after page 1 so page 1 renders immediately without worker contention.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const first = await pdf.getPage(1);
      const vp = first.getViewport({ scale: 1 });
      const guess = Array.from({ length: pdf.numPages }, () => ({ w: vp.width, h: vp.height }));
      if (!cancelled) setSizes(guess);
      const all: Size[] = new Array(pdf.numPages);
      all[0] = { w: vp.width, h: vp.height };
      if (pdf.numPages > 10) await new Promise<void>((r) => setTimeout(r, 0));
      for (let start = 1; start < pdf.numPages; start += 8) {
        if (cancelled) return;
        const end = Math.min(pdf.numPages, start + 8);
        const batch = await Promise.all(
          Array.from({ length: end - start }, async (_, k) => {
            const p = await pdf.getPage(start + k + 1);
            const v = p.getViewport({ scale: 1 });
            return { w: v.width, h: v.height };
          }),
        );
        for (let k = 0; k < batch.length; k++) all[start + k] = batch[k];
      }
      if (!cancelled) {
        setSizes(all);
        setSizesReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdf]);

  const notes = useLiveQuery(() => db.notes.where('docId').equals(docId).toArray(), [docId]);
  const inks = useLiveQuery(() => db.inks.where('docId').equals(docId).toArray(), [docId]);
  const searchMatches = useReader((s) => s.searchMatches);
  const searchActiveIndex = useReader((s) => s.searchActiveIndex);

  const searchMatchesByPage = useMemo(() => {
    const map = new Map<number, Array<{ match: PdfSearchMatch; globalIndex: number }>>();
    searchMatches.forEach((match, globalIndex) => {
      const list = map.get(match.pageIndex);
      if (list) list.push({ match, globalIndex });
      else map.set(match.pageIndex, [{ match, globalIndex }]);
    });
    return map;
  }, [searchMatches]);

  const notesByLayer = useMemo(() => {
    const original = new Map<number, NoteRecord[]>();
    const translated = new Map<number, NoteRecord[]>();
    if (notes) {
      for (const n of notes) {
        const m = noteLayer(n) === 'translated' ? translated : original;
        const list = m.get(n.pageIndex);
        if (list) list.push(n);
        else m.set(n.pageIndex, [n]);
      }
    }
    return { original, translated };
  }, [notes]);

  const inksByLayer = useMemo(() => {
    const original = new Map<number, InkStroke[]>();
    const translated = new Map<number, InkStroke[]>();
    if (inks) {
      for (const s of inks) {
        const m = inkStrokeLayer(s) === 'translated' ? translated : original;
        const list = m.get(s.pageIndex);
        if (list) list.push(s);
        else m.set(s.pageIndex, [s]);
      }
    }
    return { original, translated };
  }, [inks]);

  // Single shared IntersectionObserver for all pages (avoids dozens of separate native observers on iPad)
  const observerCallbacksRef = useRef<Map<Element, (v: boolean) => void>>(new Map());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const observePage = useCallback((el: Element, cb: (v: boolean) => void) => {
    let io = observerRef.current;
    if (!io && containerRef.current) {
      io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) observerCallbacksRef.current.get(entry.target)?.(entry.isIntersecting);
        },
        { root: containerRef.current, rootMargin: viewerRootMargin() },
      );
      observerRef.current = io;
    }
    observerCallbacksRef.current.set(el, cb);
    io?.observe(el);
    return () => {
      observerCallbacksRef.current.delete(el);
      io?.unobserve(el);
    };
  }, []);

  useEffect(
    () => () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      observerCallbacksRef.current.clear();
    },
    [],
  );

  const registerOrigPage = useCallback((i: number, el: HTMLDivElement | null) => {
    pageRefs.current[i] = el;
  }, []);
  const registerTransPage = useCallback((i: number, el: HTMLDivElement | null) => {
    transPageRefs.current[i] = el;
  }, []);

  // ---- current page tracking (coalesced per animation frame)
  const scrollRafRef = useRef(0);
  useEffect(() => () => {
    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
  }, []);

  const onScroll = useCallback(() => {
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const c = containerRef.current;
      if (!c) return;
      const probe = c.scrollTop + c.clientHeight * 0.35;
      const refs = rowRefs.current;
      let lo = 0;
      let hi = refs.length - 1;
      // binary search on offsetTop (pages are laid out vertically in order)
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        const el = refs[mid];
        if (el && el.offsetTop <= probe) lo = mid;
        else hi = mid - 1;
      }
      if (useReader.getState().currentPage !== lo) setCurrentPage(lo);
    });
  }, [setCurrentPage]);

  // ---- keep the reading position stable when zooming
  const anchorRef = useRef<{ page: number; frac: number } | null>(null);
  // Capture the anchor synchronously when the scale changes (before React re-renders).
  useEffect(
    () =>
      useReader.subscribe((st, prev) => {
        if (st.scale === prev.scale) return;
        const c = containerRef.current;
        const el = rowRefs.current[st.currentPage];
        if (c && el) anchorRef.current = { page: st.currentPage, frac: (c.scrollTop - el.offsetTop) / el.offsetHeight };
      }),
    [],
  );
  useLayoutEffect(() => {
    const pagesEl = pagesElRef.current;
    if (pagesEl) {
      pagesEl.style.transform = '';
      pagesEl.style.transformOrigin = '';
      pagesEl.style.willChange = '';
    }
    const a = anchorRef.current;
    const c = containerRef.current;
    const el = a && rowRefs.current[a.page];
    if (a && c && el) c.scrollTop = el.offsetTop + a.frac * el.offsetHeight;
    anchorRef.current = null;
  }, [scale]);

  // ---- programmatic scroll
  useEffect(() => {
    if (!scrollTarget || !sizesReady) return;
    const c = containerRef.current;
    const el = rowRefs.current[scrollTarget.pageIndex];
    if (!c || !el) return;
    const y = scrollTarget.y !== undefined ? scrollTarget.y * scale - c.clientHeight * 0.25 : -PAGE_GAP;
    c.scrollTo({ top: el.offsetTop + Math.max(y, -PAGE_GAP), behavior: 'smooth' });
  }, [scrollTarget, sizesReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- reactive fit-to-width sync (GPU live preview during drag + single crisp commit on release)
  const previewOriginYRef = useRef<number | null>(null);
  const prevSideResizingRef = useRef(false);

  const clearPreviewTransform = useCallback(() => {
    previewOriginYRef.current = null;
    const pagesEl = pagesElRef.current;
    if (!pagesEl) return;
    pagesEl.style.transform = '';
    pagesEl.style.transformOrigin = '';
    pagesEl.style.willChange = '';
  }, []);

  const getFitScaleForWidth = useCallback(
    (viewerWidth: number) => {
      if (!sizes.length) return null;
      const curPage = useReader.getState().currentPage;
      const pageWidth = sizes[Math.min(curPage, sizes.length - 1)]?.w ?? sizes[0]?.w ?? 0;
      return computeFitWidthScale({
        viewerWidth,
        pageWidth,
        cols: viewMode === 'dual' ? 2 : 1,
      });
    },
    [sizes, viewMode],
  );

  const applyPreviewTransform = useCallback(
    (viewerWidth: number) => {
      const c = containerRef.current;
      const pagesEl = pagesElRef.current;
      if (!c || !pagesEl || viewerWidth <= 100) return;
      const targetScale = getFitScaleForWidth(viewerWidth);
      if (targetScale === null) return;
      if (previewOriginYRef.current === null) {
        previewOriginYRef.current = c.scrollTop + c.clientHeight * 0.25;
      }
      const css = computeFitPreviewTransform({
        currentScale: useReader.getState().scale,
        targetScale,
        viewerWidth,
        pagesWidth: pagesEl.offsetWidth,
        scrollLeft: c.scrollLeft,
        originY: previewOriginYRef.current,
      });
      if (!css) return;
      pagesEl.style.willChange = 'transform';
      pagesEl.style.transformOrigin = css.transformOrigin;
      pagesEl.style.transform = css.transform;
    },
    [getFitScaleForWidth],
  );

  const syncFitWidth = useCallback(() => {
    const c = containerRef.current;
    if (!c || c.clientWidth <= 100 || !sizes.length) return;
    const next = getFitScaleForWidth(c.clientWidth);
    if (next !== null && Math.abs(next - useReader.getState().scale) >= 0.01) {
      previewOriginYRef.current = null;
      applyFitScale(next);
    } else {
      clearPreviewTransform();
    }
  }, [sizes.length, getFitScaleForWidth, applyFitScale, clearPreviewTransform]);

  useEffect(() => {
    if (fitWidth && sizes.length > 0 && !useReader.getState().sideResizing) {
      syncFitWidth();
    }
    if (!fitWidth) {
      clearPreviewTransform();
    }
  }, [fitWidth, docId, viewMode, sizes, sizesReady, syncFitWidth, clearPreviewTransform]);

  // Snap crisply on the next frame when outline or right side panel is toggled.
  useEffect(() => {
    if (!fitWidth || !sizes.length || sideResizing) return;
    const raf = requestAnimationFrame(() => {
      if (useReader.getState().fitWidth && !useReader.getState().sideResizing) syncFitWidth();
    });
    return () => cancelAnimationFrame(raf);
  }, [outlineOpen, sideOpen, fitWidth, sizes.length, sideResizing, syncFitWidth]);

  // Commit once when SidePanel drag finishes (true -> false).
  useEffect(() => {
    const wasResizing = prevSideResizingRef.current;
    prevSideResizingRef.current = sideResizing;
    if (wasResizing && !sideResizing) {
      previewOriginYRef.current = null;
      if (useReader.getState().fitWidth) syncFitWidth();
      else clearPreviewTransform();
    }
  }, [sideResizing, syncFitWidth, clearPreviewTransform]);

  useEffect(() => {
    const c = containerRef.current;
    if (!c) return;
    let lastWidth = c.clientWidth;
    let raf = 0;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (!useReader.getState().fitWidth) return;
      const w = c.clientWidth;
      if (w <= 100 || Math.abs(w - lastWidth) <= 1) return;
      lastWidth = w;
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (!useReader.getState().fitWidth) return;
          applyPreviewTransform(c.clientWidth);
        });
      }
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      // During SidePanel drag, commit strictly on pointerup (sideResizing -> false) to keep drag 60fps.
      if (!useReader.getState().sideResizing) {
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (useReader.getState().fitWidth && !useReader.getState().sideResizing) {
            syncFitWidth();
          }
        }, 160);
      }
    };
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(schedule);
      ro.observe(c);
    } else {
      window.addEventListener('resize', schedule);
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (settleTimer) clearTimeout(settleTimer);
      if (ro) ro.disconnect();
      else window.removeEventListener('resize', schedule);
    };
  }, [applyPreviewTransform, syncFitWidth]);

  // ---- fit the width when the view mode changes (and on first open on iPad / narrow screens)
  const fitted = useRef('');
  useEffect(() => {
    const c = containerRef.current;
    const key = `${docId}:${viewMode}`;
    if (!c || !sizesReady || fitted.current === key) return;
    const first = !fitted.current.startsWith(`${docId}:`);
    fitted.current = key;
    if (useReader.getState().fitWidth) return;
    const maxW = Math.max(...sizes.map((s) => s.w));
    const cols: 1 | 2 = viewMode === 'dual' ? 2 : 1;
    const next = computeFitWidthScale({
      viewerWidth: c.clientWidth,
      pageWidth: maxW,
      cols,
      maxScale: cols === 2 ? undefined : 1.3,
    });
    if (next === null) return;
    if (first && viewMode === 'original') {
      // On desktop keep the user's zoom; on iPad portrait / Split View auto-fit so pages don't clip horizontally
      if (c.clientWidth < 860 && next > 0.5) applyFitScale(next);
      return;
    }
    applyFitScale(next);
  }, [viewMode, sizesReady, sizes, docId, applyFitScale]);

  // ---- ctrl + wheel zoom & iPadOS two-finger pinch-to-zoom
  useEffect(() => {
    const c = containerRef.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const s = useReader.getState().scale;
      setScale(s * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    };
    let pinchActive = false;
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let pinchRaf = 0;
    let pendingScale = 0;
    let pinchOrigin = '50% 50%';
    const distOf = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        pinchActive = true;
        pinchStartDist = distOf(e.touches);
        pinchStartScale = useReader.getState().scale;
        pendingScale = pinchStartScale;
        const el = pagesElRef.current;
        if (el) {
          const r = el.getBoundingClientRect();
          const ox = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
          const oy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
          pinchOrigin = `${ox.toFixed(1)}px ${oy.toFixed(1)}px`;
        }
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!pinchActive || e.touches.length !== 2 || !pinchStartDist) return;
      e.preventDefault();
      const ratio = distOf(e.touches) / pinchStartDist;
      pendingScale = Math.max(0.5, Math.min(3, pinchStartScale * ratio));
      if (!pinchRaf) {
        pinchRaf = requestAnimationFrame(() => {
          pinchRaf = 0;
          const el = pagesElRef.current;
          if (!el || !pinchActive) return;
          el.style.transformOrigin = pinchOrigin;
          el.style.willChange = 'transform';
          el.style.transform = `scale(${pendingScale / pinchStartScale})`;
        });
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (!pinchActive || e.touches.length >= 2) return;
      pinchActive = false;
      pinchStartDist = 0;
      if (pinchRaf) {
        cancelAnimationFrame(pinchRaf);
        pinchRaf = 0;
      }
      if (Math.abs(pendingScale - pinchStartScale) > 0.005) {
        setScale(pendingScale);
      } else if (pagesElRef.current) {
        pagesElRef.current.style.transform = '';
        pagesElRef.current.style.transformOrigin = '';
        pagesElRef.current.style.willChange = '';
      }
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    c.addEventListener('touchstart', onTouchStart, { passive: true });
    c.addEventListener('touchmove', onTouchMove, { passive: false });
    c.addEventListener('touchend', onTouchEnd, { passive: true });
    c.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      c.removeEventListener('wheel', onWheel);
      c.removeEventListener('touchstart', onTouchStart);
      c.removeEventListener('touchmove', onTouchMove);
      c.removeEventListener('touchend', onTouchEnd);
      c.removeEventListener('touchcancel', onTouchEnd);
      if (pinchRaf) cancelAnimationFrame(pinchRaf);
    };
  }, [setScale]);

  // ---- text selection → floating toolbar (mouse + iPadOS touch / Apple Pencil selectionchange)
  const readSelection = useCallback(
    (triggerAuto = true) => {
      const st = useReader.getState();
      if (st.inkTool !== 'none' || st.cropMode) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelection(null);
        if (triggerAuto && useReader.getState().pinnedSelection) useReader.getState().setPinnedSelection(null);
        return;
      }
      // Only handle selections inside this PDF viewer
      const anchorNode = sel.anchorNode;
      if (!containerRef.current || !anchorNode || !containerRef.current.contains(anchorNode)) return;
      const text = cleanSelectedText(sel.toString());
      if (!text) {
        setSelection(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const clientRects = [...range.getClientRects()];
      const origBoxes = pageRefs.current.map((el) => (el?.isConnected ? el.getBoundingClientRect() : null));
      const transBoxes = transPageRefs.current.map((el) => (el?.isConnected ? el.getBoundingClientRect() : null));
      const target = resolveSelectionTarget(clientRects, origBoxes, transBoxes);
      if (!target) {
        setSelection(null);
        return;
      }
      const { pageIndex, layer, rects: merged, multiPage } = target;
      const box = range.getBoundingClientRect();
      setSelection({
        text,
        pageIndex,
        layer,
        rects: merged,
        multiPage,
        anchor: { x: box.left + box.width / 2, y: box.top, bottom: box.bottom },
      });
      if (triggerAuto && useSettings.getState().selectionAction === 'auto-translate') {
        useReader.getState().startJob(text, 'translate', pageIndex, merged, layer);
      }
    },
    [setSelection],
  );

  const onMouseUp = useCallback(() => {
    setTimeout(() => readSelection(true), 10);
  }, [readSelection]);

  // iPadOS / iOS Safari updates text selection via touch handles without firing mouseup
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onSelChange = () => {
      if (!window.matchMedia?.('(pointer: coarse)').matches) return;
      clearTimeout(timer);
      timer = setTimeout(() => readSelection(true), 220);
    };
    document.addEventListener('selectionchange', onSelChange);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelChange);
    };
  }, [readSelection]);

  return (
    <div
      className={`viewer${fitWidth && sideResizing ? ' resizing-fit' : ''}`}
      ref={containerRef}
      onScroll={() => {
        onScroll();
        if (useReader.getState().selection) setSelection(null);
      }}
      onMouseDown={(e) => {
        (e.target as HTMLElement).closest('.textLayer')?.classList.add('selecting');
      }}
      onMouseUp={() => {
        containerRef.current?.querySelectorAll('.textLayer.selecting').forEach((el) => el.classList.remove('selecting'));
        onMouseUp();
      }}
      onTouchEnd={() => {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) setTimeout(() => readSelection(true), 120);
      }}
    >
      <div className="pages" ref={pagesElRef}>
        {sizes.map((sz, i) => (
          <div
            key={i}
            className="page-row"
            ref={(el) => {
              rowRefs.current[i] = el;
            }}
          >
            {viewMode !== 'translated' && (
              <PageView
                onRef={registerOrigPage}
                observePage={observePage}
                index={i}
                size={sz}
                scale={scale}
                pdf={pdf}
                docId={docId}
                notes={notesByLayer.original.get(i) ?? EMPTY_NOTES}
                inks={inksByLayer.original.get(i) ?? EMPTY_INKS}
                searchHits={searchMatchesByPage.get(i)}
                activeSearchIndex={searchActiveIndex}
              />
            )}
            {viewMode !== 'original' && (
              <TransPageView
                onRef={registerTransPage}
                observePage={observePage}
                index={i}
                size={sz}
                scale={scale}
                pdf={pdf}
                docId={docId}
                notes={notesByLayer.translated.get(i) ?? EMPTY_NOTES}
                inks={inksByLayer.translated.get(i) ?? EMPTY_INKS}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

interface PageProps {
  index: number;
  size: Size;
  scale: number;
  pdf: PDFDocumentProxy;
  docId: string;
  observePage: (el: Element, cb: (v: boolean) => void) => () => void;
  onRef: (index: number, el: HTMLDivElement | null) => void;
  notes?: NoteRecord[];
  inks?: InkStroke[];
  searchHits?: Array<{ match: PdfSearchMatch; globalIndex: number }>;
  activeSearchIndex?: number;
}

const PageView = memo(function PageView({ index, size, scale, pdf, docId, observePage, onRef, notes, inks, searchHits, activeSearchIndex }: PageProps) {
  const holderRef = useRef<HTMLDivElement | null>(null);
  const canvasHolder = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [rendered, setRendered] = useState(false);
  const w = Math.floor(size.w * scale);
  const h = Math.floor(size.h * scale);

  useEffect(() => {
    const el = holderRef.current;
    if (!el) return;
    return observePage(el, (v) => {
      setVisible(v);
      if (!v) setRendered(false);
    });
  }, [observePage]);

  useEffect(() => {
    if (!visible) {
      releaseCanvasHolder(canvasHolder.current);
      textRef.current?.replaceChildren();
      // let pdf.js drop operator lists / page-local objects for evicted pages
      pdf.getPage(index + 1).then((pg) => pg.cleanup()).catch(() => {});
      return;
    }
    let cancelled = false;
    let canvas: HTMLCanvasElement | null = null;
    let mounted = false;
    let renderTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | null = null;
    let textLayer: InstanceType<typeof pdfjs.TextLayer> | null = null;
    let tlTimer: ReturnType<typeof setTimeout> | null = null;
    (async () => {
      const page = await pdf.getPage(index + 1);
      if (cancelled) return;
      const vp = page.getViewport({ scale });
      const dpr = computeCanvasDpr(vp.width, vp.height);
      const nextCanvas = document.createElement('canvas');
      canvas = nextCanvas;
      nextCanvas.className = 'page-canvas';
      nextCanvas.width = Math.floor(vp.width * dpr);
      nextCanvas.height = Math.floor(vp.height * dpr);
      renderTask = page.render({
        canvas: nextCanvas,
        viewport: vp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      });
      try {
        await renderTask.promise;
      } catch (e) {
        if ((e as Error)?.name === 'RenderingCancelledException') return;
        throw e;
      }
      if (cancelled) return;
      const holder = canvasHolder.current;
      if (!holder) return;
      releaseCanvasHolder(holder);
      holder.append(nextCanvas); // swap only when ready → no flash on zoom, old backing store freed right away
      mounted = true;
      setRendered(true);

      const tl = textRef.current;
      if (!tl) return;
      await new Promise<void>((r) => {
        tlTimer = setTimeout(r, 60);
      });
      tlTimer = null;
      if (cancelled) return;
      const fresh = document.createElement('div');
      fresh.className = 'textLayer';
      textLayer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: fresh, viewport: vp });
      await textLayer.render();
      if (cancelled) return;
      const end = document.createElement('div');
      end.className = 'endOfContent';
      fresh.append(end);
      // keep pdf.js' element (it carries data-main-rotation + sizing styles)
      tl.replaceChildren(fresh);
    })().catch((e) => !cancelled && console.error('render page', index, e));
    return () => {
      cancelled = true;
      if (tlTimer) clearTimeout(tlTimer);
      renderTask?.cancel();
      textLayer?.cancel();
      if (canvas && !mounted) canvas.width = canvas.height = 0;
    };
  }, [visible, scale, pdf, index]);

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      holderRef.current = el;
      onRef(index, el);
    },
    [onRef, index],
  );

  return (
    <div
      ref={setRefs}
      className="page"
      data-page={index}
      style={
        {
          width: w,
          height: h,
          '--total-scale-factor': scale,
          '--scale-factor': scale,
          '--scale-round-x': '1px',
          '--scale-round-y': '1px',
        } as React.CSSProperties
      }
    >
      <div ref={canvasHolder} />
      {!rendered && <div className="page-loading">{index + 1}</div>}
      {notes && notes.length > 0 && (
        <div className="hl-layer">
          {notes.flatMap((n) =>
            n.rects.map((r, j) => (
              <div
                key={`${n.id}-${j}`}
                className={`hl ${n.color}`}
                style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }}
              />
            )),
          )}
        </div>
      )}
      <PinnedSelectionLayer index={index} layer="original" />
      {searchHits && searchHits.length > 0 && (
        <div className="hl-layer search-hl-layer">
          {searchHits.flatMap(({ match, globalIndex }) =>
            match.rects.map((r, j) => (
              <div
                key={`sh-${match.id}-${j}`}
                className={`hl search-hit${globalIndex === activeSearchIndex ? ' active' : ''}`}
                style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }}
              />
            )),
          )}
        </div>
      )}
      <div ref={textRef} />
      <InkLayer docId={docId} pageIndex={index} layer="original" width={w} height={h} scale={scale} strokes={inks} />
      <ErrorBoundary fallbackTitle="框选层异常" onReset={() => useReader.getState().setCropMode(false)}>
        <CropLayer pdf={pdf} pageIndex={index} layer="original" canvasHolderRef={canvasHolder} />
      </ErrorBoundary>
      {visible && <ParagraphLayer pdf={pdf} docId={docId} index={index} scale={scale} />}
    </div>
  );
});

/** Keeps the selected text visibly highlighted on the PDF while reading its translation / explanation / chat reply. */
function PinnedSelectionLayer({ index, layer }: { index: number; layer: InkTarget }) {
  const pin = useReader((s) =>
    s.pinnedSelection?.pageIndex === index && (s.pinnedSelection.layer ?? 'original') === layer ? s.pinnedSelection : null,
  );
  if (!pin?.rects.length) return null;
  return (
    <div className="hl-layer sel-pin-layer">
      {pin.rects.map((r, j) => (
        <div
          key={j}
          className="hl sel-pin"
          style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }}
        />
      ))}
    </div>
  );
}

/** Focus outline for the paragraph hovered in the panel. */
function ParagraphLayer({ pdf, docId, index, scale }: { pdf: PDFDocumentProxy; docId: string; index: number; scale: number }) {
  const focus = useReader((s) => (s.focusParagraph?.pageIndex === index ? s.focusParagraph.id : null));
  const [paras, setParas] = useState<Paragraph[] | null>(null);

  useEffect(() => {
    if (!focus || paras) return;
    let off = false;
    pageParagraphs(index).then(
      (p) => !off && setParas(p),
      (e) => console.error('paragraphs', index, e),
    );
    return () => {
      off = true;
    };
  }, [focus, paras, pdf, docId, index]);

  const focused = focus && paras ? paras.find((p) => p.id === focus) : undefined;
  if (!focused) return null;
  return (
    <div className="para-layer">
      <div
        className="para-box"
        style={{
          left: focused.bbox.x * scale - 3,
          top: focused.bbox.y * scale - 3,
          width: focused.bbox.w * scale + 6,
          height: focused.bbox.h * scale + 6,
        }}
      />
    </div>
  );
}

type PageProxy = Awaited<ReturnType<PDFDocumentProxy['getPage']>>;

/** Render a pdf.js page (canvas + selectable text layer) into the given holders. Returns a canceller. */
function drawPage(page: PageProxy, scale: number, canvasHolder: HTMLElement, textHolder: HTMLElement | null, onDone: () => void): () => void {
  let cancelled = false;
  let mounted = false;
  const vp = page.getViewport({ scale });
  const dpr = computeCanvasDpr(vp.width, vp.height);
  const canvas = document.createElement('canvas');
  canvas.className = 'page-canvas';
  canvas.width = Math.floor(vp.width * dpr);
  canvas.height = Math.floor(vp.height * dpr);
  const task = page.render({ canvas, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
  let textLayer: InstanceType<typeof pdfjs.TextLayer> | null = null;
  let tlTimer: ReturnType<typeof setTimeout> | null = null;
  (async () => {
    try {
      await task.promise;
    } catch (e) {
      if ((e as Error)?.name === 'RenderingCancelledException') return;
      throw e;
    }
    if (cancelled) return;
    releaseCanvasHolder(canvasHolder);
    canvasHolder.append(canvas);
    mounted = true;
    onDone();
    if (!textHolder) return;
    await new Promise<void>((r) => {
      tlTimer = setTimeout(r, 60);
    });
    tlTimer = null;
    if (cancelled) return;
    const fresh = document.createElement('div');
    fresh.className = 'textLayer';
    textLayer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: fresh, viewport: vp });
    await textLayer.render();
    if (cancelled) return;
    const end = document.createElement('div');
    end.className = 'endOfContent';
    fresh.append(end);
    textHolder.replaceChildren(fresh);
  })().catch((e) => !cancelled && console.error('draw page', e));
  return () => {
    cancelled = true;
    if (tlTimer) clearTimeout(tlTimer);
    task.cancel();
    textLayer?.cancel();
    if (!mounted) canvas.width = canvas.height = 0;
  };
}

/** The translated counterpart of a page (双栏 / 译文 views). */
const TransPageView = memo(function TransPageView({
  index,
  size,
  scale,
  pdf,
  docId,
  observePage,
  onRef,
  notes,
  inks,
}: PageProps) {
  const holderRef = useRef<HTMLDivElement | null>(null);
  const canvasHolder = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [renderedSource, setRenderedSource] = useState<Uint8Array | 'original' | null>(null);
  const [transPage, setTransPage] = useState<PageProxy | null>(null);
  const st = useReader((s) => s.pageStates[index]);
  const running = useReader((s) => s.fullTextRunning);
  const paused = useReader((s) => s.fullTextPaused);
  const transVersion = useReader((s) => s.transVersion);
  const hydrateRef = useRef<{ version: number; status: 'idle' | 'loading' | 'done' }>({ version: -1, status: 'idle' });
  const w = Math.floor(size.w * scale);
  const h = Math.floor(size.h * scale);
  const showOriginal = st?.status === 'skipped';
  const bytes = st?.status === 'done' ? st.bytes : undefined;
  const activeTransPage = visible && bytes ? transPage : null;
  const rendered = visible && ((showOriginal && renderedSource === 'original') || (!!bytes && renderedSource === bytes));

  useEffect(() => {
    const el = holderRef.current;
    if (!el) return;
    return observePage(el, (v) => {
      setVisible(v);
      if (!v) {
        setTransPage(null);
        setRenderedSource(null);
      }
    });
  }, [observePage]);

  // Show cached translations without any API call; only mark complete after hydration succeeds.
  useEffect(() => {
    if (!visible || st) return;
    if (hydrateRef.current.version !== transVersion) {
      hydrateRef.current = { version: transVersion, status: 'idle' };
    }
    if (hydrateRef.current.status !== 'idle') return;
    hydrateRef.current.status = 'loading';
    const ver = transVersion;
    void hydratePageFromCache(index).then(
      () => {
        if (hydrateRef.current.version === ver) hydrateRef.current.status = 'done';
      },
      (e) => {
        console.error('hydrate page', index, e);
        if (hydrateRef.current.version === ver) hydrateRef.current.status = 'idle';
      },
    );
  }, [visible, st, transVersion, index]);

  // Rebuild LRU-evicted translated page bytes seamlessly from local cache without calling paid APIs.
  useEffect(() => {
    if (!visible) return;
    if (st?.status === 'done' && !st.bytes) {
      void ensureTranslatedPageRendered(index).catch((e) => console.error('re-render translated page', index, e));
    } else if (st?.status === 'done' && st.bytes) {
      touchRenderedPage(index);
    }
  }, [visible, st, index]);

  // Effect A: open translated page PDF only when visible/bytes change (NOT on scale change)
  useEffect(() => {
    if (!visible || !bytes) return;
    let off = false;
    const task = openPdf(bytes.slice(), sharedWorker());
    (async () => {
      const page = await (await task.promise).getPage(1);
      if (!off) setTransPage(page);
    })().catch((e) => !off && console.error('translated page open', index, e));
    return () => {
      off = true;
      setTransPage(null);
      void task.destroy();
    };
  }, [visible, bytes, index]);

  // Effect B: draw & re-scale cached transPage without re-parsing PDF bytes
  useEffect(() => {
    const holder = canvasHolder.current;
    if (!visible || !holder || (!bytes && !showOriginal)) {
      releaseCanvasHolder(holder);
      textRef.current?.replaceChildren();
      return;
    }
    let cancel: (() => void) | null = null;
    let off = false;
    if (showOriginal) {
      void pdf.getPage(index + 1).then(
        (page) => {
          if (!off) cancel = drawPage(page, scale, holder, textRef.current, () => !off && setRenderedSource('original'));
        },
        (e) => !off && console.error('translated fallback page', index, e),
      );
    } else if (activeTransPage && bytes) {
      cancel = drawPage(activeTransPage, scale, holder, textRef.current, () => !off && setRenderedSource(bytes));
    }
    return () => {
      off = true;
      cancel?.();
    };
  }, [visible, bytes, activeTransPage, showOriginal, scale, pdf, index]);

  let status: React.ReactNode = null;
  if (!st) {
    status = running && paused ? (
      <>
        <span>翻译已暂停</span>
        <button className="btn sm primary" onClick={() => resumeFullText()}>
          继续翻译
        </button>
      </>
    ) : running ? (
      '排队中…'
    ) : (
      '尚未翻译 · 点击上方「全文翻译」'
    );
  } else if (st.status === 'queued' || st.status === 'running') {
    status = running && paused ? (
      <>
        <span>{st.total ? `翻译已暂停 · 已译 ${st.done ?? 0}/${st.total} 段` : '翻译已暂停'}</span>
        <button className="btn sm primary" onClick={() => resumeFullText()}>
          继续翻译
        </button>
      </>
    ) : st.status === 'queued' ? (
      `排队中 · 已译 ${st.done ?? 0}/${st.total ?? '?'} 段`
    ) : (
      st.msg ?? `翻译中 · ${st.done ?? 0}/${st.total ?? '?'} 段`
    );
  } else if (st.status === 'error')
    status = (
      <>
        <span className="trans-error">{st.msg ?? '翻译失败'}</span>
        {!running && (
          <button className="btn sm" onClick={() => void runFullText({ from: index, to: index })}>
            重试本页
          </button>
        )}
      </>
    );

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      holderRef.current = el;
      onRef(index, el);
    },
    [onRef, index],
  );

  return (
    <div
      ref={setRefs}
      className="page trans"
      data-trans-page={index}
      style={
        {
          width: w,
          height: h,
          '--total-scale-factor': scale,
          '--scale-factor': scale,
          '--scale-round-x': '1px',
          '--scale-round-y': '1px',
        } as React.CSSProperties
      }
    >
      <div ref={canvasHolder} />
      {notes && notes.length > 0 && (
        <div className="hl-layer">
          {notes.flatMap((n) =>
            n.rects.map((r, j) => (
              <div
                key={`${n.id}-${j}`}
                className={`hl ${n.color}`}
                style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }}
              />
            )),
          )}
        </div>
      )}
      <PinnedSelectionLayer index={index} layer="translated" />
      <div ref={textRef} />
      <InkLayer docId={docId} pageIndex={index} layer="translated" disabled={!bytes && !showOriginal} width={w} height={h} scale={scale} strokes={inks} />
      <ErrorBoundary fallbackTitle="框选层异常" onReset={() => useReader.getState().setCropMode(false)}>
        <CropLayer pageIndex={index} layer="translated" disabled={!bytes && !showOriginal} canvasHolderRef={canvasHolder} />
      </ErrorBoundary>
      {(bytes || showOriginal) && !rendered && <div className="page-loading">{index + 1}</div>}
      {!bytes && !showOriginal && (
        <div className="trans-status">
          {!paused && (st?.status === 'running' || st?.status === 'queued' || (!st && running)) && <span className="spinner" />}
          {status}
        </div>
      )}
      {showOriginal && st?.msg && <div className="trans-badge">{st.msg}，显示原文</div>}
    </div>
  );
});
