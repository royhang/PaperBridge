import { describe, expect, it } from 'vitest';
import { orderPdfTextSpans, type PdfTextSpanBox } from '../pdfTextOrder';

function span(index: number, leftPct: number, topPct: number, widthPct: number, heightPct = 2.2, isRotated = false): PdfTextSpanBox {
  return {
    index,
    leftPct,
    topPct,
    rightPct: leftPct + widthPct,
    heightPct,
    isRotated,
  };
}

describe('orderPdfTextSpans', () => {
  it('reorders out-of-order LaTeX Chinese + math + sub/sup spans into visual left-to-right lines', () => {
    const items: PdfTextSpanBox[] = [
      // Line 2 emitted before part of Line 1
      span(0, 10, 20, 30),
      // Line 1: CJK text, then punctuation, then backtracked math symbol + subscript + superscript
      span(1, 10, 10, 18), // 闭而非开
      span(2, 42, 10, 12), // 集合
      span(3, 30, 10.7, 3, 1.3), // subscript _1
      span(4, 34, 9.6, 4, 1.3), // superscript ^o
      span(5, 28, 10, 2, 2.2), // C
    ];
    const lines = orderPdfTextSpans(items);
    expect(lines).toEqual([[1, 5, 3, 4, 2], [0]]);
  });

  it('orders 2-column academic papers as full-width title -> left col -> right col -> full-width footer', () => {
    const items: PdfTextSpanBox[] = [
      // Full-width title (crosses 42..58)
      span(0, 20, 5, 60, 4),
      // Right column emitted before left column (6 items, 3+ lines)
      span(1, 54, 15, 18),
      span(2, 74, 15, 18),
      span(3, 54, 20, 18),
      span(4, 74, 20, 18),
      span(5, 54, 25, 18),
      span(6, 74, 25, 18),
      // Left column (6 items, 3+ lines)
      span(7, 8, 15, 18),
      span(8, 28, 15, 18),
      span(9, 8, 20, 18),
      span(10, 28, 20, 18),
      span(11, 8, 25, 18),
      span(12, 28, 25, 18),
      // Full-width footer
      span(13, 30, 90, 40, 2),
    ];
    const lines = orderPdfTextSpans(items);
    expect(lines).toEqual([
      [0],
      [7, 8],
      [9, 10],
      [11, 12],
      [1, 2],
      [3, 4],
      [5, 6],
      [13],
    ]);
  });

  it('moves rotated vertical margin stamps (e.g. arXiv sidebar) to the end', () => {
    const items: PdfTextSpanBox[] = [
      span(0, 1, 20, 2, 60, true), // vertical arXiv stamp
      span(1, 10, 10, 20),
      span(2, 35, 10, 20),
      span(3, 10, 20, 40),
      span(4, 10, 30, 40),
    ];
    const lines = orderPdfTextSpans(items);
    expect(lines).toEqual([[1, 2], [3], [4], [0]]);
  });

  it('preserves original order untouched for vertical-writing / heavily rotated pages (>25% rotated)', () => {
    const items: PdfTextSpanBox[] = [
      span(0, 80, 10, 3, 20, true),
      span(1, 60, 10, 3, 20, true),
      span(2, 40, 10, 3, 20, true),
      span(3, 20, 10, 20, 2, false),
    ];
    const lines = orderPdfTextSpans(items);
    expect(lines).toEqual([[0, 1, 2, 3]]);
  });

  it('folds 4-row inline matrix into host sentence in true left-to-right reading order', () => {
    // 五、（本题满分10分）用 MGS 法求矩阵 A = [4x3 matrix] 的完全 QR 分解.
    const items: PdfTextSpanBox[] = [
      span(0, 10, 40, 40, 2.2), // left host text: 五、... A =
      span(1, 52, 34, 16, 2.0), // matrix row 1 (above)
      span(2, 52, 37.5, 16, 2.0), // matrix row 2 (above)
      span(3, 52, 41, 16, 2.0), // matrix row 3 (near host)
      span(4, 52, 44.5, 16, 2.0), // matrix row 4 (below)
      span(5, 70, 40, 18, 2.2), // right host text: 的完全 QR 分解.
      // Full-width heading/barrier above & below on a single-column page
      span(6, 10, 20, 80, 2.2),
      span(7, 10, 60, 80, 2.2),
    ];
    const lines = orderPdfTextSpans(items);
    expect(lines[0]).toEqual([6]);
    expect(lines[1]).toEqual([0, 1, 2, 3, 4, 5]);
    expect(lines[2]).toEqual([7]);
  });

  it('folds inline 3-row matrix, stacked fraction, and trailing inline matrix', () => {
    // 3-row inline matrix
    const mat3: PdfTextSpanBox[] = [
      span(0, 12, 30, 28, 2.2),
      span(1, 42, 26.5, 14, 2.0),
      span(2, 42, 30, 14, 2.0),
      span(3, 42, 33.5, 14, 2.0),
      span(4, 58, 30, 20, 2.2),
    ];
    expect(orderPdfTextSpans(mat3)).toEqual([[0, 1, 2, 3, 4]]);

    // Inline stacked fraction
    const frac: PdfTextSpanBox[] = [
      span(0, 12, 30, 25, 2.2),
      span(1, 39, 27.5, 8, 1.8), // numerator
      span(2, 39, 32.5, 8, 1.8), // denominator
      span(3, 49, 30, 22, 2.2),
    ];
    expect(orderPdfTextSpans(frac)).toEqual([[0, 1, 2, 3]]);

    // Trailing inline matrix (both above & below rows present)
    const trailing: PdfTextSpanBox[] = [
      span(0, 12, 40, 35, 2.2),
      span(1, 50, 36.5, 14, 2.0),
      span(2, 50, 40, 14, 2.0),
      span(3, 50, 43.5, 14, 2.0),
    ];
    expect(orderPdfTextSpans(trailing)).toEqual([[0, 1, 2, 3]]);
  });

  it('never duplicates spans when folding tall-parenthesis 4-row inline matrices', () => {
    const items: PdfTextSpanBox[] = [
      span(0, 10, 37.5, 36.6, 2.25), // left prose
      span(1, 48.3, 32.5, 13.3, 2.0), // row 1
      span(2, 48.3, 35.0, 13.3, 2.0), // row 2
      span(3, 48.3, 37.5, 13.3, 2.0), // row 3
      span(4, 48.3, 40.0, 13.3, 2.0), // row 4
      span(5, 47.0, 32.0, 1.7, 10.5), // tall left paren
      span(6, 62.0, 32.0, 1.7, 10.5), // tall right paren
      span(7, 64.3, 37.5, 18.3, 2.25), // right prose
    ];
    const lines = orderPdfTextSpans(items);
    const flat = lines.flat();
    expect(flat).toHaveLength(8);
    expect([...flat].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // All spans folded into one sentence line starting with left prose and ending with right prose
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toBe(0);
    expect(lines[0][lines[0].length - 1]).toBe(7);
  });

  it('does not fold an ordinary narrow trailing prose line into the preceding line', () => {
    const items: PdfTextSpanBox[] = [
      span(0, 10, 12.5, 21.6, 2.0),
      span(1, 33.3, 12.5, 12.5, 2.0),
      span(2, 47.0, 12.5, 28.6, 2.0),
      span(3, 33.8, 15.25, 11.8, 2.0),
    ];
    expect(orderPdfTextSpans(items)).toEqual([[0, 1, 2], [3]]);
  });

  it('keeps raised superscripts (1.4% next to 2.0% body) on the same reading line', () => {
    const items: PdfTextSpanBox[] = [
      span(0, 10, 20.0, 6, 2.0), // base glyph x
      span(1, 16.5, 19.3, 3, 1.4), // superscript 2 raised by 0.7%
      span(2, 20.5, 20.0, 12, 2.0), // following text
    ];
    expect(orderPdfTextSpans(items)).toEqual([[0, 1, 2]]);

    // Slightly taller superscript (1.6% next to 2.0% body, top=19.2)
    const tallerSup: PdfTextSpanBox[] = [
      span(0, 10, 20.0, 6, 2.0),
      span(1, 16.5, 19.2, 3, 1.6),
      span(2, 20.5, 20.0, 12, 2.0),
    ];
    expect(orderPdfTextSpans(tallerSup)).toEqual([[0, 1, 2]]);
  });

  it('does not fold hanging-indent prose list items into a fake inline stack', () => {
    const items: PdfTextSpanBox[] = [
      span(0, 16, 20.0, 20, 2.0), // line 1
      span(1, 10, 23.2, 4, 2.0), // hanging bullet/marker
      span(2, 16, 23.2, 20, 2.0), // line 2
      span(3, 16, 26.4, 20, 2.0), // line 3
    ];
    expect(orderPdfTextSpans(items)).toEqual([[0], [1, 2], [3]]);

    // Wider 8% hanging marker next to 16%-wide prose lines
    const widerHanging: PdfTextSpanBox[] = [
      span(0, 16, 20.0, 16, 2.0),
      span(1, 6, 23.2, 8, 2.0),
      span(2, 16, 23.2, 16, 2.0),
      span(3, 16, 26.4, 16, 2.0),
    ];
    expect(orderPdfTextSpans(widerHanging)).toEqual([[0], [1, 2], [3]]);

    // With far right-aligned reference tag
    const withFarRight: PdfTextSpanBox[] = [
      span(0, 16, 20.0, 16, 2.0),
      span(1, 6, 23.2, 8, 2.0),
      span(2, 16, 23.2, 16, 2.0),
      span(3, 80, 23.2, 6, 2.0),
      span(4, 16, 26.4, 16, 2.0),
    ];
    expect(orderPdfTextSpans(withFarRight)).toEqual([[0], [1, 2, 3], [4]]);

    // With close right tag
    const withCloseRight: PdfTextSpanBox[] = [
      span(0, 16, 20.0, 16, 2.0),
      span(1, 6, 23.2, 8, 2.0),
      span(2, 16, 23.2, 16, 2.0),
      span(3, 35, 23.2, 6, 2.0),
      span(4, 16, 26.4, 16, 2.0),
    ];
    expect(orderPdfTextSpans(withCloseRight)).toEqual([[0], [1, 2, 3], [4]]);

    // 14%-wide hanging prefix + 16%-wide body + far right ref at x=80%
    const wideHangingWithFarRight: PdfTextSpanBox[] = [
      span(0, 16, 20.0, 16, 2.0),
      span(1, 0, 23.2, 14, 2.0),
      span(2, 16, 23.2, 16, 2.0),
      span(3, 80, 23.2, 6, 2.0),
      span(4, 16, 26.4, 16, 2.0),
    ];
    expect(orderPdfTextSpans(wideHangingWithFarRight)).toEqual([[0], [1, 2, 3], [4]]);

    // Undelimited right-aligned rows with distant left label must not fold
    const distantPrefix: PdfTextSpanBox[] = [
      span(0, 82, 20.0, 8, 2.0),
      span(1, 10, 23.2, 22, 2.0),
      span(2, 82, 23.2, 8, 2.0),
      span(3, 82, 26.4, 8, 2.0),
    ];
    expect(orderPdfTextSpans(distantPrefix)).toEqual([[0], [1, 2], [3]]);
  });
});
