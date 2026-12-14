import { memo, useEffect, useRef, useState } from 'react';
import { db, uid, type InkPoint, type InkStroke, type InkTarget } from '../db/db';
import { appendInkPoint, pointsToSvgPath, renderStrokeWidth, strokeHitsPoint } from '../lib/ink';
import { useReader } from '../store/reader';

interface InkLayerProps {
  docId: string;
  pageIndex: number;
  layer?: InkTarget;
  disabled?: boolean;
  width: number;
  height: number;
  scale: number;
  strokes?: InkStroke[];
}

type SafariTouch = Touch & { touchType?: 'direct' | 'stylus' };

interface SavedInkProps {
  strokes?: InkStroke[];
  width: number;
  height: number;
  scale: number;
}

const SavedInkPaths = memo(function SavedInkPaths({ strokes, width, height, scale }: SavedInkProps) {
  if (!strokes?.length) return null;
  const hlStrokes = strokes.filter((s) => s.kind === 'highlighter');
  const penStrokes = strokes.filter((s) => s.kind === 'pen');
  return (
    <>
      <g className="ink-hl-group">
        {hlStrokes.map((s) => (
          <path
            key={s.id}
            d={pointsToSvgPath(s.points, width, height)}
            stroke={s.color}
            strokeWidth={renderStrokeWidth(s, scale)}
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </g>
      <g>
        {penStrokes.map((s) => (
          <path
            key={s.id}
            d={pointsToSvgPath(s.points, width, height)}
            stroke={s.color}
            strokeWidth={renderStrokeWidth(s, scale)}
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </g>
    </>
  );
});

export const InkLayer = memo(function InkLayer({ docId, pageIndex, layer = 'original', disabled = false, width, height, scale, strokes }: InkLayerProps) {
  const inkTool = useReader((s) => s.inkTool);
  const penColor = useReader((s) => s.penColor);
  const hlColor = useReader((s) => s.hlColor);
  const penWidth = useReader((s) => s.penWidth);
  const pencilOnly = useReader((s) => s.pencilOnly);

  const svgRef = useRef<SVGSVGElement>(null);
  const draftPathRef = useRef<SVGPathElement | null>(null);
  const rectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const activePointer = useRef<number | null>(null);
  const activePenRef = useRef(false);
  const erasingByStylusBtnRef = useRef(false);
  const draftRef = useRef<InkPoint[]>([]);
  const draftRafRef = useRef(0);
  const draftMetaRef = useRef<{ kind: 'pen' | 'highlighter'; color: string; width: number } | null>(null);
  const erasedRef = useRef<Set<string>>(new Set());
  const [draftKind, setDraftKind] = useState<'pen' | 'highlighter' | null>(null);

  const interactive = !disabled && inkTool !== 'none';

  useEffect(
    () => () => {
      if (draftRafRef.current) cancelAnimationFrame(draftRafRef.current);
    },
    [],
  );

  // Cross-platform stylus palm rejection (iPadOS Apple Pencil + Android S-Pen / M-Pencil / Xiaomi Pen):
  // - Safari reports `touch.touchType === 'stylus'` on TouchEvent.
  // - Android Chrome/Edge fires `pointerdown` (`pointerType === 'pen'`) right before `touchstart`,
  //   setting `activePenRef.current = true` so we preventDefault ONLY for stylus touches while
  //   fingers and resting palms keep smooth native scrolling & two-finger pinch-zoom!
  useEffect(() => {
    const el = svgRef.current;
    if (!el || !interactive) return;
    const guardTouch = (e: TouchEvent) => {
      if (pencilOnly) {
        const hasStylus =
          activePenRef.current || Array.from(e.touches).some((t) => (t as SafariTouch).touchType === 'stylus');
        if (hasStylus) e.preventDefault();
        return;
      }
      // Finger-drawing mode: prevent single-finger scroll, still allow 2-finger pinch/scroll
      if (e.touches.length === 1) e.preventDefault();
    };
    el.addEventListener('touchstart', guardTouch, { passive: false });
    el.addEventListener('touchmove', guardTouch, { passive: false });
    return () => {
      el.removeEventListener('touchstart', guardTouch);
      el.removeEventListener('touchmove', guardTouch);
    };
  }, [interactive, pencilOnly]);

  const measureRect = () => {
    const el = svgRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const box = { left: r.left, top: r.top, width: r.width, height: r.height };
    rectRef.current = box;
    return box;
  };

  const toNorm = (clientX: number, clientY: number): [number, number] | null => {
    const rect = rectRef.current ?? measureRect();
    if (!rect || !rect.width || !rect.height) return null;
    return [(clientX - rect.left) / rect.width, (clientY - rect.top) / rect.height];
  };

  const scheduleDraftFlush = () => {
    if (draftRafRef.current) return;
    draftRafRef.current = requestAnimationFrame(() => {
      draftRafRef.current = 0;
      const node = draftPathRef.current;
      const meta = draftMetaRef.current;
      const pts = draftRef.current;
      if (!node || !meta || !pts.length) return;
      node.setAttribute('d', pointsToSvgPath(pts, width, height));
      node.setAttribute('stroke-width', String(renderStrokeWidth({ ...meta, points: pts }, scale)));
    });
  };

  const eraseAt = (nx: number, ny: number) => {
    if (!strokes?.length) return;
    for (const s of strokes) {
      if (erasedRef.current.has(s.id)) continue;
      if (strokeHitsPoint(s, nx, ny)) {
        erasedRef.current.add(s.id);
        void db.inks.delete(s.id);
      }
    }
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!interactive) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // Palm rejection: ignore finger/palm touches when pencilOnly is enabled
    if (pencilOnly && e.pointerType === 'touch') return;
    if (activePointer.current !== null) return;

    measureRect();
    const pt = toNorm(e.clientX, e.clientY);
    if (!pt) {
      rectRef.current = null;
      return;
    }

    e.stopPropagation();
    activePointer.current = e.pointerId;
    activePenRef.current = e.pointerType === 'pen';
    // Support Android S-Pen / stylus side eraser button & tail eraser (`button === 5` or `buttons & 32`)
    const stylusEraser = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) !== 0);
    erasingByStylusBtnRef.current = stylusEraser;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore capture failure */
    }

    if (inkTool === 'eraser' || stylusEraser) {
      erasedRef.current = new Set();
      eraseAt(pt[0], pt[1]);
      return;
    }

    const p = e.pointerType === 'pen' ? e.pressure : 0.5;
    const start = appendInkPoint([], pt[0], pt[1], p, 0);
    const kind = inkTool === 'highlighter' ? 'highlighter' : 'pen';
    draftRef.current = start;
    draftMetaRef.current = {
      kind,
      color: kind === 'highlighter' ? hlColor : penColor,
      width: kind === 'highlighter' ? 16 : penWidth,
    };
    setDraftKind(kind);
    scheduleDraftFlush();
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (activePointer.current !== e.pointerId) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];

    if (inkTool === 'eraser' || erasingByStylusBtnRef.current) {
      for (const ev of events) {
        const pt = toNorm(ev.clientX, ev.clientY);
        if (pt) eraseAt(pt[0], pt[1]);
      }
      return;
    }

    let next = draftRef.current;
    for (const ev of events) {
      const pt = toNorm(ev.clientX, ev.clientY);
      if (!pt) continue;
      const p = ev.pointerType === 'pen' ? ev.pressure : 0.5;
      next = appendInkPoint(next, pt[0], pt[1], p);
    }
    if (next !== draftRef.current) {
      draftRef.current = next;
      scheduleDraftFlush();
    }
  };

  const finishStroke = (e: React.PointerEvent<SVGSVGElement>) => {
    if (activePointer.current !== e.pointerId) return;
    activePointer.current = null;
    activePenRef.current = false;
    rectRef.current = null;
    if (draftRafRef.current) {
      cancelAnimationFrame(draftRafRef.current);
      draftRafRef.current = 0;
    }
    const wasStylusEraser = erasingByStylusBtnRef.current;
    erasingByStylusBtnRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (inkTool === 'eraser' || wasStylusEraser) {
      erasedRef.current.clear();
      return;
    }
    const pts = draftRef.current;
    const meta = draftMetaRef.current;
    draftRef.current = [];
    draftMetaRef.current = null;
    setDraftKind(null);
    if (!pts.length) return;
    const kind = meta?.kind ?? (inkTool === 'highlighter' ? 'highlighter' : 'pen');
    const now = Date.now();
    const stroke: InkStroke = {
      id: uid(),
      docId,
      pageIndex,
      layer,
      kind,
      color: kind === 'highlighter' ? hlColor : penColor,
      width: kind === 'highlighter' ? 16 : penWidth,
      points: pts,
      createdAt: now,
      updatedAt: now,
    };
    void db.inks.add(stroke);
  };

  const hasSaved = !!strokes?.length;
  if (!interactive && !hasSaved) return null;

  const activeDraftColor = draftKind === 'highlighter' ? hlColor : penColor;
  const activeDraftWidth = renderStrokeWidth(
    { kind: draftKind === 'highlighter' ? 'highlighter' : 'pen', width: draftKind === 'highlighter' ? 16 : penWidth, points: draftRef.current },
    scale,
  );

  return (
    <svg
      ref={svgRef}
      className={`ink-layer${interactive ? ' active' : ''}${inkTool === 'eraser' ? ' eraser' : ''}${interactive && !pencilOnly ? ' lock-touch' : ''}`}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishStroke}
      onPointerCancel={finishStroke}
    >
      <SavedInkPaths strokes={strokes} width={width} height={height} scale={scale} />
      {draftKind === 'highlighter' && (
        <g className="ink-hl-group">
          <path
            ref={draftPathRef}
            d={pointsToSvgPath(draftRef.current, width, height)}
            stroke={activeDraftColor}
            strokeWidth={activeDraftWidth}
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      )}
      {draftKind === 'pen' && (
        <path
          ref={draftPathRef}
          d={pointsToSvgPath(draftRef.current, width, height)}
          stroke={activeDraftColor}
          strokeWidth={activeDraftWidth}
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
});
