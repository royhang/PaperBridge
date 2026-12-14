import { PDFDict, PDFDocument, PDFHexString, PDFName } from 'pdf-lib';
import type { PDFPage } from 'pdf-lib';
import type { HighlightColor, InkStroke, NoteRecord, NRect } from '../db/db';
import { renderStrokeWidth } from '../lib/ink';

export interface PdfAnnotationOptions {
  includeHighlights?: boolean;
  includeInk?: boolean;
  includeComments?: boolean;
}

const HL_RGB: Record<HighlightColor, readonly [number, number, number]> = {
  yellow: [1.0, 0.9, 0.25],
  green: [0.45, 0.9, 0.55],
  blue: [0.42, 0.72, 1.0],
  pink: [1.0, 0.55, 0.76],
  purple: [0.76, 0.56, 1.0],
};

const fmt = (n: number) => (Math.abs(n) < 1e-6 ? '0' : Number(n.toFixed(4)).toString());

function hexToRgb(hex: string): readonly [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex ?? '').trim());
  if (!m) return [0.88, 0.11, 0.28];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** Visible box of a PDF page (CropBox intersected with MediaBox, falling back to MediaBox). */
export function visiblePageBox(page: PDFPage): {
  left: number;
  bottom: number;
  right: number;
  top: number;
  width: number;
  height: number;
} {
  const m = page.getMediaBox();
  const c = page.getCropBox();
  const left = Math.max(m.x, c.x);
  const bottom = Math.max(m.y, c.y);
  const right = Math.min(m.x + m.width, c.x + c.width);
  const top = Math.min(m.y + m.height, c.y + c.height);
  if (right > left && top > bottom) {
    return { left, bottom, right, top, width: right - left, height: top - bottom };
  }
  return { left: m.x, bottom: m.y, right: m.x + m.width, top: m.y + m.height, width: m.width, height: m.height };
}

/**
 * Map a normalized top-left UI coordinate `[0..1, 0..1]` into PDF page user space,
 * matching pdf.js `page.getViewport({ scale: 1 })` across all 4 `/Rotate` orientations.
 */
export function normalizedToPdfPoint(page: PDFPage, nx: number, ny: number): [number, number] {
  const { left, bottom, right, top, width, height } = visiblePageBox(page);
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  switch (rot) {
    case 90:
      return [left + ny * width, bottom + nx * height];
    case 180:
      return [right - nx * width, bottom + ny * height];
    case 270:
      return [right - ny * width, top - nx * height];
    default:
      return [left + nx * width, top - ny * height];
  }
}

