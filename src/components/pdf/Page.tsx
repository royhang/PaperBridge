import { memo, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { InkStroke, InkTarget, NoteRecord, NRect } from '../../db/db';
import type { PdfSearchMatch } from '../../lib/pdfSearch';
import { openPdf, sharedWorker, type PDFDocumentProxy } from '../../pdf/loader';
import type { Paragraph } from '../../pdf/types';
import { ensureTranslatedPageRendered, hydratePageFromCache, pageParagraphs, resumeFullText, runFullText, touchRenderedPage } from '../../services/fulltext';
import { useReader } from '../../store/reader';
import type { Look } from '../../theme/look';
import { CropLayer } from '../CropLayer';
import { ErrorBoundary } from '../ErrorBoundary';
import { InkLayer } from '../InkLayer';
import { drawPage, releaseCanvases, type PageProxy } from './draw';

export interface PageSize {
  w: number;
  h: number;
}

interface PageProps {
  index: number;
  size: PageSize;
  /** 露出来的范围，占整页的比例 */
  box: NRect;
  scale: number;
  pdf: PDFDocumentProxy;
  docId: string;
  figures: Look['figures'] | null;
  observe: (el: Element, cb: (near: boolean) => void) => () => void;
  onNear: (index: number) => void;
  onRef: (index: number, el: HTMLDivElement | null) => void;
  notes?: NoteRecord[];
  inks?: InkStroke[];
  hits?: { match: PdfSearchMatch; globalIndex: number }[];
  activeHit?: number;
}

const at = (r: NRect): CSSProperties => ({ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });

/**
 * 一张纸。外层是露出来的大小；里面那张按整页的大小摆，往左上挪掉裁去的页边，
 * 所以高亮、手写、选区都还用整页的坐标，和裁不裁没有关系。
 */
function Frame({ size, box, scale, sheetRef, frameRef, className = '', over, children, ...rest }: Pick<PageProps, 'size' | 'box' | 'scale'> & {
  sheetRef: (el: HTMLDivElement | null) => void;
  frameRef: React.Ref<HTMLDivElement>;
  className?: string;
  over?: ReactNode;
  children: ReactNode;
} & Record<`data-${string}`, number>) {
  const w = Math.floor(size.w * scale);
  const h = Math.floor(size.h * scale);
  const sheet = {
    width: w,
    height: h,
    left: -Math.round(box.x * w),
    top: -Math.round(box.y * h),
    '--cut-t': `${box.y * 100}%`,
    '--cut-l': `${box.x * 100}%`,
    '--cut-r': `${(1 - box.x - box.w) * 100}%`,
    '--cut-b': `${(1 - box.y - box.h) * 100}%`,
    '--total-scale-factor': scale,
    '--scale-factor': scale,
    '--scale-round-x': '1px',
    '--scale-round-y': '1px',
  } as CSSProperties;
  return (
    <div ref={frameRef} className={`page ${className}`} style={{ width: Math.round(box.w * w), height: Math.round(box.h * h) }} {...rest}>
      <div className="page-clip">
        <div ref={sheetRef} className="sheet" style={sheet}>
          {children}
        </div>
      </div>
      <div className="sheet sheet-over" style={sheet}>
        {over}
      </div>
    </div>
  );
}

function useNear(observe: PageProps['observe'], index: number, onNear: PageProps['onNear'], onFar: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const far = useRef(onFar);
  useEffect(() => {
    far.current = onFar;
  });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return observe(el, (v) => {
      setNear(v);
      if (v) onNear(index);
      else far.current();
    });
  }, [observe, index, onNear]);
  return { ref, near };
}

const Highlights = memo(function Highlights({ notes }: { notes?: NoteRecord[] }) {
  if (!notes?.length) return null;
  return (
    <div className="layer">
      {notes.flatMap((n) => n.rects.map((r, j) => <i key={`${n.id}-${j}`} className="hl" data-c={n.color} style={at(r)} />))}
    </div>
  );
});

/** 点了翻译、解释、提问以后，原来选中的那段继续亮着，方便对着看。 */
function PinnedSelection({ index, layer }: { index: number; layer: InkTarget }) {
  const pin = useReader((s) => (s.pinnedSelection?.pageIndex === index && (s.pinnedSelection.layer ?? 'original') === layer ? s.pinnedSelection : null));
  if (!pin?.rects.length) return null;
  return (
    <div className="layer">
      {pin.rects.map((r, j) => (
        <i key={j} className="pin" style={at(r)} />
      ))}
    </div>
  );
}

/** 鼠标在对照面板的某一段上时，把纸上那一段框出来。 */
function FocusedParagraph({ index, scale }: { index: number; scale: number }) {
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
  }, [focus, paras, index]);
  const box = focus && paras?.find((p) => p.id === focus)?.bbox;
  if (!box) return null;
  return <div className="para-box" style={{ left: box.x * scale - 5, top: box.y * scale - 3, width: box.w * scale + 10, height: box.h * scale + 6 }} />;
}

