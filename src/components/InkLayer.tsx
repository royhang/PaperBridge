import { memo, useEffect, useRef, useState } from 'react';
import { db, uid, type InkPoint, type InkStroke, type InkTarget, type NoteRecord } from '../db/db';
import { commitAnnotationOp, sameInkPoints, sameNoteContent, sameNoteRects, undoAnnotation } from '../lib/annotationUndo';
import {
  appendInkPoint,
  eraseStrokeByPixel,
  pointsToSvgPath,
  renderStrokeWidth,
  strokeHitsSegment,
} from '../lib/ink';
import { eraseNoteRectsByPixel, noteHitsSegment } from '../lib/selection';
import { useReader } from '../store/reader';
import { toast } from '../ui/feedback';

interface InkLayerProps {
  docId: string;
  pageIndex: number;
  layer?: InkTarget;
  disabled?: boolean;
  width: number;
  height: number;
  scale: number;
  strokes?: InkStroke[];
  notes?: NoteRecord[];
  onDraftNotes?: (notes: NoteRecord[] | null) => void;
}

type SafariTouch = Touch & { touchType?: 'direct' | 'stylus' };

type PendingExpect = { deletedIds: string[]; putTimes: Array<[string, number]> };

function buildExpect(delIds: string[], puts: Array<{ id: string; updatedAt?: number }>): PendingExpect {
  return {
    deletedIds: delIds,
    putTimes: puts.map((item) => [item.id, item.updatedAt ?? 0]),
  };
}

function matchesExpect<T extends { id: string; updatedAt?: number }>(
  list: T[] | undefined,
  expect: PendingExpect,
): boolean {
  const byId = new Map<string, T>();
  if (list) {
    for (const item of list) byId.set(item.id, item);
  }
  for (const id of expect.deletedIds) {
    if (byId.has(id)) return false;
  }
  for (const [id, ts] of expect.putTimes) {
    const cur = byId.get(id);
    if (!cur || (cur.updatedAt ?? 0) < ts) return false;
  }
  return true;
}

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
      <g className="ink-pen-group">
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

