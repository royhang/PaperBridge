import type { InkTarget, NoteRecord, NRect } from '../db/db';

export interface ClientBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface LocalRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SelectionTarget {
  pageIndex: number;
  layer: InkTarget;
  rects: NRect[];
  multiPage: boolean;
  /** Union of the client rects that fall on a page. */
  bounds: { left: number; top: number; right: number; bottom: number };
}

/** Resolve which page layer a highlight note belongs to (legacy notes without `layer` belong to 'original'). */
export function noteLayer(note: Pick<NoteRecord, 'layer'>): InkTarget {
  return note.layer === 'translated' ? 'translated' : 'original';
}

/** Filter a document's highlight notes to a specific page and layer ('original' or 'translated'). */
export function filterPageNotes(notes: NoteRecord[] | undefined, pageIndex: number, layer: InkTarget): NoteRecord[] | undefined {
  if (!notes) return undefined;
  return notes.filter((n) => n.pageIndex === pageIndex && noteLayer(n) === layer);
}

/** Merge rects on the same line that touch/overlap (text layer produces one per span). */
export function mergeRects(rects: NRect[]): NRect[] {
  const sorted = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  const out: NRect[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.y - r.y) < last.h * 0.5 && r.x <= last.x + last.w + 0.01) {
      const x2 = Math.max(last.x + last.w, r.x + r.w);
      const y2 = Math.max(last.y + last.h, r.y + r.h);
      last.x = Math.min(last.x, r.x);
      last.y = Math.min(last.y, r.y);
      last.w = x2 - last.x;
      last.h = y2 - last.y;
    } else out.push({ ...r });
  }
  return out;
}

/** Reject `.endOfContent` / full-page overlay artifacts before merging or computing popup bounds. */
export function isOversizedSelectionArtifact(width: number, height: number, pageW: number, pageH: number): boolean {
  return (height > Math.max(96, pageH * 0.25) && width > pageW * 0.7) || height > pageH * 0.45;
}

/**
 * Merge fragmented PDF.js text-layer client rects into smooth, continuous, overlap-free visual
 * highlight bands per line (preserving multi-column gutters and dropping `.endOfContent` artifacts).
 */