export const PageView = memo(function PageView({ index, size, box, scale, pdf, docId, figures, observe, onNear, onRef, notes, inks, hits, activeHit }: PageProps) {
  const canvasHolder = useRef<HTMLDivElement>(null);
  const textHolder = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState(false);
  const [draftNotes, setDraftNotes] = useState<NoteRecord[] | null>(null);
  const { ref, near } = useNear(observe, index, onNear, () => setDrawn(false));
  const sheetRef = useCallback((el: HTMLDivElement | null) => onRef(index, el), [onRef, index]);

  useEffect(() => {
    if (!near) {
      releaseCanvases(canvasHolder.current);
      textHolder.current?.replaceChildren();
      // 滚远了的页，让 pdf.js 也把它的绘图指令放掉
      pdf.getPage(index + 1).then((pg) => pg.cleanup()).catch(() => {});
      return;
    }
    let off = false;
    let cancel: (() => void) | undefined;
    pdf.getPage(index + 1).then(
      (page) => {
        if (!off && canvasHolder.current) cancel = drawPage({ page, scale, canvasHolder: canvasHolder.current, textHolder: textHolder.current, figures, onDone: () => !off && setDrawn(true) });
      },
      (e) => !off && console.error('render page', index, e),
    );
    return () => {
      off = true;
      cancel?.();
    };
  }, [near, scale, pdf, index, figures]);

  const w = Math.floor(size.w * scale);
  const h = Math.floor(size.h * scale);
  return (
    <Frame
      frameRef={ref}
      sheetRef={sheetRef}
      size={size}
      box={box}
      scale={scale}
      data-page={index}
      over={
        <ErrorBoundary fallbackTitle="框选层异常" onReset={() => useReader.getState().setCropMode(false)}>
          <CropLayer pdf={pdf} pageIndex={index} layer="original" canvasHolderRef={canvasHolder} />
        </ErrorBoundary>
      }
    >
      <div ref={canvasHolder} />
      {!drawn && <div className="page-no">{index + 1}</div>}
      <Highlights notes={draftNotes ?? notes} />
      <PinnedSelection index={index} layer="original" />
      {hits && hits.length > 0 && (
        <div className="layer">
          {hits.flatMap(({ match, globalIndex }) => match.rects.map((r, j) => <i key={`${match.id}-${j}`} className={`hit${globalIndex === activeHit ? ' on' : ''}`} style={at(r)} />))}
        </div>
      )}
      <div ref={textHolder} />
      <InkLayer docId={docId} pageIndex={index} layer="original" width={w} height={h} scale={scale} strokes={inks} notes={notes} onDraftNotes={setDraftNotes} />
      {near && <FocusedParagraph index={index} scale={scale} />}
    </Frame>
  );
});

