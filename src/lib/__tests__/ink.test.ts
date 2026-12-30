import { describe, expect, it } from 'vitest';
import type { InkStroke } from '../../db/db';
import {
  appendInkPoint,
  eraseStrokeByPixel,
  filterPageInks,
  inkStrokeLayer,
  pointsToSvgPath,
  renderStrokeWidth,
  strokeHitsPoint,
  strokeHitsSegment,
} from '../ink';

describe('Apple Pencil / freehand ink helpers', () => {
  it('decimates micro-jitter points and clamps coordinates/pressure', () => {
    let pts = appendInkPoint([], 0.5, 0.5, 0.8, 0);
    pts = appendInkPoint(pts, 0.5002, 0.5002, 0.8); // too close -> ignored
    expect(pts).toHaveLength(1);
    pts = appendInkPoint(pts, 1.5, -0.2, 2.0); // clamped
    expect(pts).toHaveLength(2);
    expect(pts[1]).toEqual([1, 0, 1]);
  });

  it('builds smooth midpoint quadratic Bézier SVG paths', () => {
    expect(pointsToSvgPath([[0.1, 0.2, 0.5]], 100, 200)).toBe('M 10 40 L 10.01 40');
    const path = pointsToSvgPath(
      [
        [0.1, 0.1, 0.5],
        [0.2, 0.3, 0.7],
        [0.4, 0.2, 0.6],
      ],
      100,
      100,
    );
    expect(path).toBe('M 10 10 Q 20 30 30 25 L 40 20');
  });

  it('modulates pen width by pressure and keeps highlighter width flat', () => {
    const light = renderStrokeWidth({ kind: 'pen', width: 2, points: [[0, 0, 0.1]] }, 1);
    const heavy = renderStrokeWidth({ kind: 'pen', width: 2, points: [[0, 0, 1.0]] }, 1);
    expect(heavy).toBeGreaterThan(light);
    expect(renderStrokeWidth({ kind: 'highlighter', width: 16, points: [[0, 0, 0.1]] }, 1.5)).toBe(24);
  });

  it('hit-tests eraser points accurately along stroke segments', () => {
    const stroke: InkStroke = {
      id: 's1',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#e11d48',
      width: 2.2,
      points: [
        [0.1, 0.5, 0.5],
        [0.9, 0.5, 0.5],
      ],
      createdAt: 1,
    };
    expect(strokeHitsPoint(stroke, 0.5, 0.51)).toBe(true);
    expect(strokeHitsPoint(stroke, 0.5, 0.7)).toBe(false);
  });

  it('separates original and translated page ink layers with backwards compatibility', () => {
    const base = { docId: 'd1', pageIndex: 2, kind: 'pen' as const, color: '#e11d48', width: 2, points: [[0.5, 0.5, 0.5] as [number, number, number]], createdAt: 1 };
    const strokes: InkStroke[] = [
      { ...base, id: 'legacy' },
      { ...base, id: 'orig', layer: 'original' },
      { ...base, id: 'trans', layer: 'translated' },
      { ...base, id: 'other-page', pageIndex: 3, layer: 'translated' },
    ];
    expect(inkStrokeLayer(strokes[0])).toBe('original');
    expect(inkStrokeLayer(strokes[2])).toBe('translated');
    expect(filterPageInks(strokes, 2, 'original')?.map((s) => s.id)).toEqual(['legacy', 'orig']);
    expect(filterPageInks(strokes, 2, 'translated')?.map((s) => s.id)).toEqual(['trans']);
  });

  it('supports segment hit-testing and pixel erasing on ink strokes', () => {
    const stroke: InkStroke = {
      id: 's-long',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#e11d48',
      width: 2.2,
      points: [
        [0.1, 0.5, 0.5],
        [0.9, 0.5, 0.5],
      ],
      createdAt: 1,
    };

    expect(strokeHitsSegment(stroke, 0.5, 0.4, 0.5, 0.6, 0.02, 0.02)).toBe(true);
    expect(strokeHitsSegment(stroke, 0.5, 0.1, 0.5, 0.2, 0.02, 0.02)).toBe(false);

    // Untouched returns null
    expect(eraseStrokeByPixel(stroke, 0.5, 0.1, 0.5, 0.2, 0.02, 0.02)).toBeNull();

    // Middle cut resamples long segment and splits into 2 polylines
    const split = eraseStrokeByPixel(stroke, 0.5, 0.45, 0.5, 0.55, 0.04, 0.04);
    expect(split).not.toBeNull();
    expect(split!).toHaveLength(2);
    expect(split![0][split![0].length - 1][0]).toBeLessThan(0.465);
    expect(split![1][0][0]).toBeGreaterThan(0.535);

    // Partial trim returns 1 segment
    const trimmed = eraseStrokeByPixel(stroke, 0.08, 0.5, 0.25, 0.5, 0.03, 0.03);
    expect(trimmed).toHaveLength(1);
    expect(trimmed![0][0][0]).toBeGreaterThan(0.27);

    // Full erase returns []
    expect(eraseStrokeByPixel(stroke, 0.05, 0.5, 0.95, 0.5, 0.04, 0.04)).toEqual([]);

    // Thick highlighter with stroke half-width padding breaks open with a visible gap
    const hl: InkStroke = { ...stroke, id: 'hl-wide', kind: 'highlighter', width: 16 };
    const rx = 0.008;
    const padX = 0.016;
    const hlSplit = eraseStrokeByPixel(hl, 0.5, 0.48, 0.5, 0.52, rx, rx, padX, padX);
    expect(hlSplit).toHaveLength(2);
    const leftEnd = hlSplit![0][hlSplit![0].length - 1][0];
    const rightStart = hlSplit![1][0][0];
    expect(rightStart - leftEnd).toBeGreaterThan(2 * (rx + padX));
  });

  it('hit-tests and pixel-erases along the true quadratic Bézier curve without deforming distant bends', () => {
    // 3-point curve: M (0.1,0.5) Q (0.5,0.2) (0.7,0.35) L (0.9,0.5)
    const curve: InkStroke = {
      id: 's-curve',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#2563eb',
      width: 2.2,
      points: [
        [0.1, 0.5, 0.5],
        [0.5, 0.2, 0.5],
        [0.9, 0.5, 0.5],
      ],
      createdAt: 1,
    };
    // Exact point on Q (0.1,0.5) (0.5,0.2) (0.7,0.35) at t=0.5 is (0.45, 0.3125) — NOT control point y=0.2
    expect(strokeHitsSegment(curve, 0.43, 0.3125, 0.47, 0.3125, 0.02, 0.02)).toBe(true);
    expect(strokeHitsSegment(curve, 0.45, 0.2, 0.55, 0.2, 0.02, 0.02)).toBe(false);

    // Erase right endpoint only; surviving curve must still peak near y ~ 0.31
    const trimmed = eraseStrokeByPixel(curve, 0.88, 0.48, 0.92, 0.52, 0.03, 0.03);
    expect(trimmed).toHaveLength(1);
    const minY = Math.min(...trimmed![0].map((p) => p[1]));
    expect(minY).toBeLessThan(0.34);
    expect(minY).toBeGreaterThan(0.28);
  });

  it('prevents exponential point blowup across 12 repeated pixel erases on a curved stroke', () => {
    const pts = Array.from({ length: 117 }, (_, i) => {
      const t = i / 116;
      return [0.05 + t * 0.9, 0.5 + Math.sin(t * Math.PI * 2) * 0.12, 0.5] as [number, number, number];
    });
    let strokes: InkStroke[] = [
      { id: 's-wave', docId: 'd1', pageIndex: 0, kind: 'pen', color: '#111827', width: 2.2, points: pts, createdAt: 1 },
    ];
    for (let step = 0; step < 12; step++) {
      const x = 0.08 + step * 0.07;
      const next: InkStroke[] = [];
      for (const s of strokes) {
        const res = eraseStrokeByPixel(s, x, 0.25, x, 0.75, 0.01, 0.01);
        if (res === null) next.push(s);
        else res.forEach((r, idx) => next.push({ ...s, id: `${s.id}-${idx}`, points: r }));
      }
      strokes = next;
    }
    const totalPts = strokes.reduce((sum, s) => sum + s.points.length, 0);
    expect(totalPts).toBeLessThan(600);
  });

  it('never misses a narrow brush cut strictly between capped samples on a long 2-point stroke', () => {
    // 120 capped steps across [0.05, 0.95] -> spacing 0.0075 (samples at 0.5000 and 0.5075).
    // Brush radius 0.002 at exact midpoint 0.50375 leaves both samples 0.00375 (> 0.002) outside,
    // strictly exercising the between-sample segCut fallback.
    const rx = 0.002;
    const ry = 0.002;
    const stroke: InkStroke = {
      id: 's-span',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#111827',
      width: 2.2,
      points: [
        [0.05, 0.5, 0.5],
        [0.95, 0.5, 0.5],
      ],
      createdAt: 1,
    };
    const res = eraseStrokeByPixel(stroke, 0.50375, 0.48, 0.50375, 0.52, rx, ry);
    expect(res).not.toBeNull();
    expect(res!).toHaveLength(2);
    expect(res![0][res![0].length - 1][0]).toBeLessThanOrEqual(0.50185);
    expect(res![1][0][0]).toBeGreaterThanOrEqual(0.50565);
    for (const r of res!) {
      expect(strokeHitsSegment({ ...stroke, points: r }, 0.50375, 0.48, 0.50375, 0.52, rx * 0.9, ry * 0.9)).toBe(false);
    }
  });

  it('clips long 2-point strokes accurately to the brush boundary instead of over-erasing between capped samples', () => {
    const rx = 5 / 2000;
    const ry = 5 / 1000;
    const padX = 1 / 2000;
    const padY = 1 / 1000;
    const stroke: InkStroke = {
      id: 's-long-2pt',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#111827',
      width: 2,
      points: [
        [0.05, 0.5, 0.5],
        [0.95, 0.5, 0.5],
      ],
      createdAt: 1,
    };
    const res = eraseStrokeByPixel(stroke, 0.5, 0.5, 0.5, 0.5, rx, ry, padX, padY);
    expect(res).not.toBeNull();
    expect(res!).toHaveLength(2);
    const leftEndPx = res![0][res![0].length - 1][0] * 2000;
    const rightStartPx = res![1][0][0] * 2000;
    const gapPx = rightStartPx - leftEndPx;
    // Expected gap is ~2 * (5 + 1) = 12px (well below the old ~30px over-erase!)
    expect(gapPx).toBeLessThanOrEqual(14);
    expect(gapPx).toBeGreaterThanOrEqual(11);
  });

  it('refines hairpin curves by control-polygon extent so distant bends stay intact', () => {
    const stroke: InkStroke = {
      id: 's-hairpin',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#111827',
      width: 2.2,
      points: [
        [0.1, 0.5, 0.5],
        [0.2, 0.2, 0.5],
        [0.7, 0.8, 0.5],
        [0.2, 0.2, 0.5],
        [0.95, 0.1, 0.5],
      ],
      createdAt: 1,
    };
    const samplePts = (d: string): Array<[number, number]> => {
      const out: Array<[number, number]> = [];
      let cx = 0;
      let cy = 0;
      for (const m of d.matchAll(/([MQL])\s*([\d.]+)\s+([\d.]+)(?:\s+([\d.]+)\s+([\d.]+))?/g)) {
        const cmd = m[1];
        if (cmd === 'M' || cmd === 'L') {
          const x = Number(m[2]) / 1000;
          const y = Number(m[3]) / 1000;
          out.push([x, y]);
          cx = x;
          cy = y;
        } else {
          const qx = Number(m[2]) / 1000;
          const qy = Number(m[3]) / 1000;
          const ex = Number(m[4]) / 1000;
          const ey = Number(m[5]) / 1000;
          for (let k = 1; k <= 16; k++) {
            const t = k / 16;
            const mt = 1 - t;
            out.push([mt * mt * cx + 2 * mt * t * qx + t * t * ex, mt * mt * cy + 2 * mt * t * qy + t * t * ey]);
          }
          cx = ex;
          cy = ey;
        }
      }
      return out;
    };
    const origPts = samplePts(pointsToSvgPath(stroke.points, 1000, 1000)).filter((p) => p[0] > 0.35);
    const res = eraseStrokeByPixel(stroke, 0.1, 0.5, 0.1, 0.5, 0.01, 0.01);
    expect(res).not.toBeNull();
    expect(res!).toHaveLength(1);
    const trimmedPts = samplePts(pointsToSvgPath(res![0], 1000, 1000)).filter((p) => p[0] > 0.35);
    const maxYOrig = Math.max(...origPts.map((p) => p[1]));
    const maxYTrimmed = Math.max(...trimmedPts.map((p) => p[1]));
    expect(Math.abs(maxYTrimmed - maxYOrig)).toBeLessThan(0.01);
  });

  it('preserves rendered pen width across pixel splits by keeping original average pressure', () => {
    const stroke: InkStroke = {
      id: 's-pressure',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#111827',
      width: 3.6,
      points: [
        [0.1, 0.5, 0.1],
        [0.9, 0.5, 0.99],
      ],
      createdAt: 1,
    };
    const origW = renderStrokeWidth(stroke, 1);
    const res = eraseStrokeByPixel(stroke, 0.5, 0.5, 0.5, 0.5, 0.02, 0.02);
    expect(res).not.toBeNull();
    expect(res!).toHaveLength(2);
    for (const r of res!) {
      expect(renderStrokeWidth({ ...stroke, points: r }, 1)).toBeCloseTo(origW, 4);
    }
  });

  it('preserves untouched distant zigzag rendered curve across 5 repeated pixel erases on the opposite end', () => {
    const sampleSvgPoints = (d: string): Array<[number, number]> => {
      const out: Array<[number, number]> = [];
      let cx = 0;
      let cy = 0;
      for (const m of d.matchAll(/([MQL])\s*([\d.]+)\s+([\d.]+)(?:\s+([\d.]+)\s+([\d.]+))?/g)) {
        const cmd = m[1];
        if (cmd === 'M' || cmd === 'L') {
          const x = Number(m[2]) / 1000;
          const y = Number(m[3]) / 1000;
          out.push([x, y]);
          cx = x;
          cy = y;
        } else {
          const qx = Number(m[2]) / 1000;
          const qy = Number(m[3]) / 1000;
          const ex = Number(m[4]) / 1000;
          const ey = Number(m[5]) / 1000;
          for (let k = 1; k <= 8; k++) {
            const t = k / 8;
            const mt = 1 - t;
            out.push([mt * mt * cx + 2 * mt * t * qx + t * t * ex, mt * mt * cy + 2 * mt * t * qy + t * t * ey]);
          }
          cx = ex;
          cy = ey;
        }
      }
      return out;
    };

    const pts: Array<[number, number, number]> = [];
    for (let i = 0; i <= 12; i++) {
      pts.push([0.1 + i * 0.025, 0.5 + (i % 2 === 0 ? -0.014 : 0.014), 0.5]);
    }
    for (let i = 0; i <= 10; i++) {
      pts.push([0.45 + i * 0.05, 0.5, 0.5]);
    }
    const origStroke: InkStroke = {
      id: 's-zigzag',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#111827',
      width: 2.2,
      points: pts,
      createdAt: 1,
    };
    const origSvgPts = sampleSvgPoints(pointsToSvgPath(origStroke.points, 1000, 1000)).filter((p) => p[0] <= 0.41);
    const origAmp = (Math.max(...origSvgPts.map((p) => p[1])) - Math.min(...origSvgPts.map((p) => p[1]))) / 2;

    let stroke = origStroke;
    for (const x of [0.93, 0.88, 0.83, 0.78, 0.73]) {
      const res = eraseStrokeByPixel(stroke, x, 0.45, x, 0.55, 0.02, 0.02);
      expect(res).not.toBeNull();
      expect(res!.length).toBeGreaterThanOrEqual(1);
      stroke = { ...stroke, points: res![0] };
    }
    const afterSvgPts = sampleSvgPoints(pointsToSvgPath(stroke.points, 1000, 1000)).filter((p) => p[0] <= 0.41);
    const afterAmp = (Math.max(...afterSvgPts.map((p) => p[1])) - Math.min(...afterSvgPts.map((p) => p[1]))) / 2;
    expect(afterAmp).toBeGreaterThanOrEqual(origAmp * 0.95);
  });

  it('never bridges across an erased gap on collinear points when a boundary run is a singleton', () => {
    const stroke: InkStroke = {
      id: 's-collinear',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#111827',
      width: 2.2,
      points: [
        [0.1, 0.5, 0.5],
        [0.3, 0.5, 0.5],
        [0.5, 0.5, 0.5],
        [0.7, 0.5, 0.5],
        [0.9, 0.5, 0.5],
      ],
      createdAt: 1,
    };
    const res = eraseStrokeByPixel(stroke, 0.411, 0.5, 0.411, 0.5, 0.01, 0.01);
    expect(res).not.toBeNull();
    expect(res!).toHaveLength(2);
    for (const r of res!) {
      expect(strokeHitsSegment({ ...stroke, points: r }, 0.411, 0.5, 0.411, 0.5, 0.009, 0.009)).toBe(false);
    }
  });

  it('keeps sparse curved stroke rendered height intact adjacent to a trimmed endpoint', () => {
    const stroke: InkStroke = {
      id: 's-sparse-curve',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#111827',
      width: 2.2,
      points: [
        [0.1, 0.5, 0.5],
        [0.3, 0.5, 0.5],
        [0.5, 0.5, 0.5],
        [0.7, 0.3, 0.5],
        [0.9, 0.5, 0.5],
      ],
      createdAt: 1,
    };
    const nearestYAtX = (d: string, targetX: number): number => {
      let cx = 0;
      let cy = 0;
      let bestDist = Infinity;
      let bestY = 0;
      for (const m of d.matchAll(/([MQL])\s*([\d.]+)\s+([\d.]+)(?:\s+([\d.]+)\s+([\d.]+))?/g)) {
        const cmd = m[1];
        if (cmd === 'M' || cmd === 'L') {
          const x = Number(m[2]) / 1000;
          const y = Number(m[3]) / 1000;
          const dist = Math.abs(x - targetX);
          if (dist < bestDist) {
            bestDist = dist;
            bestY = y;
          }
          cx = x;
          cy = y;
        } else {
          const qx = Number(m[2]) / 1000;
          const qy = Number(m[3]) / 1000;
          const ex = Number(m[4]) / 1000;
          const ey = Number(m[5]) / 1000;
          for (let k = 1; k <= 32; k++) {
            const t = k / 32;
            const mt = 1 - t;
            const x = mt * mt * cx + 2 * mt * t * qx + t * t * ex;
            const y = mt * mt * cy + 2 * mt * t * qy + t * t * ey;
            const dist = Math.abs(x - targetX);
            if (dist < bestDist) {
              bestDist = dist;
              bestY = y;
            }
          }
          cx = ex;
          cy = ey;
        }
      }
      return bestY;
    };

    const origY = nearestYAtX(pointsToSvgPath(stroke.points, 1000, 1000), 0.5);
    const res = eraseStrokeByPixel(stroke, 0.9, 0.5, 0.9, 0.5, 0.02, 0.02);
    expect(res).not.toBeNull();
    expect(res!).toHaveLength(1);
    const trimmedY = nearestYAtX(pointsToSvgPath(res![0], 1000, 1000), 0.5);
    expect(Math.abs(trimmedY - origY)).toBeLessThan(0.005);
  });

  it('preserves sharp L-corners when pixel-erasing the far end of a straight arm', () => {
    const pts: Array<[number, number, number]> = [];
    for (let i = 0; i <= 40; i++) pts.push([0.1 + (0.4 * i) / 40, 0.5, 0.5]);
    for (let i = 1; i <= 40; i++) pts.push([0.5, 0.5 - (0.4 * i) / 40, 0.5]);
    const stroke: InkStroke = {
      id: 's-corner',
      docId: 'd1',
      pageIndex: 0,
      kind: 'pen',
      color: '#111827',
      width: 2.2,
      points: pts,
      createdAt: 1,
    };
    const res = eraseStrokeByPixel(stroke, 0.48, 0.1, 0.52, 0.12, 0.02, 0.02);
    expect(res).not.toBeNull();
    expect(res!).toHaveLength(1);
    const closest = Math.min(...res![0].map((p) => Math.hypot(p[0] - 0.5, p[1] - 0.5)));
    expect(closest).toBeLessThanOrEqual(0.02);
    const svg = pointsToSvgPath(res![0], 1000, 1000);
    // Midpoint near the corner stays tight (control point adjacent to (500,500) is within ~15px)
    const nums = [...svg.matchAll(/Q ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)/g)].map((m) => [
      Number(m[1]) / 1000,
      Number(m[2]) / 1000,
      Number(m[3]) / 1000,
      Number(m[4]) / 1000,
    ]);
    const cornerMidDist = Math.min(...nums.map((q) => Math.hypot(q[2] - 0.5, q[3] - 0.5)));
    expect(cornerMidDist).toBeLessThanOrEqual(0.02);
  });
});