/** Map a normalized top-left UI rect into a bottom-left PDF user-space bounding box. */
export function normalizedRectToPdfBox(page: PDFPage, r: NRect): { x: number; y: number; w: number; h: number } {
  const [x1, y1] = normalizedToPdfPoint(page, r.x, r.y);
  const [x2, y2] = normalizedToPdfPoint(page, r.x + r.w, r.y + r.h);
  const minX = Math.min(x1, x2);
  const minY = Math.min(y1, y2);
  const maxX = Math.max(x1, x2);
  const maxY = Math.max(y1, y2);
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function ensureExtGStates(page: PDFPage) {
  const { context } = page.doc;
  const rawRes = page.node.lookup(PDFName.Resources);
  let res: PDFDict;
  if (rawRes instanceof PDFDict) {
    res = rawRes;
  } else {
    res = PDFDict.withContext(context);
    page.node.set(PDFName.Resources, res);
  }
  const rawExt = res.lookup(PDFName.of('ExtGState'));
  let ext: PDFDict;
  if (rawExt instanceof PDFDict) {
    ext = rawExt;
  } else {
    ext = PDFDict.withContext(context);
    res.set(PDFName.of('ExtGState'), ext);
  }
  if (!ext.has(PDFName.of('PBHL'))) {
    ext.set(
      PDFName.of('PBHL'),
      context.obj({ Type: 'ExtGState', ca: 0.35, CA: 0.35, BM: PDFName.of('Multiply') }),
    );
  }
  if (!ext.has(PDFName.of('PBINKHL'))) {
    ext.set(
      PDFName.of('PBINKHL'),
      context.obj({ Type: 'ExtGState', ca: 0.34, CA: 0.34, BM: PDFName.of('Multiply') }),
    );
  }
  if (!ext.has(PDFName.of('PBPEN'))) {
    ext.set(
      PDFName.of('PBPEN'),
      context.obj({ Type: 'ExtGState', ca: 1, CA: 1, BM: PDFName.of('Normal') }),
    );
  }
}

function strokePdfCommands(page: PDFPage, stroke: InkStroke): string {
  const pts = stroke.points.map(([nx, ny]) => normalizedToPdfPoint(page, nx, ny));
  if (!pts.length) return '';
  const [r, g, b] = hexToRgb(stroke.color);
  const width = renderStrokeWidth(stroke, 1);
  const ops: string[] = [`${fmt(r)} ${fmt(g)} ${fmt(b)} RG`, `${fmt(width)} w`, '1 J 1 j'];

  if (pts.length === 1) {
    const [x, y] = pts[0];
    ops.push(`${fmt(x)} ${fmt(y)} m`, `${fmt(x + 0.01)} ${fmt(y)} l`, 'S');
    return ops.join('\n');
  }
  if (pts.length === 2) {
    ops.push(`${fmt(pts[0][0])} ${fmt(pts[0][1])} m`, `${fmt(pts[1][0])} ${fmt(pts[1][1])} l`, 'S');
    return ops.join('\n');
  }

  // Exact midpoint quadratic Bézier converted to PDF cubic Bézier (matching pointsToSvgPath)
  let cx = pts[0][0];
  let cy = pts[0][1];
  ops.push(`${fmt(cx)} ${fmt(cy)} m`);
  for (let i = 1; i < pts.length - 1; i++) {
    const qx = pts[i][0];
    const qy = pts[i][1];
    const mx = (qx + pts[i + 1][0]) / 2;
    const my = (qy + pts[i + 1][1]) / 2;
    const c1x = cx + (2 / 3) * (qx - cx);
    const c1y = cy + (2 / 3) * (qy - cy);
    const c2x = mx + (2 / 3) * (qx - mx);
    const c2y = my + (2 / 3) * (qy - my);
    ops.push(`${fmt(c1x)} ${fmt(c1y)} ${fmt(c2x)} ${fmt(c2y)} ${fmt(mx)} ${fmt(my)} c`);
    cx = mx;
    cy = my;
  }
  const last = pts[pts.length - 1];
  ops.push(`${fmt(last[0])} ${fmt(last[1])} l`, 'S');
  return ops.join('\n');
}

/** Burn highlights and freehand ink strokes directly into a PDF page as crisp vector graphics. */
export function burnPageVectorAnnotations(
  page: PDFPage,
  notes: NoteRecord[],
  inks: InkStroke[],
  opts: Pick<PdfAnnotationOptions, 'includeHighlights' | 'includeInk'>,
): { highlights: number; inks: number } {
  const hlNotes = opts.includeHighlights ? notes.filter((n) => n.rects?.length > 0) : [];
  const inkList = opts.includeInk ? inks.filter((s) => s.points?.length > 0) : [];
  if (!hlNotes.length && !inkList.length) return { highlights: 0, inks: 0 };

  const { context } = page.doc;
  page.node.wrapContentStreams(
    context.register(context.stream('q\n')),
    context.register(context.stream('Q\n')),
  );
  ensureExtGStates(page);

  const out: string[] = ['q'];

  if (hlNotes.length) {
    out.push('/PBHL gs');
    for (const n of hlNotes) {
      const [r, g, b] = HL_RGB[n.color] ?? HL_RGB.yellow;
      out.push(`${fmt(r)} ${fmt(g)} ${fmt(b)} rg`);
      for (const rect of n.rects) {
        const box = normalizedRectToPdfBox(page, rect);
        if (box.w > 0 && box.h > 0) {
          out.push(`${fmt(box.x)} ${fmt(box.y)} ${fmt(box.w)} ${fmt(box.h)} re f`);
        }
      }
    }
  }

  const hlInks = inkList.filter((s) => s.kind === 'highlighter');
  const penInks = inkList.filter((s) => s.kind !== 'highlighter');
  if (hlInks.length) {
    out.push('/PBINKHL gs');
    for (const s of hlInks) {
      const cmd = strokePdfCommands(page, s);
      if (cmd) out.push(cmd);
    }
  }
  if (penInks.length) {
    out.push('/PBPEN gs');
    for (const s of penInks) {
      const cmd = strokePdfCommands(page, s);
      if (cmd) out.push(cmd);
    }
  }

  out.push('Q');
  page.node.addContentStream(context.register(context.flateStream(`${out.join('\n')}\n`)));
  return { highlights: hlNotes.length, inks: inkList.length };
}

/** Add standard PDF `/Text` sticky-note annotations for highlight notes that have user comments. */
export function addPageCommentAnnotations(
  page: PDFPage,
  notes: NoteRecord[],
  offset: readonly [number, number] = [0, 0],
  sourcePageForGeom?: PDFPage,
): number {
  const commented = notes.filter((n) => n.comment?.trim());
  if (!commented.length) return 0;

  const { context } = page.doc;
  const geom = sourcePageForGeom ?? page;
  const vb = visiblePageBox(geom);
  let count = 0;

  for (const n of commented) {
    const first = n.rects?.[0];
    const box = first
      ? normalizedRectToPdfBox(geom, first)
      : { x: vb.left + vb.width * 0.85, y: vb.top - vb.height * 0.15, w: 12, h: 12 };
    const ax = box.x + box.w + offset[0];
    const ay = box.y + box.h + offset[1];
    const rgb = HL_RGB[n.color] ?? HL_RGB.yellow;
    const content = n.quote?.trim()
      ? `${n.comment.trim()}\n\n—— 摘录：${n.quote.trim().slice(0, 240)}`
      : n.comment.trim();
    const annot = context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      P: page.ref,
      Rect: [ax, ay - 16, ax + 16, ay],
      Name: 'Comment',
      T: PDFHexString.fromText('PaperBridge'),
      Contents: PDFHexString.fromText(content),
      C: [rgb[0], rgb[1], rgb[2]],
      Open: false,
    });
    page.node.addAnnot(context.register(annot));
    count++;
  }
  return count;
}

