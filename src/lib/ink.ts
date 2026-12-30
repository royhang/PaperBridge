import type { InkPoint, InkStroke, InkTarget } from '../db/db';

/** Resolve which page layer an ink stroke belongs to (legacy strokes without `layer` belong to 'original'). */
export function inkStrokeLayer(stroke: Pick<InkStroke, 'layer'>): InkTarget {
  return stroke.layer === 'translated' ? 'translated' : 'original';
}

/** Filter a document's ink strokes to a specific page and layer ('original' or 'translated'). */
export function filterPageInks(strokes: InkStroke[] | undefined, pageIndex: number, layer: InkTarget): InkStroke[] | undefined {
  if (!strokes) return undefined;
  return strokes.filter((s) => s.pageIndex === pageIndex && inkStrokeLayer(s) === layer);
}

/** Append a normalized point only if it moved enough to avoid micro-jitter and bloated storage. */
export function appendInkPoint(points: InkPoint[], x: number, y: number, pressure: number, minDist = 0.0014): InkPoint[] {
  const cx = Math.max(0, Math.min(1, x));
  const cy = Math.max(0, Math.min(1, y));
  const cp = Math.max(0.1, Math.min(1, Number.isFinite(pressure) && pressure > 0 ? pressure : 0.5));
  const prev = points[points.length - 1];
  if (prev && Math.hypot(cx - prev[0], cy - prev[1]) < minDist) return points;
  const rx = Math.round(cx * 10000) / 10000;
  const ry = Math.round(cy * 10000) / 10000;
  const rp = Math.round(cp * 100) / 100;
  return [...points, [rx, ry, rp]];
}

