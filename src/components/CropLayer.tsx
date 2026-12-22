import { memo, useEffect, useRef, useState } from 'react';
import type { InkTarget, NRect } from '../db/db';
import { FIGURE_QUICK_PROMPTS, MIN_CROP_PX, capturePdfRegion, normalizeCropRect } from '../lib/chatImage';
import type { PDFDocumentProxy } from '../pdf/loader';
import { useReader } from '../store/reader';
import { Icon } from './Icon';

interface CropLayerProps {
  pdf?: PDFDocumentProxy;
  pageIndex: number;
  layer: InkTarget;
  disabled?: boolean;
  canvasHolderRef: React.RefObject<HTMLDivElement | null>;
}

export const CropLayer = memo(function CropLayer({ pdf, pageIndex, layer, disabled = false, canvasHolderRef }: CropLayerProps) {
  const cropMode = useReader((s) => s.cropMode);
  const cropDraft = useReader((s) => s.cropDraft);
  const setCropDraft = useReader((s) => s.setCropDraft);
  const handoffImageToChat = useReader((s) => s.handoffImageToChat);

  const layerRef = useRef<HTMLDivElement>(null);
  const dragStartRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const activePointerRef = useRef<number | null>(null);
  const [dragRect, setDragRect] = useState<NRect | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState('');

  const active = cropMode && !disabled;
  const pageDraft = cropDraft && cropDraft.pageIndex === pageIndex && cropDraft.layer === layer ? cropDraft.rect : null;
  const displayRect = dragRect ?? pageDraft;

  useEffect(() => {
    if (!active) {
      dragStartRef.current = null;
      activePointerRef.current = null;
      setDragRect(null);
      setError('');
    }
  }, [active]);

  // Prevent browser panning/pinch conflicts when dragging a single-finger selection on touch tablets.
  useEffect(() => {
    const el = layerRef.current;
    if (!el || !active) return;
    const onTouch = (e: TouchEvent) => {
      if ((e.target as HTMLElement | null)?.closest('.crop-actions')) return;
      if (e.touches.length === 1) e.preventDefault();
    };
    el.addEventListener('touchstart', onTouch, { passive: false });
    el.addEventListener('touchmove', onTouch, { passive: false });
    return () => {
      el.removeEventListener('touchstart', onTouch);
      el.removeEventListener('touchmove', onTouch);
    };
  }, [active]);

  if (!active) return null;

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerRef.current !== e.pointerId || !dragStartRef.current) return;
    const el = layerRef.current;
    const start = dragStartRef.current;
    dragStartRef.current = null;
    activePointerRef.current = null;
    if (el?.hasPointerCapture?.(e.pointerId)) {
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        // ignore if pointer already released
      }
    }
    const r = el?.getBoundingClientRect();
    const w = r?.width || start.w;
    const h = r?.height || start.h;
    const ex = r ? e.clientX - r.left : start.x;
    const ey = r ? e.clientY - r.top : start.y;
    const res = normalizeCropRect(start.x, start.y, ex, ey, w, h);
    setDragRect(null);
    if (res.pxW >= MIN_CROP_PX && res.pxH >= MIN_CROP_PX) {
      setCropDraft({ pageIndex, layer, rect: res.rect });
    } else {
      setCropDraft(null);
    }
  };

  const sendCrop = async (rect: NRect, prompt: string, autoSend: boolean) => {
    if (capturing) return;
    setCapturing(true);
    setError('');
    try {
      const sourceCanvas = canvasHolderRef.current?.querySelector('canvas') ?? null;
      const img = await capturePdfRegion({ pdf, pageIndex, layer, rect, sourceCanvas });
      handoffImageToChat(img, prompt, autoSend);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCapturing(false);
    }
  };

  // Position the action bar right below the selection unless it would fall near the bottom edge.
  const committedRect = pageDraft && !dragRect ? pageDraft : null;
  const showAbove = committedRect ? committedRect.y + committedRect.h > 0.78 && committedRect.y > 0.16 : false;
  const centerX = committedRect ? committedRect.x + committedRect.w / 2 : 0.5;
  const alignClass = centerX < 0.28 ? ' align-left' : centerX > 0.72 ? ' align-right' : '';
  const actionStyle: React.CSSProperties | undefined = committedRect
    ? alignClass === ' align-left'
      ? { left: '8px', top: showAbove ? `${committedRect.y * 100}%` : `${(committedRect.y + committedRect.h) * 100}%` }
      : alignClass === ' align-right'
        ? { right: '8px', top: showAbove ? `${committedRect.y * 100}%` : `${(committedRect.y + committedRect.h) * 100}%` }
        : {
            left: `${centerX * 100}%`,
            top: showAbove ? `${committedRect.y * 100}%` : `${(committedRect.y + committedRect.h) * 100}%`,
          }
    : undefined;

  return (
    <div
      ref={layerRef}
      className="crop-layer"
      onPointerDown={(e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        if ((e.target as HTMLElement | null)?.closest?.('.crop-actions')) return;
        const el = layerRef.current;
        if (!el) return;
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
        setError('');
        setCropDraft(null);
        const r = el.getBoundingClientRect();
        const sx = e.clientX - r.left;
        const sy = e.clientY - r.top;
        dragStartRef.current = { x: sx, y: sy, w: r.width, h: r.height };
        activePointerRef.current = e.pointerId;
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // ignore if capture is unavailable
        }
        setDragRect({ x: sx / Math.max(1, r.width), y: sy / Math.max(1, r.height), w: 0, h: 0 });
      }}
      onPointerMove={(e) => {
        if (activePointerRef.current !== e.pointerId || !dragStartRef.current) return;
        const el = layerRef.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const { rect } = normalizeCropRect(
          dragStartRef.current.x,
          dragStartRef.current.y,
          e.clientX - r.left,
          e.clientY - r.top,
          r.width,
          r.height,
        );
        setDragRect(rect);
      }}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
    >
      <div className="crop-mask">
        {displayRect && (
          <div
            className="crop-rect"
            style={{
              left: `${displayRect.x * 100}%`,
              top: `${displayRect.y * 100}%`,
              width: `${displayRect.w * 100}%`,
              height: `${displayRect.h * 100}%`,
            }}
          />
        )}
      </div>
      {committedRect && actionStyle && (
        <div
          className={`crop-actions${showAbove ? ' above' : ''}${alignClass}`}
          style={actionStyle}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="crop-actions-row">
            {FIGURE_QUICK_PROMPTS.map((q) => (
              <button
                key={q.label}
                type="button"
                className="btn sm primary"
                disabled={capturing}
                onClick={() => void sendCrop(committedRect, q.prompt, true)}
              >
                {capturing ? <span className="spinner" /> : <Icon name="sparkle" size={12} />}
                {q.label}
              </button>
            ))}
            <button
              type="button"
              className="btn sm"
              disabled={capturing}
              title="将截图放入问答输入框，自行输入问题"
              onClick={() => void sendCrop(committedRect, '', false)}
            >
              <Icon name="send" size={12} /> 发到问答
            </button>
            <button
              type="button"
              className="icon-btn sm-ico"
              disabled={capturing}
              title="取消此框选"
              onClick={() => setCropDraft(null)}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
          {error && <div className="crop-err">{error}</div>}
        </div>
      )}
    </div>
  );
});