/** Produce an annotated copy of the original PDF with selected highlights, ink strokes, and/or comments. */
export async function buildAnnotatedOriginalPdf(
  bytes: ArrayBuffer,
  notes: NoteRecord[],
  inks: InkStroke[],
  opts: PdfAnnotationOptions,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes.slice(0), { ignoreEncryption: true });
  const pages = doc.getPages();
  const notesByPage = new Map<number, NoteRecord[]>();
  const inksByPage = new Map<number, InkStroke[]>();

  for (const n of notes) {
    if (n.layer === 'translated') continue;
    const list = notesByPage.get(n.pageIndex) ?? [];
    list.push(n);
    notesByPage.set(n.pageIndex, list);
  }
  for (const s of inks) {
    if (s.layer === 'translated') continue;
    const list = inksByPage.get(s.pageIndex) ?? [];
    list.push(s);
    inksByPage.set(s.pageIndex, list);
  }

  for (let i = 0; i < pages.length; i++) {
    const pNotes = notesByPage.get(i) ?? [];
    const pInks = inksByPage.get(i) ?? [];
    if (!pNotes.length && !pInks.length) continue;
    burnPageVectorAnnotations(pages[i], pNotes, pInks, {
      includeHighlights: !!opts.includeHighlights,
      includeInk: !!opts.includeInk,
    });
    if (opts.includeComments) {
      addPageCommentAnnotations(pages[i], pNotes);
    }
  }

  return doc.save({ useObjectStreams: true });
}
