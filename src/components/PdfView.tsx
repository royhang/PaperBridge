import { useLiveQuery } from 'dexie-react-hooks';
import '../styles/pdf.css';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { db, type HighlightColor, type InkStroke, type InkTarget, type NoteRecord } from '../db/db';
import { commitAnnotationOp, undoAnnotation } from '../lib/annotationUndo';
import { clampReaderScale, COMFORT_SCALE, computeFitPreviewTransform, computeFitWidthScale, PAGE_GAP } from '../lib/fitWidth';
import { HIGHLIGHTS } from '../lib/highlights';
import { inkStrokeLayer } from '../lib/ink';
import type { PdfSearchMatch } from '../lib/pdfSearch';
import { extractColumnSelectionText, pageLayerOf } from '../lib/pdfTextSelection';
import { viewerRootMargin } from '../lib/perf';
import { noteHitsPoint, noteLayer, resolveSelectionTarget } from '../lib/selection';
import { cleanSelectedText } from '../lib/text';
import { useReader } from '../store/reader';
import { useSettings } from '../store/settings';
import { useTabs } from '../store/tabs';
import { useTheme } from '../theme/runtime';
import { toast } from '../ui/feedback';
import { FloatingBar, TapButton } from '../ui/FloatingBar';
import { Icon } from '../ui/Icon';
import { PageView, TransPageView, type PageSize } from './pdf/Page';
import { Pager } from './pdf/Pager';
import { useMargins } from './pdf/useMargins';

/** 纸上的一个点，和它在窗口里的位置。缩放、裁边、开关面板以后，让它回到原来的地方。 */
interface Anchor {
  page: number;
  /** 双栏时是左边那张还是右边那张 */
  col: number;
  /** 横着占这张纸露出来的部分的比例，竖着占整页（没裁时）的比例。只关心读到哪一行时，x 是 null */
  x: number | null;
  y: number;
  left: number;
  top: number;
}

/** 一页的大小先按第一页估，马上能排版；其余的分批去问 */
function usePageSizes(pdf: NonNullable<ReturnType<typeof useReader.getState>['pdf']>) {
  const [sizes, setSizes] = useState<PageSize[]>([]);
  const [exact, setExact] = useState(false);
  useEffect(() => {
    let off = false;
    const sizeOf = async (i: number) => {
      const v = (await pdf.getPage(i + 1)).getViewport({ scale: 1 });
      return { w: v.width, h: v.height };
    };
    void (async () => {
      const first = await sizeOf(0);
      if (off) return;
      setSizes(Array.from({ length: pdf.numPages }, () => first));
      const all = [first];
      if (pdf.numPages > 10) await new Promise<void>((r) => setTimeout(r, 0));
      for (let i = 1; i < pdf.numPages; i += 8) {
        all.push(...(await Promise.all(Array.from({ length: Math.min(8, pdf.numPages - i) }, (_, k) => sizeOf(i + k)))));
        if (off) return;
      }
      setSizes(all);
      setExact(true);
    })().catch((e) => !off && console.error('page sizes', e));
    return () => {
      off = true;
    };
  }, [pdf]);
  return { sizes, exact };
}

function byPage<T extends { pageIndex: number }>(rows: T[] | undefined, translated: (r: T) => boolean) {
  const out = { original: new Map<number, T[]>(), translated: new Map<number, T[]>() };
  for (const r of rows ?? []) {
    const m = translated(r) ? out.translated : out.original;
    const list = m.get(r.pageIndex);
    if (list) list.push(r);
    else m.set(r.pageIndex, [r]);
  }
  return out;
}

