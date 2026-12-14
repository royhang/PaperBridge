import type { NRect } from '../db/db';
import type { PDFDocumentProxy } from '../pdf/loader';
import { mergeRects } from './selection';

export interface PageSearchSpan {
  start: number;
  end: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PageSearchIndex {
  pageIndex: number;
  text: string;
  spans: PageSearchSpan[];
}

export interface PdfSearchMatch {
  id: string;
  pageIndex: number;
  matchIndexOnPage: number;
  rects: NRect[];
  snippet: string;
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Normalize extracted page text while preserving a character index mapping back to `raw`. */
export function buildNormalizedText(raw: string): { norm: string; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  let pendingSpaceAt = -1;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      if (chars.length > 0 && pendingSpaceAt < 0) pendingSpaceAt = i;
      continue;
    }

    // De-hyphenate wrapped English words: "trans-\nformer" -> "transformer"
    if (
      pendingSpaceAt >= 0 &&
      chars.length >= 2 &&
      chars[chars.length - 1] === '-' &&
      /[A-Za-z]/.test(chars[chars.length - 2]) &&
      /[a-z]/.test(ch)
    ) {
      chars.pop();
      map.pop();
      pendingSpaceAt = -1;
    } else if (pendingSpaceAt >= 0) {
      const prevChar = chars[chars.length - 1];
      // Do not keep artificial newline spaces inside continuous CJK text
      if (!(CJK_CHAR_RE.test(prevChar) && CJK_CHAR_RE.test(ch))) {
        chars.push(' ');
        map.push(pendingSpaceAt);
      }
      pendingSpaceAt = -1;
    }

    chars.push(ch);
    map.push(i);
  }

  return { norm: chars.join(''), map };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSearchPattern(query: string, caseSensitive: boolean): RegExp | null {
  const collapsed = query.trim().replace(/\s+/g, ' ');
  if (!collapsed) return null;

  const tokens = Array.from(collapsed);
  let pattern = '';
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    if (cur === ' ') {
      pattern += '\\s+';
      continue;
    }
    pattern += escapeRegExp(cur);
    const next = tokens[i + 1];
    if (next && next !== ' ' && CJK_CHAR_RE.test(cur) && CJK_CHAR_RE.test(next)) {
      pattern += '\\s*';
    }
  }
  return new RegExp(pattern, caseSensitive ? 'g' : 'gi');
}

/** Build a normalized viewport coordinate search index for one PDF page. */
export async function buildPageSearchIndex(pdf: PDFDocumentProxy, pageIndex: number): Promise<PageSearchIndex> {
  const page = await pdf.getPage(pageIndex + 1);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const spans: PageSearchSpan[] = [];
  let text = '';
  let prevEndedWithSpace = true;
  let prevWasCjk = false;

  for (const rawItem of tc.items) {
    if (!('str' in rawItem)) continue;
    const item = rawItem as {
      str: string;
      transform: number[];
      width: number;
      height: number;
      hasEOL?: boolean;
    };
    const str = item.str ?? '';
    if (!str) {
      if (item.hasEOL && !prevEndedWithSpace && text.length > 0) {
        text += '\n';
        prevEndedWithSpace = true;
      }
      continue;
    }

    const firstChar = str[0];
    const firstIsCjk = CJK_CHAR_RE.test(firstChar);
    if (!prevEndedWithSpace && !/^\s/.test(str) && !(prevWasCjk && firstIsCjk)) {
      text += ' ';
    }

    const start = text.length;
    text += str;
    const end = text.length;

    // Compute normalized 0..1 bounding box in top-left viewport space
    const tr = item.transform;
    const x = tr[4];
    const y = tr[5];
    const angle = Math.atan2(tr[1], tr[0]);
    const itemH = Math.max(Math.abs(item.height || 0), Math.hypot(tr[2], tr[3]) || 10);
    const itemW = Math.max(Math.abs(item.width || 0), 1);
    const dxW = itemW * Math.cos(angle);
    const dyW = itemW * Math.sin(angle);
    const dxH = -itemH * Math.sin(angle);
    const dyH = itemH * Math.cos(angle);
    const corners: [number, number][] = [
      [x, y - itemH * 0.2],
      [x + dxW, y + dyW - itemH * 0.2],
      [x + dxH, y + dyH],
      [x + dxW + dxH, y + dyW + dyH],
    ];
    const pts = corners.map(([cx, cy]) => vp.convertToViewportPoint(cx, cy) as [number, number]);
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const minX = Math.max(0, Math.min(...xs) / Math.max(1, vp.width));
    const maxX = Math.min(1, Math.max(...xs) / Math.max(1, vp.width));
    const minY = Math.max(0, Math.min(...ys) / Math.max(1, vp.height));
    const maxY = Math.min(1, Math.max(...ys) / Math.max(1, vp.height));
    spans.push({
      start,
      end,
      x: minX,
      y: minY,
      w: Math.max(0.002, maxX - minX),
      h: Math.max(0.004, maxY - minY),
    });

    if (item.hasEOL) {
      text += '\n';
      prevEndedWithSpace = true;
      prevWasCjk = false;
    } else {
      const lastChar = str[str.length - 1];
      prevEndedWithSpace = /\s/.test(lastChar);
      prevWasCjk = CJK_CHAR_RE.test(lastChar);
    }
  }

  return { pageIndex, text, spans };
}

function projectRangeToRects(index: PageSearchIndex, origStart: number, origEnd: number): NRect[] {
  const rects: NRect[] = [];
  for (const sp of index.spans) {
    if (sp.end <= origStart) continue;
    if (sp.start >= origEnd) break;
    const len = Math.max(1, sp.end - sp.start);
    const s = Math.max(0, origStart - sp.start);
    const e = Math.min(len, origEnd - sp.start);
    const f0 = s / len;
    const f1 = e / len;
    rects.push({
      x: sp.x + sp.w * f0,
      y: sp.y,
      w: Math.max(0.002, sp.w * (f1 - f0)),
      h: sp.h,
    });
  }
  return mergeRects(rects);
}

/** Find all keyword matches inside a single page's search index. */
export function searchPageIndex(
  index: PageSearchIndex,
  query: string,
  opts?: { caseSensitive?: boolean },
): PdfSearchMatch[] {
  const re = buildSearchPattern(query, !!opts?.caseSensitive);
  if (!re || !index.text) return [];

  const { norm, map } = buildNormalizedText(index.text);
  if (!norm) return [];

  const matches: PdfSearchMatch[] = [];
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = re.exec(norm)) !== null) {
    if (!m[0].length) {
      re.lastIndex++;
      continue;
    }
    const normStart = m.index;
    const normEnd = m.index + m[0].length - 1;
    const origStart = map[normStart] ?? 0;
    const origEnd = (map[normEnd] ?? origStart) + 1;
    const rects = projectRangeToRects(index, origStart, origEnd);
    if (rects.length > 0) {
      const snipStart = Math.max(0, normStart - 20);
      const snipEnd = Math.min(norm.length, normEnd + 28);
      const snippet = `${snipStart > 0 ? '…' : ''}${norm.slice(snipStart, snipEnd)}${snipEnd < norm.length ? '…' : ''}`;
      matches.push({
        id: `${index.pageIndex}-${count}`,
        pageIndex: index.pageIndex,
        matchIndexOnPage: count,
        rects,
        snippet,
      });
      count++;
    }
  }
  return matches;
}