/** Build a smooth midpoint quadratic Bézier SVG path in pixel coordinates. */
export function pointsToSvgPath(points: InkPoint[], width: number, height: number): string {
  if (!points.length) return '';
  const px = (i: number) => +(points[i][0] * width).toFixed(2);
  const py = (i: number) => +(points[i][1] * height).toFixed(2);
  if (points.length === 1) {
    const x = px(0);
    const y = py(0);
    return `M ${x} ${y} L ${(x + 0.01).toFixed(2)} ${y}`;
  }
  if (points.length === 2) {
    return `M ${px(0)} ${py(0)} L ${px(1)} ${py(1)}`;
  }
  let d = `M ${px(0)} ${py(0)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const x = px(i);
    const y = py(i);
    const mx = +((x + px(i + 1)) / 2).toFixed(2);
    const my = +((y + py(i + 1)) / 2).toFixed(2);
    d += ` Q ${x} ${y} ${mx} ${my}`;
  }
  const last = points.length - 1;
  d += ` L ${px(last)} ${py(last)}`;
  return d;
}

/** Compute rendered SVG stroke width (pressure-modulated for pen, flat for highlighter). */
export function renderStrokeWidth(stroke: Pick<InkStroke, 'kind' | 'width' | 'points'>, scale: number): number {
  if (stroke.kind === 'highlighter') return Math.max(8, stroke.width * scale);
  let sum = 0;
  for (const p of stroke.points) sum += p[2] ?? 0.5;
  const avgP = stroke.points.length ? sum / stroke.points.length : 0.5;
  return Math.max(0.8, stroke.width * scale * (0.72 + 0.56 * avgP));
}

function pointToSegmentDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Hit-test an eraser point (normalized 0..1) against an ink stroke. */
export function strokeHitsPoint(stroke: InkStroke, nx: number, ny: number, radius = 0.022): boolean {
  const pts = stroke.points;
  if (!pts.length) return false;
  const effectiveR = stroke.kind === 'highlighter' ? radius * 1.45 : radius;
  if (pts.length === 1) return Math.hypot(nx - pts[0][0], ny - pts[0][1]) <= effectiveR;
  for (let i = 1; i < pts.length; i++) {
    if (pointToSegmentDist(nx, ny, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= effectiveR) {
      return true;
    }
  }
  return false;
}

function segmentsMinDist(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const o1 = orient(ax, ay, bx, by, cx, cy);
  const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay);
  const o4 = orient(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    return 0;
  }
  return Math.min(
    pointToSegmentDist(ax, ay, cx, cy, dx, dy),
    pointToSegmentDist(bx, by, cx, cy, dx, dy),
    pointToSegmentDist(cx, cy, ax, ay, bx, by),
    pointToSegmentDist(dx, dy, ax, ay, bx, by),
  );
}

/**
 * Iterative Ramer–Douglas–Peucker simplification so repeated pixel erases never cause
 * exponential point growth while preserving visible stroke shape. Splits straight chords
 * longer than `maxSegLen` so midpoint quadratic Bézier curves stay tight around sharp corners.
 */
function simplifyPolyline(pts: InkPoint[], eps: number, maxSegLen = 0.015): InkPoint[] {
  if (pts.length <= 2) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [start, end] = stack.pop()!;
    if (end <= start + 1) continue;
    const ax = pts[start][0];
    const ay = pts[start][1];
    const bx = pts[end][0];
    const by = pts[end][1];
    let maxD = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = pointToSegmentDist(pts[i][0], pts[i][1], ax, ay, bx, by);
      if (d > maxD) {
        maxD = d;
        maxIdx = i;
      }
    }
    if (maxD > eps && maxIdx > start && maxIdx < end) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    } else if (Math.hypot(bx - ax, by - ay) > maxSegLen) {
      const mid = (start + end) >> 1;
      keep[mid] = 1;
      stack.push([start, mid], [mid, end]);
    }
  }
  const out: InkPoint[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

/**
 * Flatten the exact midpoint quadratic Bézier curve produced by `pointsToSvgPath`
 * into densely sampled points (scaled by `(erx, ery)` brush radii) so curved strokes
 * hit-test accurately and keep untouched bends undeformed when pixel-erased.
 */
function flattenInkCurve(pts: InkPoint[], erx: number, ery: number): InkPoint[] {
  if (pts.length <= 1) return pts;
  const roundPt = (x: number, y: number, p: number): InkPoint => [
    Math.round(x * 10000) / 10000,
    Math.round(y * 10000) / 10000,
    Math.round(p * 100) / 100,
  ];
  const out: InkPoint[] = [pts[0]];
  const sampleLine = (a: InkPoint, b: InkPoint) => {
    const segLen = Math.hypot((b[0] - a[0]) / erx, (b[1] - a[1]) / ery);
    const steps = Math.min(120, Math.max(1, Math.ceil(segLen / 0.35)));
    for (let k = 1; k <= steps; k++) {
      if (k === steps) out.push(b);
      else {
        const t = k / steps;
        out.push(roundPt(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, (a[2] ?? 0.5) + ((b[2] ?? 0.5) - (a[2] ?? 0.5)) * t));
      }
    }
  };
  if (pts.length === 2) {
    sampleLine(pts[0], pts[1]);
    return out;
  }

  let cur: InkPoint = pts[0];
  for (let i = 1; i < pts.length - 1; i++) {
    const ctrl = pts[i];
    const nxt = pts[i + 1];
    const end: InkPoint = [(ctrl[0] + nxt[0]) / 2, (ctrl[1] + nxt[1]) / 2, ((ctrl[2] ?? 0.5) + (nxt[2] ?? 0.5)) / 2];
    const approxLen =
      Math.hypot((ctrl[0] - cur[0]) / erx, (ctrl[1] - cur[1]) / ery) +
      Math.hypot((end[0] - ctrl[0]) / erx, (end[1] - ctrl[1]) / ery);
    // Use max(1, ...) so already-dense short segments never double on repeated drag events.
    const steps = Math.min(48, Math.max(1, Math.ceil(approxLen / 0.35)));
    for (let k = 1; k <= steps; k++) {
      if (k === steps) {
        out.push(roundPt(end[0], end[1], end[2] ?? 0.5));
      } else {
        const t = k / steps;
        const mt = 1 - t;
        const x = mt * mt * cur[0] + 2 * mt * t * ctrl[0] + t * t * end[0];
        const y = mt * mt * cur[1] + 2 * mt * t * ctrl[1] + t * t * end[1];
        const p = mt * mt * (cur[2] ?? 0.5) + 2 * mt * t * (ctrl[2] ?? 0.5) + t * t * (end[2] ?? 0.5);
        out.push(roundPt(x, y, p));
      }
    }
    cur = end;
  }
  sampleLine(cur, pts[pts.length - 1]);
  return out;
}

/** Aspect-aware hit-test of an eraser drag segment against an ink stroke in normalized coordinates. */
export function strokeHitsSegment(
  stroke: InkStroke,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rx: number,
  ry: number,
  padX = 0,
  padY = 0,
): boolean {
  const pts = stroke.points;
  if (!pts.length) return false;
  const hasPad = padX > 0 || padY > 0;
  const erx = Math.max(1e-6, hasPad ? rx + padX : stroke.kind === 'highlighter' ? rx * 1.25 : rx);
  const ery = Math.max(1e-6, hasPad ? ry + padY : stroke.kind === 'highlighter' ? ry * 1.25 : ry);

  // Fast AABB rejection against stroke control points expanded by brush radii.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  if (
    Math.max(ax, bx) < minX - erx ||
    Math.min(ax, bx) > maxX + erx ||
    Math.max(ay, by) < minY - ery ||
    Math.min(ay, by) > maxY + ery
  ) {
    return false;
  }

  const sx = (x: number) => x / erx;
  const sy = (y: number) => y / ery;
  const sax = sx(ax);
  const say = sy(ay);
  const sbx = sx(bx);
  const sby = sy(by);
  if (pts.length === 1) {
    return pointToSegmentDist(sx(pts[0][0]), sy(pts[0][1]), sax, say, sbx, sby) <= 1;
  }
  const curvePts = pts.length >= 3 ? flattenInkCurve(pts, erx, ery) : pts;
  for (let i = 1; i < curvePts.length; i++) {
    if (
      segmentsMinDist(
        sax,
        say,
        sbx,
        sby,
        sx(curvePts[i - 1][0]),
        sy(curvePts[i - 1][1]),
        sx(curvePts[i][0]),
        sy(curvePts[i][1]),
      ) <= 1
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Exact midpoint-quadratic B-spline knot insertion: doubles control points while producing the
 * mathematically identical SVG path from `pointsToSvgPath`. Keeps untouched curves 0%-deformed
 * even when an adjacent piece is pixel-erased.
 */
function subdivideQuadraticBSpline(pts: InkPoint[]): InkPoint[] {
  const n = pts.length;
  if (n < 3) return pts;
  const midPt = (a: InkPoint, b: InkPoint): InkPoint => [
    (a[0] + b[0]) / 2,
    (a[1] + b[1]) / 2,
    ((a[2] ?? 0.5) + (b[2] ?? 0.5)) / 2,
  ];
  const out: InkPoint[] = [pts[0]];
  for (let j = 0; j < n - 2; j++) {
    const s = j === 0 ? pts[0] : midPt(pts[j], pts[j + 1]);
    const c = pts[j + 1];
    const e = midPt(pts[j + 1], pts[j + 2]);
    out.push(midPt(s, c), midPt(c, e));
  }
  const lastMid = midPt(pts[n - 2], pts[n - 1]);
  out.push(midPt(lastMid, pts[n - 1]), pts[n - 1]);
  return out;
}

/**
 * Pixel-erase an ink stroke along an eraser drag segment (ax, ay) -> (bx, by) with
 * normalized radii (rx, ry). Optional `padX`/`padY` add rendered stroke half-width so
 * round linecaps on thick strokes break open cleanly with a visible gap.
 * For curved strokes (3+ points), untouched Bézier pieces keep their original control points
 * verbatim so repeated erases never cumulatively deform distant bends.
 * Returns `null` when untouched, or the surviving polylines (`[]` if fully erased).
 */
export function eraseStrokeByPixel(
  stroke: InkStroke,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rx: number,
  ry: number,
  padX = 0,
  padY = 0,
): InkPoint[][] | null {
  const hasPad = padX > 0 || padY > 0;
  const erx = Math.max(1e-6, hasPad ? rx + padX : stroke.kind === 'highlighter' ? rx * 1.25 : rx);
  const ery = Math.max(1e-6, hasPad ? ry + padY : stroke.kind === 'highlighter' ? ry * 1.25 : ry);
  if (!strokeHitsSegment(stroke, ax, ay, bx, by, rx, ry, padX, padY)) return null;
  const pts = stroke.points;
  if (!pts.length) return [];

  const sax = ax / erx;
  const say = ay / ery;
  const sbx = bx / erx;
  const sby = by / ery;
  const isErased = (p: InkPoint) => pointToSegmentDist(p[0] / erx, p[1] / ery, sax, say, sbx, sby) <= 1;
  const isSegCut = (a: InkPoint, b: InkPoint) =>
    segmentsMinDist(a[0] / erx, a[1] / ery, b[0] / erx, b[1] / ery, sax, say, sbx, sby) <= 1;
  const roundPt = (x: number, y: number, p: number): InkPoint => [
    Math.round(x * 10000) / 10000,
    Math.round(y * 10000) / 10000,
    Math.round(p * 100) / 100,
  ];
  const pushPoint = (arr: InkPoint[], pt: InkPoint) => {
    const prev = arr[arr.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-6) arr.push(pt);
  };
  const eps = Math.min(0.0008, Math.min(erx, ery) * 0.08);

  if (pts.length === 1) {
    return isErased(pts[0]) ? [] : [[pts[0]]];
  }

  const origAvgP =
    stroke.kind === 'pen' && pts.length
      ? Math.round((pts.reduce((sum, p) => sum + (p[2] ?? 0.5), 0) / pts.length) * 10000) / 10000
      : null;
  const finalizePoint = (p: InkPoint): InkPoint => [
    Math.round(p[0] * 10000) / 10000,
    Math.round(p[1] * 10000) / 10000,
    origAvgP !== null ? origAvgP : Math.round((p[2] ?? 0.5) * 100) / 100,
  ];
  const lerpPt = (a: InkPoint, b: InkPoint, t: number): InkPoint => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    (a[2] ?? 0.5) + ((b[2] ?? 0.5) - (a[2] ?? 0.5)) * t,
  ];
  const findBoundary = (unerased: InkPoint, erased: InkPoint): InkPoint => {
    let lo = 0;
    let hi = 1;
    for (let it = 0; it < 10; it++) {
      const mid = (lo + hi) / 2;
      if (isErased(lerpPt(unerased, erased, mid))) hi = mid;
      else lo = mid;
    }
    return lerpPt(unerased, erased, lo);
  };
  const findErasedPointOnSeg = (a: InkPoint, b: InkPoint): InkPoint | null => {
    const abx = (b[0] - a[0]) / erx;
    const aby = (b[1] - a[1]) / ery;
    const abLen2 = abx * abx + aby * aby;
    const candidates: number[] = [0.5];
    if (abLen2 > 0) {
      const project = (px: number, py: number) =>
        Math.max(0, Math.min(1, ((px - a[0] / erx) * abx + (py - a[1] / ery) * aby) / abLen2));
      candidates.push(project(sax, say), project(sbx, sby));
      const cdx = sbx - sax;
      const cdy = sby - say;
      const denom = abx * cdy - aby * cdx;
      if (Math.abs(denom) > 1e-12) {
        const t = ((sax - a[0] / erx) * cdy - (say - a[1] / ery) * cdx) / denom;
        if (t >= 0 && t <= 1) candidates.push(t);
      }
    }
    let bestT = -1;
    let bestD = Infinity;
    for (const t of candidates) {
      const pt = lerpPt(a, b, t);
      const d = pointToSegmentDist(pt[0] / erx, pt[1] / ery, sax, say, sbx, sby);
      if (d < bestD) {
        bestD = d;
        bestT = t;
      }
    }
    if (bestT < 0 || bestD > 1) return null;
    return lerpPt(a, b, bestT);
  };

  const clipSamples = (samples: InkPoint[]) => {
    const rawRuns: Array<{ pts: InkPoint[]; startIdx: number; endIdx: number }> = [];
    let curPts: InkPoint[] = [];
    let curStart = -1;
    let prev: InkPoint | null = null;
    let prevErased = false;
    let broke = false;
    for (let k = 0; k < samples.length; k++) {
      const p = samples[k];
      const ptErased = isErased(p);
      const segCut = prev !== null && !prevErased && !ptErased && isSegCut(prev, p);
      if (ptErased) {
        broke = true;
        if (prev !== null && !prevErased && curPts.length > 0) {
          pushPoint(curPts, findBoundary(prev, p));
        }
        if (curPts.length > 0) {
          rawRuns.push({ pts: curPts, startIdx: curStart, endIdx: k - 1 });
          curPts = [];
          curStart = -1;
        }
      } else if (segCut) {
        broke = true;
        const m = findErasedPointOnSeg(prev!, p);
        if (m) {
          pushPoint(curPts, findBoundary(prev!, m));
        }
        if (curPts.length > 0) {
          rawRuns.push({ pts: curPts, startIdx: curStart, endIdx: k - 1 });
        }
        curPts = m ? [findBoundary(p, m), p] : [p];
        curStart = k;
      } else {
        if (prev !== null && prevErased) {
          curPts = [findBoundary(p, prev), p];
          curStart = k;
        } else {
          if (curPts.length === 0) curStart = k;
          curPts.push(p);
        }
      }
      prev = p;
      prevErased = ptErased;
    }
    if (curPts.length > 0) {
      rawRuns.push({ pts: curPts, startIdx: curStart, endIdx: samples.length - 1 });
    }
    const startsAtZero = rawRuns.length > 0 && rawRuns[0].startIdx === 0;
    const endsAtLast = rawRuns.length > 0 && rawRuns[rawRuns.length - 1].endIdx === samples.length - 1;
    const runs: InkPoint[][] = [];
    for (let r = 0; r < rawRuns.length; r++) {
      const isBoundaryStart = r === 0 && startsAtZero;
      const isBoundaryEnd = r === rawRuns.length - 1 && endsAtLast;
      const runPts = rawRuns[r].pts;
      if (runPts.length < 2 && !isBoundaryStart && !isBoundaryEnd) continue;
      runs.push(runPts.length > 2 ? simplifyPolyline(runPts, eps) : runPts);
    }
    return { runs, startsAtZero, endsAtLast, broke };
  };

  if (pts.length === 2) {
    const a = pts[0];
    const b = pts[1];
    const segLen = Math.hypot((b[0] - a[0]) / erx, (b[1] - a[1]) / ery);
    const steps = Math.min(120, Math.max(1, Math.ceil(segLen / 0.35)));
    const samples: InkPoint[] = [a];
    for (let k = 1; k <= steps; k++) {
      if (k === steps) samples.push(b);
      else {
        const t = k / steps;
        samples.push(
          roundPt(
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            (a[2] ?? 0.5) + ((b[2] ?? 0.5) - (a[2] ?? 0.5)) * t,
          ),
        );
      }
    }
    return clipSamples(samples)
      .runs.filter((r) => r.length >= 2)
      .map((run) => run.map(finalizePoint));
  }

  const midPt = (a: InkPoint, b: InkPoint): InkPoint => [
    (a[0] + b[0]) / 2,
    (a[1] + b[1]) / 2,
    ((a[2] ?? 0.5) + (b[2] ?? 0.5)) / 2,
  ];
  const analyzePieces = (workPts: InkPoint[]) => {
    const n = workPts.length;
    const M = n - 1;
    const pieceStart = (j: number): InkPoint => (j === 0 ? workPts[0] : midPt(workPts[j], workPts[j + 1]));
    const pieceEnd = (j: number): InkPoint => (j === M - 1 ? workPts[n - 1] : midPt(workPts[j + 1], workPts[j + 2]));
    const pieceOverlapsSeg = (j: number): boolean => {
      const s = pieceStart(j);
      const e = pieceEnd(j);
      let minX = Math.min(s[0], e[0]);
      let maxX = Math.max(s[0], e[0]);
      let minY = Math.min(s[1], e[1]);
      let maxY = Math.max(s[1], e[1]);
      if (j < M - 1) {
        const c = workPts[j + 1];
        if (c[0] < minX) minX = c[0];
        if (c[0] > maxX) maxX = c[0];
        if (c[1] < minY) minY = c[1];
        if (c[1] > maxY) maxY = c[1];
      }
      return !(
        Math.max(ax, bx) < minX - erx ||
        Math.min(ax, bx) > maxX + erx ||
        Math.max(ay, by) < minY - ery ||
        Math.min(ay, by) > maxY + ery
      );
    };
    const samplePiece = (j: number): InkPoint[] => {
      const s = pieceStart(j);
      const e = pieceEnd(j);
      const out: InkPoint[] = [roundPt(s[0], s[1], s[2] ?? 0.5)];
      if (j < M - 1) {
        const c = workPts[j + 1];
        const approxLen =
          Math.hypot((c[0] - s[0]) / erx, (c[1] - s[1]) / ery) +
          Math.hypot((e[0] - c[0]) / erx, (e[1] - c[1]) / ery);
        const steps = Math.min(48, Math.max(1, Math.ceil(approxLen / 0.35)));
        for (let k = 1; k <= steps; k++) {
          if (k === steps) out.push(roundPt(e[0], e[1], e[2] ?? 0.5));
          else {
            const t = k / steps;
            const mt = 1 - t;
            out.push(
              roundPt(
                mt * mt * s[0] + 2 * mt * t * c[0] + t * t * e[0],
                mt * mt * s[1] + 2 * mt * t * c[1] + t * t * e[1],
                mt * mt * (s[2] ?? 0.5) + 2 * mt * t * (c[2] ?? 0.5) + t * t * (e[2] ?? 0.5),
              ),
            );
          }
        }
      } else {
        const segLen = Math.hypot((e[0] - s[0]) / erx, (e[1] - s[1]) / ery);
        const steps = Math.min(120, Math.max(1, Math.ceil(segLen / 0.35)));
        for (let k = 1; k <= steps; k++) {
          if (k === steps) out.push(roundPt(e[0], e[1], e[2] ?? 0.5));
          else {
            const t = k / steps;
            out.push(
              roundPt(
                s[0] + (e[0] - s[0]) * t,
                s[1] + (e[1] - s[1]) * t,
                (s[2] ?? 0.5) + ((e[2] ?? 0.5) - (s[2] ?? 0.5)) * t,
              ),
            );
          }
        }
      }
      return out;
    };
    const hitSamples = new Map<number, InkPoint[]>();
    for (let j = 0; j < M; j++) {
      if (!pieceOverlapsSeg(j)) continue;
      const samples = samplePiece(j);
      let hit = false;
      for (let k = 0; k < samples.length; k++) {
        if (isErased(samples[k]) || (k > 0 && isSegCut(samples[k - 1], samples[k]))) {
          hit = true;
          break;
        }
      }
      if (hit) hitSamples.set(j, samples);
    }
    return { n, M, pieceStart, pieceEnd, samplePiece, hitSamples };
  };

  // Algebraically refine sparse curves (up to 6 passes while <= 320 pts) using full control-polygon extent
  // so hairpin bends adjacent to a cut never deform.
  let workPts = pts;
  let info = analyzePieces(workPts);
  if (info.hitSamples.size === 0) return null;
  for (let pass = 0; pass < 6 && workPts.length <= 320; pass++) {
    let needsSubdiv = false;
    for (const hj of info.hitSamples.keys()) {
      for (const adj of [hj - 1, hj + 1]) {
        if (adj < 0 || adj >= info.M || info.hitSamples.has(adj)) continue;
        const s = info.pieceStart(adj);
        const e = info.pieceEnd(adj);
        const ctrlLen =
          adj < info.M - 1
            ? Math.hypot(workPts[adj + 1][0] - s[0], workPts[adj + 1][1] - s[1]) +
              Math.hypot(e[0] - workPts[adj + 1][0], e[1] - workPts[adj + 1][1])
            : 0;
        const extent = Math.max(Math.hypot(e[0] - s[0], e[1] - s[1]), ctrlLen);
        if (extent > 0.015) {
          needsSubdiv = true;
          break;
        }
      }
      if (needsSubdiv) break;
    }
    if (!needsSubdiv) break;
    const nextPts = subdivideQuadraticBSpline(workPts);
    const nextInfo = analyzePieces(nextPts);
    if (nextInfo.hitSamples.size === 0) break;
    workPts = nextPts;
    info = nextInfo;
  }

  const { n, M, pieceStart, pieceEnd, samplePiece, hitSamples } = info;
  const sampleAndAppend = (pieceIdx: number, target: InkPoint[]) => {
    const s = samplePiece(pieceIdx);
    const simp = s.length > 2 ? simplifyPolyline(s, eps) : s;
    for (const p of simp) pushPoint(target, p);
  };

  const runs: InkPoint[][] = [];
  let cur: InkPoint[] = [];
  let j = 0;
  while (j < M) {
    if (!hitSamples.has(j)) {
      const uStart = j;
      while (j + 1 < M && !hitSamples.has(j + 1)) j++;
      const uEnd = j;
      const sampleLeft = uStart > 0;
      const sampleRight = uEnd < M - 1;
      const vStart = sampleLeft ? uStart + 1 : uStart;
      const vEnd = sampleRight ? uEnd - 1 : uEnd;

      if (sampleLeft) sampleAndAppend(uStart, cur);
      if (vStart <= vEnd) {
        pushPoint(cur, pieceStart(vStart));
        const maxCtrl = Math.min(vEnd + 1, n - 2);
        for (let k = vStart + 1; k <= maxCtrl; k++) {
          pushPoint(cur, workPts[k]);
        }
        pushPoint(cur, pieceEnd(vEnd));
      }
      if (sampleRight && (!sampleLeft || uEnd > uStart)) sampleAndAppend(uEnd, cur);
      j++;
      continue;
    }

    const clipped = clipSamples(hitSamples.get(j)!);
    if (!clipped.broke && clipped.runs.length === 1) {
      for (const p of clipped.runs[0]) pushPoint(cur, p);
    } else {
      let idx = 0;
      if (clipped.startsAtZero) {
        for (const p of clipped.runs[0]) pushPoint(cur, p);
        if (cur.length >= 2) runs.push(cur);
        cur = [];
        idx = 1;
      } else {
        if (cur.length >= 2) runs.push(cur);
        cur = [];
      }
      const lastIdx = clipped.endsAtLast ? clipped.runs.length - 1 : clipped.runs.length;
      for (let r = idx; r < lastIdx; r++) {
        if (clipped.runs[r].length >= 2) runs.push(clipped.runs[r]);
      }
      if (clipped.endsAtLast && idx < clipped.runs.length) {
        cur = [...clipped.runs[clipped.runs.length - 1]];
      }
    }
    j++;
  }
  if (cur.length >= 2) runs.push(cur);
  return runs.map((run) => run.map(finalizePoint));
}

/** Stroke colours are document content (stored with each stroke and exported to PDF), not UI colours. */
export const PEN_COLORS = [
  { hex: '#e11d48', label: '红' },
  { hex: '#2563eb', label: '蓝' },
  { hex: '#111827', label: '黑' },
  { hex: '#16a34a', label: '绿' },
  { hex: '#9333ea', label: '紫' },
];

export const HL_COLORS = [
  { hex: '#facc15', label: '黄' },
  { hex: '#4ade80', label: '绿' },
  { hex: '#60a5fa', label: '蓝' },
  { hex: '#f472b6', label: '粉' },
];

export const PEN_WIDTHS = [
  { v: 1.5, label: '细' },
  { v: 2.2, label: '中' },
  { v: 3.6, label: '粗' },
];

export const ERASER_SIZES = [
  { v: 10, dot: 7, label: '小' },
  { v: 16, dot: 11, label: '中' },
  { v: 26, dot: 15, label: '大' },
] as const;