export function mergeVisualSelectionRects(
  rects: ReadonlyArray<LocalRect>,
  pageW: number,
  pageH: number,
): NRect[] {
  if (!(pageW > 0 && pageH > 0) || rects.length === 0) return [];

  interface Box {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    h: number;
    cy: number;
  }

  const boxes: Box[] = [];
  for (const r of rects) {
    if (r.width <= 0.5 || r.height <= 0.5) continue;
    if (isOversizedSelectionArtifact(r.width, r.height, pageW, pageH)) continue;
    const x0 = Math.max(0, Math.min(pageW, r.left));
    const y0 = Math.max(0, Math.min(pageH, r.top));
    const x1 = Math.max(0, Math.min(pageW, r.left + r.width));
    const y1 = Math.max(0, Math.min(pageH, r.top + r.height));
    const h = y1 - y0;
    if (x1 - x0 <= 0.5 || h <= 0.5) continue;
    boxes.push({ x0, y0, x1, y1, h, cy: (y0 + y1) / 2 });
  }
  if (!boxes.length) return [];

  const allHeights = boxes.map((b) => b.h).sort((a, b) => a - b);
  const baseH = allHeights[Math.floor((allHeights.length - 1) * 0.25)] ?? 16;
  const normalBoxes: Box[] = [];
  const tallDelimiters: Box[] = [];
  for (const b of boxes) {
    if (b.h > baseH * 2.2 && b.x1 - b.x0 <= b.h * 0.6) tallDelimiters.push(b);
    else normalBoxes.push(b);
  }
  if (!normalBoxes.length) {
    return tallDelimiters.map((b) => ({
      x: b.x0 / pageW,
      y: b.y0 / pageH,
      w: (b.x1 - b.x0) / pageW,
      h: (b.y1 - b.y0) / pageH,
    }));
  }

  normalBoxes.sort((a, b) => a.cy - b.cy || a.x0 - b.x0);

  interface LineGroup {
    refTop: number;
    refBottom: number;
    refH: number;
    refCy: number;
    items: Box[];
  }

  const lines: LineGroup[] = [];
  for (const b of normalBoxes) {
    let matched: LineGroup | null = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (b.cy - line.refBottom > line.refH * 1.5) break;
      const minH = Math.min(line.refH, b.h);
      const maxH = Math.max(line.refH, b.h);
      if (maxH > minH * 2.2) continue;
      const overlap = Math.min(line.refBottom, b.y1) - Math.max(line.refTop, b.y0);
      if (maxH <= minH * 1.15) {
        if (overlap >= minH * 0.55 || Math.abs(b.cy - line.refCy) <= minH * 0.35) {
          matched = line;
          break;
        }
      } else if (
        (overlap > 0 && overlap >= minH * 0.2) ||
        Math.abs(b.cy - line.refCy) <= maxH * 0.5
      ) {
        matched = line;
        break;
      }
    }
    if (matched) {
      matched.items.push(b);
      // Promote line reference to body-sized glyphs if the line started on a small subscript/symbol.
      if (b.h > matched.refH && b.h <= matched.refH * 2.2) {
        matched.refTop = b.y0;
        matched.refBottom = b.y1;
        matched.refH = b.h;
        matched.refCy = b.cy;
      }
    } else {
      lines.push({ refTop: b.y0, refBottom: b.y1, refH: b.h, refCy: b.cy, items: [b] });
    }
  }

  interface Band {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }

  const isCenterGutterGap = (prev: Band, curr: Band) =>
    prev.x0 < pageW * 0.45 && prev.x1 <= pageW * 0.53 && curr.x0 >= pageW * 0.47 && curr.x1 > pageW * 0.55;

  // Pass 1: merge neighboring spans within each line (absorbing sub/sup offsets and small gaps).
  const pass1Lines: Band[][] = lines.map((line) => {
    const sorted = [...line.items].sort((a, b) => a.x0 - b.x0);
    const heights = sorted.map((it) => it.h).sort((a, b) => a - b);
    const lineH = heights[Math.floor(heights.length / 2)] ?? line.refH;
    const maxGap = Math.max(20, lineH * 2.4);
    const merged: Band[] = [];
    for (const it of sorted) {
      const last = merged[merged.length - 1];
      if (last && it.x0 - last.x1 <= maxGap) {
        last.x0 = Math.min(last.x0, it.x0);
        last.y0 = Math.min(last.y0, it.y0);
        last.x1 = Math.max(last.x1, it.x1);
        last.y1 = Math.max(last.y1, it.y1);
      } else {
        merged.push({ x0: it.x0, y0: it.y0, x1: it.x1, y1: it.y1 });
      }
    }
    return merged;
  });

  // Pass 2: bridge missing math-glyph gaps while keeping multi-column center gutters intact.
  let gutterLines = 0;
  for (const row of pass1Lines) {
    for (let i = 1; i < row.length; i++) {
      if (isCenterGutterGap(row[i - 1], row[i])) {
        gutterLines++;
        break;
      }
    }
  }
  const preserveGutter = gutterLines >= 2;

  const hasInlineStackInGap = (rowIdx: number, leftBand: Band, rightBand: Band): boolean => {
    const gapL = leftBand.x1;
    const gapR = rightBand.x0;
    const gapW = gapR - gapL;
    if (gapW <= 4) return false;
    const rowTop = Math.min(leftBand.y0, rightBand.y0);
    const rowBottom = Math.max(leftBand.y1, rightBand.y1);
    const rowH = Math.max(1, rowBottom - rowTop);
    const minY = rowTop - rowH * 1.8;
    const maxY = rowBottom + rowH * 1.8;
    for (let r = 0; r < pass1Lines.length; r++) {
      if (r === rowIdx) continue;
      for (const other of pass1Lines[r]) {
        if (other.y1 < minY || other.y0 > maxY) continue;
        // Ignore wide prose lines; only block bridging when a narrow stacked math row sits inside the gap.
        const otherW = other.x1 - other.x0;
        if (other.x0 >= gapL - 12 && other.x1 <= gapR + 12 && otherW <= gapW + 24) {
          return true;
        }
      }
    }
    return false;
  };

  const bands: Band[] = [];
  for (let rowIdx = 0; rowIdx < pass1Lines.length; rowIdx++) {
    const row = pass1Lines[rowIdx];
    let cur: Band | null = null;
    for (const b of row) {
      if (
        cur &&
        !(preserveGutter && isCenterGutterGap(cur, b)) &&
        !hasInlineStackInGap(rowIdx, cur, b)
      ) {
        cur.x0 = Math.min(cur.x0, b.x0);
        cur.y0 = Math.min(cur.y0, b.y0);
        cur.x1 = Math.max(cur.x1, b.x1);
        cur.y1 = Math.max(cur.y1, b.y1);
      } else {
        cur = { ...b };
        bands.push(cur);
      }
    }
  }

  // Trim vertical overlap between consecutive lines at their midpoint.
  bands.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  for (let i = 0; i < bands.length; i++) {
    const a = bands[i];
    for (let j = i + 1; j < bands.length; j++) {
      const b = bands[j];
      if (b.y0 >= a.y1) break;
      if (a.x0 < b.x1 && b.x0 < a.x1 && a.y1 > b.y0) {
        const mid = (a.y1 + b.y0) / 2;
        if (mid > a.y0 + 1 && mid < b.y1 - 1) {
          a.y1 = mid;
          b.y0 = mid;
        }
      }
    }
  }

  return [...bands, ...tallDelimiters].map((b) => ({
    x: b.x0 / pageW,
    y: b.y0 / pageH,
    w: (b.x1 - b.x0) / pageW,
    h: (b.y1 - b.y0) / pageH,
  }));
}