export function PdfView() {
  const pdf = useReader((s) => s.pdf)!;
  const docId = useReader((s) => s.docId)!;
  const scale = useReader((s) => s.scale);
  const fit = useReader((s) => s.fit);
  const viewMode = useReader((s) => s.viewMode);
  const outlineOpen = useReader((s) => s.outlineOpen);
  const sideOpen = useReader((s) => s.sideOpen);
  const sideResizing = useReader((s) => s.sideResizing);
  const scrollTarget = useReader((s) => s.scrollTarget);
  const drawing = useReader((s) => s.inkTool === 'pen');
  const searchMatches = useReader((s) => s.searchMatches);
  const activeHit = useReader((s) => s.searchActiveIndex);
  const selection = useReader((s) => s.selection);
  const inkTool = useReader((s) => s.inkTool);
  const cropMode = useReader((s) => s.cropMode);
  const visible = useTabs((s) => s.active.kind === 'doc');
  const immersed = useReader((s) => s.focusMode);
  const crop = useTheme((s) => s.crop);
  const figures = useTheme((s) => (s.paperDark ? s.figures : null));
  const animated = useTheme((s) => s.animated);
  const pager = useTheme((s) => s.layout.pager);
  const { setScale, setCurrentPage, setSelection, applyFitScale } = useReader.getState();

  const clickStartRef = useRef<{ x: number; y: number; hadSel: boolean } | null>(null);
  const highlightCtxKey = `${scale}:${viewMode}`;
  const [highlightState, setHighlightState] = useState<{ noteId: string; anchor: { x: number; y: number; bottom: number }; key: string } | null>(null);
  const activeHighlight =
    highlightState && highlightState.key === highlightCtxKey && !selection && inkTool === 'none' && !cropMode
      ? highlightState
      : null;

  useEffect(() => {
    return useReader.subscribe((st, prev) => {
      const disabled = Boolean(st.selection) || st.inkTool !== 'none' || st.cropMode;
      const wasDisabled = Boolean(prev.selection) || prev.inkTool !== 'none' || prev.cropMode;
      if ((disabled && !wasDisabled) || st.scale !== prev.scale || st.viewMode !== prev.viewMode) {
        setHighlightState(null);
      }
    });
  }, []);

  const viewerRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const rows = useRef<(HTMLDivElement | null)[]>([]);
  const sheets = useRef<{ original: (HTMLDivElement | null)[]; translated: (HTMLDivElement | null)[] }>({ original: [], translated: [] });

  const { sizes, exact } = usePageSizes(pdf);
  const notes = useLiveQuery(() => db.notes.where('docId').equals(docId).toArray(), [docId]);
  const inks = useLiveQuery(() => db.inks.where('docId').equals(docId).toArray(), [docId]);
  // 用笔写字时把页边还回来：批注多半写在那里
  const { ready, common, boxes, measure, measureTranslated } = useMargins(pdf, crop && !drawing, inks, viewMode !== 'original');
  const cols = viewMode === 'dual' ? 2 : 1;

  const notesBy = useMemo(() => byPage<NoteRecord>(notes, (n) => noteLayer(n) === 'translated'), [notes]);
  const inksBy = useMemo(() => byPage<InkStroke>(inks, (s) => inkStrokeLayer(s) === 'translated'), [inks]);
  const hitsBy = useMemo(() => {
    const m = new Map<number, { match: PdfSearchMatch; globalIndex: number }[]>();
    searchMatches.forEach((match, globalIndex) => {
      const list = m.get(match.pageIndex);
      if (list) list.push({ match, globalIndex });
      else m.set(match.pageIndex, [{ match, globalIndex }]);
    });
    return m;
  }, [searchMatches]);

  // ---------- 哪些页快到眼前了：所有页共用一个观察器
  const watching = useRef(new Map<Element, (near: boolean) => void>());
  const watcher = useRef<IntersectionObserver | null>(null);
  const observe = useCallback((el: Element, cb: (near: boolean) => void) => {
    watcher.current ??= new IntersectionObserver((entries) => entries.forEach((e) => watching.current.get(e.target)?.(e.isIntersecting)), {
      root: viewerRef.current,
      rootMargin: viewerRootMargin(),
    });
    watching.current.set(el, cb);
    watcher.current.observe(el);
    return () => {
      watching.current.delete(el);
      watcher.current?.unobserve(el);
    };
  }, []);
  useEffect(
    () => () => {
      watcher.current?.disconnect();
      watcher.current = null;
    },
    [],
  );
  const setOriginal = useCallback((i: number, el: HTMLDivElement | null) => void (sheets.current.original[i] = el), []);
  const setTranslated = useCallback((i: number, el: HTMLDivElement | null) => void (sheets.current.translated[i] = el), []);

  // ---------- 读到哪了
  const boxNow = useRef(boxes);
  useLayoutEffect(() => {
    boxNow.current = boxes;
  });
  const rowAt = useCallback((y: number) => {
    let lo = 0;
    let hi = rows.current.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((rows.current[mid]?.offsetTop ?? Infinity) <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }, []);

  /** 记住窗口里某个位置对着纸上的哪一点。不给坐标就用窗口顶上那一行。 */
  const anchorAt = useCallback(
    (point?: { x: number; y: number }): Anchor | null => {
      const c = viewerRef.current;
      if (!c) return null;
      const top = point ? point.y - c.getBoundingClientRect().top : parseFloat(getComputedStyle(c).paddingTop);
      const page = rowAt(c.scrollTop + top);
      const row = rows.current[page];
      if (!row?.offsetHeight) return null;
      const box = boxNow.current[page];
      const y = box.y + ((c.scrollTop + top - row.offsetTop) / row.offsetHeight) * box.h;
      if (!point) return { page, col: 0, x: null, y, left: 0, top };
      const sides = [...row.children].map((el) => el.getBoundingClientRect());
      const col = sides.length > 1 && point.x > sides[0].right ? 1 : 0;
      return { page, col, x: (point.x - sides[col].left) / sides[col].width, y, left: point.x - c.getBoundingClientRect().left, top };
    },
    [rowAt],
  );
  const reading = useRef<Anchor | null>(null);
  const held = useRef<Anchor | null>(null);
  /** 正在滑去的地方，和还差多远 */
  const glide = useRef<{ top: number; left: number } | null>(null);

  const raf = useRef(0);
  const readTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastAutoTransSigRef = useRef('');
  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      clearTimeout(readTimerRef.current);
    },
    [],
  );
  const onScroll = useCallback(() => {
    clearTimeout(readTimerRef.current);
    if (useReader.getState().selection) setSelection(null);
    setHighlightState((prev) => (prev ? null : prev));
    raf.current ||= requestAnimationFrame(() => {
      raf.current = 0;
      const c = viewerRef.current;
      // 切去文库以后量不到东西，读到哪了还照原来的
      if (!c?.clientHeight) return;
      const page = rowAt(c.scrollTop + c.clientHeight * 0.35);
      if (useReader.getState().currentPage !== page) setCurrentPage(page);
      // 滑过去的路上，“在看的地方”一直算是要去的那里。离它反而远了，就是读的人自己在滚
      const g = glide.current;
      const left = g ? Math.abs(g.top - c.scrollTop) : 0;
      if (g && left > 1 && left <= g.left) g.left = left;
      else {
        glide.current = null;
        reading.current = anchorAt();
      }
    });
  }, [rowAt, anchorAt, setCurrentPage, setSelection]);

  const clearPreview = useCallback(() => {
    const el = pagesRef.current;
    if (!el) return;
    el.style.transform = el.style.transformOrigin = el.style.willChange = '';
  }, []);

  const scrollTopFor = useCallback((c: HTMLElement, row: HTMLElement, a: Anchor) => {
    const box = boxNow.current[a.page];
    const top = row.offsetTop + ((a.y - box.y) / box.h) * row.offsetHeight - a.top;
    return Math.max(0, Math.min(top, c.scrollHeight - c.clientHeight));
  }, []);

  /** 把刚才在看的地方放回原处。正滑着的，接着往新的位置滑 */
  const putBack = useCallback(() => {
    const c = viewerRef.current;
    const a = held.current ?? reading.current;
    held.current = null;
    const row = a && rows.current[a.page];
    if (!c || !a || !row) return;
    const top = scrollTopFor(c, row, a);
    if (glide.current) {
      glide.current = { top, left: Math.abs(top - c.scrollTop) };
      c.scrollTo({ top, behavior: 'smooth' });
      return;
    }
    c.scrollTop = top;
    const side = row.children[a.col]?.getBoundingClientRect();
    if (a.x !== null && side) c.scrollLeft += side.left + a.x * side.width - c.getBoundingClientRect().left - a.left;
  }, [scrollTopFor]);

  // 缩放、单双栏、每页露出来的范围，排版一变就放回去
  useLayoutEffect(() => {
    clearPreview();
    putBack();
  }, [scale, viewMode, boxes, exact, clearPreview, putBack]);

  // ---------- 缩放跟着窗口宽度走。宽度在变的时候只用变换预览，停下来再重画一次，字始终清楚
  const fitScale = useCallback(
    (width: number) => {
      const size = sizes[Math.min(useReader.getState().currentPage, sizes.length - 1)];
      return size && fit !== 'off' ? computeFitWidthScale({ width, pageWidth: size.w * common.w, cols, maxScale: fit === 'auto' ? COMFORT_SCALE : undefined }) : null;
    },
    [sizes, common.w, cols, fit],
  );
  const freeWidth = useCallback(() => {
    const c = viewerRef.current;
    if (!c) return 0;
    const cs = getComputedStyle(c);
    return c.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  }, []);
  const commitFit = useCallback(() => {
    const next = fitScale(freeWidth());
    if (next !== null && Math.abs(next - useReader.getState().scale) >= 0.005) applyFitScale(next);
    else clearPreview();
  }, [fitScale, freeWidth, applyFitScale, clearPreview]);
  const previewFit = useCallback(() => {
    const c = viewerRef.current;
    const el = pagesRef.current;
    const width = freeWidth();
    const target = fitScale(width);
    if (!c || !el || target === null) return;
    const css = computeFitPreviewTransform({
      currentScale: useReader.getState().scale,
      targetScale: target,
      viewerWidth: width,
      pagesWidth: el.offsetWidth,
      scrollLeft: c.scrollLeft,
      originY: c.scrollTop,
    });
    if (css) Object.assign(el.style, css, { willChange: 'transform' });
  }, [fitScale, freeWidth]);

  useEffect(() => {
    setSelection(null);
  }, [scale, viewMode, setSelection]);

  useEffect(() => {
    if (!activeHighlight) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHighlightState(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeHighlight]);

  const activeNote = useMemo(
    () => (activeHighlight ? notes?.find((n) => n.id === activeHighlight.noteId) ?? null : null),
    [activeHighlight, notes],
  );

  const onViewerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    clickStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      hadSel: !(window.getSelection()?.isCollapsed ?? true),
    };
  };

  const onViewerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const start = clickStartRef.current;
    clickStartRef.current = null;
    const st = useReader.getState();
    if (st.inkTool !== 'none' || st.cropMode) return;
    if (!start || start.hadSel || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) return;
    if (!(window.getSelection()?.isCollapsed ?? true)) return;

    const target = e.target as Element | null;
    const pageEl = target?.closest('.page');
    if (!pageEl || !notes?.length) {
      setHighlightState(null);
      return;
    }
    const layer: InkTarget = pageEl.classList.contains('page-trans') ? 'translated' : 'original';
    const rawIdx = pageEl.getAttribute(layer === 'translated' ? 'data-trans-page' : 'data-page');
    const pageIndex = rawIdx !== null ? Number(rawIdx) : -1;
    const sheetEl = sheets.current[layer][pageIndex];
    if (pageIndex < 0 || !sheetEl) {
      setHighlightState(null);
      return;
    }
    const box = sheetEl.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) return;
    const nx = (e.clientX - box.left) / box.width;
    const ny = (e.clientY - box.top) / box.height;
    const hit = notes
      .filter((n) => n.pageIndex === pageIndex && noteLayer(n) === layer && noteHitsPoint(n, nx, ny, 0.004, 0.004))
      .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))[0];
    if (!hit || !hit.rects.length) {
      setHighlightState(null);
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const r of hit.rects) {
      minX = Math.min(minX, box.left + r.x * box.width);
      maxX = Math.max(maxX, box.left + (r.x + r.w) * box.width);
      minY = Math.min(minY, box.top + r.y * box.height);
      maxY = Math.max(maxY, box.top + (r.y + r.h) * box.height);
    }
    setHighlightState({ noteId: hit.id, anchor: { x: (minX + maxX) / 2, y: minY, bottom: maxY }, key: highlightCtxKey });
  };

  const panels = `${outlineOpen}:${sideOpen}`;
  const lastPanels = useRef(panels);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const live = useRef({ commitFit, previewFit });
  useLayoutEffect(() => {
    live.current = { commitFit, previewFit };
  });
  useLayoutEffect(() => {
    if (!sizes.length || !ready) return;
    const moving = lastPanels.current !== panels && animated;
    lastPanels.current = panels;
    if (!moving) {
      if (!useReader.getState().sideResizing) commitFit();
      return;
    }
    // 面板正在滑开或收起：先预览，等它停下（下面的 ResizeObserver）再定。没有带来宽度变化的，到时间也定一次
    previewFit();
    clearTimeout(settle.current);
    settle.current = setTimeout(() => live.current.commitFit(), parseFloat(useTheme.getState().vars['--t-3']) + 80);
  }, [panels, ready, sizes, commitFit, previewFit, animated]);

  // 从文库切回来：藏着的时候量不到宽度，露面前就定好大小和位置
  useLayoutEffect(() => {
    if (!visible) return;
    live.current.commitFit();
    putBack();
  }, [visible, putBack]);

  // 焦点放到论文上，空格、方向键、翻页键直接能翻。正在打字、正用键盘挑东西的不抢
  useEffect(() => {
    const el = document.activeElement;
    if (visible && (immersed || !el?.getClientRects().length || !el.matches(':focus-visible'))) viewerRef.current?.focus({ preventScroll: true });
  }, [visible, immersed]);

  useEffect(() => {
    if (!sideResizing) live.current.commitFit();
  }, [sideResizing]);

  useEffect(() => {
    const c = viewerRef.current;
    if (!c) return;
    let last = freeWidth();
    let frame = 0;
    const ro = new ResizeObserver(() => {
      const width = freeWidth();
      if (Math.abs(width - last) <= 1) return;
      const shown = last > 0;
      last = width;
      // 页面居中的位置变了，浮在字上面的工具条对不上了
      setSelection(null);
      setHighlightState(null);
      if (!shown || useReader.getState().fit === 'off') return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => live.current.previewFit());
      clearTimeout(settle.current);
      if (!useReader.getState().sideResizing) settle.current = setTimeout(() => live.current.commitFit(), 110);
    });
    ro.observe(c);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(settle.current);
    };
  }, [freeWidth, setSelection]);

  // ---------- 手动缩放：Ctrl/Cmd + 滚轮、触控板和触屏的双指捏合，都以手指所在的地方为中心
  useEffect(() => {
    const c = viewerRef.current;
    if (!c) return;
    let start = 0;
    let factor = 1;
    let center = { x: 0, y: 0 };
    let frame = 0;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let fingers = 0;

    const begin = (x: number, y: number) => {
      start = useReader.getState().scale;
      factor = 1;
      center = { x, y };
      held.current = anchorAt(center);
    };
    const show = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        const el = pagesRef.current;
        if (!el || !start) return;
        if (!el.style.transform) {
          const r = el.getBoundingClientRect();
          el.style.transformOrigin = `${center.x - r.left}px ${center.y - r.top}px`;
          el.style.willChange = 'transform';
        }
        el.style.transform = `scale(${clampReaderScale(start * factor) / start})`;
      });
    };
    const end = () => {
      const next = clampReaderScale(start * factor);
      start = 0;
      cancelAnimationFrame(frame);
      frame = 0;
      if (Math.abs(next - useReader.getState().scale) >= 0.01) setScale(next);
      else {
        held.current = null;
        clearPreview();
      }
    };

    const onWheel = (e: WheelEvent) => {
      glide.current = null;
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (!start) begin(e.clientX, e.clientY);
      const px = e.deltaMode === 1 ? e.deltaY * 24 : e.deltaY;
      factor *= Math.exp(-Math.max(-60, Math.min(60, px)) * 0.006);
      show();
      clearTimeout(idle);
      idle = setTimeout(end, 140);
    };
    const spread = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onTouchStart = (e: TouchEvent) => {
      glide.current = null;
      if (e.touches.length !== 2) return;
      fingers = spread(e.touches);
      begin((e.touches[0].clientX + e.touches[1].clientX) / 2, (e.touches[0].clientY + e.touches[1].clientY) / 2);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!fingers || e.touches.length !== 2) return;
      e.preventDefault();
      factor = spread(e.touches) / fingers;
      show();
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (!fingers || e.touches.length >= 2) return;
      fingers = 0;
      end();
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
      cancelAnimationFrame(frame);
      clearTimeout(idle);
    };
  }, [anchorAt, setScale, clearPreview]);

  // ---------- 跳到某页、某处
  const placed = useRef(false);
  useEffect(() => {
    const c = viewerRef.current;
    const row = scrollTarget && rows.current[scrollTarget.pageIndex];
    if (!c || !row || !exact || !ready) return;
    const { pageIndex, y } = scrollTarget;
    const inset = parseFloat(getComputedStyle(c).paddingTop);
    const box = boxNow.current[pageIndex];
    // 指定了某一行，就让它停在窗口上面四分之一的地方；只说第几页，就从页头开始
    const at: Anchor =
      y === undefined ? { page: pageIndex, col: 0, x: null, y: box.y, left: 0, top: inset } : { page: pageIndex, col: 0, x: null, y: Math.max(box.y, y / sizes[pageIndex].h), left: 0, top: c.clientHeight * 0.25 };
    const top = scrollTopFor(c, row, at);
    const away = top - c.scrollTop;
    reading.current = at;
    const smooth = animated && placed.current;
    placed.current = c.clientHeight > 0;
    // 很远的地方先跳到附近再滑过去，不把中间几十页都滚一遍
    if (smooth && Math.abs(away) > c.clientHeight * 3) c.scrollTop = top - Math.sign(away) * c.clientHeight;
    glide.current = smooth ? { top, left: Math.abs(top - c.scrollTop) } : null;
    c.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
  }, [scrollTarget, exact, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- 选中文字 → 浮出工具条
  const readSelection = useCallback(() => {
    const st = useReader.getState();
    if (st.inkTool !== 'none' || st.cropMode) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      lastAutoTransSigRef.current = '';
      setSelection(null);
      if (st.pinnedSelection) st.setPinnedSelection(null);
      return;
    }
    if (!sel.anchorNode || !viewerRef.current?.contains(sel.anchorNode)) return;
    // 跨页的选区在页面结构里会经过另一栏，只算开始选的那一栏
    const column = pageLayerOf(sel.anchorNode);
    if (!column) return;
    // 刚按到另一栏、还没选出新的：这时两栏都可选，读到的会混在一起，等选完再读
    if (column !== document.documentElement.dataset.selecting) return;
    const text = cleanSelectedText(extractColumnSelectionText(sel, column, viewerRef.current));
    const clientRects: DOMRect[] = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      const r = sel.getRangeAt(i);
      if (!r.collapsed) clientRects.push(...r.getClientRects());
    }
    const rectOf = (el: HTMLDivElement | null) => (el?.isConnected ? el.getBoundingClientRect() : null);
    const boxesOf = (layer: InkTarget) => (column !== layer ? [] : sheets.current[layer].map(rectOf));
    const target = text && clientRects.length ? resolveSelectionTarget(clientRects, boxesOf('original'), boxesOf('translated')) : null;
    if (!target) {
      lastAutoTransSigRef.current = '';
      setSelection(null);
      return;
    }
    const { pageIndex, layer, rects, multiPage, bounds } = target;
    setSelection({ text, pageIndex, layer, rects, multiPage, anchor: { x: (bounds.left + bounds.right) / 2, y: bounds.top, bottom: bounds.bottom } });
    if (useSettings.getState().selectionAction === 'auto-translate') {
      const sig = `${column}:${pageIndex}:${multiPage}:${text}`;
      if (lastAutoTransSigRef.current !== sig) {
        lastAutoTransSigRef.current = sig;
        st.startJob(text, 'translate', pageIndex, rects, layer);
      }
    }
  }, [setSelection]);

  const scheduleReadSelection = useCallback(
    (delayMs: number) => {
      clearTimeout(readTimerRef.current);
      readTimerRef.current = setTimeout(() => {
        readTimerRef.current = undefined;
        readSelection();
      }, delayMs);
    },
    [readSelection],
  );

  // 触屏上拖选区两头的把手不会触发 mouseup，只能听 selectionchange；与 touch 事件共用同一个防抖计时器
  useEffect(() => {
    const onChange = () => {
      if (!window.matchMedia('(pointer: coarse)').matches) return;
      scheduleReadSelection(220);
    };
    document.addEventListener('selectionchange', onChange);
    return () => {
      document.removeEventListener('selectionchange', onChange);
    };
  }, [scheduleReadSelection]);

  const readAfterTouch = () => {
    if (!window.getSelection()?.isCollapsed) scheduleReadSelection(120);
  };

  return (
    <>
      <div
        ref={viewerRef}
        className="viewer"
        tabIndex={-1}
        data-ready={ready || undefined}
        onScroll={onScroll}
        onPointerDown={onViewerPointerDown}
        onClick={onViewerClick}
        onMouseUp={(e) => {
          if (e.button === 0) scheduleReadSelection(10);
        }}
        onTouchEnd={readAfterTouch}
        onTouchCancel={readAfterTouch}
      >
        <div className="pages" ref={pagesRef}>
          {sizes.map((size, i) => {
            const hits = hitsBy.get(i);
            const shared = { index: i, size, box: boxes[i], scale, pdf, docId, figures, observe, onNear: measure };
            return (
              <div key={i} className="page-row" ref={(el) => void (rows.current[i] = el)}>
                {viewMode !== 'translated' && <PageView {...shared} onRef={setOriginal} notes={notesBy.original.get(i)} inks={inksBy.original.get(i)} hits={hits} activeHit={hits && activeHit} />}
                {viewMode !== 'original' && <TransPageView {...shared} onRef={setTranslated} onLoaded={measureTranslated} notes={notesBy.translated.get(i)} inks={inksBy.translated.get(i)} />}
              </div>
            );
          })}
        </div>
      </div>
      {activeHighlight && activeNote && (
        <FloatingBar x={activeHighlight.anchor.x} top={activeHighlight.anchor.y} bottom={activeHighlight.anchor.bottom} label="高亮操作">
          {HIGHLIGHTS.map((h) => (
            <TapButton
              key={h.id}
              className="swatch"
              data-c={h.id}
              aria-label={`换成${h.name}`}
              aria-pressed={activeNote.color === h.id}
              data-tip={`换成${h.name}`}
              onTap={() => {
                if (activeNote.color !== h.id) {
                  const noteId = activeNote.id;
                  let beforeColor: HighlightColor | null = null;
                  void commitAnnotationOp(
                    docId,
                    () =>
                      db.transaction('rw', db.notes, async () => {
                        beforeColor = null;
                        const fresh = await db.notes.get(noteId);
                        if (!fresh || fresh.color === h.id) return;
                        const ts = Math.max(Date.now(), (fresh.updatedAt ?? fresh.createdAt ?? 0) + 1);
                        const changed = await db.notes.update(noteId, { color: h.id, updatedAt: ts });
                        if (changed > 0) beforeColor = fresh.color;
                      }),
                    () => (beforeColor ? { kind: 'update-note-color', noteId, beforeColor, afterColor: h.id } : null),
                  ).promise;
                }
                setHighlightState(null);
              }}
            />
          ))}
          <i className="vr" />
          <TapButton
            className="tool"
            onTap={() => {
              const st = useReader.getState();
              st.setSideTab('notes');
              if (!st.sideOpen) st.toggleSide();
              setHighlightState(null);
            }}
          >
            笔记
          </TapButton>
          <TapButton
            className="tool"
            aria-label="删除高亮"
            data-tip="删除高亮"
            onTap={() => {
              const noteId = activeNote.id;
              let deleted: NoteRecord | null = null;
              const { undoId, promise } = commitAnnotationOp(
                docId,
                () =>
                  db.transaction('rw', db.notes, async () => {
                    deleted = null;
                    const fresh = await db.notes.get(noteId);
                    if (!fresh) return;
                    deleted = fresh;
                    await db.notes.delete(noteId);
                  }),
                () => (deleted ? { kind: 'delete-note', note: deleted } : null),
              );
              setHighlightState(null);
              void promise.then(() => {
                if (deleted) {
                  toast('已删除高亮', 'trash', {
                    label: '撤销',
                    onClick: () => void undoAnnotation(docId, undoId),
                  });
                }
              });
            }}
          >
            <Icon name="trash" size="sm" />
          </TapButton>
        </FloatingBar>
      )}
      {pager && <Pager viewer={viewerRef} pages={sizes.length} />}
    </>
  );
}

export { PAGE_GAP };
