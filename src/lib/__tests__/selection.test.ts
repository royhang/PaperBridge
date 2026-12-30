import { describe, expect, it } from 'vitest';
import type { NoteRecord } from '../../db/db';
import {
  eraseNoteRectsByPixel,
  filterPageNotes,
  mergeVisualSelectionRects,
  noteHitsPoint,
  noteHitsSegment,
  noteLayer,
  resolveSelectionTarget,
  type ClientBox,
} from '../selection';

function box(left: number, top: number, width: number, height: number): ClientBox {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

describe('PDF selection & dual-layer highlight helpers', () => {
  it('resolves text selections on original pages', () => {
    const orig = [box(100, 50, 400, 600)];
    const trans = [box(520, 50, 400, 600)];
    const res = resolveSelectionTarget(
      [
        { left: 140, top: 110, width: 100, height: 18 },
        { left: 240, top: 110, width: 80, height: 18 },
      ],
      orig,
      trans,
    );
    expect(res).not.toBeNull();
    expect(res!.layer).toBe('original');
    expect(res!.pageIndex).toBe(0);
    expect(res!.multiPage).toBe(false);
    expect(res!.rects).toHaveLength(1);
    expect(res!.rects[0].x).toBeCloseTo(0.1);
    expect(res!.rects[0].w).toBeCloseTo(0.45);
  });

  it('resolves text selections on translated pages in dual mode and translated-only mode', () => {
    const origDual = [box(100, 50, 400, 600)];
    const transDual = [box(520, 50, 400, 600)];
    const dualRes = resolveSelectionTarget([{ left: 560, top: 200, width: 160, height: 24 }], origDual, transDual);
    expect(dualRes).toMatchObject({ pageIndex: 0, layer: 'translated', multiPage: false });
    expect(dualRes!.rects[0].x).toBeCloseTo(0.1);
    expect(dualRes!.rects[0].y).toBeCloseTo(0.25);

    // Translated-only mode: original page refs are null
    const transOnlyRes = resolveSelectionTarget(
      [{ left: 140, top: 200, width: 200, height: 24 }],
      [null, null],
      [box(100, 50, 400, 600), box(100, 670, 400, 600)],
    );
    expect(transOnlyRes).toMatchObject({ pageIndex: 0, layer: 'translated', multiPage: false });
  });

  it('marks selections spanning pages or original/translated columns as multiPage', () => {
    const orig = [box(100, 50, 400, 600)];
    const trans = [box(520, 50, 400, 600)];
    const res = resolveSelectionTarget(
      [
        { left: 540, top: 100, width: 120, height: 18 },
        { left: 540, top: 130, width: 120, height: 18 },
        { left: 150, top: 100, width: 120, height: 18 },
      ],
      orig,
      trans,
    );
    expect(res).toMatchObject({ pageIndex: 0, layer: 'translated', multiPage: true });
  });

  it('counts only one column of a cross-page selection when the other column is left out', () => {
    const orig = [box(100, 50, 400, 600), box(100, 670, 400, 600)];
    const rects = [
      { left: 140, top: 600, width: 300, height: 18 },
      { left: 540, top: 100, width: 300, height: 18 },
      { left: 540, top: 130, width: 300, height: 18 },
      { left: 140, top: 700, width: 200, height: 18 },
      { left: 140, top: 730, width: 200, height: 18 },
    ];
    const res = resolveSelectionTarget(rects, orig, []);
    expect(res).toMatchObject({ pageIndex: 1, layer: 'original', multiPage: true, bounds: { left: 140, top: 600, right: 440, bottom: 748 } });
  });

  it('ignores oversized full-page artifacts before computing winning page, multiPage, and popup bounds', () => {
    const orig = [box(100, 50, 400, 600), box(100, 670, 400, 600)];
    const rects = [
      { left: 110, top: 55, width: 380, height: 590 }, // oversized page overlay artifact on page 0
      { left: 140, top: 700, width: 200, height: 18 },
      { left: 140, top: 730, width: 180, height: 18 },
    ];
    const res = resolveSelectionTarget(rects, orig, []);
    expect(res).toMatchObject({
      pageIndex: 1,
      layer: 'original',
      multiPage: false,
      bounds: { left: 140, top: 700, right: 340, bottom: 748 },
    });
  });

  it('returns null when rects fall outside all page boxes', () => {
    const res = resolveSelectionTarget([{ left: 10, top: 10, width: 50, height: 16 }], [box(100, 50, 400, 600)], [null]);
    expect(res).toBeNull();
  });

  it('separates original (including legacy undefined) and translated highlight notes', () => {
    const base = { docId: 'd1', pageIndex: 1, rects: [], quote: 'q', color: 'yellow' as const, comment: '', createdAt: 1 };
    const notes: NoteRecord[] = [
      { ...base, id: 'legacy' },
      { ...base, id: 'orig', layer: 'original' },
      { ...base, id: 'trans', layer: 'translated' },
      { ...base, id: 'other-page', pageIndex: 2, layer: 'translated' },
    ];
    expect(noteLayer(notes[0])).toBe('original');
    expect(noteLayer(notes[2])).toBe('translated');
    expect(filterPageNotes(notes, 1, 'original')?.map((n) => n.id)).toEqual(['legacy', 'orig']);
    expect(filterPageNotes(notes, 1, 'translated')?.map((n) => n.id)).toEqual(['trans']);
  });

  it('merges fragmented Chinese + math spans, sub/sup offsets, and missing glyph gaps into one band per line', () => {
    const pageW = 600;
    const pageH = 800;
    const bands = mergeVisualSelectionRects(
      [
        { left: 48, top: 100, width: 42, height: 16 }, // 闭而非开
        { left: 86, top: 99, width: 38, height: 18 }, // slightly overlapping CJK span
        { left: 132, top: 106, width: 8, height: 11 }, // subscript _4
        { left: 142, top: 96, width: 10, height: 11 }, // superscript ^o
        { left: 196, top: 100, width: 64, height: 16 }, // gap from missing math glyph bridged
      ],
      pageW,
      pageH,
    );
    expect(bands).toHaveLength(1);
    expect(bands[0].x).toBeCloseTo(48 / pageW, 5);
    expect(bands[0].w).toBeCloseTo((260 - 48) / pageW, 5);
    expect(bands[0].y).toBeCloseTo(96 / pageH, 5);
    expect(bands[0].h).toBeCloseTo((117 - 96) / pageH, 5);
  });

  it('trims vertically overlapping consecutive line bands at their midpoint', () => {
    const pageW = 500;
    const pageH = 500;
    const bands = mergeVisualSelectionRects(
      [
        { left: 50, top: 100, width: 300, height: 22 }, // y: 100..122
        { left: 50, top: 118, width: 300, height: 22 }, // y: 118..140 -> overlap 118..122 (mid = 120)
      ],
      pageW,
      pageH,
    );
    expect(bands).toHaveLength(2);
    expect((bands[0].y + bands[0].h) * pageH).toBeCloseTo(120, 4);
    expect(bands[1].y * pageH).toBeCloseTo(120, 4);
  });

  it('filters out oversized endOfContent sentinel rects', () => {
    const pageW = 600;
    const pageH = 800;
    const bands = mergeVisualSelectionRects(
      [
        { left: 0, top: 0, width: 590, height: 780 }, // full-page sentinel
        { left: 60, top: 120, width: 120, height: 18 },
      ],
      pageW,
      pageH,
    );
    expect(bands).toHaveLength(1);
    expect(bands[0].x).toBeCloseTo(60 / pageW, 5);
    expect(bands[0].w).toBeCloseTo(120 / pageW, 5);
  });

  it('preserves center column gutter in 2-column layouts while bridging intra-column gaps', () => {
    const pageW = 600;
    const pageH = 800;
    const bands = mergeVisualSelectionRects(
      [
        // Line 1: left column (with small formula gap) + right column
        { left: 40, top: 100, width: 80, height: 16 },
        { left: 170, top: 100, width: 100, height: 16 }, // x1 = 270 <= 0.53*600 (318)
        { left: 320, top: 100, width: 220, height: 16 }, // x0 = 320 >= 0.47*600 (282)
        // Line 2: left column + right column
        { left: 40, top: 132, width: 230, height: 16 },
        { left: 320, top: 132, width: 220, height: 16 },
      ],
      pageW,
      pageH,
    );
    expect(bands).toHaveLength(4);
    expect(bands[0].x * pageW).toBeCloseTo(40, 4);
    expect((bands[0].x + bands[0].w) * pageW).toBeCloseTo(270, 4);
    expect(bands[1].x * pageW).toBeCloseTo(320, 4);
    expect((bands[1].x + bands[1].w) * pageW).toBeCloseTo(540, 4);
  });

  it('keeps 4-row inline matrix bands distinct without inflating text or bridging across the matrix', () => {
    const pageW = 600;
    const pageH = 800;
    // Asymmetric 4-row matrix where row 3 shares baseline with prose, plus tall parentheses
    const bands = mergeVisualSelectionRects(
      [
        { left: 60, top: 300, width: 220, height: 18 }, // left prose: 五、... A =
        { left: 290, top: 260, width: 80, height: 16 }, // row 1
        { left: 290, top: 280, width: 80, height: 16 }, // row 2
        { left: 290, top: 300, width: 80, height: 16 }, // row 3
        { left: 290, top: 320, width: 80, height: 16 }, // row 4
        { left: 282, top: 256, width: 10, height: 84 }, // tall left paren (should not merge into prose!)
        { left: 372, top: 256, width: 10, height: 84 }, // tall right paren
        { left: 386, top: 300, width: 110, height: 18 }, // right prose: 的完全 QR 分解.
      ],
      pageW,
      pageH,
    );
    // All text/row bands stay tight vertically (no giant 84px band inflating prose or chopping rows)
    const proseBand = bands.find((b) => Math.abs(b.x * pageW - 60) < 2);
    expect(proseBand).toBeDefined();
    expect(proseBand!.h * pageH).toBeLessThanOrEqual(22);
    // No wide merged box spanning both delimiters and matrix rows
    expect(bands.some((b) => b.w * pageW >= 90 && b.h * pageH > 40)).toBe(false);
    // All 4 matrix rows keep readable height (row 4 not chopped to 6px)
    const row4 = bands.find((b) => Math.abs(b.y * pageH - 320) < 2 && b.w * pageW >= 70);
    expect(row4).toBeDefined();
    expect(row4!.h * pageH).toBeGreaterThanOrEqual(14);

    // Symmetric 4-row matrix (2 rows above + 2 rows below prose baseline) does NOT bridge prose through matrix gap
    const symBands = mergeVisualSelectionRects(
      [
        { left: 60, top: 300, width: 200, height: 18 }, // left prose: 五、... A =
        { left: 290, top: 266, width: 80, height: 16 }, // row 1
        { left: 290, top: 286, width: 80, height: 16 }, // row 2
        { left: 290, top: 314, width: 80, height: 16 }, // row 3
        { left: 290, top: 334, width: 80, height: 16 }, // row 4
        { left: 400, top: 300, width: 110, height: 18 }, // right prose: 的完全 QR 分解.
      ],
      pageW,
      pageH,
    );
    const symLeft = symBands.find((b) => Math.abs(b.x * pageW - 60) < 2);
    const symRight = symBands.find((b) => Math.abs(b.x * pageW - 400) < 2);
    expect(symLeft).toBeDefined();
    expect(symRight).toBeDefined();
    expect((symLeft!.x + symLeft!.w) * pageW).toBeLessThanOrEqual(280);
  });

  it('does not let tall delimiter glyphs merge into normal 18px text bands', () => {
    const pageW = 600;
    const pageH = 800;
    const bands = mergeVisualSelectionRects(
      [
        { left: 100, top: 200, width: 120, height: 18 },
        { left: 224, top: 173, width: 10, height: 72 },
      ],
      pageW,
      pageH,
    );
    expect(bands).toHaveLength(2);
    expect(bands.some((b) => Math.abs(b.h * pageH - 18) < 1)).toBe(true);
  });

  it('excludes tall brackets even on small 2-row matrix selections without chopping row 2', () => {
    const pageW = 600;
    const pageH = 800;
    const bands = mergeVisualSelectionRects(
      [
        { left: 200, top: 200, width: 60, height: 16 }, // row 1
        { left: 200, top: 222, width: 60, height: 16 }, // row 2
        { left: 190, top: 194, width: 8, height: 54 }, // tall left bracket
        { left: 262, top: 194, width: 8, height: 54 }, // tall right bracket
      ],
      pageW,
      pageH,
    );
    const row2 = bands.find((b) => Math.abs(b.y * pageH - 222) < 1 && b.w * pageW >= 55);
    expect(row2).toBeDefined();
    expect(row2!.h * pageH).toBeCloseTo(16, 1);
    expect(bands.some((b) => b.w * pageW >= 70 && b.h * pageH > 30)).toBe(false);
  });

  it('merges raised superscript (14px next to 20px body) into one band without clipping body text', () => {
    const pageW = 1000;
    const pageH = 1000;
    const bands = mergeVisualSelectionRects(
      [
        { left: 100, top: 200, width: 60, height: 20 },
        { left: 165, top: 193, width: 30, height: 14 },
        { left: 205, top: 200, width: 120, height: 20 },
      ],
      pageW,
      pageH,
    );
    expect(bands).toHaveLength(1);
    expect(bands[0].x * pageW).toBeCloseTo(100, 3);
    expect((bands[0].x + bands[0].w) * pageW).toBeCloseTo(325, 3);
    expect(bands[0].y * pageH).toBeCloseTo(193, 3);
    expect((bands[0].y + bands[0].h) * pageH).toBeCloseTo(220, 3);
  });

  it('supports highlight hit-testing and pixel erasing (trim, split, full erase, diagonal)', () => {
    const rect = { x: 0.2, y: 0.4, w: 0.6, h: 0.05 };
    const note = { rects: [rect] };

    expect(noteHitsPoint(note, 0.5, 0.425)).toBe(true);
    expect(noteHitsPoint(note, 0.1, 0.425)).toBe(false);
    expect(noteHitsSegment(note, 0.1, 0.3, 0.9, 0.5, 0.01, 0.01)).toBe(true);
    expect(noteHitsSegment(note, 0.1, 0.1, 0.9, 0.1, 0.01, 0.01)).toBe(false);

    // Untouched returns null
    expect(eraseNoteRectsByPixel([rect], 0.1, 0.1, 0.9, 0.1, 0.02, 0.02)).toBeNull();

    // Trim left
    const trimmedLeft = eraseNoteRectsByPixel([rect], 0.2, 0.425, 0.3, 0.425, 0.02, 0.02);
    expect(trimmedLeft).toHaveLength(1);
    expect(trimmedLeft![0].x).toBeCloseTo(0.32, 4);

    // Trim right
    const trimmedRight = eraseNoteRectsByPixel([rect], 0.7, 0.425, 0.8, 0.425, 0.02, 0.02);
    expect(trimmedRight).toHaveLength(1);
    expect(trimmedRight![0].x + trimmedRight![0].w).toBeCloseTo(0.68, 4);

    // Split middle into 2 pieces
    const split = eraseNoteRectsByPixel([rect], 0.5, 0.4, 0.5, 0.45, 0.03, 0.01);
    expect(split).toHaveLength(2);
    expect(split![0].x + split![0].w).toBeCloseTo(0.47, 4);
    expect(split![1].x).toBeCloseTo(0.53, 4);

    // Full erase returns []
    const full = eraseNoteRectsByPixel([rect], 0.1, 0.425, 0.9, 0.425, 0.02, 0.02);
    expect(full).toEqual([]);

    // Diagonal swipe only cuts X range where brush intersects row's Y band
    const diag = eraseNoteRectsByPixel([rect], 0.0, 0.0, 1.0, 1.0, 0.01, 0.01);
    expect(diag).toHaveLength(2);
    expect(diag![0].x + diag![0].w).toBeLessThan(0.42);
    expect(diag![1].x).toBeGreaterThan(0.43);
  });
});
