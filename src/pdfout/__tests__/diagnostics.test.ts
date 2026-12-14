import { describe, expect, it } from 'vitest';
import { summarizeDiagnostics } from '../diagnostics';
import type { PageDiag } from '../translatePdf';

describe('layout-preserving translation quality diagnostics', () => {
  it('separates intentional kept blocks from actionable quality issues and preserves full overflow text', () => {
    const diags: PageDiag[] = [
      {
        pageIndex: 1,
        regions: [],
        blocks: [
          {
            id: 'b-ok',
            kind: 'body',
            region: 'text',
            order: 2,
            status: 'drawn',
            box: { x0: 0, y0: 0, x1: 100, y1: 50 },
            limit: { x0: 0, y0: 0, x1: 100, y1: 50 },
            size: 10,
            ops: 10,
            owners: [''],
            source: 'Normal body paragraph.',
            translation: '正常排入的正文段落。',
          },
          {
            id: 'b-num',
            kind: 'cell',
            region: 'table',
            order: 1,
            status: 'numbers',
            reason: 'dropped 98.4%',
            box: { x0: 0, y0: 50, x1: 100, y1: 80 },
            limit: { x0: 0, y0: 50, x1: 100, y1: 80 },
            size: 8,
            ops: 4,
            owners: [''],
            source: 'Accuracy reached 98.4%.',
            translation: '准确率很高。',
          },
        ],
      },
      {
        pageIndex: 0,
        regions: [],
        blocks: [
          {
            id: 'b-ref',
            kind: 'reference',
            region: 'text',
            order: 1,
            status: 'kept',
            reason: 'reference list kept in original',
            box: { x0: 0, y0: 0, x1: 100, y1: 20 },
            limit: { x0: 0, y0: 0, x1: 100, y1: 20 },
            size: 9,
            ops: 5,
            owners: [''],
            source: '[1] Vaswani et al., 2017.',
          },
          {
            id: 'b-over',
            kind: 'body',
            region: 'text',
            order: 2,
            status: 'overflow',
            reason: 'does not fit even at 6.5pt',
            box: { x0: 0, y0: 30, x1: 100, y1: 60 },
            limit: { x0: 0, y0: 30, x1: 100, y1: 60 },
            size: 9,
            ops: 20,
            owners: [''],
            source: 'Dense abstract text.',
            translation: '这是一段字数较多的完整未排入译文，方便用户在质量中心直接阅读并精简。',
          },
          {
            id: 'b-ph',
            kind: 'body',
            region: 'text',
            order: 3,
            status: 'placeholder',
            reason: 'missing {v0}',
            box: { x0: 0, y0: 70, x1: 100, y1: 90 },
            limit: { x0: 0, y0: 70, x1: 100, y1: 90 },
            size: 10,
            ops: 8,
            owners: [''],
            source: 'We compute {v0}.',
            translation: '我们计算该值。',
          },
        ],
      },
    ];

    const s = summarizeDiagnostics(diags);
    expect(s.pagesAnalyzed).toBe(2);
    expect(s.drawn).toBe(1);
    expect(s.intentionalKept).toBe(1); // reference kept block is NOT reported as an issue
    expect(s.issueCount).toBe(3);
    expect(s.retryableCount).toBe(2);
    expect(s.byStatus).toEqual({
      overflow: 1,
      placeholder: 1,
      numbers: 1,
      short: 0,
      empty: 0,
      identical: 0,
    });
    // Sorted by pageIndex asc (page 0 before page 1) then order asc
    expect(s.issues.map((i) => i.paraId)).toEqual(['0-2', '0-3', '1-1']);
    expect(s.issues[0].translation).toContain('完整未排入译文');
  });
});