/** 译文页：同样的版面，换成译文（双栏、译文两种看法用它）。 */
export const TransPageView = memo(function TransPageView({ index, size, box, scale, pdf, docId, figures, observe, onNear, onRef, onLoaded, notes, inks }: PageProps & { onLoaded: (index: number, page: PageProxy) => Promise<void> }) {
  const canvasHolder = useRef<HTMLDivElement>(null);
  const textHolder = useRef<HTMLDivElement>(null);
  const [drawnFrom, setDrawnFrom] = useState<Uint8Array | 'original' | null>(null);
  const [transPage, setTransPage] = useState<PageProxy | null>(null);
  const [draftNotes, setDraftNotes] = useState<NoteRecord[] | null>(null);
  const { ref, near } = useNear(observe, index, onNear, () => {
    setTransPage(null);
    setDrawnFrom(null);
  });
  const sheetRef = useCallback((el: HTMLDivElement | null) => onRef(index, el), [onRef, index]);
  const st = useReader((s) => s.pageStates[index]);
  const transVersion = useReader((s) => s.transVersion);
  const cacheVersion = useReader((s) => s.cacheVersion);
  /** 去本地缓存里找过译文没有，记的是译文的版本号：正在找的，和找完了的 */
  const asked = useRef('');
  const [looked, setLooked] = useState(-1);
  const showOriginal = st?.status === 'skipped';
  const bytes = st?.status === 'done' ? st.bytes : undefined;
  const page = near && bytes ? transPage : null;
  const shown = !!bytes || showOriginal;
  const drawn = near && (showOriginal ? drawnFrom === 'original' : !!bytes && drawnFrom === bytes);

  // 有缓存的译文直接显示，不用调接口；读完了才算数。同步送来新译文后，已经显示的页也再读一次
  useEffect(() => {
    const version = `${transVersion}/${cacheVersion}`;
    if (!near || (st && !bytes) || asked.current === version) return;
    asked.current = version;
    void hydratePageFromCache(index)
      .catch((e) => {
        console.error('hydrate page', index, e);
        if (asked.current === version) asked.current = '';
      })
      .then(() => setLooked(transVersion));
  }, [near, st, bytes, transVersion, cacheVersion, index]);

  // 占内存太多时译文页会被放掉，回到眼前再从本地缓存排一次版
  useEffect(() => {
    if (!near || st?.status !== 'done') return;
    if (st.bytes) touchRenderedPage(index);
    else void ensureTranslatedPageRendered(index).catch((e) => console.error('re-render translated page', index, e));
  }, [near, st, index]);

  useEffect(() => {
    if (!near || !bytes) return;
    let off = false;
    const task = openPdf(bytes.slice(), sharedWorker());
    (async () => {
      const p = await (await task.promise).getPage(1);
      await onLoaded(index, p);
      if (!off) setTransPage(p);
    })().catch((e) => !off && console.error('translated page open', index, e));
    return () => {
      off = true;
      setTransPage(null);
      void task.destroy();
    };
  }, [near, bytes, index, onLoaded]);

  useEffect(() => {
    const holder = canvasHolder.current;
    if (!near || !holder || (!bytes && !showOriginal)) {
      releaseCanvases(holder);
      textHolder.current?.replaceChildren();
      return;
    }
    let off = false;
    let cancel: (() => void) | undefined;
    const draw = (p: PageProxy, from: Uint8Array | 'original') => {
      cancel = drawPage({ page: p, scale, canvasHolder: holder, textHolder: textHolder.current, figures, onDone: () => !off && setDrawnFrom(from) });
    };
    if (showOriginal) {
      void pdf.getPage(index + 1).then(
        (p) => !off && draw(p, 'original'),
        (e) => !off && console.error('translated fallback page', index, e),
      );
    } else if (page && bytes) {
      draw(page, bytes);
    }
    return () => {
      off = true;
      cancel?.();
    };
  }, [near, bytes, page, showOriginal, scale, pdf, index, figures]);

  const w = Math.floor(size.w * scale);
  const h = Math.floor(size.h * scale);
  return (
    <Frame
      frameRef={ref}
      sheetRef={sheetRef}
      size={size}
      box={box}
      scale={scale}
      className="page-trans"
      data-trans-page={index}
      over={
        <ErrorBoundary fallbackTitle="框选层异常" onReset={() => useReader.getState().setCropMode(false)}>
          <CropLayer pageIndex={index} layer="translated" disabled={!shown} canvasHolderRef={canvasHolder} />
        </ErrorBoundary>
      }
    >
      <div ref={canvasHolder} />
      <Highlights notes={draftNotes ?? notes} />
      <PinnedSelection index={index} layer="translated" />
      <div ref={textHolder} />
      <InkLayer docId={docId} pageIndex={index} layer="translated" disabled={!shown} width={w} height={h} scale={scale} strokes={inks} notes={notes} onDraftNotes={setDraftNotes} />
      {shown && !drawn && <div className="page-no">{index + 1}</div>}
      {!shown &&
        (st || looked === transVersion ? (
          <Waiting index={index} />
        ) : (
          <div className="page-wait page-look">
            <span className="spin" />
          </div>
        ))}
      {showOriginal && st?.msg && <div className="page-tag">{st.msg}，显示原文</div>}
    </Frame>
  );
});

/** 译文还没好时，纸上写清楚到哪一步了、能做什么。 */
function Waiting({ index }: { index: number }) {
  const st = useReader((s) => s.pageStates[index]);
  const running = useReader((s) => s.fullTextRunning);
  const paused = useReader((s) => s.fullTextPaused);
  const count = st?.total ? `已译 ${st.done ?? 0}/${st.total} 段` : '';
  const busy = st?.status === 'queued' || st?.status === 'running';

  if (st?.status === 'error') {
    return (
      <div className="page-wait">
        <p>{st.msg ?? '本页翻译失败'}</p>
        {!running && (
          <button type="button" className="btn sm" onClick={() => void runFullText({ from: index, to: index })}>
            重试本页
          </button>
        )}
      </div>
    );
  }
  if (running && paused) {
    return (
      <div className="page-wait">
        <p>{['翻译已暂停', count].filter(Boolean).join('，')}</p>
        <button type="button" className="btn sm primary" onClick={() => resumeFullText()}>
          继续翻译
        </button>
      </div>
    );
  }
  if (busy || running) {
    return (
      <div className="page-wait">
        <span className="spin" />
        <p>{st?.status === 'running' ? (st.msg ?? `正在翻译，${count || '准备中'}`) : ['排队中', count].filter(Boolean).join('，')}</p>
      </div>
    );
  }
  return (
    <div className="page-wait">
      <p>本页暂无译文</p>
      <button type="button" className="btn sm primary" onClick={() => void runFullText()}>
        翻译全文
      </button>
      <button type="button" className="link small" onClick={() => void runFullText({ from: index, to: index })}>
        仅翻译本页
      </button>
    </div>
  );
}
