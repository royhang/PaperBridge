// @vitest-environment node
import { resolve, sep } from 'node:path';
import { degrees, PDFDocument, PDFDict, PDFName } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import type { InkStroke, NoteRecord } from '../../db/db';
import {
  addPageCommentAnnotations,
  buildAnnotatedOriginalPdf,
  burnPageVectorAnnotations,
  normalizedToPdfPoint,
} from '../annotations';
import { assembleInterleaved, assembleSideBySide, sideBySideGeometry } from '../assemble';

const standardFontDataUrl = resolve('node_modules/pdfjs-dist/standard_fonts') + sep;

async function withPdf(bytes: Uint8Array, fn: (pdf: Awaited<ReturnType<typeof getDocument>['promise']>) => Promise<void>) {
  const task = getDocument({ data: bytes.slice(), standardFontDataUrl });
  try {
    await fn(await task.promise);
  } finally {
    await task.destroy();
  }
}

describe('PDF export with burned-in highlights, ink strokes, and comments', () => {
  it('maps normalized top-left coordinates to pdf.js viewport coordinates across 0/90/180/270 rotations and CropBox', async () => {
    const doc = await PDFDocument.create();
    for (const angle of [0, 90, 180, 270]) {
      const page = doc.addPage([200, 160]);
      page.setMediaBox(-20, 10, 200, 160);
      page.setCropBox(-10, 20, 160, 135);
      page.setRotation(degrees(angle));
    }
    const bytes = await doc.save();

    await withPdf(bytes, async (pdf) => {
      const reloaded = await PDFDocument.load(bytes);
      for (let i = 0; i < 4; i++) {
        const pdfPage = await pdf.getPage(i + 1);
        const vp = pdfPage.getViewport({ scale: 1 });
        const libPage = reloaded.getPage(i);
        const [px, py] = normalizedToPdfPoint(libPage, 0.25, 0.4);
        const [vx, vy] = vp.convertToViewportPoint(px, py) as [number, number];
        expect(vx / vp.width).toBeCloseTo(0.25, 4);
        expect(vy / vp.height).toBeCloseTo(0.4, 4);
      }
    });
  });

  it('burns highlights, pen/highlighter ink strokes, and UTF-16 comments into original PDF cleanly', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 600]);
    page.drawText('Sample PDF content for annotation export', { x: 40, y: 500, size: 12 });
    const bytes = await doc.save();

    const notes: NoteRecord[] = [
      {
        id: 'n1',
        docId: 'd1',
        pageIndex: 0,
        layer: 'original',
        rects: [{ x: 0.1, y: 0.15, w: 0.4, h: 0.03 }],
        quote: 'Sample PDF content',
        color: 'yellow',
        comment: '核心公式批注',
        createdAt: 1,
      },
      {
        id: 'n-trans-ignored',
        docId: 'd1',
        pageIndex: 0,
        layer: 'translated',
        rects: [{ x: 0.1, y: 0.3, w: 0.3, h: 0.03 }],
        quote: '译文批注不应该出现在纯原文导出里',
        color: 'blue',
        comment: '译文评论',
        createdAt: 2,
      },
    ];
    const inks: InkStroke[] = [
      {
        id: 'i1',
        docId: 'd1',
        pageIndex: 0,
        layer: 'original',
        kind: 'pen',
        color: '#e11d48',
        width: 2.2,
        points: [
          [0.1, 0.2, 0.5],
          [0.2, 0.22, 0.7],
          [0.3, 0.21, 0.6],
          [0.4, 0.24, 0.8],
        ],
        createdAt: 3,
      },
      {
        id: 'i2',
        docId: 'd1',
        pageIndex: 0,
        layer: 'original',
        kind: 'highlighter',
        color: '#facc15',
        width: 16,
        points: [[0.5, 0.5, 0.5]],
        createdAt: 4,
      },
    ];

    const out = await buildAnnotatedOriginalPdf(bytes.buffer as ArrayBuffer, notes, inks, {
      includeHighlights: true,
      includeInk: true,
      includeComments: true,
    });

    await withPdf(out, async (pdf) => {
      const p = await pdf.getPage(1);
      const text = (await p.getTextContent()).items.map((x) => ('str' in x ? x.str : '')).join('');
      expect(text).toContain('Sample PDF content');
      const annots = await p.getAnnotations();
      const textAnnots = annots.filter((a) => a.subtype === 'Text');
      expect(textAnnots).toHaveLength(1);
      expect(textAnnots[0].contentsObj.str).toContain('核心公式批注');
    });

    const checkExt = await PDFDocument.load(out);
    const res = checkExt.getPage(0).node.lookup(PDFName.Resources, PDFDict);
    expect(res.lookup(PDFName.of('ExtGState'), PDFDict).has(PDFName.of('PBHL'))).toBe(true);
  });

  it('keeps original and translated layer annotations separate in side-by-side and interleaved assemblies', async () => {
    const mk = async (label: string) => {
      const d = await PDFDocument.create();
      const p = d.addPage([200, 300]);
      p.drawText(label, { x: 20, y: 200, size: 11 });
      return d.save();
    };
    const origBytes = await mk('OrigPage');
    const transBytes = await mk('TransPage');

    const origNote: NoteRecord = {
      id: 'no',
      docId: 'd1',
      pageIndex: 0,
      layer: 'original',
      rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.04 }],
      quote: 'Orig quote',
      color: 'green',
      comment: '原文评论',
      createdAt: 1,
    };
    const transNote: NoteRecord = {
      id: 'nt',
      docId: 'd1',
      pageIndex: 0,
      layer: 'translated',
      rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.04 }],
      quote: '译文摘录',
      color: 'pink',
      comment: '译文评论',
      createdAt: 2,
    };

    // Interleaved (dual) mode
    {
      const o = await PDFDocument.load(origBytes);
      const t = await PDFDocument.load(transBytes);
      burnPageVectorAnnotations(o.getPage(0), [origNote], [], { includeHighlights: true });
      addPageCommentAnnotations(o.getPage(0), [origNote]);
      burnPageVectorAnnotations(t.getPage(0), [transNote], [], { includeHighlights: true });
      addPageCommentAnnotations(t.getPage(0), [transNote]);
      await t.flush();
      const dual = await assembleInterleaved(t, o, new Set([0]));
      const saved = await dual.save();
      await withPdf(saved, async (pdf) => {
        const a0 = (await (await pdf.getPage(1)).getAnnotations()).filter((a) => a.subtype === 'Text');
        const a1 = (await (await pdf.getPage(2)).getAnnotations()).filter((a) => a.subtype === 'Text');
        expect(a0[0].contentsObj.str).toContain('原文评论');
        expect(a1[0].contentsObj.str).toContain('译文评论');
      });
    }

    // Side-by-side mode: left comment has x < 200, right comment shifted by +200
    {
      const o = await PDFDocument.load(origBytes);
      const t = await PDFDocument.load(transBytes);
      burnPageVectorAnnotations(o.getPage(0), [origNote], [], { includeHighlights: true });
      burnPageVectorAnnotations(t.getPage(0), [transNote], [], { includeHighlights: true });
      await t.flush();
      const side = await assembleSideBySide(t, o, new Set([0]));
      const geom = sideBySideGeometry(o.getPage(0));
      addPageCommentAnnotations(side.getPage(0), [origNote], [0, 0], o.getPage(0));
      addPageCommentAnnotations(side.getPage(0), [transNote], geom.offset, o.getPage(0));
      const saved = await side.save();
      await withPdf(saved, async (pdf) => {
        const annots = (await (await pdf.getPage(1)).getAnnotations()).filter((a) => a.subtype === 'Text');
        expect(annots).toHaveLength(2);
        expect(annots[0].contentsObj.str).toContain('原文评论');
        expect(annots[1].contentsObj.str).toContain('译文评论');
        expect(annots[1].rect[0]).toBeCloseTo(annots[0].rect[0] + 200, 2);
      });
    }
  });
});
