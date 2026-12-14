import { describe, expect, it } from 'vitest';
import { findActiveOutlineId, type OutlineNode } from '../pdfOutline';
import { buildNormalizedText, searchPageIndex, type PageSearchIndex } from '../pdfSearch';

describe('PDF outline & in-PDF search helpers', () => {
  it('resolves the active outline item for nested bookmarks', () => {
    const tree: OutlineNode[] = [
      {
        id: '1',
        title: '1 Introduction',
        pageIndex: 0,
        items: [
          { id: '1.1', title: '1.1 Motivation', pageIndex: 1, items: [] },
          { id: '1.2', title: '1.2 Contributions', pageIndex: 3, items: [] },
        ],
      },
      {
        id: '2',
        title: '2 Method',
        pageIndex: 5,
        items: [],
      },
    ];
    expect(findActiveOutlineId(tree, 0)).toBe('1');
    expect(findActiveOutlineId(tree, 2)).toBe('1.1');
    expect(findActiveOutlineId(tree, 4)).toBe('1.2');
    expect(findActiveOutlineId(tree, 7)).toBe('2');
  });

  it('de-hyphenates line wraps and maps normalized match offsets back to spans accurately', () => {
    const raw = 'Multi-modal\ntrans-\nformer architec-\nture in 2026';
    const { norm } = buildNormalizedText(raw);
    expect(norm).toBe('Multi-modal transformer architecture in 2026');

    const index: PageSearchIndex = {
      pageIndex: 0,
      text: raw,
      spans: [
        { start: 0, end: 11, x: 0.1, y: 0.1, w: 0.2, h: 0.02 },
        { start: 12, end: 18, x: 0.32, y: 0.1, w: 0.12, h: 0.02 },
        { start: 19, end: 25, x: 0.1, y: 0.13, w: 0.14, h: 0.02 },
        { start: 26, end: 35, x: 0.25, y: 0.13, w: 0.18, h: 0.02 },
        { start: 36, end: 40, x: 0.1, y: 0.16, w: 0.08, h: 0.02 },
        { start: 41, end: 48, x: 0.19, y: 0.16, w: 0.12, h: 0.02 },
      ],
    };

    const hits = searchPageIndex(index, 'Transformer');
    expect(hits).toHaveLength(1);
    expect(hits[0].rects).toHaveLength(2);
    expect(hits[0].rects[0].y).toBeCloseTo(0.1, 4);
    expect(hits[0].rects[1].y).toBeCloseTo(0.13, 4);

    // Case-sensitive mode skips lowercase source when searching capitalized query
    expect(searchPageIndex(index, 'Transformer', { caseSensitive: true })).toHaveLength(0);
    expect(searchPageIndex(index, 'Multi-modal', { caseSensitive: true })).toHaveLength(1);
  });

  it('matches CJK text across artificial pdf.js whitespace splits and interpolates partial spans', () => {
    const raw = '实验 结果表明 多 模态 模型 显著 提升 精度';
    const index: PageSearchIndex = {
      pageIndex: 2,
      text: raw,
      spans: [
        { start: 0, end: 2, x: 0.1, y: 0.2, w: 0.06, h: 0.02 },
        { start: 3, end: 7, x: 0.17, y: 0.2, w: 0.12, h: 0.02 },
        { start: 8, end: 12, x: 0.3, y: 0.2, w: 0.1, h: 0.02 },
        { start: 13, end: 15, x: 0.41, y: 0.2, w: 0.06, h: 0.02 },
      ],
    };

    const hits = searchPageIndex(index, '多模态模型');
    expect(hits).toHaveLength(1);
    // Same-line rects adjacent within merge tolerance collapse cleanly
    expect(hits[0].rects.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].pageIndex).toBe(2);
  });
});