/**
 * Assign browser selection client rects to the matching original or translated PDF page box.
 * Keeps the single `(layer, pageIndex)` target with the most rects, flagging `multiPage` when
 * the selection spans multiple pages or crosses between original and translated columns.
 */
export function resolveSelectionTarget(
  clientRects: ReadonlyArray<Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>>,
  originalBoxes: ReadonlyArray<ClientBox | null | undefined>,
  translatedBoxes: ReadonlyArray<ClientBox | null | undefined>,
): SelectionTarget | null {
  const byTarget = new Map<string, { pageIndex: number; layer: InkTarget; localRects: LocalRect[]; pageW: number; pageH: number }>();
  const bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  const layers: Array<{ layer: InkTarget; boxes: ReadonlyArray<ClientBox | null | undefined> }> = [
    { layer: 'original', boxes: originalBoxes },
    { layer: 'translated', boxes: translatedBoxes },
  ];

  for (const r of clientRects) {
    if (r.width <= 1 || r.height <= 1) continue;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    let matched = false;
    for (const { layer, boxes } of layers) {
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i];
        if (!b || b.width <= 0 || b.height <= 0) continue;
        if (cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom) {
          if (isOversizedSelectionArtifact(r.width, r.height, b.width, b.height)) {
            matched = true;
            break;
          }
          const key = `${layer}:${i}`;
          const entry = byTarget.get(key) ?? { pageIndex: i, layer, localRects: [], pageW: b.width, pageH: b.height };
          entry.localRects.push({
            left: r.left - b.left,
            top: r.top - b.top,
            width: r.width,
            height: r.height,
          });
          byTarget.set(key, entry);
          bounds.left = Math.min(bounds.left, r.left);
          bounds.top = Math.min(bounds.top, r.top);
          bounds.right = Math.max(bounds.right, r.left + r.width);
          bounds.bottom = Math.max(bounds.bottom, r.top + r.height);
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
  }

  if (!byTarget.size) return null;
  const best = [...byTarget.values()].sort((a, b) => b.localRects.length - a.localRects.length)[0];
  return {
    pageIndex: best.pageIndex,
    layer: best.layer,
    rects: mergeVisualSelectionRects(best.localRects, best.pageW, best.pageH),
    multiPage: byTarget.size > 1,
    bounds,
  };
}

/** Hit-test a normalized point against a highlight note's bounding rectangles. */
export function noteHitsPoint(
  note: Pick<NoteRecord, 'rects'>,
  nx: number,
  ny: number,
  padX = 0.004,
  padY = 0.004,
): boolean {
  for (const r of note.rects) {
    if (nx >= r.x - padX && nx <= r.x + r.w + padX && ny >= r.y - padY && ny <= r.y + r.h + padY) {
      return true;
    }
  }
  return false;
}

/** Compute the segment parameter interval [t0, t1] where segment A->B lies inside an AABB, or null if disjoint. */
function clipSegmentToAABB(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): [number, number] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const checks: [number, number][] = [
    [-dx, ax - minX],
    [dx, maxX - ax],
    [-dy, ay - minY],
    [dy, maxY - ay],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1 ? [t0, t1] : null;
}

/** Hit-test an eraser segment (normalized 0..1) expanded by (rx, ry) against a highlight note's rects. */
export function noteHitsSegment(
  note: Pick<NoteRecord, 'rects'>,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rx: number,
  ry: number,
): boolean {
  for (const r of note.rects) {
    if (clipSegmentToAABB(ax, ay, bx, by, r.x - rx, r.y - ry, r.x + r.w + rx, r.y + r.h + ry)) {
      return true;
    }
  }
  return false;
}

/**
 * Pixel-erase highlight rects along an eraser drag segment (ax, ay) -> (bx, by) with
 * normalized radii (rx, ry). Returns `null` when untouched, otherwise the updated rect list
 * (`[]` if fully erased).
 */
export function eraseNoteRectsByPixel(
  rects: ReadonlyArray<NRect>,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rx: number,
  ry: number,
): NRect[] | null {
  const minPieceW = 0.004;
  let changed = false;
  const out: NRect[] = [];

  for (const r of rects) {
    const clip = clipSegmentToAABB(ax, ay, bx, by, r.x - rx, r.y - ry, r.x + r.w + rx, r.y + r.h + ry);
    if (!clip) {
      out.push(r);
      continue;
    }
    changed = true;
    const [t0, t1] = clip;
    const x0 = ax + (bx - ax) * t0;
    const x1 = ax + (bx - ax) * t1;
    const cutL = Math.max(r.x, Math.min(x0, x1) - rx);
    const cutR = Math.min(r.x + r.w, Math.max(x0, x1) + rx);
    if (cutL - r.x >= minPieceW) {
      out.push({ x: r.x, y: r.y, w: cutL - r.x, h: r.h });
    }
    if (r.x + r.w - cutR >= minPieceW) {
      out.push({ x: cutR, y: r.y, w: r.x + r.w - cutR, h: r.h });
    }
  }

  return changed ? out : null;
}