export const InkLayer = memo(function InkLayer({
  docId,
  pageIndex,
  layer = 'original',
  disabled = false,
  width,
  height,
  scale,
  strokes,
  notes,
  onDraftNotes,
}: InkLayerProps) {
  const inkTool = useReader((s) => s.inkTool);
  const eraserMode = useReader((s) => s.eraserMode);
  const eraserSize = useReader((s) => s.eraserSize);
  const penColor = useReader((s) => s.penColor);
  const hlColor = useReader((s) => s.hlColor);
  const penWidth = useReader((s) => s.penWidth);
  const pencilOnly = useReader((s) => s.pencilOnly);

  const svgRef = useRef<SVGSVGElement>(null);
  const draftPathRef = useRef<SVGPathElement | null>(null);
  const rectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const activePointer = useRef<number | null>(null);
  const activePenRef = useRef(false);
  const erasingRef = useRef(false);
  const draftRef = useRef<InkPoint[]>([]);
  const draftRafRef = useRef(0);
  const eraseRafRef = useRef(0);
  const draftMetaRef = useRef<{ kind: 'pen' | 'highlighter'; color: string; width: number } | null>(null);
  const [draftKind, setDraftKind] = useState<'pen' | 'highlighter' | null>(null);

  // Live eraser drag & pending async DB commit state (prevents rapid consecutive erases from using stale props)
  const origInksRef = useRef<InkStroke[]>([]);
  const origNotesRef = useRef<NoteRecord[]>([]);
  const workInksRef = useRef<InkStroke[]>([]);
  const workNotesRef = useRef<NoteRecord[]>([]);
  const pendingInksRef = useRef<InkStroke[] | null>(null);
  const pendingNotesRef = useRef<NoteRecord[] | null>(null);
  const pendingInksDoneRef = useRef(true);
  const pendingNotesDoneRef = useRef(true);
  const expectInksRef = useRef<PendingExpect | null>(null);
  const expectNotesRef = useRef<PendingExpect | null>(null);
  const splitParentRef = useRef(new Map<string, string>());
  const pendingInkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingInkGenRef = useRef(0);
  const pendingNoteGenRef = useRef(0);
  const latestPropsRef = useRef<{ inks: InkStroke[] | undefined; notes: NoteRecord[] | undefined }>({ inks: strokes, notes });
  const prevErasePtRef = useRef<[number, number] | null>(null);
  const eraseDirtyRef = useRef(false);
  const activeEraseModeRef = useRef<'stroke' | 'pixel'>('stroke');
  const [draftInks, setDraftInks] = useState<InkStroke[] | null>(null);
  const [cursorPt, setCursorPt] = useState<{ x: number; y: number } | null>(null);

  const mountedRef = useRef(true);
  const onDraftNotesRef = useRef(onDraftNotes);
  useEffect(() => {
    onDraftNotesRef.current = onDraftNotes;
    latestPropsRef.current = { inks: strokes, notes };
  });

  const clearPendingInks = () => {
    if (pendingInkTimerRef.current) {
      clearTimeout(pendingInkTimerRef.current);
      pendingInkTimerRef.current = null;
    }
    pendingInksRef.current = null;
    expectInksRef.current = null;
    if (mountedRef.current) setDraftInks(null);
  };

  const clearPendingNotes = () => {
    if (pendingNoteTimerRef.current) {
      clearTimeout(pendingNoteTimerRef.current);
      pendingNoteTimerRef.current = null;
    }
    pendingNotesRef.current = null;
    expectNotesRef.current = null;
    if (mountedRef.current) onDraftNotesRef.current?.(null);
  };

  const reconcilePendingInks = () => {
    if (!pendingInksDoneRef.current || activePointer.current !== null) return;
    const expect = expectInksRef.current;
    if (!expect) {
      if (pendingInksRef.current !== null) clearPendingInks();
      return;
    }
    if (matchesExpect(latestPropsRef.current.inks, expect)) {
      clearPendingInks();
    } else if (!pendingInkTimerRef.current) {
      const myGen = pendingInkGenRef.current;
      pendingInkTimerRef.current = setTimeout(() => {
        pendingInkTimerRef.current = null;
        if (pendingInkGenRef.current === myGen && pendingInksDoneRef.current && activePointer.current === null) {
          clearPendingInks();
        }
      }, 250);
    }
  };

  const reconcilePendingNotes = () => {
    if (!pendingNotesDoneRef.current || activePointer.current !== null) return;
    const expect = expectNotesRef.current;
    if (!expect) {
      if (pendingNotesRef.current !== null) clearPendingNotes();
      return;
    }
    if (matchesExpect(latestPropsRef.current.notes, expect)) {
      clearPendingNotes();
    } else if (!pendingNoteTimerRef.current) {
      const myGen = pendingNoteGenRef.current;
      pendingNoteTimerRef.current = setTimeout(() => {
        pendingNoteTimerRef.current = null;
        if (pendingNoteGenRef.current === myGen && pendingNotesDoneRef.current && activePointer.current === null) {
          clearPendingNotes();
        }
      }, 250);
    }
  };

  // Clear held erase previews independently once each table's liveQuery delivers the committed state.
  useEffect(() => {
    if (expectInksRef.current === null || !pendingInksDoneRef.current || activePointer.current !== null) return;
    if (matchesExpect(strokes, expectInksRef.current)) {
      if (pendingInkTimerRef.current) {
        clearTimeout(pendingInkTimerRef.current);
        pendingInkTimerRef.current = null;
      }
      pendingInksRef.current = null;
      expectInksRef.current = null;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync held ink preview off after liveQuery catches up
      setDraftInks(null);
    }
  }, [strokes]);

  useEffect(() => {
    if (expectNotesRef.current === null || !pendingNotesDoneRef.current || activePointer.current !== null) return;
    if (matchesExpect(notes, expectNotesRef.current)) {
      if (pendingNoteTimerRef.current) {
        clearTimeout(pendingNoteTimerRef.current);
        pendingNoteTimerRef.current = null;
      }
      pendingNotesRef.current = null;
      expectNotesRef.current = null;
      onDraftNotesRef.current?.(null);
    }
  }, [notes]);

  const interactive = !disabled && inkTool !== 'none';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (draftRafRef.current) cancelAnimationFrame(draftRafRef.current);
      if (eraseRafRef.current) cancelAnimationFrame(eraseRafRef.current);
      if (pendingInkTimerRef.current) clearTimeout(pendingInkTimerRef.current);
      if (pendingNoteTimerRef.current) clearTimeout(pendingNoteTimerRef.current);
      onDraftNotesRef.current?.(null);
    };
  }, []);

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

  const scheduleEraseFlush = () => {
    if (eraseRafRef.current) return;
    eraseRafRef.current = requestAnimationFrame(() => {
      eraseRafRef.current = 0;
      setDraftInks(workInksRef.current);
      onDraftNotesRef.current?.(workNotesRef.current);
    });
  };

  const eraseRadii = (mode: 'stroke' | 'pixel'): [number, number] => {
    const rPx = mode === 'pixel' ? (eraserSize * scale) / 2 : Math.max(10, 12 * scale);
    return [rPx / Math.max(1, width), rPx / Math.max(1, height)];
  };

  const applyEraseSegment = (ax: number, ay: number, bx: number, by: number) => {
    const mode = activeEraseModeRef.current;
    const [rx, ry] = eraseRadii(mode);
    let inksChanged = false;
    let notesChanged = false;
    const curInks = workInksRef.current;
    const curNotes = workNotesRef.current;
    const wDenom = Math.max(1, width);
    const hDenom = Math.max(1, height);

    if (mode === 'stroke') {
      if (curInks.length) {
        const nextInks = curInks.filter((s) => !strokeHitsSegment(s, ax, ay, bx, by, rx, ry));
        if (nextInks.length !== curInks.length) {
          workInksRef.current = nextInks;
          inksChanged = true;
        }
      }
      if (curNotes.length) {
        const nextNotes = curNotes.filter((n) => !noteHitsSegment(n, ax, ay, bx, by, rx, ry));
        if (nextNotes.length !== curNotes.length) {
          workNotesRef.current = nextNotes;
          notesChanged = true;
        }
      }
    } else {
      if (curInks.length) {
        const nextInks: InkStroke[] = [];
        for (const s of curInks) {
          const halfPx = renderStrokeWidth(s, scale) / 2;
          const runs = eraseStrokeByPixel(s, ax, ay, bx, by, rx, ry, halfPx / wDenom, halfPx / hDenom);
          if (runs === null) {
            nextInks.push(s);
            continue;
          }
          inksChanged = true;
          const now = Date.now();
          const rootId = splitParentRef.current.get(s.id) ?? s.id;
          runs.forEach((pts, idx) => {
            const id = idx === 0 ? s.id : uid();
            if (idx > 0) splitParentRef.current.set(id, rootId);
            nextInks.push({
              ...s,
              id,
              points: pts,
              updatedAt: now,
            });
          });
        }
        if (inksChanged) workInksRef.current = nextInks;
      }
      if (curNotes.length) {
        const nextNotes: NoteRecord[] = [];
        for (const n of curNotes) {
          const nextRects = eraseNoteRectsByPixel(n.rects, ax, ay, bx, by, rx, ry);
          if (nextRects === null) {
            nextNotes.push(n);
            continue;
          }
          notesChanged = true;
          if (nextRects.length > 0) {
            nextNotes.push({ ...n, rects: nextRects, updatedAt: Date.now() });
          }
        }
        if (notesChanged) workNotesRef.current = nextNotes;
      }
    }

    if (inksChanged || notesChanged) {
      eraseDirtyRef.current = true;
      scheduleEraseFlush();
    }
  };

  const resetEraseDrag = (restorePending: boolean) => {
    if (eraseRafRef.current) {
      cancelAnimationFrame(eraseRafRef.current);
      eraseRafRef.current = 0;
    }
    origInksRef.current = [];
    origNotesRef.current = [];
    workInksRef.current = [];
    workNotesRef.current = [];
    splitParentRef.current.clear();
    prevErasePtRef.current = null;
    eraseDirtyRef.current = false;
    if (restorePending) {
      setDraftInks(pendingInksRef.current);
      onDraftNotesRef.current?.(pendingNotesRef.current);
    }
  };

  const commitEraseBatch = () => {
    if (eraseRafRef.current) {
      cancelAnimationFrame(eraseRafRef.current);
      eraseRafRef.current = 0;
    }
    const origInks = origInksRef.current;
    const origNotes = origNotesRef.current;
    const finalInks = workInksRef.current;
    const finalNotes = workNotesRef.current;
    const splitMap = new Map(splitParentRef.current);
    const changed = eraseDirtyRef.current;

    origInksRef.current = [];
    origNotesRef.current = [];
    workInksRef.current = [];
    workNotesRef.current = [];
    splitParentRef.current.clear();
    prevErasePtRef.current = null;
    eraseDirtyRef.current = false;

    if (!changed) {
      setDraftInks(pendingInksRef.current);
      onDraftNotesRef.current?.(pendingNotesRef.current);
      reconcilePendingInks();
      reconcilePendingNotes();
      return;
    }

    const finalInkById = new Map(finalInks.map((s) => [s.id, s]));
    const origInkById = new Map(origInks.map((s) => [s.id, s]));
    const origNoteById = new Map(origNotes.map((n) => [n.id, n]));
    const origInkIds = new Set(origInkById.keys());
    const origNoteIds = new Set(origNoteById.keys());
    const beforeInks: InkStroke[] = [];
    const deleteInkIds: string[] = [];
    const putInks: InkStroke[] = [];
    const addedInkIds: string[] = [];

    for (const s of origInks) {
      const next = finalInkById.get(s.id);
      if (!next) {
        beforeInks.push(s);
        deleteInkIds.push(s.id);
      } else if (next !== s) {
        beforeInks.push(s);
        putInks.push(next);
      }
    }
    for (const s of finalInks) {
      if (!origInkIds.has(s.id)) {
        addedInkIds.push(s.id);
        putInks.push(s);
      }
    }

    const finalNoteById = new Map(finalNotes.map((n) => [n.id, n]));
    const beforeNotes: NoteRecord[] = [];
    const deleteNoteIds: string[] = [];
    const putNotes: NoteRecord[] = [];

    for (const n of origNotes) {
      const next = finalNoteById.get(n.id);
      if (!next) {
        beforeNotes.push(n);
        deleteNoteIds.push(n.id);
      } else if (next !== n) {
        beforeNotes.push(n);
        putNotes.push(next);
      }
    }

    if (!beforeInks.length && !addedInkIds.length && !beforeNotes.length) {
      setDraftInks(pendingInksRef.current);
      onDraftNotesRef.current?.(pendingNotesRef.current);
      reconcilePendingInks();
      reconcilePendingNotes();
      return;
    }

    const changedInks = beforeInks.length > 0 || addedInkIds.length > 0;
    const changedNotes = beforeNotes.length > 0;

    // Hold each modified table's preview independently until liveQuery delivers the exact committed state.
    const myInkGen = changedInks ? ++pendingInkGenRef.current : -1;
    const myNoteGen = changedNotes ? ++pendingNoteGenRef.current : -1;
    if (changedInks) {
      if (pendingInkTimerRef.current) {
        clearTimeout(pendingInkTimerRef.current);
        pendingInkTimerRef.current = null;
      }
      pendingInksDoneRef.current = false;
      expectInksRef.current = buildExpect(deleteInkIds, putInks);
      pendingInksRef.current = finalInks;
      setDraftInks(finalInks);
    } else {
      setDraftInks(pendingInksRef.current);
      reconcilePendingInks();
    }
    if (changedNotes) {
      if (pendingNoteTimerRef.current) {
        clearTimeout(pendingNoteTimerRef.current);
        pendingNoteTimerRef.current = null;
      }
      pendingNotesDoneRef.current = false;
      expectNotesRef.current = buildExpect(deleteNoteIds, putNotes);
      pendingNotesRef.current = finalNotes;
      onDraftNotesRef.current?.(finalNotes);
    } else {
      onDraftNotesRef.current?.(pendingNotesRef.current);
      reconcilePendingNotes();
    }

    const actualBeforeInks: InkStroke[] = [];
    const actualAfterInks: InkStroke[] = [];
    const actualAddedInkIds: string[] = [];
    const actualPartialInkIds: string[] = [];
    const actualSplitParentMap: Record<string, string> = {};
    const actualBeforeNotes: NoteRecord[] = [];
    const actualAfterNotes: NoteRecord[] = [];
    const actualPartialNoteIds: string[] = [];
    let actualInkExpect: PendingExpect | null = null;
    let actualNoteExpect: PendingExpect | null = null;
    let didCommit = false;

    const { undoId, promise } = commitAnnotationOp(
      docId,
      () =>
        db.transaction('rw', [db.inks, db.notes], async () => {
          actualBeforeInks.length = 0;
          actualAfterInks.length = 0;
          actualAddedInkIds.length = 0;
          actualPartialInkIds.length = 0;
          for (const k of Object.keys(actualSplitParentMap)) delete actualSplitParentMap[k];
          actualBeforeNotes.length = 0;
          actualAfterNotes.length = 0;
          actualPartialNoteIds.length = 0;
          actualInkExpect = null;
          actualNoteExpect = null;
          didCommit = false;

          if (changedInks) {
            const liveArr = origInkIds.size ? await db.inks.bulkGet([...origInkIds]) : [];
            const liveById = new Map<string, InkStroke>();
            for (const row of liveArr) {
              if (row) liveById.set(row.id, row);
            }
            const realDel: string[] = [];
            const realPut: InkStroke[] = [];
            let skippedInk = false;
            for (const id of deleteInkIds) {
              const live = liveById.get(id);
              const orig = origInkById.get(id);
              if (!live || !orig || !sameInkPoints(live, orig)) {
                skippedInk = true;
                continue;
              }
              actualBeforeInks.push(live);
              realDel.push(id);
            }
            for (const s of putInks) {
              if (origInkIds.has(s.id)) {
                const live = liveById.get(s.id);
                const orig = origInkById.get(s.id);
                if (!live || !orig || !sameInkPoints(live, orig)) {
                  skippedInk = true;
                  continue;
                }
                const nextTs = Math.max(s.updatedAt ?? 0, (live.updatedAt ?? 0) + 1, Date.now());
                const patched: InkStroke = { ...s, updatedAt: nextTs };
                actualBeforeInks.push(live);
                actualAfterInks.push(patched);
                actualPartialInkIds.push(s.id);
                realPut.push(patched);
              } else {
                const rootId = splitMap.get(s.id);
                const liveRoot = rootId ? liveById.get(rootId) : undefined;
                const origRoot = rootId ? origInkById.get(rootId) : undefined;
                if (!rootId || !liveRoot || !origRoot || !sameInkPoints(liveRoot, origRoot)) {
                  skippedInk = true;
                  continue;
                }
                const nextTs = Math.max(s.updatedAt ?? 0, (liveRoot.updatedAt ?? 0) + 1, Date.now());
                const child: InkStroke = { ...s, updatedAt: nextTs };
                actualAddedInkIds.push(s.id);
                actualAfterInks.push(child);
                actualSplitParentMap[s.id] = rootId;
                realPut.push(child);
              }
            }
            if (realDel.length) await db.inks.bulkDelete(realDel);
            if (realPut.length) await db.inks.bulkPut(realPut);
            actualInkExpect = skippedInk ? null : buildExpect(realDel, realPut);
          }

          if (changedNotes) {
            const liveArr = origNoteIds.size ? await db.notes.bulkGet([...origNoteIds]) : [];
            const liveById = new Map<string, NoteRecord>();
            for (const row of liveArr) {
              if (row) liveById.set(row.id, row);
            }
            const realDel: string[] = [];
            const realPut: NoteRecord[] = [];
            let skippedNote = false;
            for (const id of deleteNoteIds) {
              const live = liveById.get(id);
              const orig = origNoteById.get(id);
              if (!live || !orig || !sameNoteContent(live, orig)) {
                skippedNote = true;
                continue;
              }
              actualBeforeNotes.push(live);
              realDel.push(id);
            }
            // Patch only rects on partially erased notes with monotonic updatedAt so concurrent edits survive LWW sync.
            for (const n of putNotes) {
              const live = liveById.get(n.id);
              const orig = origNoteById.get(n.id);
              if (!live || !orig || !sameNoteRects(live, orig)) {
                skippedNote = true;
                continue;
              }
              const nextTs = Math.max(n.updatedAt ?? 0, (live.updatedAt ?? 0) + 1, Date.now());
              const patched: NoteRecord = { ...live, rects: n.rects, updatedAt: nextTs };
              actualBeforeNotes.push(live);
              actualAfterNotes.push(patched);
              actualPartialNoteIds.push(n.id);
              realPut.push(patched);
            }
            if (realDel.length) await db.notes.bulkDelete(realDel);
            for (const n of realPut) {
              await db.notes.update(n.id, { rects: n.rects, updatedAt: n.updatedAt });
            }
            actualNoteExpect = skippedNote ? null : buildExpect(realDel, realPut);
          }
          didCommit = true;
        }),
      () =>
        actualBeforeInks.length || actualAddedInkIds.length || actualBeforeNotes.length
          ? {
              kind: 'erase-batch',
              beforeInks: actualBeforeInks,
              addedInkIds: actualAddedInkIds,
              beforeNotes: actualBeforeNotes,
              partialInkIds: actualPartialInkIds,
              partialNoteIds: actualPartialNoteIds,
              afterInks: actualAfterInks,
              afterNotes: actualAfterNotes,
              splitParentMap: actualSplitParentMap,
            }
          : null,
    );

    void promise
      .then(() => {
        if (didCommit && actualBeforeNotes.length > 0) {
          toast('已擦除高亮', 'eraser', {
            label: '撤销',
            onClick: () => void undoAnnotation(docId, undoId),
          });
        }
      })
      .catch((err) => {
        console.error('erase commit failed', err);
      })
      .finally(() => {
        if (changedInks && pendingInkGenRef.current === myInkGen) {
          pendingInksDoneRef.current = true;
          expectInksRef.current = actualInkExpect;
          if (mountedRef.current) reconcilePendingInks();
        }
        if (changedNotes && pendingNoteGenRef.current === myNoteGen) {
          pendingNotesDoneRef.current = true;
          expectNotesRef.current = actualNoteExpect;
          if (mountedRef.current) reconcilePendingNotes();
        }
      });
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
    const isEraser = inkTool === 'eraser' || stylusEraser;
    erasingRef.current = isEraser;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore capture failure */
    }

    if (isEraser) {
      activeEraseModeRef.current = eraserMode;
      const baseInks = pendingInksRef.current ?? strokes ?? [];
      const baseNotes = pendingNotesRef.current ?? notes ?? [];
      origInksRef.current = baseInks;
      origNotesRef.current = baseNotes;
      workInksRef.current = [...baseInks];
      workNotesRef.current = [...baseNotes];
      splitParentRef.current.clear();
      eraseDirtyRef.current = false;
      prevErasePtRef.current = pt;
      if (eraserMode === 'pixel') {
        setCursorPt({ x: pt[0] * width, y: pt[1] * height });
      }
      applyEraseSegment(pt[0], pt[1], pt[0], pt[1]);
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
    const isActive = activePointer.current === e.pointerId;
    if (interactive && inkTool === 'eraser' && eraserMode === 'pixel' && (isActive || e.pointerType !== 'touch')) {
      const box = isActive ? (rectRef.current ?? measureRect()) : (svgRef.current?.getBoundingClientRect() ?? null);
      if (box && box.width && box.height) {
        setCursorPt({
          x: ((e.clientX - box.left) / box.width) * width,
          y: ((e.clientY - box.top) / box.height) * height,
        });
      }
    }
    if (!isActive) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];

    if (erasingRef.current) {
      for (const ev of events) {
        const pt = toNorm(ev.clientX, ev.clientY);
        if (!pt) continue;
        const prev = prevErasePtRef.current ?? pt;
        applyEraseSegment(prev[0], prev[1], pt[0], pt[1]);
        prevErasePtRef.current = pt;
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

  const releaseActive = (e: React.PointerEvent<SVGSVGElement>) => {
    activePointer.current = null;
    activePenRef.current = false;
    rectRef.current = null;
    if (draftRafRef.current) {
      cancelAnimationFrame(draftRafRef.current);
      draftRafRef.current = 0;
    }
    if (e.pointerType === 'touch') setCursorPt(null);
    const wasErasing = erasingRef.current;
    erasingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    return wasErasing;
  };

  const cancelStroke = (e: React.PointerEvent<SVGSVGElement>) => {
    if (activePointer.current !== e.pointerId) return;
    const wasErasing = releaseActive(e);
    if (wasErasing) {
      resetEraseDrag(true);
      reconcilePendingInks();
      reconcilePendingNotes();
      return;
    }
    draftRef.current = [];
    draftMetaRef.current = null;
    setDraftKind(null);
    reconcilePendingInks();
    reconcilePendingNotes();
  };

  const finishStroke = (e: React.PointerEvent<SVGSVGElement>) => {
    if (activePointer.current !== e.pointerId) return;
    const wasErasing = releaseActive(e);
    if (wasErasing) {
      commitEraseBatch();
      return;
    }
    reconcilePendingInks();
    reconcilePendingNotes();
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
    void commitAnnotationOp(docId, () => db.inks.add(stroke), { kind: 'add-ink', strokeId: stroke.id, createdInk: stroke }).promise;
  };

  const hasSaved = !!strokes?.length;
  if (!interactive && !hasSaved) return null;

  const activeDraftColor = draftKind === 'highlighter' ? hlColor : penColor;
  const activeDraftWidth = renderStrokeWidth(
    { kind: draftKind === 'highlighter' ? 'highlighter' : 'pen', width: draftKind === 'highlighter' ? 16 : penWidth, points: draftRef.current },
    scale,
  );
  const showEraserCursor = interactive && inkTool === 'eraser' && eraserMode === 'pixel' && cursorPt !== null;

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
      onPointerCancel={cancelStroke}
      onLostPointerCapture={cancelStroke}
      onPointerLeave={() => {
        if (activePointer.current === null) {
          rectRef.current = null;
          setCursorPt(null);
        }
      }}
    >
      <SavedInkPaths strokes={draftInks ?? strokes} width={width} height={height} scale={scale} />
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
        <g className="ink-pen-group">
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
      {showEraserCursor && (
        <circle
          className="ink-eraser-cursor"
          cx={cursorPt.x}
          cy={cursorPt.y}
          r={(eraserSize * scale) / 2}
        />
      )}
    </svg>
  );
});
